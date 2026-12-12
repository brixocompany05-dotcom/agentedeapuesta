'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-f0-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function matchRow(id) {
    return {
        match_id: id,
        league_id: 'esp.1',
        league_name: 'LaLiga',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        home_team: 'A',
        away_team: 'B',
        status: 'live',
        ht_home: null,
        ht_away: null,
        ft90_home: null,
        ft90_away: null,
        ft_home: null,
        ft_away: null,
        first_goal_minute: null,
        last_snapshot_at: '2026-01-01T00:10:00.000Z',
        closed_at: null,
        coverage_json: null,
        created_at: '2026-01-01T00:00:00.000Z'
    };
}

function contextJson(marketKey, line) {
    const delta = marketKey === 'OVER_CURRENT_PLUS_0_5' ? 0.5
        : marketKey === 'OVER_CURRENT_PLUS_1_5' ? 1.5 : null;
    return JSON.stringify(delta === null ? {} : {
        initial_goals: Number(line) - delta,
        goal_delta: delta,
        absolute_line: Number(line)
    });
}

function alertRow({ id, matchId = id, snapshotId, marketKey, selection, line, marketOdds = null }) {
    return {
        alert_id: `alert-${id}`,
        prediction_id: `pred-${id}`,
        snapshot_id: snapshotId,
        match_id: matchId,
        league_id: 'esp.1',
        market_key: marketKey,
        selection,
        line,
        minute: 30,
        period: '1H',
        score_home: 0,
        score_away: 0,
        p_model: 0.65,
        market_odds: marketOdds,
        verdict: 'ALERTA',
        confidence: 'MEDIA',
        context_json: contextJson(marketKey, line),
        reason_codes: 'test',
        model_version: 'test',
        data_quality: 'complete',
        created_at: '2026-01-01T00:10:00.000Z',
        valid_until: '2026-01-01T00:12:00.000Z',
        status: 'open',
        sent_at: '2026-01-01T00:10:00.000Z',
        send_attempts: 1,
        send_error: null,
        settled_at: null,
        settlement_basis: null,
        profit_1u: null
    };
}

function predictionRow({ id, matchId, snapshotId, marketKey, selection, line, marketOdds = null }) {
    return {
        prediction_id: `pred-${id}`,
        snapshot_id: snapshotId,
        match_id: matchId,
        market_key: marketKey,
        selection,
        line,
        minute: 30,
        score_home: 0,
        score_away: 0,
        p_model: 0.7,
        market_odds: marketOdds,
        verdict: 'ALERTA',
        model_version: 'multimarket-v1',
        context_json: contextJson(marketKey, line),
        created_at: '2026-01-01T00:10:00.000Z'
    };
}

async function insertAlert(conn, row) {
    await db.insertAlertIfAbsent(conn, row);
}

function snapshotRow(id, snapshotId, minute) {
    return {
        snapshot_id: snapshotId,
        match_id: id,
        league_id: 'esp.1',
        league_name: 'LaLiga',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        captured_at_utc: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
        source_ts_utc: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
        period: '1H',
        minute,
        is_final: 0,
        status: 'live',
        score_home: 0,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        data_quality: 'partial',
        created_at: '2026-01-01T00:10:00.000Z'
    };
}

test('idempotencia: mismo snapshot no duplica filas', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const id = 'm1';
        const sid = db.snapshotId(id, '1H', 10);
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow(id));
            await db.upsertSnapshot(conn, snapshotRow(id, sid, 10));
        });
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow(id));
            await db.upsertSnapshot(conn, snapshotRow(id, sid, 10));
        });
        const counts = await db.summary(conn);
        assert.equal(counts.matches, 1);
        assert.equal(counts.snapshots, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidación SQL M1/M3/M2 y void sin profit', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow('m3'));
            const sid = db.snapshotId('m3', '1H', 30);
            await db.upsertSnapshot(conn, snapshotRow('m3', sid, 30));
            await insertAlert(conn, alertRow({
                id: 'm3', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 0.5
            }));
            await insertAlert(conn, alertRow({
                id: 'm3b', matchId: 'm3', snapshotId: sid, marketKey: 'TEAM_OVER_CURRENT_PLUS_0_5',
                selection: 'home', line: 1.5
            }));
            await insertAlert(conn, alertRow({
                id: 'm3c', matchId: 'm3', snapshotId: sid, marketKey: 'HT_UNDER_0_5',
                selection: 'under', line: 0.5
            }));
            await insertAlert(conn, alertRow({
                id: 'm3d', matchId: 'm3', snapshotId: sid, marketKey: 'TEAM_OVER_CURRENT_PLUS_0_5',
                selection: 'away', line: 1.5
            }));
        });
        await db.withTransaction(conn, async () => {
            await db.settleFTAlerts(conn, 'm3', 2, 0);
            await db.settleHTAlerts(conn, 'm3', 0, 0);
            await db.voidOpenAlerts(conn, 'm3', 'test_void');
        });
        const rows = (await db.query(conn, 'SELECT alert_id, market_key, selection, status, profit_1u, settlement_basis FROM alerts ORDER BY alert_id')).rows;
        const byId = Object.fromEntries(rows.map(r => [r.alert_id, r]));
        assert.equal(byId['alert-m3'].status, 'won');
        assert.equal(byId['alert-m3'].profit_1u, null);
        assert.equal(byId['alert-m3b'].status, 'won');
        assert.equal(byId['alert-m3b'].profit_1u, null);
        assert.equal(byId['alert-m3c'].status, 'won');
        assert.equal(byId['alert-m3c'].profit_1u, null);
        assert.equal(byId['alert-m3d'].status, 'lost');
        assert.equal(byId['alert-m3d'].profit_1u, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('upsertMatch preserva created_at y la primera apertura open_*', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const first = {
            ...matchRow('mopen'),
            status: 'live',
            open_home: 2.10,
            open_draw: 3.40,
            open_away: 3.20,
            open_over: 1.70,
            open_under: 2.10,
            open_line: 2.5,
            open_bookmaker: 'DraftKings',
            open_captured_at: '2026-01-01T00:00:00.000Z'
        };
        await db.upsertMatch(conn, first);
        // Tick posterior sin cuotas de apertura: no debe borrar ni pisar nada.
        await db.upsertMatch(conn, {
            ...first,
            status: 'ft',
            ht_home: 1,
            ht_away: 0,
            created_at: '2026-01-01T02:00:00.000Z',
            open_home: null,
            open_draw: null,
            open_away: null,
            open_over: null,
            open_under: null,
            open_line: null,
            open_bookmaker: null,
            open_captured_at: null
        });
        const row = (await db.query(conn, 'SELECT * FROM matches WHERE match_id = ?', ['mopen'])).rows[0];
        assert.equal(row.created_at, '2026-01-01T00:00:00.000Z');
        assert.equal(row.open_home, 2.10);
        assert.equal(row.open_draw, 3.40);
        assert.equal(row.open_away, 3.20);
        assert.equal(row.open_over, 1.70);
        assert.equal(row.open_under, 2.10);
        assert.equal(row.open_line, 2.5);
        assert.equal(row.open_bookmaker, 'DraftKings');
        assert.equal(row.open_captured_at, '2026-01-01T00:00:00.000Z');
        assert.equal(row.status, 'ft');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidación SQL calcula profit_1u solo con market_odds > 1', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow('mprofit'));
            const sid = db.snapshotId('mprofit', '1H', 30);
            await db.upsertSnapshot(conn, snapshotRow('mprofit', sid, 30));
            await insertAlert(conn, alertRow({
                id: 'pw', matchId: 'mprofit', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 0.5, marketOdds: 1.5
            }));
            await insertAlert(conn, alertRow({
                id: 'pl', matchId: 'mprofit', snapshotId: sid, marketKey: 'TEAM_OVER_CURRENT_PLUS_0_5',
                selection: 'away', line: 1.5, marketOdds: 1.9
            }));
            await insertAlert(conn, alertRow({
                id: 'pn', matchId: 'mprofit', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 0.5, marketOdds: null
            }));
            await insertAlert(conn, alertRow({
                id: 'ph', matchId: 'mprofit', snapshotId: sid, marketKey: 'HT_UNDER_0_5',
                selection: 'under', line: 0.5, marketOdds: 1.8
            }));
        });

        await db.withTransaction(conn, async () => {
            await db.settleFTAlerts(conn, 'mprofit', 2, 0);
            await db.settleHTAlerts(conn, 'mprofit', 0, 0);
        });
        const rows = (await db.query(conn, 'SELECT alert_id, status, profit_1u FROM alerts ORDER BY alert_id')).rows;
        const byId = Object.fromEntries(rows.map(r => [r.alert_id, r]));
        assert.equal(byId['alert-pw'].status, 'won');
        assert.equal(byId['alert-pw'].profit_1u, 0.5);
        assert.equal(byId['alert-pl'].status, 'lost');
        assert.equal(byId['alert-pl'].profit_1u, -1);
        assert.equal(byId['alert-pn'].status, 'won');
        assert.equal(byId['alert-pn'].profit_1u, null);
        assert.equal(byId['alert-ph'].status, 'won');
        assert.equal(byId['alert-ph'].profit_1u, 0.8);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('SQL rechaza liquidar goles live con línea inconsistente', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'm-invalid-live-line';
        const sid = db.snapshotId(matchId, '1H', 30);
        await db.upsertMatch(conn, matchRow(matchId));
        await db.upsertSnapshot(conn, snapshotRow(matchId, sid, 30));
        await insertAlert(conn, alertRow({
            id: 'invalid-live-line', matchId, snapshotId: sid,
            marketKey: 'OVER_CURRENT_PLUS_0_5', selection: 'over', line: 0.5
        }));
        await db.query(conn, 'UPDATE alerts SET context_json = ? WHERE alert_id = ?', [
            JSON.stringify({ initial_goals: 1, goal_delta: 0.5, absolute_line: 1.5 }),
            'alert-invalid-live-line'
        ]);
        await assert.rejects(db.settleFTAlerts(conn, matchId, 2, 0), /inconsistent with initial_goals \+ goal_delta/);
        const row = (await db.query(conn,
            'SELECT status FROM alerts WHERE alert_id = ?', ['alert-invalid-live-line'])).rows[0];
        assert.equal(row.status, 'open');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('SQL liquida los cinco mercados en alerts y model_predictions', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'm-multimarket';
        const sid = db.snapshotId(matchId, 'FT', 90);
        const picks = [
            ['1X2', 'HOME', 0, 'home'],
            ['DOUBLE_CHANCE', '1X', 0, 'dc'],
            ['DNB', 'HOME', 0, 'dnb'],
            ['BTTS', 'YES', 0, 'btts'],
            ['OVER_UNDER', 'OVER', 2.5, 'over']
        ];
        await db.upsertMatch(conn, matchRow(matchId));
        await db.upsertSnapshot(conn, snapshotRow(matchId, sid, 90));
        for (const [marketKey, selection, line, id] of picks) {
            await insertAlert(conn, alertRow({
                id, matchId, snapshotId: sid, marketKey, selection, line, marketOdds: 1.8
            }));
            await db.upsertPrediction(conn, predictionRow({
                id, matchId, snapshotId: sid, marketKey, selection, line, marketOdds: 1.8
            }));
        }
        await db.settleFTAlerts(conn, matchId, 2, 1);
        await db.settleFTModelPredictions(conn, matchId, 2, 1);
        const alerts = (await db.query(conn,
            'SELECT market_key, selection, status, profit_1u FROM alerts WHERE match_id = ?', [matchId])).rows;
        const predictions = (await db.query(conn,
            'SELECT market_key, selection, status, profit_1u FROM model_predictions WHERE match_id = ?', [matchId])).rows;
        for (const rows of [alerts, predictions]) {
            assert.equal(rows.length, 5);
            assert.ok(rows.every(row => row.status === 'won' && row.profit_1u === 0.8));
        }
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidacion FT: filas PLUS legacy sin goalLine en contexto liquidan por marcador de la fila', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'm-legacy-plus';
        const sid = db.snapshotId(matchId, '1H', 30);
        await db.upsertMatch(conn, matchRow(matchId));
        await db.upsertSnapshot(conn, snapshotRow(matchId, sid, 30));
        await insertAlert(conn, alertRow({
            id: 'legacy-alert', matchId, snapshotId: sid,
            marketKey: 'OVER_CURRENT_PLUS_0_5', selection: 'over', line: 1.5, marketOdds: 2.0
        }));
        await db.upsertPrediction(conn, predictionRow({
            id: 'legacy-pred', matchId, snapshotId: sid,
            marketKey: 'OVER_CURRENT_PLUS_0_5', selection: 'over', line: 1.5, marketOdds: 2.0
        }));
        // Simula filas legacy/DESCARTAR: contexto compacto sin goalLine.
        await db.query(conn, 'UPDATE alerts SET score_home = 1, score_away = 0, context_json = ? WHERE alert_id = ?', ['{}', 'alert-legacy-alert']);
        await db.query(conn, 'UPDATE model_predictions SET score_home = 1, score_away = 0, context_json = ? WHERE prediction_id = ?', ['{}', 'pred-legacy-pred']);
        await db.settleFTAlerts(conn, matchId, 2, 1);
        await db.settleFTModelPredictions(conn, matchId, 2, 1);
        const alert = (await db.query(conn, 'SELECT status, profit_1u FROM alerts WHERE alert_id = ?', ['alert-legacy-alert'])).rows[0];
        const pred = (await db.query(conn, 'SELECT status, profit_1u FROM model_predictions WHERE prediction_id = ?', ['pred-legacy-pred'])).rows[0];
        assert.equal(alert.status, 'won');
        assert.equal(alert.profit_1u, 1);
        assert.equal(pred.status, 'won');
        assert.equal(pred.profit_1u, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('SQL DNB en empate liquida void con profit_1u cero incluso sin cuota', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'm-dnb-void';
        const sid = db.snapshotId(matchId, 'FT', 90);
        await db.upsertMatch(conn, matchRow(matchId));
        await db.upsertSnapshot(conn, snapshotRow(matchId, sid, 90));
        await insertAlert(conn, alertRow({
            id: 'dnb-void', matchId, snapshotId: sid, marketKey: 'DNB', selection: 'HOME', line: 0
        }));
        await db.upsertPrediction(conn, predictionRow({
            id: 'dnb-void', matchId, snapshotId: sid, marketKey: 'DNB', selection: 'HOME', line: 0
        }));
        await db.settleFTAlerts(conn, matchId, 1, 1);
        await db.settleFTModelPredictions(conn, matchId, 1, 1);
        const rows = (await db.query(conn,
            'SELECT status, profit_1u FROM alerts WHERE match_id = ?', [matchId])).rows;
        const predictions = (await db.query(conn,
            'SELECT status, profit_1u FROM model_predictions WHERE match_id = ?', [matchId])).rows;
        for (const row of [...rows, ...predictions]) {
            assert.equal(row.status, 'void');
            assert.equal(row.profit_1u, 0);
        }
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('lookups M1/M2 mantienen bookmaker limpio en predicciones y alertas', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'm-clean-bookmaker';
        const sid = db.snapshotId(matchId, '1H', 27);
        const snapshot = {
            ...snapshotRow(matchId, sid, 27),
            period: '1H',
            score_home: 1,
            score_away: 1,
            data_quality: 'complete'
        };
        const markets = collector.buildMarketRows(snapshot, {
            cuotas: {
                markets: [
                    {
                        // p=0.80 con cuota 1.46 → edge 16.8% (cuota >= 1.45 y
                        // dentro del escudo anti-cuota corrupta de 25%).
                        market_key: 'OVER_CURRENT_PLUS_0_5', selection: 'over',
                        line: 2.5, price: 1.46, bookmaker: 'bet365', phase: 'inplay'
                    },
                    {
                        market_key: 'HT_UNDER_0_5', selection: 'under',
                        line: 0.5, price: 1.46, bookmaker: 'bet365', phase: 'inplay'
                    }
                ]
            }
        });
        for (const row of markets) {
            row.bookmaker = `bet365|inplay|${row.line}`;
            delete row.source_bookmaker;
        }
        const evaluations = [
            {
                market_key: 'OVER_CURRENT_PLUS_0_5', selection: 'over', line: 2.5,
                p_model: 0.8, passes_context: true, verdict: 'ALERTA', confidence: 'ALTA',
                conviction: 'ALTA', mode: 'live', reasons: [], reason_codes: [],
                model_version: 'multimarket-v1', context: {}
            },
            {
                market_key: 'HT_UNDER_0_5', selection: 'under', line: 0.5,
                // p_model 0.80 → edge 1.46×0.80−1 = 16.8% (cuota >= 1.45, edge <= 25%).
                p_model: 0.80, passes_context: true, verdict: 'ALERTA', confidence: 'ALTA',
                conviction: 'ALTA', mode: 'live', reasons: [], reason_codes: [],
                model_version: 'multimarket-v1', context: {}
            }
        ];
        const result = await collector.persist(conn, matchRow(matchId), snapshot, { markets, evaluations });
        assert.equal(result.alerts.length, 2);
        const predictions = (await db.query(conn,
            'SELECT market_key, market_odds, bookmaker FROM model_predictions WHERE match_id = ? ORDER BY market_key',
            [matchId])).rows;
        const alerts = (await db.query(conn,
            'SELECT market_key, market_odds, bookmaker FROM alerts WHERE match_id = ? ORDER BY market_key',
            [matchId])).rows;
        for (const rows of [predictions, alerts]) {
            assert.equal(rows.length, 2);
            assert.ok(rows.every(row => row.bookmaker === 'bet365'));
            assert.deepEqual(Object.fromEntries(rows.map(row => [row.market_key, row.market_odds])), {
                HT_UNDER_0_5: 1.46,
                OVER_CURRENT_PLUS_0_5: 1.46
            });
        }
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidación FT con ft90 null deja void', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow('m4'));
            const sid = db.snapshotId('m4', '1H', 30);
            await db.upsertSnapshot(conn, snapshotRow('m4', sid, 30));
            await insertAlert(conn, alertRow({
                id: 'm4', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 1.5
            }));
        });
        await db.withTransaction(conn, async () => db.settleFTAlerts(conn, 'm4', null, null));
        const row = (await db.query(conn, 'SELECT status, profit_1u FROM alerts WHERE alert_id = ?', ['alert-m4'])).rows[0];
        assert.equal(row.status, 'void');
        assert.equal(row.profit_1u, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('lock persistente impide dos dueños y se libera por owner', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-1', 60000), true);
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), false);
        await db.releaseLock(conn, 'tick', 'owner-2');
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), false);
        await db.releaseLock(conn, 'tick', 'owner-1');
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), true);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migración aditiva de columnas es idempotente en SQLite', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await conn.query('ALTER TABLE model_predictions DROP COLUMN reason_codes');
        await conn.query('ALTER TABLE collector_runs DROP COLUMN alerts_total');
        await conn.query('ALTER TABLE collector_runs DROP COLUMN alerts_open');
        await db.initSchema(conn);
        await db.initSchema(conn);
        const predCols = (await db.query(conn, 'PRAGMA table_info(model_predictions)')).rows.map(r => r.name);
        const runCols = (await db.query(conn, 'PRAGMA table_info(collector_runs)')).rows.map(r => r.name);
        assert.ok(predCols.includes('reason_codes'));
        assert.ok(runCols.includes('alerts_total'));
        assert.ok(runCols.includes('alerts_open'));
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migración aditiva multimercado conserva filas existentes', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matchId = 'migration-match';
        const sid = db.snapshotId(matchId, '1H', 15);
        await db.upsertMatch(conn, matchRow(matchId));
        await db.upsertSnapshot(conn, snapshotRow(matchId, sid, 15));
        await db.upsertPrediction(conn, predictionRow({
            id: 'migration-existing', matchId, snapshotId: sid,
            marketKey: 'OVER_UNDER', selection: 'OVER', line: 2.5
        }));
        await conn.query('ALTER TABLE model_predictions DROP COLUMN conviction');
        await conn.query('ALTER TABLE model_predictions DROP COLUMN mode');
        await conn.query('ALTER TABLE model_predictions DROP COLUMN reasons_json');
        await conn.query('ALTER TABLE model_predictions DROP COLUMN status');
        await conn.query('ALTER TABLE alerts DROP COLUMN conviction');
        await conn.query('ALTER TABLE alerts DROP COLUMN mode');
        await conn.query('ALTER TABLE alerts DROP COLUMN reasons_json');
        await conn.query('ALTER TABLE snapshot_markets DROP COLUMN derived');
        await conn.query('DROP INDEX IF EXISTS idx_snapshot_markets_match_phase');
        await conn.query('ALTER TABLE snapshot_markets DROP COLUMN market_phase');
        await conn.query('ALTER TABLE snapshot_markets DROP COLUMN source_bookmaker');
        await db.initSchema(conn);
        const prediction = (await db.query(conn,
            'SELECT prediction_id, market_key, status FROM model_predictions WHERE prediction_id = ?',
            ['pred-migration-existing'])).rows[0];
        const marketColumns = (await db.query(conn, 'PRAGMA table_info(snapshot_markets)')).rows.map(row => row.name);
        assert.equal(prediction.prediction_id, 'pred-migration-existing');
        assert.equal(prediction.market_key, 'OVER_UNDER');
        assert.equal(prediction.status, 'open');
        assert.ok(marketColumns.includes('source_bookmaker'));
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('transacción hace rollback si falla una parte', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await assert.rejects(async () => {
            await db.withTransaction(conn, async () => {
                await db.upsertMatch(conn, matchRow('m2'));
                throw new Error('fallo simulado');
            });
        }, /fallo simulado/);
        assert.equal((await db.summary(conn)).matches, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
