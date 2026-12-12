// @ts-check
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { handle: handleTick, tokenMatches } = require('./live/tick_router');
const { runPrematchSync } = require('./live/scheduler');
const predictionService = require('./engine/service');
const { queryPerformanceReport } = require('./engine/performance');
const telegramBot = require('./telegram/bot');
const { getWebhookSecret } = require('./telegram/client');
const db = require('./db/db');
const { getConfigHealth, getRuntimeSnapshot, logEvent } = require('./utils/resilience');

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

/**
 * @param {unknown} expected
 * @param {unknown} received
 * @returns {boolean}
 */
function secretMatches(expected, received) {
    if (!expected || !received) return false;
    const expectedBytes = Buffer.from(String(expected));
    const receivedBytes = Buffer.from(String(received));
    return expectedBytes.length === receivedBytes.length
        && crypto.timingSafeEqual(expectedBytes, receivedBytes);
}

/**
 * @param {http.IncomingMessage} req
 * @param {number} [maxBytes]
 */
async function readJsonBody(req, maxBytes = 1024 * 1024) {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > maxBytes) throw new Error('request_body_too_large');
        chunks.push(buf);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {any} logger
 * @param {string} event
 * @param {unknown} error
 * @param {Record<string, unknown>} [extra]
 */
function logServerError(logger, event, error, extra = {}) {
    logEvent(logger, 'error', event, {
        ...extra,
        error: error instanceof Error ? error.message : String(error)
    });
}

async function defaultStatusProbe() {
    const started = Date.now();
    /** @type {any} */
    let conn = null;
    try {
        conn = await db.openDb();
        const counts = await db.summary(conn);
        return {
            ok: true,
            latency_ms: Date.now() - started,
            counts
        };
    } catch (error) {
        return {
            ok: false,
            latency_ms: Date.now() - started,
            error: error instanceof Error ? error.message : String(error)
        };
    } finally {
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
}

/**
 * @param {{ days?: number }} [options]
 */
async function defaultPerformanceLoader({ days = 30 } = {}) {
    await db.ensureSchemaSafe();
    const conn = await db.openDb({ readOnly: true });
    try {
        return await queryPerformanceReport(conn, { days });
    } finally {
        await conn.close();
    }
}

/**
 * @param {any} [options]
 */
function createServer({
    tickHandler = handleTick,
    prematchSyncHandler = runPrematchSync,
    predictor = predictionService,
    telegramHandler = telegramBot.handleTelegramUpdate,
    webhookSecret = getWebhookSecret(),
    statusProbe = defaultStatusProbe,
    performanceLoader = defaultPerformanceLoader,
    scheduler = null,
    logger = console
} = {}) {
    let shuttingDown = false;
    let lastWebhookUnauthorizedLogMs = 0;
    /** @type {Set<Promise<unknown>>} */
    const inFlightTasks = new Set();

    /**
     * @template T
     * @param {Promise<T>} promise
     * @returns {Promise<T>}
     */
    function trackTask(promise) {
        inFlightTasks.add(promise);
        promise.finally(() => inFlightTasks.delete(promise));
        return promise;
    }

    const server = http.createServer((req, res) => {
        const url = new URL(String(req.url || '/'), 'http://localhost');
        const pathname = url.pathname;
        if (req.method === 'GET' && (pathname === '/health' || pathname === '/ping')) {
            if (shuttingDown) {
                sendJson(res, 503, {
                    ok: false,
                    shutting_down: true,
                    service: 'agente-deportivo-vivo'
                });
                return;
            }
            sendJson(res, 200, {
                ok: true,
                service: 'agente-deportivo-vivo',
                commit: process.env.RENDER_GIT_COMMIT || null
            });
            return;
        }
        if (req.method === 'GET' && pathname === '/internal/status') {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            const task = (async () => {
                try {
                    const dbStatus = await statusProbe();
                    const healthy = Boolean(dbStatus?.ok) && !shuttingDown;
                    sendJson(res, healthy ? 200 : 503, {
                        ok: healthy,
                        shutting_down: shuttingDown,
                        service: 'agente-deportivo-vivo',
                        commit: process.env.RENDER_GIT_COMMIT || null,
                        config: getConfigHealth(),
                        scheduler: typeof scheduler?.status === 'function' ? scheduler.status() : null,
                        runtime: getRuntimeSnapshot(),
                        db: dbStatus
                    });
                } catch (error) {
                    logServerError(logger, 'status_endpoint_failed', error);
                    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'status_failed' });
                }
            })();
            void trackTask(task);
            return;
        }
        if (req.method === 'GET' && pathname === '/internal/performance') {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            const task = (async () => {
                try {
                    const rawDays = url.searchParams.get('days');
                    const days = rawDays === null || rawDays === '' ? 30 : Number(rawDays);
                    const report = await performanceLoader({ days });
                    sendJson(res, 200, { ok: true, ...report });
                } catch (error) {
                    logServerError(logger, 'performance_endpoint_failed', error);
                    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'performance_failed' });
                }
            })();
            void trackTask(task);
            return;
        }
        if (req.method === 'POST' && pathname === '/internal/live-analyst/prematch-sync') {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            const task = (async () => {
                try {
                    const summary = await prematchSyncHandler({ logger });
                    sendJson(res, 200, summary);
                } catch (error) {
                    logServerError(logger, 'prematch_sync_endpoint_failed', error);
                    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'prematch_sync_failed' });
                }
            })();
            void trackTask(task);
            return;
        }
        if (req.method === 'POST' && pathname === '/internal/live-analyst/tick') {
            void trackTask(Promise.resolve(tickHandler(req, res)));
            return;
        }
        if (req.method === 'POST' && pathname === '/telegram-webhook') {
            if (!secretMatches(webhookSecret, req.headers['x-telegram-bot-api-secret-token'])) {
                const nowMs = Date.now();
                if (nowMs - lastWebhookUnauthorizedLogMs >= 60_000) {
                    lastWebhookUnauthorizedLogMs = nowMs;
                    logEvent(logger, 'warn', 'telegram_webhook_unauthorized');
                }
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            const requestTask = (async () => {
                let update;
                try {
                    update = await readJsonBody(req);
                } catch (error) {
                    logServerError(logger, 'telegram_webhook_invalid_update', error);
                    if (!res.headersSent) sendJson(res, 400, { ok: false, error: 'invalid_update' });
                    return;
                }
                sendJson(res, 200, { ok: true });
                const dispatchPromise = new Promise(resolve => {
                    setImmediate(() => {
                        Promise.resolve()
                            .then(() => telegramHandler(update))
                            .catch(error => logServerError(logger, 'telegram_update_dispatch_failed', error))
                            .finally(() => resolve(undefined));
                    });
                });
                void trackTask(dispatchPromise);
            })();
            void trackTask(requestTask);
            return;
        }
        const matchRoute = pathname.match(/^\/internal\/predict\/match\/([^/]+)$/);
        const todayRoute = pathname === '/internal/predict/today';
        if (req.method === 'GET' && (matchRoute || todayRoute)) {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            const task = (async () => {
                const started = Date.now();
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
                    logServerError(logger, 'prediction_endpoint_failed', error, {
                        path: pathname,
                        duration_ms: Date.now() - started
                    });
                    if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'prediction_failed' });
                }
            })();
            void trackTask(task);
            return;
        }
        sendJson(res, 404, { ok: false, error: 'not_found' });
    });

    /**
     * Cierra el servidor HTTP sin aceptar nuevas conexiones, detiene el
     * planificador interno si está activo y espera hasta `timeoutMs` a que
     * terminen las tareas activas.
     * @param {{ timeoutMs?: number }} [options]
     */
    async function shutdown({ timeoutMs = 10_000 } = {}) {
        if (shuttingDown) return { ok: true, alreadyShuttingDown: true, timedOut: false };
        shuttingDown = true;
        logEvent(logger, 'info', 'server_shutdown_started', {
            in_flight_tasks: inFlightTasks.size,
            timeout_ms: timeoutMs
        });

        const stopSchedulerPromise = typeof scheduler?.stop === 'function'
            ? Promise.resolve(scheduler.stop()).catch(() => {})
            : Promise.resolve();
        const closeServerPromise = server.listening
            ? new Promise(resolve => server.close(() => resolve(undefined)))
            : Promise.resolve();

        let timedOut = false;
        const drainPromise = Promise.all([
            stopSchedulerPromise,
            closeServerPromise,
            Promise.allSettled([...inFlightTasks])
        ]);

        const waitMs = Math.max(0, Number(timeoutMs) || 0);
        if (waitMs > 0) {
            /** @type {NodeJS.Timeout | null} */
            let timer = null;
            await Promise.race([
                drainPromise,
                new Promise(resolve => {
                    timer = setTimeout(() => {
                        timedOut = true;
                        resolve(undefined);
                    }, waitMs);
                    if (typeof timer.unref === 'function') timer.unref();
                })
            ]);
            if (timer) clearTimeout(timer);
        } else {
            await drainPromise;
        }

        logEvent(logger, timedOut ? 'warn' : 'info', timedOut ? 'server_shutdown_timeout' : 'server_shutdown_complete', {
            remaining_tasks: inFlightTasks.size
        });
        return { ok: !timedOut, alreadyShuttingDown: false, timedOut };
    }

    /** @type {any} */ (server).shutdown = shutdown;
    /** @type {any} */ (server).getInFlightCount = () => inFlightTasks.size;

    return server;
}

module.exports = {
    createServer,
    readJsonBody,
    secretMatches,
    defaultStatusProbe,
    defaultPerformanceLoader
};
