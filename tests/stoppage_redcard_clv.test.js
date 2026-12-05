'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const db = require('../src/db/db');
const {
    estimateLive,
    remainingGoalShare,
    estimateMatchEndMinute,
    redCardMultipliers
} = require('../src/engine/live_model');
const { computeClvPct, settlePendingPrematchPredictions } = require('../src/live/settlement');
const {
    computeMetrics,
    rankedProbabilityScore,
    formatPerformanceMessage
} = require('../src/engine/performance');

function tempDb(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

async function insertMatch(conn, matchId) {
    await db.query(conn,
        `INSERT INTO matches (match_id, league_id, kickoff_utc, home_team, away_team, status, created_at)
         VALUES (?, 'eng.1', '2026-01-01T00:00:00.000Z', 'Home FC', 'Away FC', 'live', '2026-01-01T00:00:00.000Z')`,
        [matchId]);
}

async function insertSnapshot(conn, { snapshotId, matchId, minute, scoreHome = 0, scoreAway = 0, capturedAt }) {
    await db.query(conn,
        `INSERT INTO snapshots
           (snapshot_id, match_id, league_id, kickoff_utc, captured_at_utc, source_ts_utc,
            period, minute, status, score_home, score_away, data_quality, created_at)
         VALUES (?, ?, 'eng.1', '2026-01-01T00:00:00.000Z', ?, ?, '1H', ?, 'live', ?, ?, 'complete', ?)`,
        [snapshotId, matchId, capturedAt, capturedAt, minute, scoreHome, scoreAway, capturedAt]);
}

async function insertMarket(conn, { snapshotId, matchId, marketKey, selection, line, price, phase, ts }) {
    await db.query(conn,
        `INSERT INTO snapshot_markets
           (snapshot_id, match_id, market_key, selection, line, price, bookmaker, market_phase, source_ts_utc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [snapshotId, matchId, marketKey, selection, line, price, `bet365@${phase}:${line}`, phase, ts]);
}

test('estimateMatchEndMinute: 1T fijo 94, 2T limpio ~93, partido cargado ~98.8 y sin colapso en 90+', () => {
    assert.equal(estimateMatchEndMinute({ minute: 30, scoreHome: 5, scoreAway: 5 }), 94.0);
    assert.equal(estimateMatchEndMinute({ minute: 44 }), 94.0);
    assert.equal(estimateMatchEndMinute({ minute: 70, scoreHome: 0, scoreAway: 0 }), 93.0);

    const loaded = estimateMatchEndMinute({
        minute: 70,
        scoreHome: 2,
        scoreAway: 2,
        redCardsHome: 0,
        redCardsAway: 1,
        contextoVivo: { cambiosL: 5, cambiosV: 3, lesionesL: 1, lesionesV: 1, penalErradoL: 0, penalErradoV: 0 }
    });
    assert.ok(loaded >= 98.8 && loaded <= 100, `loaded ${loaded} debe estar en 98.8–100`);

    const late = estimateMatchEndMinute({ minute: 95, scoreHome: 0, scoreAway: 0 });
    assert.ok(late >= 96, `min 95 debe dar >= 96, dio ${late}`);
});

test('remainingGoalShare: retrocompatible exacta y descuento dinámico suma intensidad real', () => {
    assert.equal(remainingGoalShare(0), 1);
    assert.equal(remainingGoalShare(94), 0);
    assert.equal(remainingGoalShare(0, 94), 1);
    assert.equal(remainingGoalShare(94, 94), 0);

    const standard = remainingGoalShare(80, 94);
    const extended = remainingGoalShare(80, 99);
    assert.ok(extended > standard * 1.3 && extended < standard * 1.4,
        `80' con fin 99 (${extended}) debe superar en ~35% al fin 94 (${standard})`);

    const prior = { lambda_home: 1.6, lambda_away: 1.3, rho: -0.10, cov: 0.04, dataQuality: 'complete' };
    const clean = estimateLive({ prior, minute: 70, scoreHome: 0, scoreAway: 0, liveStatsAvailable: true });
    const heavy = estimateLive({
        prior,
        minute: 70,
        scoreHome: 2,
        scoreAway: 2,
        redCardsAway: 1,
        liveStatsAvailable: true,
        contextoVivo: { cambiosL: 5, cambiosV: 3, lesionesL: 1, lesionesV: 1 }
    });
    assert.equal(clean.estimated_end_minute, 93.0);
    assert.equal(heavy.estimated_end_minute, 98.8);
    assert.equal(heavy.adjustments.estimated_end_minute, 98.8);
    assert.ok(
        heavy.lambda_home_remaining + heavy.lambda_away_remaining
        > clean.lambda_home_remaining + clean.lambda_away_remaining,
        `con descuento largo (${heavy.lambda_home_remaining + heavy.lambda_away_remaining})
         debe superar al limpio (${clean.lambda_home_remaining + clean.lambda_away_remaining})`);
});

test('redCardMultipliers: legado sin opts y asimetría por fuerza/marcador con opts', () => {
    // Sin opts: comportamiento histórico exacto.
    assert.deepEqual(redCardMultipliers(0, 0), { home: 1, away: 1 });
    assert.deepEqual(redCardMultipliers(0, 1), { home: 1.28, away: 0.68 });
    assert.deepEqual(redCardMultipliers(1, 0), { home: 0.68, away: 1.28 });
    assert.deepEqual(redCardMultipliers(1, 1), { home: 1.05, away: 1.05 });

    // Favorito (local, λ=2.0) vs underdog (visita, λ=0.8).
    const underdogSentOff = redCardMultipliers(0, 1, { lambdaHome: 2.0, lambdaAway: 0.8 });
    const favoriteSentOff = redCardMultipliers(1, 0, { lambdaHome: 2.0, lambdaAway: 0.8 });
    assert.ok(Math.abs(underdogSentOff.home - 1.36) < 1e-9, `fav ${underdogSentOff.home}`);
    assert.ok(Math.abs(favoriteSentOff.away - 1.20) < 1e-9, `adv underdog ${favoriteSentOff.away}`);
    assert.ok(underdogSentOff.home > favoriteSentOff.away,
        'expulsar al underdog potencia más que expulsar al favorito al underdog');
    assert.ok(underdogSentOff.home > favoriteSentOff.home);

    // Expulsado (local) ganando en min 70 vs perdiendo: con 10 y ganando se
    // encierra atrás (cae más su ataque y se frena al rival).
    const winning = redCardMultipliers(1, 0, {
        lambdaHome: 1.5, lambdaAway: 1.5, scoreHome: 1, scoreAway: 0, minute: 70
    });
    const losing = redCardMultipliers(1, 0, {
        lambdaHome: 1.5, lambdaAway: 1.5, scoreHome: 0, scoreAway: 1, minute: 70
    });
    assert.ok(winning.home < losing.home,
        `expulsado ganando ${winning.home} < perdiendo ${losing.home}`);
    assert.ok(winning.away < losing.away,
        `rival frenado ${winning.away} < rival con huecos ${losing.away}`);
});

test('computeClvPct: casos exactos e inválidos', () => {
    assert.equal(computeClvPct(2.05, 1.88), 9.04);
    assert.equal(computeClvPct(1.80, 2.00), -10);
    assert.equal(computeClvPct(2.0, 2.0), 0);
    assert.equal(computeClvPct(1.0, 1.88), null);
    assert.equal(computeClvPct(2.05, 1.0), null);
    assert.equal(computeClvPct(0.5, 2.0), null);
    assert.equal(computeClvPct(null, 1.88), null);
    assert.equal(computeClvPct(2.05, 'x'), null);
    assert.equal(computeClvPct(undefined, undefined), null);
});

test('CLV: la migración agrega closing_odds/clv_pct a una DB antigua sin perder filas', async () => {
    const { dir, file } = tempDb('la-clv-mig-');
    const raw = new DatabaseSync(file);
    try {
        raw.exec(`
            CREATE TABLE model_predictions (
                prediction_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, match_id TEXT NOT NULL,
                market_key TEXT NOT NULL, selection TEXT NOT NULL, line REAL NOT NULL,
                minute INTEGER NOT NULL, score_home INTEGER NOT NULL, score_away INTEGER NOT NULL,
                p_model REAL NOT NULL, verdict TEXT NOT NULL, model_version TEXT NOT NULL,
                context_json TEXT NOT NULL, created_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open', profit_1u REAL
            );
            CREATE TABLE prematch_predictions (
                id TEXT PRIMARY KEY, match_id TEXT NOT NULL, league_slug TEXT NOT NULL,
                home_team TEXT NOT NULL, away_team TEXT NOT NULL, kickoff_at TEXT NOT NULL,
                market TEXT NOT NULL, selection TEXT NOT NULL, model_version TEXT NOT NULL,
                created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open'
            );
        `);
        raw.prepare(`INSERT INTO model_predictions
            (prediction_id, snapshot_id, match_id, market_key, selection, line, minute,
             score_home, score_away, p_model, verdict, model_version, context_json, created_at)
            VALUES ('old-pred', 'old-snap', 'old-match', '1X2', 'HOME', 0, 30, 0, 0, 0.6, 'ALERTA', 'multimarket-v1', '{}', '2026-01-01T00:00:00.000Z')`).run();
        raw.prepare(`INSERT INTO prematch_predictions
            (id, match_id, league_slug, home_team, away_team, kickoff_at, market, selection, model_version, created_at)
            VALUES ('old-pre', 'old-match', 'eng.1', 'Home FC', 'Away FC', '2026-01-01T09:00:00.000Z', '1X2', 'HOME', 'multimarket-v1', '2026-01-01T00:00:00.000Z')`).run();
    } finally {
        raw.close();
    }

    const conn = await db.openDb(file);
    try {
        for (const table of ['model_predictions', 'prematch_predictions']) {
            const cols = (await db.query(conn, `PRAGMA table_info(${table})`)).rows.map(r => r.name);
            assert.ok(cols.includes('closing_odds'), `${table} debe tener closing_odds`);
            assert.ok(cols.includes('clv_pct'), `${table} debe tener clv_pct`);
        }
        const pred = (await db.query(conn,
            'SELECT prediction_id, status FROM model_predictions WHERE prediction_id = ?', ['old-pred'])).rows[0];
        assert.equal(pred.status, 'open');
        const pre = (await db.query(conn,
            'SELECT id, status FROM prematch_predictions WHERE id = ?', ['old-pre'])).rows[0];
        assert.equal(pre.status, 'open');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('CLV prepartido: settlePendingPrematchPredictions captura el closing de snapshot_markets', async () => {
    const { dir, file } = tempDb('la-clv-pre-');
    const conn = await db.openDb(file);
    try {
        const matchId = 'clv-pre-1';
        await insertMatch(conn, matchId);
        await insertSnapshot(conn, {
            snapshotId: 'clv-pre-snap', matchId, minute: 0, capturedAt: '2026-01-01T10:59:00.000Z'
        });
        await insertMarket(conn, {
            snapshotId: 'clv-pre-snap', matchId, marketKey: '1X2', selection: 'home',
            line: 0, price: 1.88, phase: 'closing', ts: '2026-01-01T10:59:00.000Z'
        });
        await db.query(conn,
            `INSERT INTO prematch_predictions
               (id, match_id, league_slug, home_team, away_team, kickoff_at, market, selection,
                line, line_key, probability, odds, model_version, status, created_at)
             VALUES ('clv-pre-pred', ?, 'eng.1', 'Home FC', 'Away FC', '2026-01-01T09:00:00.000Z',
                     '1X2', 'HOME', NULL, -1, 0.55, 2.05, 'multimarket-v1', 'open', '2026-01-01T00:00:00.000Z')`,
            [matchId]);

        const summary = await settlePendingPrematchPredictions(conn, {
            espn: {
                async obtenerResumenEnVivoESPN() {
                    return {
                        estado: 'FT', esFinal: true,
                        local: { goles: 2 }, visitante: { goles: 1 },
                        cuotas: { markets: [] }
                    };
                }
            },
            now: () => Date.parse('2026-01-01T12:00:00.000Z'),
            minAgeMs: 0,
            logger: { info() {} }
        });
        assert.equal(summary.settled, 1);
        const row = (await db.query(conn,
            'SELECT status, closing_odds, clv_pct FROM prematch_predictions WHERE id = ?',
            ['clv-pre-pred'])).rows[0];
        assert.equal(row.status, 'won');
        assert.equal(Number(row.closing_odds), 1.88);
        assert.equal(Number(row.clv_pct), 9.04);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('CLV live: settleFTModelPredictions usa el snapshot posterior con el mismo marcador e ignora el posterior al gol', async () => {
    const { dir, file } = tempDb('la-clv-live-');
    const conn = await db.openDb(file);
    try {
        const matchId = 'clv-live-1';
        await insertMatch(conn, matchId);
        await insertSnapshot(conn, {
            snapshotId: 'clv-snap-1', matchId, minute: 30, scoreHome: 0, scoreAway: 0,
            capturedAt: '2026-01-01T00:30:00.000Z'
        });
        await insertSnapshot(conn, {
            snapshotId: 'clv-snap-2', matchId, minute: 33, scoreHome: 0, scoreAway: 0,
            capturedAt: '2026-01-01T00:33:00.000Z'
        });
        await insertSnapshot(conn, {
            snapshotId: 'clv-snap-3', matchId, minute: 36, scoreHome: 0, scoreAway: 1,
            capturedAt: '2026-01-01T00:36:00.000Z'
        });
        // Mismo marcador (0-0) a los 33': cierre válido 1.88.
        await insertMarket(conn, {
            snapshotId: 'clv-snap-2', matchId, marketKey: 'OVER_CURRENT_PLUS_0_5', selection: 'over',
            line: 0.5, price: 1.88, phase: 'inplay', ts: '2026-01-01T00:33:00.000Z'
        });
        // Ya con gol (0-1) a los 36': debe ignorarse para ambas predicciones.
        await insertMarket(conn, {
            snapshotId: 'clv-snap-3', matchId, marketKey: 'OVER_CURRENT_PLUS_0_5', selection: 'over',
            line: 0.5, price: 1.50, phase: 'inplay', ts: '2026-01-01T00:36:00.000Z'
        });
        await insertMarket(conn, {
            snapshotId: 'clv-snap-3', matchId, marketKey: 'DNB', selection: 'home',
            line: 0, price: 1.60, phase: 'inplay', ts: '2026-01-01T00:36:00.000Z'
        });

        const insertPrediction = (predictionId, marketKey, selection, line, odds, context) =>
            db.query(conn,
                `INSERT INTO model_predictions
                   (prediction_id, snapshot_id, match_id, market_key, selection, line, minute,
                    score_home, score_away, p_model, market_odds, verdict, model_version,
                    context_json, status, created_at)
                 VALUES (?, 'clv-snap-1', ?, ?, ?, ?, 30, 0, 0, 0.7, ?, 'ALERTA', 'multimarket-v1', ?, 'open', '2026-01-01T00:30:00.000Z')`,
                [predictionId, matchId, marketKey, selection, line, odds, JSON.stringify(context)]);
        await insertPrediction('clv-pred-1', 'OVER_CURRENT_PLUS_0_5', 'over', 0.5, 2.05,
            { initial_goals: 0, goal_delta: 0.5, absolute_line: 0.5 });
        await insertPrediction('clv-pred-2', 'DNB', 'home', 0, 2.10, {});

        await db.settleFTModelPredictions(conn, matchId, 2, 1);

        const p1 = (await db.query(conn,
            'SELECT status, closing_odds, clv_pct FROM model_predictions WHERE prediction_id = ?',
            ['clv-pred-1'])).rows[0];
        assert.equal(p1.status, 'won');
        assert.equal(Number(p1.closing_odds), 1.88);
        assert.equal(Number(p1.clv_pct), 9.04);

        const p2 = (await db.query(conn,
            'SELECT closing_odds, clv_pct FROM model_predictions WHERE prediction_id = ?',
            ['clv-pred-2'])).rows[0];
        assert.equal(p2.closing_odds, null);
        assert.equal(p2.clv_pct, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('rankedProbabilityScore: perfecto 0, empate mejor que visitante, inválidas null', () => {
    assert.equal(rankedProbabilityScore([1, 0, 0], 0), 0);
    const drawRps = rankedProbabilityScore([0.7, 0.2, 0.1], 1);
    const awayRps = rankedProbabilityScore([0.7, 0.2, 0.1], 2);
    assert.equal(drawRps, 0.25);
    assert.equal(awayRps, 0.65);
    assert.ok(drawRps < awayRps);
    // Binario: (0.8−1)² = 0.04.
    assert.equal(rankedProbabilityScore([0.8, 0.2], 0), 0.04);

    assert.equal(rankedProbabilityScore([0.5], 0), null);
    assert.equal(rankedProbabilityScore([0.5, 0.5], 2), null);
    assert.equal(rankedProbabilityScore([0.5, 0.5], -1), null);
    assert.equal(rankedProbabilityScore([0.5, 0.5], 0.5), null);
    assert.equal(rankedProbabilityScore(['x', 0.5], 0), null);
    assert.equal(rankedProbabilityScore([-0.1, 0.6, 0.5], 0), null);
    assert.equal(rankedProbabilityScore([0.5, 0.5, 0.5], 0), null);
    assert.equal(rankedProbabilityScore([0, 0], 0), null);
    assert.equal(rankedProbabilityScore(null, 0), null);
});

test('computeMetrics + formato: CLV agregado y línea solo si clv_count > 0', () => {
    const rows = [
        { market: '1X2', status: 'won', probability: 0.6, odds: 2.05, profit_1u: 1.05, closing_odds: 1.88, clv_pct: 9.04 },
        { market: '1X2', status: 'lost', probability: 0.6, odds: 1.9, profit_1u: -1, closing_odds: 2.0, clv_pct: -5 },
        { market: '1X2', status: 'won', probability: 0.7, odds: 1.8, profit_1u: 0.8, clv_pct: 3 },
        { market: '1X2', status: 'won', probability: 0.7, odds: 1.8, profit_1u: 0.8 }
    ];
    const metrics = computeMetrics(rows);
    assert.equal(metrics.clv_count, 3);
    // (9.04 − 5 + 3) / 3 = 2.3466… → 2.35; beat 2/3 → 0.6667.
    assert.equal(metrics.avg_clv_pct, 2.35);
    assert.equal(metrics.beat_closing_rate, 0.6667);

    const report = {
        days: 30,
        generated_at: new Date().toISOString(),
        overall: metrics,
        prematch: metrics,
        live: computeMetrics([]),
        open_counts: { prematch: 0, live: 0 }
    };
    const formatted = formatPerformanceMessage(report);
    assert.match(formatted, /CLV medio \(3\): <b>\+2\.35%<\/b> \(batió cierre 66\.7%\)/);

    const sinClv = computeMetrics(rows.map(({ closing_odds: _closing_odds, clv_pct: _clv_pct, ...rest }) => rest));
    assert.equal(sinClv.clv_count, 0);
    assert.equal(sinClv.avg_clv_pct, null);
    assert.equal(sinClv.beat_closing_rate, null);
    const formattedSin = formatPerformanceMessage({ ...report, overall: sinClv, prematch: sinClv });
    assert.doesNotMatch(formattedSin, /CLV medio/);
});
