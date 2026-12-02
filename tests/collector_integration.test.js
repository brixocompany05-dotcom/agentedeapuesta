'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-f1-int-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

test('baseline-v0 conserva la predicción pero no crea alertas de usuario', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-int',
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
        const evaluation = {
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            p_model: 0.64,
            passes_context: true,
            verdict: 'ALERTA',
            confidence: 'ALTA',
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

        const res = await collector.persist(conn, match, snapshot, {
            evaluations: [evaluation]
        });
        assert.equal(res.predictions, 1);
        assert.equal(res.alerts.length, 0);

        const counts = await db.summary(conn);
        assert.equal(counts.matches, 1);
        assert.equal(counts.snapshots, 1);
        assert.equal(counts.predictions, 1);
        assert.equal(counts.alerts, 0);
        assert.equal((await db.query(conn, 'SELECT * FROM alerts')).rows.length, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('colector conserva complete en copa sin tabla con forma reciente válida', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const info = {
            partidoId: 'cup-live',
            ligaId: 'ger.dfb_pokal',
            ligaNombre: 'DFB Pokal',
            minuto: 32,
            periodo: '1H',
            esEnVivo: true,
            esFinal: false,
            telemetriaDisponible: true,
            scoreAvailable: true,
            local: { id: 'home-id', nombre: 'Home FC', goles: 0, rojas: 0 },
            visitante: { id: 'away-id', nombre: 'Away FC', goles: 0, rojas: 0 },
            statsL: { totalShots: 7, shotsOnTarget: 3, wonCorners: 4, possessionPct: 57 },
            statsV: { totalShots: 5, shotsOnTarget: 2, wonCorners: 2, possessionPct: 43 },
            statsAvailability: {
                totalShots: true, shotsOnTarget: true, corners: true, possession: true
            },
            tabla: { local: null, visita: null },
            cuotas: null
        };
        const forms = {
            home: { matches: 5, goalsFor: 1.8, goalsAgainst: 0.8, splitCasa: { pj: 3, gf: 2, gc: 0.7 } },
            away: { matches: 5, goalsFor: 1.4, goalsAgainst: 1, splitFuera: { pj: 3, gf: 1.3, gc: 1 } }
        };
        const result = await collector.processLiveMatch(conn, {
            id: 'cup-live',
            ligaId: 'ger.dfb_pokal',
            ligaNombre: 'DFB Pokal',
            fecha: new Date('2026-10-01T18:00:00.000Z'),
            local: { nombre: 'Home FC' },
            visitante: { nombre: 'Away FC' }
        }, {
            deps: {
                espn: {
                    async obtenerResumenEnVivoESPN() { return info; },
                    async fetchPrematchContext(query) {
                        assert.equal(query.homeTeamId, 'home-id');
                        assert.equal(query.awayTeamId, 'away-id');
                        return { forms, dataQuality: 'complete' };
                    }
                }
            }
        });

        assert.equal(result.quality, 'complete');
        const row = (await db.query(conn,
            'SELECT data_quality FROM snapshots WHERE match_id = ?', ['cup-live'])).rows[0];
        assert.equal(row.data_quality, 'complete');
        const predictions = (await db.query(conn,
            'SELECT context_json FROM model_predictions WHERE match_id = ?', ['cup-live'])).rows;
        assert.ok(predictions.length > 0);
        assert.ok(predictions.every(item => JSON.parse(item.context_json).data_quality === 'complete'));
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
        const badEvaluation = {
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 4.5,
            p_model: 0,
            passes_context: false,
            verdict: 'NO_ALERTA',
            confidence: 'BAJA',
            reason_codes: [],
            model_version: 'baseline-v0',
            context: {}
        };
        const res = await collector.persist(conn, match, snapshot, {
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
            verdict: 'ALERTA',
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
        await collector.persist(conn, match, snapshot, {
            settleFT: { ftHome: 2, ftAway: 2, ft90Home: 2, ft90Away: 2 }
        });
        const settled = await db.getAlert(conn, 'a-ht-missing');
        assert.equal(settled.status, 'void');
        assert.equal(settled.profit_1u, null);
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
            passes_context: false,
            verdict: 'NO_ALERTA',
            confidence: 'BAJA',
            reason_codes: [],
            model_version: 'baseline-v0',
            context: circular
        };
        const res = await collector.persist(conn, match, snapshot, {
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
