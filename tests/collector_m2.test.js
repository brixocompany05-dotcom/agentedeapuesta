'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');

function info(minute, stats = {}) {
    return {
        partidoId: 'm-m2',
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        estado: `${minute}'`,
        esEnVivo: true,
        esFinal: false,
        minuto: minute,
        local: { nombre: 'Independiente Medellín', goles: 0, rojas: 0 },
        visitante: { nombre: 'Once Caldas', goles: 0, rojas: 0 },
        statsL: {
            totalShots: stats.shotsH ?? 1,
            shotsOnTarget: stats.sotH ?? 0,
            wonCorners: 1,
            possessionPct: 50,
            dangerousAttacks: 10
        },
        statsV: {
            totalShots: stats.shotsA ?? 1,
            shotsOnTarget: stats.sotA ?? 0,
            wonCorners: 1,
            possessionPct: 50,
            dangerousAttacks: 9
        }
    };
}

function fotmob(stats = {}) {
    return {
        liveStats: {
            xgL: 0.2,
            xgV: 0.1,
            xgotL: stats.xgotL ?? 0.05,
            xgotV: stats.xgotV ?? 0.05,
            shotsInBoxL: stats.boxL ?? 0,
            shotsInBoxV: stats.boxV ?? 0,
            touchesBoxL: stats.touchL ?? 3,
            touchesBoxV: stats.touchV ?? 2,
            bigChancesL: 0,
            bigChancesV: 0,
            bigChancesMissedL: 0,
            bigChancesMissedV: 0
        }
    };
}

function event() {
    return {
        id: 'm-m2',
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        fecha: new Date('2026-01-01T00:00:00.000Z'),
        local: { nombre: 'Independiente Medellín', goles: 0 },
        visitante: { nombre: 'Once Caldas', goles: 0 }
    };
}

function deps(minute, stats, fmStats) {
    return {
        espn: { obtenerResumenEnVivoESPN: async () => info(minute, stats) },
        fotmob: { obtenerDatosPartidoFotMob: async () => fotmob(fmStats) }
    };
}

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-m2-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

test('baseline temprano permite delta exacto y no persiste odds', async () => {
    process.env.LA_DRY_RUN = '1';
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const warm = await collector.processLiveMatch(conn, event(), {
            warmOnly: true,
            deps: deps(12, {}, {})
        });
        assert.equal(warm.warm, true);
        assert.equal(warm.predictions, 0);
        assert.equal(warm.alerts, 0);

        const warmCaptured = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        await db.query(conn,
            'UPDATE snapshots SET captured_at_utc = ?, source_ts_utc = ? WHERE match_id = ? AND minute = 12',
            [warmCaptured, warmCaptured, 'm-m2']);

        const hot = await collector.processLiveMatch(conn, event(), {
            deps: deps(22, { shotsH: 2, sotH: 1, shotsA: 2 }, {
                xgotL: 0.15, xgotV: 0.08, boxL: 1, boxV: 1, touchL: 8, touchV: 6
            })
        });
        assert.equal(hot.skipped, false);
        assert.equal(hot.delta_quality, 'exact');
        assert.equal(hot.alerts, 0);

        const snap = (await db.query(conn,
            'SELECT delta_window_min, delta_quality, delta_baseline_snapshot_id FROM snapshots WHERE match_id = ? AND minute = 22',
            ['m-m2'])).rows[0];
        assert.ok(snap.delta_window_min >= 10 && snap.delta_window_min < 11);
        assert.equal(snap.delta_quality, 'exact');
        assert.ok(snap.delta_baseline_snapshot_id);

        const stored = await db.getMatch(conn, 'm-m2');
        assert.equal(stored.five_dollar_fixture_id, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('persist guarda reason_codes m2_stats_missing en model_predictions', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-m2-stats',
            league_id: 'col.1',
            league_name: 'Primera A',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Independiente Medellín',
            away_team: 'Once Caldas',
            status: 'live',
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-m2-stats',
            match_id: 'm-m2-stats',
            league_id: 'col.1',
            league_name: 'Primera A',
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
            data_quality: 'partial',
            created_at: '2026-01-01T00:27:00.000Z'
        };
        const evaluation = {
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            p_model: 0.5,
            verdict: 'NO_ALERTA',
            passes_context: false,
            reason_codes: ['m2_stats_missing', 'xgot_missing'],
            model_version: 'baseline-v0',
            context: { stats_missing: true }
        };
        await collector.persist(conn, match, snapshot, { evaluations: [evaluation] });
        const row = (await db.query(conn,
            'SELECT verdict, reason_codes, fair_odds, min_odds, passes_price FROM model_predictions WHERE match_id = ?',
            ['m-m2-stats'])).rows[0];
        assert.equal(row.verdict, 'NO_ALERTA');
        assert.deepEqual(JSON.parse(row.reason_codes), ['m2_stats_missing', 'xgot_missing']);
        assert.equal(row.fair_odds, null);
        assert.equal(row.min_odds, null);
        assert.equal(row.passes_price, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function infoSinFotmob(minute) {
    return {
        partidoId: 'm-m2',
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        estado: `${minute}'`,
        esEnVivo: true,
        esFinal: false,
        minuto: minute,
        local: { nombre: 'Independiente Medellín', goles: 0, rojas: 0 },
        visitante: { nombre: 'Once Caldas', goles: 0, rojas: 0 },
        statsL: {
            totalShots: 2,
            shotsOnTarget: 0,
            wonCorners: 1,
            possessionPct: 50,
            dangerousAttacks: 10,
            shotsInsideBox: 1
        },
        statsV: {
            totalShots: 1,
            shotsOnTarget: 0,
            wonCorners: 0,
            possessionPct: 50,
            dangerousAttacks: 8,
            shotsInsideBox: 0
        },
        contextoVivo: {
            tieneComentario: true,
            xgShotL: 0.10,
            xgShotV: 0.05,
            ocasionClaraL: 0,
            ocasionClaraV: 0,
            palosL: 0,
            palosV: 0,
            penalErradoL: 0,
            penalErradoV: 0,
            tirosAreaL: 1,
            tirosAreaV: 0
        }
    };
}

test('sin FotMob: presión ESPN fallback, M2 alerta y se pasa omitirAlineaciones', async () => {
    process.env.LA_DRY_RUN = '1';
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        let seenOpts = null;
        const deps = {
            espn: {
                obtenerResumenEnVivoESPN: async (_id, opts) => {
                    seenOpts = opts;
                    return infoSinFotmob(minute);
                }
            },
            fotmob: { obtenerDatosPartidoFotMob: async () => null }
        };

        // Baseline temprano (12') para que el delta de 27' sea exacto.
        let minute = 12;
        const warm = await collector.processLiveMatch(conn, event(), { warmOnly: true, deps });
        assert.equal(warm.warm, true);

        const warmCaptured = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        await db.query(conn,
            'UPDATE snapshots SET captured_at_utc = ?, source_ts_utc = ? WHERE match_id = ? AND minute = 12',
            [warmCaptured, warmCaptured, 'm-m2']);

        minute = 27;
        const hot = await collector.processLiveMatch(conn, event(), { deps });
        assert.equal(hot.skipped, false);
        assert.equal(hot.delta_quality, 'exact');
        assert.equal(hot.quality, 'complete');
        assert.equal(hot.alerts, 1);
        assert.equal(seenOpts.omitirAlineaciones, true);

        const snap = (await db.query(conn,
            'SELECT pressure_source, data_quality, pressure_home, pressure_away, espn_xg_text_home, espn_shots_in_box_home FROM snapshots WHERE match_id = ? AND minute = 27',
            ['m-m2'])).rows[0];
        assert.equal(snap.pressure_source, 'espn_fallback_text');
        assert.equal(snap.data_quality, 'complete');
        assert.equal(snap.pressure_home, 0);
        assert.equal(snap.pressure_away, 0);
        assert.equal(snap.espn_xg_text_home, 0.1);
        assert.equal(snap.espn_shots_in_box_home, 1);

        const pred = (await db.query(conn,
            'SELECT verdict, context_json FROM model_predictions WHERE market_key = ? ORDER BY created_at DESC LIMIT 1',
            ['HT_UNDER_0_5'])).rows[0];
        assert.equal(pred.verdict, 'ALERTA');
        assert.equal(JSON.parse(pred.context_json).pressure_source, 'espn_fallback_text');

        const alertRow = (await db.query(conn,
            'SELECT confidence FROM alerts WHERE market_key = ? ORDER BY created_at DESC LIMIT 1',
            ['HT_UNDER_0_5'])).rows[0];
        assert.equal(alertRow.confidence, 'MEDIA');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('persist descarta diagnósticos con is_diagnostic', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = {
            match_id: 'm-diagnostic',
            league_id: 'col.1',
            league_name: 'Primera A',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Independiente Medellín',
            away_team: 'Once Caldas',
            status: 'live',
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-diagnostic',
            match_id: 'm-diagnostic',
            league_id: 'col.1',
            league_name: 'Primera A',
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
            data_quality: 'partial',
            created_at: '2026-01-01T00:27:00.000Z'
        };
        const evaluation = {
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            p_model: 0.5,
            verdict: 'NO_ALERTA',
            passes_context: false,
            confidence: 'BAJA',
            reason_codes: ['m2_stats_missing'],
            model_version: 'baseline-v0',
            context: { diagnostic_p_model: true },
            is_diagnostic: true
        };
        const res = await collector.persist(conn, match, snapshot, { evaluations: [evaluation] });
        assert.equal(res.predictions, 0);
        assert.equal((await db.summary(conn)).predictions, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
