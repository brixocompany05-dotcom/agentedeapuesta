'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');
const collector = require('../collector');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-f1-int-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

test('persist guarda prediction + alert en la misma transacción', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-int',
            source_fixture_id: 'fx-int',
            league_id: 'esp.1',
            league_name: 'LaLiga',
            season: '2026/27',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Getafe',
            away_team: 'Osasuna',
            status: 'live',
            ht_home: null,
            ht_away: null,
            ft90_home: null,
            ft90_away: null,
            ft_home: null,
            ft_away: null,
            first_goal_minute: null,
            last_snapshot_at: '2026-01-01T00:27:00.000Z',
            closed_at: null,
            coverage_json: null,
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-int',
            match_id: 'm-int',
            league_id: 'esp.1',
            league_name: 'LaLiga',
            season: '2026/27',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            captured_at_utc: '2026-01-01T00:27:00.000Z',
            source_ts_utc: '2026-01-01T00:27:00.000Z',
            period: '1H',
            minute: 27,
            is_final: 0,
            status: 'live',
            score_home: 0,
            score_away: 0,
            red_home: 0,
            red_away: 0,
            data_quality: 'complete',
            created_at: '2026-01-01T00:27:00.000Z'
        };
        const markets = [{
            snapshot_id: 'snap-int',
            match_id: 'm-int',
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            price: 1.78,
            bookmaker: 'Bet365',
            suspended: 0,
            implied_prob: 0.561798,
            source_ts_utc: '2026-01-01T00:27:00.000Z'
        }];
        const evaluation = {
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            p_model: 0.64,
            fair_odds: 1.5625,
            min_odds: 1.640625,
            market_odds: 1.78,
            edge_pct: 0.1392,
            passes_context: true,
            passes_price: true,
            verdict: 'ENTRAR',
            confidence: 'MEDIA',
            reason_codes: [],
            model_version: 'baseline-v0',
            context: {
                xgot_home: 0.08,
                xgot_away: 0.05,
                pressure_home: -0.9,
                pressure_away: -0.4,
                delta_window_min: 10,
                data_quality: 'complete'
            }
        };

        const res = await collector.persist(conn, match, snapshot, markets, {
            evaluations: [evaluation]
        });
        assert.equal(res.predictions, 1);
        assert.equal(res.alerts.length, 1);
        assert.equal(res.alerts[0].verdict, 'ENTRAR');

        const counts = await db.summary(conn);
        assert.equal(counts.matches, 1);
        assert.equal(counts.snapshots, 1);
        assert.equal(counts.markets, 1);
        assert.equal(counts.predictions, 1);
        assert.equal(counts.alerts, 1);
        const alert = (await db.query(conn, 'SELECT * FROM alerts')).rows[0];
        assert.equal(alert.verdict, 'ENTRAR');
        assert.equal(alert.sent_at, null);
        assert.ok(JSON.parse(alert.context_json).home_team === 'Getafe');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('minuto 92 con evaluación inválida persiste snapshot y cierre FT90', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-stoppage',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Coritiba',
            away_team: 'Flamengo',
            status: 'live',
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-stoppage',
            match_id: 'm-stoppage',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            captured_at_utc: '2026-01-01T00:92:00.000Z',
            source_ts_utc: '2026-01-01T00:92:00.000Z',
            period: '2H',
            minute: 92,
            status: 'live',
            score_home: 2,
            score_away: 2,
            red_home: 0,
            red_away: 0,
            data_quality: 'complete',
            created_at: '2026-01-01T00:92:00.000Z'
        };
        // Simula exactamente el valor que SQLite rechazaba antes.
        const badEvaluation = {
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 4.5,
            p_model: 0,
            fair_odds: null,
            min_odds: null,
            market_odds: 1.5,
            passes_context: false,
            passes_price: false,
            verdict: 'NO_ALERTA',
            confidence: 'BAJA',
            reason_codes: [],
            model_version: 'baseline-v0',
            context: {}
        };
        const res = await collector.persist(conn, match, snapshot, [], {
            evaluations: [badEvaluation],
            settleFT: { ftHome: 2, ftAway: 2, ft90Home: 2, ft90Away: 2 }
        });
        assert.equal(res.predictions, 0);
        assert.equal(res.prediction_errors.length, 1);
        const counts = await db.summary(conn);
        assert.equal(counts.snapshots, 1);
        assert.equal(counts.predictions, 0);
        const closed = await db.getMatch(conn, 'm-stoppage');
        assert.equal(closed.status, 'ft');
        assert.equal(closed.ft90_home, 2);
        assert.equal(closed.ft90_away, 2);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('si el HT no se capturó, M2 abierta se anula al cerrar FT90', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-ht-missing',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Coritiba',
            away_team: 'Flamengo',
            status: 'live',
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-ht-missing',
            match_id: 'm-ht-missing',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            captured_at_utc: '2026-01-01T01:35:00.000Z',
            source_ts_utc: '2026-01-01T01:35:00.000Z',
            period: 'FT',
            minute: 90,
            status: 'ft',
            score_home: 2,
            score_away: 2,
            red_home: 0,
            red_away: 0,
            data_quality: 'partial',
            created_at: '2026-01-01T01:35:00.000Z'
        };
        const alert = {
            alert_id: 'a-ht-missing',
            prediction_id: 'p-ht-missing',
            snapshot_id: 'snap-ht-missing',
            match_id: 'm-ht-missing',
            league_id: 'bra.1',
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            minute: 27,
            period: '1H',
            score_home: 0,
            score_away: 0,
            p_model: 0.64,
            fair_odds: 1.5625,
            min_odds: 1.640625,
            market_odds: 1.78,
            bookmaker: 'Bet365',
            edge_pct: 0.139,
            verdict: 'ENTRAR',
            confidence: 'MEDIA',
            context_json: '{}',
            reason_codes: '',
            model_version: 'baseline-v0',
            data_quality: 'complete',
            created_at: '2026-01-01T00:27:00.000Z',
            valid_until: '2026-01-01T00:29:00.000Z',
            status: 'open',
            settled_at: null,
            settlement_basis: null,
            profit_1u: null,
            sent_at: null,
            send_attempts: 0,
            send_error: null
        };
        await db.insertAlertIfAbsent(conn, alert);
        await collector.persist(conn, match, snapshot, [], {
            settleFT: { ftHome: 2, ftAway: 2, ft90Home: 2, ft90Away: 2 }
        });
        const settled = await db.getAlert(conn, 'a-ht-missing');
        assert.equal(settled.status, 'void');
        assert.equal(settled.profit_1u, 0);
        assert.equal(settled.settlement_basis, 'ht_missing_at_ft90');
        assert.equal((await db.getMatch(conn, 'm-ht-missing')).status, 'ft');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('un error de serialización de predicción no revierte snapshot ni cierre', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-serialize',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Coritiba',
            away_team: 'Flamengo',
            status: 'live',
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-serialize',
            match_id: 'm-serialize',
            league_id: 'bra.1',
            league_name: 'Brasileirao',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            captured_at_utc: '2026-01-01T00:95:00.000Z',
            source_ts_utc: '2026-01-01T00:95:00.000Z',
            period: '2H',
            minute: 95,
            status: 'live',
            score_home: 2,
            score_away: 2,
            red_home: 0,
            red_away: 0,
            data_quality: 'complete',
            created_at: '2026-01-01T00:95:00.000Z'
        };
        const circular = {};
        circular.self = circular;
        const validButUnserializable = {
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 4.5,
            p_model: 0.5,
            fair_odds: 2.0,
            min_odds: 2.1,
            market_odds: 1.5,
            passes_context: false,
            passes_price: false,
            verdict: 'NO_ALERTA',
            confidence: 'BAJA',
            reason_codes: [],
            model_version: 'baseline-v0',
            context: circular
        };
        const res = await collector.persist(conn, match, snapshot, [], {
            evaluations: [validButUnserializable],
            settleFT: { ftHome: 2, ftAway: 2, ft90Home: 2, ft90Away: 2 }
        });
        assert.equal(res.predictions, 0);
        assert.equal(res.prediction_errors.length, 1);
        assert.equal((await db.summary(conn)).snapshots, 1);
        assert.equal((await db.summary(conn)).predictions, 0);
        const closed = await db.getMatch(conn, 'm-serialize');
        assert.equal(closed.status, 'ft');
        assert.equal(closed.ft90_home, 2);
        assert.equal(closed.ft90_away, 2);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
