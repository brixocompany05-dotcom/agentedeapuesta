'use strict';

const crypto = require('node:crypto');
const { getProviderBreaker } = require('../utils/resilience');

const MAX_MESSAGE_LENGTH = 4096;

function getWebhookSecret(token = process.env.LA_BOT_TOKEN, env = process.env) {
    if (env.LA_WEBHOOK_SECRET) return String(env.LA_WEBHOOK_SECRET);
    if (!token) return null;
    return crypto.createHash('sha256')
        .update(`${token}:webhook`)
        .digest('base64url')
        .slice(0, 32);
}

function limitHtmlMessageLength(text) {
    let value = String(text ?? '');
    const tokens = value.match(/<\/?[a-z][^<>]*>|&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);|[\s\S]/giu) || [];
    let result = '';
    const openTags = [];
    let truncated = false;
    for (const token of tokens) {
        const tag = token.match(/^<(\/)?([a-z][\w-]*)\b[^>]*>$/i);
        const nextOpenTags = openTags.slice();
        if (tag?.[1]) {
            const index = nextOpenTags.lastIndexOf(tag[2].toLowerCase());
            if (index >= 0) nextOpenTags.splice(index, 1);
        } else if (tag && !/\/\s*>$/.test(token)) {
            nextOpenTags.push(tag[2].toLowerCase());
        }
        const closingLength = nextOpenTags.reduce((length, name) => length + name.length + 3, 0);
        if (result.length + token.length + closingLength + 1 > MAX_MESSAGE_LENGTH) {
            truncated = true;
            break;
        }
        result += token;
        openTags.splice(0, openTags.length, ...nextOpenTags);
    }
    if (!truncated) return value;
    result += '…';
    for (const name of openTags.reverse()) result += `</${name}>`;
    return result;
}

function limitMessageLength(text, parseMode) {
    const value = String(text ?? '');
    if (value.length <= MAX_MESSAGE_LENGTH) return value;
    if (parseMode === 'HTML') return limitHtmlMessageLength(value);
    let shortened = value.slice(0, MAX_MESSAGE_LENGTH - 1);
    if (/[\uD800-\uDBFF]$/.test(shortened)) shortened = shortened.slice(0, -1);
    return shortened + '…';
}

function createTelegramClient({
    token = process.env.LA_BOT_TOKEN,
    webhookSecret = getWebhookSecret(token),
    fetchImpl = globalThis.fetch,
    logger = console,
    requestTimeoutMs = 10000,
    sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
    async function request(method, payload, { retryDelays = [] } = {}) {
        if (!token) throw new Error('missing_LA_BOT_TOKEN');
        if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
        let lastError;
        const attempts = retryDelays.length + 1;
        const telegramBreaker = getProviderBreaker('telegram');
        const started = Date.now();

        for (let attempt = 0; attempt < attempts; attempt++) {
            try {
                const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(requestTimeoutMs)
                });
                let result;
                try {
                    result = await response.json();
                } catch (cause) {
                    const error = new Error(`telegram_invalid_json:${method}`, { cause });
                    error.httpStatus = response?.status ?? null;
                    throw error;
                }
                if (!response?.ok || result?.ok !== true) {
                    const error = new Error(result?.description || `telegram_http_${response?.status || 'no_response'}`);
                    error.httpStatus = response?.status ?? null;
                    error.telegramErrorCode = result?.error_code ?? null;
                    throw error;
                }
                telegramBreaker.recordSuccess({ latencyMs: Date.now() - started });
                return result;
            } catch (error) {
                lastError = error;
                logger.error(JSON.stringify({
                    event: 'telegram_api_error',
                    method,
                    attempt: attempt + 1,
                    http_status: error.httpStatus ?? null,
                    telegram_error_code: error.telegramErrorCode ?? null,
                    error: String(error.message || error)
                }));
                if (attempt < retryDelays.length) {
                    await sleepImpl(Math.max(0, Number(retryDelays[attempt]) || 0));
                }
            }
        }
        telegramBreaker.recordFailure({
            status: lastError?.httpStatus ?? null,
            reason: String(lastError?.message || `telegram_request_failed:${method}`),
            latencyMs: Date.now() - started
        });
        throw lastError || new Error(`telegram_request_failed:${method}`);
    }

    async function requestMultipart(method, chatId, fieldName, content, filename, mimeType, options = {}) {
        if (!token) throw new Error('missing_LA_BOT_TOKEN');
        if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
        if (typeof globalThis.FormData !== 'function' || typeof globalThis.Blob !== 'function') {
            throw new Error('telegram_multipart_unavailable');
        }
        const form = new FormData();
        form.set('chat_id', String(chatId));
        form.set(fieldName, new Blob([content], { type: mimeType }), filename);
        for (const [key, value] of Object.entries(options)) {
            if (value === undefined || value === null) continue;
            form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
        }
        try {
            const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
                method: 'POST',
                body: form,
                signal: AbortSignal.timeout(requestTimeoutMs)
            });
            let result;
            try {
                result = await response.json();
            } catch (cause) {
                const error = new Error(`telegram_invalid_json:${method}`, { cause });
                error.httpStatus = response?.status ?? null;
                throw error;
            }
            if (!response?.ok || result?.ok !== true) {
                const error = new Error(result?.description || `telegram_http_${response?.status || 'no_response'}`);
                error.httpStatus = response?.status ?? null;
                error.telegramErrorCode = result?.error_code ?? null;
                throw error;
            }
            return result;
        } catch (error) {
            logger.error(JSON.stringify({
                event: 'telegram_api_error', method, attempt: 1,
                http_status: error.httpStatus ?? null,
                telegram_error_code: error.telegramErrorCode ?? null,
                error: String(error.message || error)
            }));
            throw error;
        }
    }

    return {
        webhookSecret,
        request,
        sendMessage(chatId, text, options = {}) {
            const { retryDelays, ...telegramOptions } = options;
            return request('sendMessage', {
                chat_id: chatId,
                text: limitMessageLength(text, telegramOptions.parse_mode),
                disable_web_page_preview: true,
                ...telegramOptions
            }, { retryDelays });
        },
        editMessageText(chatId, messageId, text, options = {}) {
            const { retryDelays, ...telegramOptions } = options;
            return request('editMessageText', {
                chat_id: chatId,
                message_id: messageId,
                text: limitMessageLength(text, telegramOptions.parse_mode),
                ...telegramOptions
            }, { retryDelays });
        },
        editMessageReplyMarkup(chatId, messageId, replyMarkup) {
            return request('editMessageReplyMarkup', {
                chat_id: chatId,
                message_id: messageId,
                reply_markup: replyMarkup
            });
        },
        answerCallbackQuery(callbackQueryId, options = {}) {
            return request('answerCallbackQuery', {
                callback_query_id: callbackQueryId,
                ...options
            }, options);
        },
        sendPhoto(chatId, photo, options = {}) {
            const { filename = 'historial.png', ...telegramOptions } = options;
            return requestMultipart('sendPhoto', chatId, 'photo', photo, filename, 'image/png', telegramOptions);
        },
        editMessageMedia(chatId, messageId, photo, options = {}) {
            const { filename = 'historial.png', caption, reply_markup } = options;
            const media = {
                type: 'photo',
                media: 'attach://photo',
                ...(caption ? { caption } : {})
            };
            return requestMultipart('editMessageMedia', chatId, 'photo', photo, filename, 'image/png', {
                message_id: messageId,
                media,
                reply_markup
            });
        },
        sendDocument(chatId, document, options = {}) {
            const { filename = 'document.xlsx', ...telegramOptions } = options;
            return requestMultipart('sendDocument', chatId, 'document', document, filename,
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', telegramOptions);
        },
        sendChatAction(chatId, action = 'typing') {
            return request('sendChatAction', { chat_id: chatId, action });
        },
        setWebhook(url, options = {}) {
            const secretToken = options.secret_token || options.secretToken || webhookSecret;
            if (!secretToken) throw new Error('missing_telegram_webhook_secret');
            const { secretToken: _secretToken, secret_token: _snakeSecretToken, ...telegramOptions } = options;
            return request('setWebhook', {
                url,
                ...telegramOptions,
                secret_token: secretToken
            });
        },
        setMyCommands(commands, options = {}) {
            return request('setMyCommands', { commands, ...options });
        }
    };
}

module.exports = {
    MAX_MESSAGE_LENGTH,
    createTelegramClient,
    getWebhookSecret,
    limitMessageLength
};
