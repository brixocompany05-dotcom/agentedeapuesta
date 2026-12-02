'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { handle: handleTick, tokenMatches } = require('./live/tick_router');
const predictionService = require('./engine/service');
const telegramBot = require('./telegram/bot');
const { getWebhookSecret } = require('./telegram/client');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function secretMatches(expected, received) {
    if (!expected || !received) return false;
    const expectedBytes = Buffer.from(String(expected));
    const receivedBytes = Buffer.from(String(received));
    return expectedBytes.length === receivedBytes.length
        && crypto.timingSafeEqual(expectedBytes, receivedBytes);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) throw new Error('request_body_too_large');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function logWebhookError(logger, event, error) {
    logger.error(JSON.stringify({
        event,
        error: String(error?.message || error)
    }));
}

function createServer({
    tickHandler = handleTick,
    predictor = predictionService,
    telegramHandler = telegramBot.handleTelegramUpdate,
    webhookSecret = getWebhookSecret(),
    logger = console
} = {}) {
    return http.createServer((req, res) => {
        const url = new URL(String(req.url || '/'), 'http://localhost');
        const pathname = url.pathname;
        if (req.method === 'GET' && (pathname === '/health' || pathname === '/ping')) {
            sendJson(res, 200, {
                ok: true,
                service: 'agente-deportivo-vivo',
                commit: process.env.RENDER_GIT_COMMIT || null
            });
            return;
        }
        if (req.method === 'POST' && pathname === '/internal/live-analyst/tick') {
            tickHandler(req, res);
            return;
        }
        if (req.method === 'POST' && pathname === '/telegram-webhook') {
            if (!secretMatches(webhookSecret, req.headers['x-telegram-bot-api-secret-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            void (async () => {
                let update;
                try {
                    update = await readJsonBody(req);
                } catch (error) {
                    logWebhookError(logger, 'telegram_webhook_invalid_update', error);
                    if (!res.headersSent) sendJson(res, 400, { ok: false, error: 'invalid_update' });
                    return;
                }
                sendJson(res, 200, { ok: true });
                setImmediate(() => {
                    Promise.resolve()
                        .then(() => telegramHandler(update))
                        .catch(error => logWebhookError(logger, 'telegram_update_dispatch_failed', error));
                });
            })();
            return;
        }
        const matchRoute = pathname.match(/^\/internal\/predict\/match\/([^/]+)$/);
        const todayRoute = pathname === '/internal/predict/today';
        if (req.method === 'GET' && (matchRoute || todayRoute)) {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            void (async () => {
                try {
                    if (matchRoute) {
                        const matchId = decodeURIComponent(matchRoute[1]);
                        const result = await predictor.analyzeMatch({
                            matchId,
                            leagueSlug: url.searchParams.get('league') || undefined
                        });
                        sendJson(res, 200, result);
                    } else {
                        const result = await predictor.analyzeTodayMatches({
                            date: url.searchParams.get('date') || undefined
                        });
                        sendJson(res, 200, result);
                    }
                } catch (error) {
                    console.error('prediction_endpoint_failed', error);
                    if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'prediction_failed' });
                }
            })();
            return;
        }
        sendJson(res, 404, { ok: false, error: 'not_found' });
    });
}

module.exports = { createServer, readJsonBody, secretMatches };
