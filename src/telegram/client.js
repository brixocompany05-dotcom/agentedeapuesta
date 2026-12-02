'use strict';

const crypto = require('node:crypto');

const MAX_MESSAGE_LENGTH = 4096;

function getWebhookSecret(token = process.env.LA_BOT_TOKEN, env = process.env) {
    if (env.LA_WEBHOOK_SECRET) return String(env.LA_WEBHOOK_SECRET);
    if (!token) return null;
    return crypto.createHash('sha256')
        .update(`${token}:webhook`)
        .digest('base64url')
        .slice(0, 32);
}

function limitMessageLength(text) {
    let value = String(text ?? '');
    if (value.length > MAX_MESSAGE_LENGTH) {
        value = value.slice(0, MAX_MESSAGE_LENGTH - 1);
        if (/[\uD800-\uDBFF]$/.test(value)) value = value.slice(0, -1);
        value += '…';
    }
    return value;
}

function createTelegramClient({
    token = process.env.LA_BOT_TOKEN,
    webhookSecret = getWebhookSecret(token),
    fetchImpl = globalThis.fetch,
    logger = console,
    sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
    async function request(method, payload, { retryDelays = [] } = {}) {
        if (!token) throw new Error('missing_LA_BOT_TOKEN');
        if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
        let lastError;
        const attempts = retryDelays.length + 1;

        for (let attempt = 0; attempt < attempts; attempt++) {
            try {
                const response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload)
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
        throw lastError || new Error(`telegram_request_failed:${method}`);
    }

    return {
        webhookSecret,
        request,
        sendMessage(chatId, text, options = {}) {
            const { retryDelays, ...telegramOptions } = options;
            return request('sendMessage', {
                chat_id: chatId,
                text: limitMessageLength(text),
                disable_web_page_preview: true,
                ...telegramOptions
            }, { retryDelays });
        },
        editMessageText(chatId, messageId, text, options = {}) {
            const { retryDelays, ...telegramOptions } = options;
            return request('editMessageText', {
                chat_id: chatId,
                message_id: messageId,
                text: limitMessageLength(text),
                ...telegramOptions
            }, { retryDelays });
        },
        answerCallbackQuery(callbackQueryId, options = {}) {
            return request('answerCallbackQuery', {
                callback_query_id: callbackQueryId,
                ...options
            }, options);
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
