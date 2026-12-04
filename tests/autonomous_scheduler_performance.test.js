'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const db = require('../src/db/db');
const {
    computeMetrics,
    queryPerformanceReport,
    formatPerformanceMessage
} = require('../src/engine/performance');
const {
    isUpcomingPrematch,
    runPrematchSync,
    createInternalScheduler
} = require('../src/live/scheduler');
const { getConfigHealth } = require('../src/utils/resilience');
const { createServer } = require('../src/server');
const { createBotHandler } = require('../src/telegram/bot');

function tempDbPath(prefix) {
    return path.join(os.tmpdir(), `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
}

test('computeMetrics calculates win rate, ROI, Brier score, market breakdown, and calibration buckets', () => {
    const rows = [
        { market: '1X2', status: 'won', probability: 0.70, odds: 1.80, profit_1u: 0.80 },
        { market: '1X2', status: 'won', probability: 0.72, odds: 1.75, profit_1u: 0.75 },
        { market: '1X2', status: 'lost', probability: 0.65, odds: 1.90, profit_1u: -1.00 },
        { market: 'OVER_UNDER', status: 'won', probability: 0.62, odds: 1.95, profit_1u: 0.95 },
        { market: 'OVER_UNDER', status: 'void', probability: 0.60, odds: 1.90, profit_1u: 0 }
    ];

    const metrics = computeMetrics(rows);
    assert.equal(metrics.total, 5);
    assert.equal(metrics.decided, 4);
    assert.equal(metrics.won, 3);
    assert.equal(metrics.lost, 1);
    assert.equal(metrics.void, 1);
    assert.equal(metrics.win_rate, 0.75);
    assert.equal(metrics.priced_count, 4);
    assert.equal(metrics.profit_units, 1.5);
    assert.equal(metrics.roi_pct, 37.5);
    assert.ok(metrics.brier_score > 0 && metrics.brier_score < 0.25);
    assert.equal(metrics.by_market[0].market, '1X2');
    assert.equal(metrics.by_market[0].decided, 3);
    assert.equal(metrics.calibration_buckets.length, 2);

    const formatted = formatPerformanceMessage({
        days: 30,
        generated_at: new Date().toISOString(),
        overall: metrics,
        prematch: metrics,
        live: computeMetrics([]),
        open_counts: { prematch: 2, live: 1 }
    });
    assert.match(formatted, /Acierto global: <b>3\/4 \(75\.0%\)<\/b>/);
    assert.match(formatted, /\+1\.50 u/);
    assert.match(formatted, /Calibración por confianza/);
});

test('queryPerformanceReport aggregates prematch and live predictions from SQLite', async () => {
    const dbPath = tempDbPath('perf_report');
    const conn = await db.openDb(dbPath);
    try {
        const now = new Date().toISOString();
        await db.insertPrematchPrediction(conn, {
            id: 'pm-1',
            match_id: 'm1',
            league_slug: 'eng.1',
            home_team: 'Arsenal',
            away_team: 'Chelsea',
            kickoff_at: now,
            market: '1X2',
            selection: 'HOME',
            line: null,
            probability: 0.68,
            odds: 1.85,
            conviction: 'ALTA',
            model_version: 'multimarket-v1',
            data_quality: 'complete',
            status: 'won',
            profit_1u: 0.85,
            settled_at: now,
            created_at: now
        });
        await db.insertPrematchPrediction(conn, {
            id: 'pm-2',
            match_id: 'm2',
            league_slug: 'esp.1',
            home_team: 'Real Madrid',
            away_team: 'Sevilla',
            kickoff_at: now,
            market: 'OVER_UNDER',
            selection: 'OVER',
            line: 2.5,
            probability: 0.64,
            odds: 1.90,
            conviction: 'MEDIA',
            model_version: 'multimarket-v1',
            data_quality: 'complete',
            status: 'open',
            profit_1u: null,
            settled_at: null,
            created_at: now
        });

        await db.upsertMatch(conn, {
            match_id: 'm3',
            league_id: 'ita.1',
            league_name: 'Serie A',
            season: '2026/27',
            kickoff_utc: now,
            home_team: 'Inter',
            away_team: 'Milan',
            status: 'ft',
            created_at: now
        });
        await db.upsertSnapshot(conn, {
            snapshot_id: 'm3:2H:65',
            match_id: 'm3',
            league_id: 'ita.1',
            league_name: 'Serie A',
            season: '2026/27',
            kickoff_utc: now,
            captured_at_utc: now,
            source_ts_utc: now,
            period: '2H',
            minute: 65,
            is_final: 0,
            status: 'live',
            score_home: 1,
            score_away: 1,
            data_quality: 'complete',
            created_at: now
        });
        await db.upsertPrediction(conn, {
            prediction_id: 'live-1',
            snapshot_id: 'm3:2H:65',
            match_id: 'm3',
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'OVER',
            line: 2.5,
            minute: 65,
            score_home: 1,
            score_away: 1,
            p_model: 0.72,
            market_odds: 1.70,
            verdict: 'ALERTA',
            model_version: 'multimarket-v1',
            status: 'lost',
            settled_at: now,
            profit_1u: -1,
            context_json: '{}',
            created_at: now
        });

        const report = await queryPerformanceReport(conn, { days: 30 });
        assert.equal(report.overall.decided, 2);
        assert.equal(report.overall.won, 1);
        assert.equal(report.overall.lost, 1);
        assert.equal(report.overall.profit_units, -0.15);
        assert.equal(report.prematch.won, 1);
        assert.equal(report.live.lost, 1);
        assert.equal(report.open_counts.prematch, 1);
        assert.equal(report.open_counts.live, 0);
    } finally {
        await conn.close();
        try { fs.unlinkSync(dbPath); } catch (_) {}
    }
});

test('runPrematchSync filters upcoming fixtures, persists predictions, settles pending, and respects lock', async () => {
    assert.equal(isUpcomingPrematch({ id: '1', ligaId: 'eng.1', esFinal: false, esEnVivo: false, estado: 'Scheduled' }), true);
    assert.equal(isUpcomingPrematch({ id: '2', ligaId: 'eng.1', esFinal: false, esEnVivo: true, estado: "35'" }), false);
    assert.equal(isUpcomingPrematch({ id: '3', ligaId: 'eng.1', esFinal: true, esEnVivo: false, estado: 'FT' }), false);

    let lockHeld = false;
    const analyzedIds = [];
    const persistedCalls = [];
    const mockDb = {
        openDb: async () => ({ close: async () => {} }),
        acquireLock: async () => {
            if (lockHeld) return false;
            lockHeld = true;
            return true;
        },
        releaseLock: async () => { lockHeld = false; }
    };

    const summary = await runPrematchSync({
        db: mockDb,
        logger: { info() {}, warn() {}, error() {} },
        fixturesLoader: async () => [
            { id: '101', ligaId: 'eng.1', esFinal: false, esEnVivo: false, estado: 'Scheduled' },
            { id: '102', ligaId: 'eng.1', esFinal: false, esEnVivo: true, estado: "55'" }
        ],
        predictor: {
            async analyzeMatch({ matchId }) {
                analyzedIds.push(matchId);
                return { match_id: matchId, mode: 'prematch', top_picks: [] };
            },
            async persistPrematchPredictions(verdicts) {
                persistedCalls.push(verdicts.length);
                return { inserted: 2 };
            }
        },
        settlePrematch: async () => ({ settled: 1 })
    });

    assert.equal(summary.ok, true);
    assert.equal(summary.skipped, false);
    assert.deepEqual(analyzedIds, ['101']);
    assert.deepEqual(persistedCalls, [1]);
    assert.equal(summary.inserted, 2);
    assert.equal(summary.settled, 1);

    lockHeld = true;
    const skipped = await runPrematchSync({ db: mockDb, logger: { info() {}, warn() {}, error() {} } });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'lock_active');
});

test('createInternalScheduler executes live ticks and prematch sync and stops cleanly', async () => {
    let liveTicks = 0;
    let prematchSyncs = 0;
    const mockDb = {
        openDb: async () => ({ close: async () => {} }),
        acquireLock: async () => true,
        releaseLock: async () => {}
    };

    const scheduler = createInternalScheduler({
        db: mockDb,
        logger: { info() {}, warn() {}, error() {} },
        initialDelayMs: 5,
        prematchIntervalMs: 60_000,
        nextIntervalMs: () => 50,
        runOnce: async () => {
            liveTicks++;
            return { mode: 'hot', active_matches: 2, snapshots_written: 2, alerts_total: 0, duration_ms: 10 };
        },
        runPrematchSync: async () => {
            prematchSyncs++;
            return { ok: true, inserted: 1, settled: 0 };
        }
    });

    scheduler.start();
    assert.equal(scheduler.status().running, true);
    await new Promise(resolve => setTimeout(resolve, 40));
    await scheduler.stop();

    assert.equal(scheduler.status().running, false);
    assert.ok(liveTicks >= 1);
    assert.equal(prematchSyncs, 1);
});

test('getConfigHealth warns about missing Turso in production and missing FiveDollar key without leaking secrets', () => {
    const prodNoTurso = getConfigHealth({
        RENDER: 'true',
        LA_DRY_RUN: '1',
        LA_ENABLED: '1'
    });
    assert.equal(prodNoTurso.storage, 'sqlite_local');
    assert.ok(prodNoTurso.warnings.includes('turso_not_configured_ephemeral_disk'));
    assert.ok(prodNoTurso.warnings.includes('five_dollar_api_key_missing'));
    assert.ok(prodNoTurso.warnings.includes('la_tick_token_missing'));

    const healthy = getConfigHealth({
        RENDER: 'true',
        LA_TURSO_URL: 'https://example.turso.io',
        LA_TURSO_AUTH_TOKEN: 'secret-token',
        FIVE_DOLLAR_API_KEY: 'secret-fd-key',
        LA_TICK_TOKEN: 'secret-tick',
        LA_BOT_TOKEN: 'secret-bot',
        LA_CHAT_ID: '12345',
        LA_INTERNAL_SCHEDULER: '1',
        LA_DRY_RUN: '0'
    });
    assert.equal(healthy.storage, 'turso');
    assert.equal(healthy.internal_scheduler, true);
    assert.equal(healthy.dry_run, false);
    assert.deepEqual(healthy.warnings, []);
    assert.doesNotMatch(JSON.stringify(healthy), /secret-/);
});

test('HTTP /internal/performance, /internal/live-analyst/prematch-sync, and Telegram /metricas work end-to-end', async () => {
    const prevToken = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = 'auto-test-token';
    let schedulerStopped = false;

    const server = createServer({
        statusProbe: async () => ({ ok: true, latency_ms: 5, counts: {} }),
        performanceLoader: async ({ days }) => ({
            days,
            generated_at: new Date().toISOString(),
            overall: computeMetrics([{ market: '1X2', status: 'won', probability: 0.7, profit_1u: 0.8 }]),
            prematch: computeMetrics([]),
            live: computeMetrics([]),
            open_counts: { prematch: 0, live: 0 }
        }),
        prematchSyncHandler: async () => ({ ok: true, skipped: false, inserted: 3, settled: 1 }),
        scheduler: {
            status: () => ({ running: true, in_flight: false }),
            stop: async () => { schedulerStopped = true; }
        }
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const unauthPerf = await fetch(`http://127.0.0.1:${port}/internal/performance`);
        assert.equal(unauthPerf.status, 401);

        const perfRes = await fetch(`http://127.0.0.1:${port}/internal/performance?days=7`, {
            headers: { 'x-la-token': 'auto-test-token' }
        });
        assert.equal(perfRes.status, 200);
        const perfBody = await perfRes.json();
        assert.equal(perfBody.ok, true);
        assert.equal(perfBody.days, 7);
        assert.equal(perfBody.overall.won, 1);

        const syncRes = await fetch(`http://127.0.0.1:${port}/internal/live-analyst/prematch-sync`, {
            method: 'POST',
            headers: { 'x-la-token': 'auto-test-token' }
        });
        assert.equal(syncRes.status, 200);
        const syncBody = await syncRes.json();
        assert.equal(syncBody.inserted, 3);
        assert.equal(syncBody.settled, 1);

        const statusRes = await fetch(`http://127.0.0.1:${port}/internal/status`, {
            headers: { 'x-la-token': 'auto-test-token' }
        });
        const statusBody = await statusRes.json();
        assert.ok(statusBody.config);
        assert.equal(statusBody.scheduler.running, true);
    } finally {
        if (prevToken === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prevToken;
        await server.shutdown({ timeoutMs: 1000 });
        assert.equal(schedulerStopped, true);
    }

    // Telegram /metricas command
    const dbPath = tempDbPath('bot_metricas');
    const initConn = await db.openDb(dbPath);
    await initConn.close();
    const sent = [];
    try {
        const handler = createBotHandler({
            env: { LA_BOT_TOKEN: 'bot-tok', LA_CHAT_ID: '77', LA_DB_PATH: dbPath },
            db: {
                ...db,
                openDb: opts => db.openDb(dbPath, opts)
            },
            logger: { info() {}, warn() {}, error() {} },
            telegram: {
                async sendMessage(chatId, text, options) { sent.push({ chatId, text, options }); }
            }
        });
        await handler({ message: { chat: { id: 77 }, text: '/metricas 14' } });
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /Métricas reales del modelo \(últimos 14 días\)/);
    } finally {
        try { fs.unlinkSync(dbPath); } catch (_) {}
    }
});
