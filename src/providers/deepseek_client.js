// @ts-check
'use strict';

/**
 * deepseek_client.js — Cliente resiliente para DeepSeek (deepseek-flash / DeepSeek-V4.1-Flash-1017)
 * con soporte nativo de JSON estricto y visión multimodal (capturas de boletos/cash-out).
 *
 * Seguridad:
 *  - Lee DEEPSEEK_API_KEY únicamente desde process.env (nunca se loguea ni se expone).
 *  - Circuit breaker compartido (`deepseek`) con disparo inmediato en 401/402/429.
 *  - Timeouts estrictos y fallback silencioso para no bloquear ticks ni alertas.
 */

const { getProviderBreaker, logEvent } = require('../utils/resilience');

const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_TIMEOUT_MS = 6000;

/**
 * Valida si la integración de DeepSeek está habilitada y tiene API key configurada.
 * En tests unitarios (NODE_TEST_CONTEXT) queda desactivada salvo inyección explícita.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {{ allowInTests?: boolean }} [options]
 */
function isDeepSeekEnabled(env = process.env, { allowInTests = false } = {}) {
    if (!allowInTests && env.NODE_TEST_CONTEXT) return false;
    if (String(env.LA_AI_ENABLED || '1') === '0') return false;
    return Boolean(String(env.DEEPSEEK_API_KEY || '').trim());
}

/**
 * Extrae y parsea JSON de la respuesta del modelo aunque venga envuelto en bloque markdown.
 * @param {string} rawText
 * @returns {Record<string, any>}
 */
function parseStrictJsonObject(rawText) {
    const cleaned = String(rawText || '').trim();
    if (!cleaned) throw new Error('deepseek_empty_response');

    /** @type {string[]} */
    const candidates = [cleaned];
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
        candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
    }

    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed;
            }
        } catch (_) {
            // Intentar siguiente candidato
        }
    }
    throw new Error('deepseek_invalid_json');
}

/**
 * Valida la URL base para prevenir redirecciones inesperadas o esquemas inseguros.
 * @param {string} rawUrl
 */
function safeBaseUrl(rawUrl) {
    const trimmed = String(rawUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
        throw new Error('deepseek_base_url_must_be_https');
    }
    return parsed.toString().replace(/\/+$/, '');
}

/**
 * @param {{
 *   apiKey?: string,
 *   baseUrl?: string,
 *   model?: string,
 *   fetchImpl?: typeof globalThis.fetch,
 *   logger?: any,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   allowInTests?: boolean
 * }} [config]
 */
function createDeepSeekClient(config = {}) {
    const env = config.env || process.env;
    const apiKey = String(config.apiKey ?? env.DEEPSEEK_API_KEY ?? '').trim();
    const baseUrl = safeBaseUrl(config.baseUrl ?? env.DEEPSEEK_BASE_URL ?? DEFAULT_BASE_URL);
    const model = String(config.model ?? env.DEEPSEEK_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    const fetchImpl = config.fetchImpl || globalThis.fetch;
    const logger = config.logger || console;
    const allowInTests = Boolean(config.allowInTests || config.fetchImpl || config.apiKey);

    /**
     * Ejecuta una llamada de chat completion esperando JSON estricto.
     * Soporta texto puro o visión nativa (`imageDataUrl` en formato data:image/...;base64,...).
     * @param {{
     *   system: string,
     *   user: string,
     *   imageDataUrl?: string | null,
     *   timeoutMs?: number,
     *   maxTokens?: number,
     *   temperature?: number,
     *   thinking?: boolean,
     *   signal?: AbortSignal
     * }} params
     */
    async function chatJson({
        system,
        user,
        imageDataUrl = null,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        maxTokens = 600,
        temperature = 0.1,
        thinking = false,
        signal
    }) {
        if (!allowInTests && env.NODE_TEST_CONTEXT) {
            throw new Error('deepseek_disabled_in_tests');
        }
        if (String(env.LA_AI_ENABLED || '1') === '0') {
            throw new Error('deepseek_disabled_by_env');
        }
        if (!apiKey) {
            throw new Error('deepseek_api_key_missing');
        }
        if (typeof fetchImpl !== 'function') {
            throw new Error('fetch_unavailable');
        }

        const breaker = getProviderBreaker('deepseek');
        if (!breaker.canRequest()) {
            breaker.recordShortCircuit();
            throw new Error('deepseek_circuit_open');
        }

        /** @type {any} */
        let userContent = String(user || '');
        if (imageDataUrl) {
            if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(imageDataUrl)) {
                throw new Error('deepseek_invalid_image_data_url');
            }
            userContent = [
                { type: 'text', text: String(user || '') },
                { type: 'image_url', image_url: { url: imageDataUrl } }
            ];
        }

        const effectiveMaxTokens = Math.max(imageDataUrl ? 800 : 450, Number(maxTokens) || 600);
        /** @type {Record<string, any>} */
        const body = {
            model,
            temperature,
            max_tokens: effectiveMaxTokens,
            thinking: { type: thinking ? 'enabled' : 'disabled' },
            response_format: { type: 'json_object' },
            messages: [
                { role: 'system', content: String(system || '') },
                { role: 'user', content: userContent }
            ]
        };

        const timeoutSignal = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
        const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
        const startedAt = Date.now();

        try {
            const response = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`
                },
                body: JSON.stringify(body),
                signal: combinedSignal
            });

            if (!response.ok) {
                const status = Number(response.status) || 0;
                const tripImmediately = status === 401 || status === 402 || status === 429;
                breaker.recordFailure({
                    status,
                    reason: `deepseek_http_${status}`,
                    latencyMs: Date.now() - startedAt,
                    tripImmediately
                });
                const error = new Error(`deepseek_http_${status}`);
                /** @type {any} */ (error).httpStatus = status;
                throw error;
            }

            const payload = /** @type {any} */ (await response.json());
            const choice = payload?.choices?.[0];
            const rawContent = choice?.message?.content;
            const contentText = typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                    ? rawContent.map(part => (typeof part === 'string' ? part : String(part?.text || ''))).join('\n')
                    : '';
            if (!contentText.trim()) {
                const finishReason = choice?.finish_reason || 'unknown';
                const hadReasoning = Boolean(choice?.message?.reasoning_content);
                const emptyErr = new Error(`deepseek_empty_response:${finishReason}${hadReasoning ? ':reasoning_only' : ''}`);
                throw emptyErr;
            }
            const parsed = parseStrictJsonObject(contentText);
            const latencyMs = Date.now() - startedAt;
            breaker.recordSuccess({ latencyMs });
            return {
                data: parsed,
                model: String(payload?.model || model),
                latency_ms: latencyMs,
                usage: payload?.usage || null
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error || 'deepseek_error');
            if (!/^deepseek_http_\d+$/.test(message)) {
                breaker.recordFailure({
                    status: null,
                    reason: message,
                    latencyMs: Date.now() - startedAt
                });
            }
            logEvent(logger, 'warn', 'deepseek_request_failed', {
                model,
                error: message,
                latency_ms: Date.now() - startedAt
            });
            throw error;
        }
    }

    return {
        model,
        isEnabled: () => Boolean(apiKey) && String(env.LA_AI_ENABLED || '1') !== '0' && (allowInTests || !env.NODE_TEST_CONTEXT),
        chatJson
    };
}

module.exports = {
    DEFAULT_BASE_URL,
    DEFAULT_MODEL,
    isDeepSeekEnabled,
    parseStrictJsonObject,
    createDeepSeekClient
};
