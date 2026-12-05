// @ts-check
'use strict';

/**
 * Endpoint aislado para cron HTTP.
 *
 * POST /internal/live-analyst/tick
 * Header: x-la-token
 *
 * No toca rutas, estado ni cron de producción. El servidor principal solo
 * delega este path a este router.
 */

const crypto = require('crypto');
// En tests nunca se carga .env: si existiera LA_TURSO_* local, la suite
// escribiría en la base real en lugar de los SQLite temporales.
if (!process.env.NODE_TEST_CONTEXT) require('../db/env').loadEnv();
const db = require('../db/db');
const { logEvent, recordTickRun, recordTickError } = require('../utils/resilience');

const LOCK_KEY = 'live_analyst_tick';
const LOCK_TTL_MS = 10 * 60 * 1000;

let inFlight = false;

function tokenMatches(expected, received) {
    const a = Buffer.from(String(expected || ''));
    const b = Buffer.from(String(received || ''));
    if (!a.length || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

/**
 * Handler inyectable para tests. En producción usa db/collector reales.
 * @param {any} req
 * @param {any} res
 * @param {any} [opts]
 */
async function handle(req, res, opts = {}) {
    if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return;
    }

    const expected = process.env.LA_TICK_TOKEN;
    const received = req.headers?.['x-la-token'];
    if (!tokenMatches(expected, received)) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
    }

    if (inFlight) {
        sendJson(res, 200, { ok: true, skipped: true, reason: 'lock_active' });
        return;
    }

    inFlight = true;
    /** @type {any} */
    let conn = null;
    let acquired = false;
    const ownerId = crypto.randomUUID();
    const openDb = opts.openDb || db.openDb;
    const acquireLock = opts.acquireLock || db.acquireLock;
    const releaseLock = opts.releaseLock || db.releaseLock;
    const runOnce = opts.runOnce || require('./collector').runOnce;
    const logger = opts.logger || console;

    try {
        conn = await openDb();
        acquired = await acquireLock(conn, LOCK_KEY, ownerId, LOCK_TTL_MS);
        if (!acquired) {
            sendJson(res, 200, { ok: true, skipped: true, reason: 'lock_active' });
            return;
        }

        const run = await runOnce(conn);
        recordTickRun(run);
        sendJson(res, 200, {
            ok: true,
            run_id: run.run_id,
            active_matches: run.active_matches,
            snapshots_written: run.snapshots_written,
            predictions: run.predictions,
            alerts_total: run.alerts_total,
            alerts_open: run.alerts_open,
            errors: run.errors,
            duration_ms: run.duration_ms
        });
    } catch (error) {
        recordTickError(error);
        logEvent(logger, 'error', 'tick_failed', {
            error: error instanceof Error ? error.message : String(error)
        });
        sendJson(res, 500, { ok: false, error: 'tick_failed' });
    } finally {
        if (conn && acquired) {
            try {
                await releaseLock(conn, LOCK_KEY, ownerId);
            } catch (error) {
                logEvent(logger, 'error', 'tick_lock_release_failed', {
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
        inFlight = false;
    }
}

module.exports = {
    handle,
    tokenMatches,
    LOCK_KEY,
    LOCK_TTL_MS,
    _resetInFlightForTests: () => { inFlight = false; }
};
