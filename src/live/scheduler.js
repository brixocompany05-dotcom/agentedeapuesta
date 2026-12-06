// @ts-check
'use strict';

/**
 * Planificador interno autónomo y sincronización automática de pronósticos
 * prepartido.
 *
 * Permite que el servidor corra ciclos live al ritmo exacto del modelo
 * (2 min hot / 5 min warm-ht / 15 min idle) y capture/liquide pronósticos
 * prepartido varias veces al día sin depender de comandos manuales ni de
 * la puntualidad de un cron externo.
 */

const crypto = require('node:crypto');
const db = require('../db/db');
const ESPN = require('../providers/espn_cliente');
const predictionService = require('../engine/service');
const collector = require('./collector');
const { refreshAllRatings } = require('../engine/ratings_store');
const { settlePendingPrematchPredictions } = require('./settlement');
const { LOCK_KEY: TICK_LOCK_KEY, LOCK_TTL_MS: TICK_LOCK_TTL_MS } = require('./tick_router');
const {
    logEvent,
    recordTickRun,
    recordTickError,
    recordPrematchSync,
    recordPrematchSyncError
} = require('../utils/resilience');

const RATINGS_LOCK_KEY = 'live_analyst_ratings_refresh';
const RATINGS_LOCK_TTL_MS = 15 * 60 * 1000;
const PREMATCH_LOCK_KEY = 'live_analyst_prematch_sync';
const PREMATCH_LOCK_TTL_MS = 15 * 60 * 1000;
const DEFAULT_PREMATCH_INTERVAL_MIN = 180;
const DEFAULT_PREMATCH_MAX_MATCHES = 24;
const DEFAULT_PREMATCH_CONCURRENCY = 3;
const DEFAULT_MATCH_TIMEOUT_MS = 12_000;

/**
 * Ejecuta un trabajo con concurrencia acotada.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapBounded(items, concurrency, worker) {
    const limit = Math.max(1, Math.min(items.length || 1, Math.trunc(Number(concurrency) || 1)));
    /** @type {R[]} */
    const results = new Array(items.length);
    let cursor = 0;

    async function runner() {
        while (cursor < items.length) {
            const idx = cursor++;
            results[idx] = await worker(items[idx]);
        }
    }

    await Promise.all(Array.from({ length: limit }, () => runner()));
    return results;
}

/**
 * @param {any} fixture
 * @returns {boolean}
 */
function isUpcomingPrematch(fixture) {
    if (!fixture || !fixture.id || !fixture.ligaId) return false;
    if (fixture.esFinal || fixture.esEnVivo) return false;
    const estado = String(fixture.estado || '');
    if (/HT|Halftime|Half-time|Descanso|Entretiempo|FT|Final|abandon|postpon|cancel|suspend/i.test(estado)) {
        return false;
    }
    return true;
}

/**
 * Analiza los partidos del día que aún no empiezan, persiste los pronósticos
 * prepartido (deduplicados en DB) y liquida los partidos ya finalizados.
 * @param {any} [opts]
 */
async function runPrematchSync(opts = {}) {
    const started = Date.now();
    const database = opts.db || db;
    const espn = opts.espn || ESPN;
    const predictor = opts.predictor || predictionService;
    const settlePrematch = opts.settlePrematch || settlePendingPrematchPredictions;
    const logger = opts.logger || console;
    const maxMatches = Math.max(1, Math.min(60, Math.trunc(Number(opts.maxMatches || DEFAULT_PREMATCH_MAX_MATCHES))));
    const concurrency = Math.max(1, Math.min(6, Math.trunc(Number(opts.concurrency || DEFAULT_PREMATCH_CONCURRENCY))));
    const matchTimeoutMs = Math.max(1000, Number(opts.matchTimeoutMs || DEFAULT_MATCH_TIMEOUT_MS));
    const ownerId = crypto.randomUUID();

    /** @type {any} */
    let conn = null;
    let acquired = false;
    try {
        conn = await database.openDb();
        acquired = await database.acquireLock(conn, PREMATCH_LOCK_KEY, ownerId, PREMATCH_LOCK_TTL_MS);
        if (!acquired) {
            return {
                ok: true,
                skipped: true,
                reason: 'lock_active',
                scanned: 0,
                analyzed: 0,
                inserted: 0,
                settled: 0,
                duration_ms: Date.now() - started
            };
        }

        const fixturesRaw = typeof opts.fixturesLoader === 'function'
            ? await opts.fixturesLoader()
            : await espn.obtenerPartidosHoy();
        const upcoming = (Array.isArray(fixturesRaw) ? fixturesRaw : [])
            .filter(isUpcomingPrematch)
            .slice(0, maxMatches);

        let errors = 0;
        const verdicts = (await mapBounded(upcoming, concurrency, async fixture => {
            try {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), matchTimeoutMs);
                if (typeof timer.unref === 'function') timer.unref();
                try {
                    return await predictor.analyzeMatch({
                        matchId: String(fixture.id),
                        leagueSlug: String(fixture.ligaId),
                        homeTeamId: fixture.local?.id,
                        awayTeamId: fixture.visitante?.id
                    }, {
                        espn,
                        db: database,
                        providerOptions: { signal: controller.signal }
                    });
                } finally {
                    clearTimeout(timer);
                }
            } catch (error) {
                errors++;
                logEvent(logger, 'warn', 'prematch_sync_match_failed', {
                    match_id: String(fixture.id),
                    error: error instanceof Error ? error.message : String(error)
                });
                return null;
            }
        })).filter(v => v && v.mode === 'prematch');

        let inserted = 0;
        if (verdicts.length) {
            const persisted = await predictor.persistPrematchPredictions(verdicts, { db: database });
            inserted = Number(persisted?.inserted) || 0;
        }

        let settled = 0;
        try {
            const settlementRes = await settlePrematch(conn, {
                db: database,
                espn,
                logger,
                maxMatches: 50,
                concurrency: 3
            });
            settled = Number(settlementRes?.settled) || 0;
        } catch (error) {
            errors++;
            logEvent(logger, 'warn', 'prematch_sync_settlement_failed', {
                error: error instanceof Error ? error.message : String(error)
            });
        }

        const summary = {
            ok: true,
            skipped: false,
            scanned: upcoming.length,
            analyzed: verdicts.length,
            inserted,
            settled,
            errors,
            duration_ms: Date.now() - started
        };
        recordPrematchSync(summary);
        logEvent(logger, 'info', 'prematch_sync_complete', summary);
        return summary;
    } catch (error) {
        recordPrematchSyncError(error);
        logEvent(logger, 'error', 'prematch_sync_failed', {
            error: error instanceof Error ? error.message : String(error),
            duration_ms: Date.now() - started
        });
        throw error;
    } finally {
        if (conn && acquired) {
            try { await database.releaseLock(conn, PREMATCH_LOCK_KEY, ownerId); } catch (_) {}
        }
        if (conn) {
            try { await conn.close(); } catch (_) {}
        }
    }
}

/**
 * Refresco nocturno (opt-in): recalcula ratings desde historical_matches ya
 * persistidos. No descarga red ni inventa datos; solo recomputa y persiste.
 * @param {any} [opts]
 */
async function runRatingsRefresh(opts = {}) {
    const started = Date.now();
    const database = opts.db || db;
    const logger = opts.logger || console;
    const ownerId = crypto.randomUUID();
    /** @type {any} */
    let conn = null;
    let acquired = false;
    try {
        conn = await database.openDb();
        acquired = await database.acquireLock(conn, RATINGS_LOCK_KEY, ownerId, RATINGS_LOCK_TTL_MS);
        if (!acquired) return { ok: true, skipped: true, reason: 'lock_active', duration_ms: Date.now() - started };
        const results = typeof opts.refreshAll === 'function'
            ? await opts.refreshAll(conn)
            : await refreshAllRatings(database, conn, { asOf: opts.asOf || new Date().toISOString() });
        const summary = {
            ok: true,
            skipped: false,
            competitions: results.length,
            teams: results.reduce((sum, r) => sum + (Number(r.teams) || 0), 0),
            matches: results.reduce((sum, r) => sum + (Number(r.matches) || 0), 0),
            duration_ms: Date.now() - started
        };
        logEvent(logger, 'info', 'ratings_refresh_complete', summary);
        return summary;
    } catch (error) {
        logEvent(logger, 'error', 'ratings_refresh_failed', {
            error: error instanceof Error ? error.message : String(error),
            duration_ms: Date.now() - started
        });
        throw error;
    } finally {
        if (conn && acquired) { try { await database.releaseLock(conn, RATINGS_LOCK_KEY, ownerId); } catch (_) {} }
        if (conn) { try { await conn.close(); } catch (_) {} }
    }
}

/**
 * Crea un planificador interno sin solapamiento para ticks en vivo y
 * sincronización periódica de previas.
 * @param {any} [opts]
 */
function createInternalScheduler(opts = {}) {
    const database = opts.db || db;
    const runCollectorOnce = opts.runOnce || collector.runOnce;
    const nextInterval = opts.nextIntervalMs || collector.nextIntervalMs;
    const runPrematch = opts.runPrematchSync || (() => runPrematchSync({ db: database, logger }));
    const runRatings = opts.runRatingsRefresh || (() => runRatingsRefresh({ db: database, logger }));
    const logger = opts.logger || console;
    const env = opts.env || process.env;
    const ratingsRefreshEnabled = opts.ratingsRefreshEnabled === true
        || String(env.LA_RATINGS_REFRESH_ENABLED || '') === '1';
    const ratingsRefreshIntervalMs = Math.max(
        60_000,
        Number(opts.ratingsRefreshIntervalMs
            ?? (Number(env.LA_RATINGS_REFRESH_INTERVAL_MIN) || 1440) * 60_000)
    );
    const initialDelayMs = Math.max(0, Number(opts.initialDelayMs ?? 15_000));
    const errorBackoffMs = Math.max(100, Number(opts.errorBackoffMs ?? 120_000));
    const prematchIntervalMs = Math.max(
        60_000,
        Number(opts.prematchIntervalMs
            ?? (Number(env.LA_PREMATCH_SYNC_INTERVAL_MIN) || DEFAULT_PREMATCH_INTERVAL_MIN) * 60_000)
    );

    let running = false;
    let stopping = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    /** @type {Promise<unknown> | null} */
    let activeCycle = null;
    let lastPrematchRunAt = 0;
    let lastRatingsRunAt = 0;

    async function executeLiveCycle() {
        if (String(env.LA_ENABLED || '1') === '0') {
            return { mode: 'idle', skipped: true, reason: 'disabled' };
        }
        const ownerId = crypto.randomUUID();
        /** @type {any} */
        let conn = null;
        let acquired = false;
        try {
            conn = await database.openDb();
            acquired = await database.acquireLock(conn, TICK_LOCK_KEY, ownerId, TICK_LOCK_TTL_MS);
            if (!acquired) {
                return { mode: 'warm', skipped: true, reason: 'lock_active' };
            }
            const run = await runCollectorOnce(conn);
            recordTickRun(run);
            logEvent(logger, 'info', 'scheduler_live_tick_complete', {
                mode: run?.mode || 'idle',
                active_matches: Number(run?.active_matches) || 0,
                snapshots_written: Number(run?.snapshots_written) || 0,
                alerts_total: Number(run?.alerts_total) || 0,
                duration_ms: Number(run?.duration_ms) || 0
            });
            return run;
        } catch (error) {
            recordTickError(error);
            logEvent(logger, 'error', 'scheduler_live_tick_failed', {
                error: error instanceof Error ? error.message : String(error)
            });
            return { mode: null, error };
        } finally {
            if (conn && acquired) {
                try { await database.releaseLock(conn, TICK_LOCK_KEY, ownerId); } catch (_) {}
            }
            if (conn) {
                try { await conn.close(); } catch (_) {}
            }
        }
    }

    async function runOneCycle() {
        const result = await executeLiveCycle();
        if (!stopping && (Date.now() - lastPrematchRunAt) >= prematchIntervalMs) {
            lastPrematchRunAt = Date.now();
            try {
                await runPrematch();
            } catch (error) {
                logEvent(logger, 'error', 'scheduler_prematch_sync_failed', {
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
        if (ratingsRefreshEnabled && (Date.now() - lastRatingsRunAt) >= ratingsRefreshIntervalMs) {
            lastRatingsRunAt = Date.now();
            try {
                await runRatings();
            } catch (error) {
                logEvent(logger, 'error', 'scheduler_ratings_refresh_failed', {
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
        return result;
    }

    /** @param {number} delayMs */
    function scheduleNext(delayMs) {
        if (stopping || !running) return;
        const safeDelay = Math.max(10, Math.round(delayMs));
        timer = setTimeout(() => {
            timer = null;
            if (stopping || !running) return;
            activeCycle = runOneCycle()
                .then(res => {
                    const nextMs = res && res.mode
                        ? Number(nextInterval(res.mode))
                        : errorBackoffMs;
                    scheduleNext(Number.isFinite(nextMs) ? nextMs : errorBackoffMs);
                })
                .catch(() => {
                    scheduleNext(errorBackoffMs);
                })
                .finally(() => {
                    activeCycle = null;
                });
        }, safeDelay);
        if (typeof timer.unref === 'function') timer.unref();
    }

    function start() {
        if (running) return false;
        running = true;
        stopping = false;
        logEvent(logger, 'info', 'internal_scheduler_started', {
            initial_delay_ms: initialDelayMs,
            prematch_interval_min: Math.round(prematchIntervalMs / 60_000)
        });
        scheduleNext(initialDelayMs);
        return true;
    }

    async function stop() {
        stopping = true;
        running = false;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (activeCycle) {
            await Promise.resolve(activeCycle).catch(() => {});
        }
        logEvent(logger, 'info', 'internal_scheduler_stopped', {});
    }

    function status() {
        return {
            running,
            in_flight: Boolean(activeCycle),
            prematch_interval_min: Math.round(prematchIntervalMs / 60_000),
            last_prematch_run_at: lastPrematchRunAt ? new Date(lastPrematchRunAt).toISOString() : null,
            ratings_refresh_enabled: ratingsRefreshEnabled,
            ratings_refresh_interval_min: Math.round(ratingsRefreshIntervalMs / 60_000),
            last_ratings_refresh_at: lastRatingsRunAt ? new Date(lastRatingsRunAt).toISOString() : null
        };
    }

    return {
        start,
        stop,
        status,
        runOneCycle
    };
}

module.exports = {
    RATINGS_LOCK_KEY,
    PREMATCH_LOCK_KEY,
    runRatingsRefresh,
    PREMATCH_LOCK_TTL_MS,
    isUpcomingPrematch,
    runPrematchSync,
    createInternalScheduler
};
