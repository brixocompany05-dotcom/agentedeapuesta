'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');
const collector = require('../collector');
const fiveRaw = require('../five_dollar_raw');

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

function odds(line = 0.5) {
    return {
        bookmakers: [{
            slug: 'bet365',
            odds: {
                goal_line_half: line === null ? null : { inplay: { line, under: 1.8 } },
                goal_line_fixed: [{ line: 0.5, inplay: { over: 2.0 } }]
            }
        }]
    };
}

function fiveDeps(line = 0.5, { persisted = false } = {}) {
    const fixture = {
        id: 'fx-1',
        status: 'in_play',
        teams: { home: { name: 'Independiente Medellin' }, away: { name: 'Once Caldas' } }
    };
    return {
        getOdds: async () => odds(line),
        findFixture: () => {
            if (persisted) throw new Error('findFixture no debe llamarse con ID persistido');
            return fixture;
        },
        bet365Odds: fiveRaw.bet365Odds
    };
}

function deps(minute, stats, fmStats, five) {
    return {
        espn: { obtenerResumenEnVivoESPN: async () => info(minute, stats) },
        fotmob: { obtenerDatosPartidoFotMob: async () => fotmob(fmStats) },
        five
    };
}

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-m2-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

test('baseline temprano 12m permite delta exacto a los 22m y persiste fixture id', async () => {
    process.env.LA_DRY_RUN = '1';
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const warm = await collector.processLiveMatch(conn, event(), [], {
            warmOnly: true,
            deps: deps(12, {}, {}, fiveDeps())
        });
        assert.equal(warm.warm, true);
        assert.equal(warm.markets, 0);
        assert.equal(warm.predictions, 0);

        // Simula que el snapshot se tomó 10 minutos antes (el reloj real no
        // avanza 10 min dentro del test).
        const warmCaptured = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        await db.query(conn,
            'UPDATE snapshots SET captured_at_utc = ?, source_ts_utc = ? WHERE match_id = ? AND minute = 12',
            [warmCaptured, warmCaptured, 'm-m2']);

        const hot = await collector.processLiveMatch(conn, event(), [{}], {
            deps: deps(22, { shotsH: 2, sotH: 1, shotsA: 2 }, {
                xgotL: 0.15, xgotV: 0.08, boxL: 1, boxV: 1, touchL: 8, touchV: 6
            }, fiveDeps())
        });
        assert.equal(hot.skipped, false);
        assert.equal(hot.delta_quality, 'exact');
        assert.equal(hot.five_dollar_fixture_id, 'fx-1');
        assert.equal(hot.fixture_source, 'name_match');
        assert.equal(hot.fixture_error, null);

        const snap = (await db.query(conn,
            'SELECT delta_window_min, delta_quality, delta_baseline_snapshot_id FROM snapshots WHERE match_id = ? AND minute = 22',
            ['m-m2'])).rows[0];
        assert.equal(snap.delta_window_min, 10);
        assert.equal(snap.delta_quality, 'exact');
        assert.ok(snap.delta_baseline_snapshot_id);

        const stored = await db.getMatch(conn, 'm-m2');
        assert.equal(stored.five_dollar_fixture_id, 'fx-1');

        // Tick siguiente: la lista live puede estar vacía; el ID persistido
        // alcanza para pedir odds sin re-matchear.
        const reused = await collector.processLiveMatch(conn, event(), [], {
            deps: deps(24, { shotsH: 2, sotH: 1, shotsA: 2 }, {
                xgotL: 0.16, xgotV: 0.08, boxL: 1, boxV: 1, touchL: 9, touchV: 6
            }, fiveDeps(0.5, { persisted: true }))
        });
        assert.equal(reused.skipped, false);
        assert.equal(reused.fixture_source, 'persisted_id');
        assert.equal(reused.fixture_error, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('other_line no es m2_line_missing; línea ausente sí lo es', async () => {
    process.env.LA_DRY_RUN = '1';
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const other = await collector.processLiveMatch(conn, event(), [{}], {
            deps: deps(27, {}, {}, fiveDeps(0.75))
        });
        assert.equal(other.m2_status, 'other_line');
        assert.equal(other.m2_line_missing, false);
        assert.ok(other.m2_diagnostic);
        assert.equal(other.m2_diagnostic.m2_line_missing, false);

        const missing = await collector.processLiveMatch(conn, event(), [{}], {
            deps: deps(28, {}, {}, fiveDeps(null))
        });
        assert.equal(missing.m2_status, 'goal_line_half_empty');
        assert.equal(missing.m2_line_missing, true);
        assert.equal(missing.m2_diagnostic.m2_line_missing, true);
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
            fair_odds: 2,
            min_odds: 2.1,
            market_odds: 1.8,
            verdict: 'NO_ALERTA',
            passes_context: false,
            passes_price: false,
            reason_codes: ['m2_stats_missing', 'xgot_missing'],
            model_version: 'baseline-v0',
            context: { stats_missing: true }
        };
        await collector.persist(conn, match, snapshot, [], { evaluations: [evaluation] });
        const row = (await db.query(conn,
            'SELECT verdict, reason_codes FROM model_predictions WHERE match_id = ?',
            ['m-m2-stats'])).rows[0];
        assert.equal(row.verdict, 'NO_ALERTA');
        assert.deepEqual(JSON.parse(row.reason_codes), ['m2_stats_missing', 'xgot_missing']);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
