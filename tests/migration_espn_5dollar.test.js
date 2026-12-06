'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');
const fd = require('../src/providers/five_dollar_cliente');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-mig-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function event(id = 'm-mig') {
    return {
        id,
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        fecha: new Date('2026-12-01T19:30:00.000Z'),
        local: { nombre: 'Local FC', goles: 0 },
        visitante: { nombre: 'Visitante FC', goles: 0 }
    };
}

function infoBase(overrides = {}) {
    return {
        partidoId: 'm-mig',
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        estado: "27'",
        esEnVivo: true,
        esFinal: false,
        minuto: 27,
        telemetriaDisponible: true,
        local: { nombre: 'Local FC', goles: 1, rojas: 0 },
        visitante: { nombre: 'Visitante FC', goles: 1, rojas: 0 },
        statsL: { totalShots: 3, shotsOnTarget: 1, wonCorners: 2, possessionPct: null },
        statsV: { totalShots: 2, shotsOnTarget: 1, wonCorners: 1, possessionPct: null },
        contextoVivo: {},
        ...overrides
    };
}

function matchRowBase(id) {
    return {
        match_id: id,
        league_id: 'col.1',
        league_name: 'Primera A',
        kickoff_utc: '2026-12-01T19:30:00.000Z',
        home_team: 'Local FC',
        away_team: 'Visitante FC',
        status: 'live',
        created_at: '2026-12-01T19:30:00.000Z'
    };
}

function snapshotRowBase(id, matchId) {
    return {
        snapshot_id: id,
        match_id: matchId,
        league_id: 'col.1',
        league_name: 'Primera A',
        kickoff_utc: '2026-12-01T19:30:00.000Z',
        captured_at_utc: '2026-12-01T20:00:00.000Z',
        source_ts_utc: '2026-12-01T20:00:00.000Z',
        period: '1H',
        minute: 30,
        status: 'live',
        score_home: 0,
        score_away: 0,
        data_quality: 'complete',
        created_at: '2026-12-01T20:00:00.000Z'
    };
}

test('posesión ausente queda NULL, nunca 50/50', () => {
    const info = infoBase();
    const match = collector.matchRowFromInfo(info, event());
    const snap = collector.snapshotRowFromInfo(info, match);
    assert.equal(snap.possession_home, null);
    assert.equal(snap.possession_away, null);

    const conPos = infoBase({
        statsL: { totalShots: 3, shotsOnTarget: 1, wonCorners: 2, possessionPct: 61 },
        statsV: { totalShots: 2, shotsOnTarget: 1, wonCorners: 1, possessionPct: 39 }
    });
    const snapPos = collector.snapshotRowFromInfo(conPos, collector.matchRowFromInfo(conPos, event()));
    assert.equal(snapPos.possession_home, 61);
    assert.equal(snapPos.possession_away, 39);
});

test('normalizarStatsFiveDollar no inventa 50/50 con posesión 0/0', () => {
    const st = fd.normalizarStatsFiveDollar({
        statistics: {
            shots_on_target: { home: 1, away: 0 },
            possession: { home: 0, away: 0 },
            dangerous_attacks: { home: 12, away: 5 }
        }
    }, null);
    assert.ok(st);
    assert.equal(st.statsL.possessionPct, null);
    assert.equal(st.statsV.possessionPct, null);
    assert.equal(st.statsL.dangerousAttacks, 12);
});

test('HT se rellena desde linescores al 2T y al FT', () => {
    const segundoTiempo = infoBase({
        estado: "60'",
        minuto: 60,
        htLocal: 1,
        htVisitante: 0,
        local: { nombre: 'Local FC', goles: 2, rojas: 0 },
        visitante: { nombre: 'Visitante FC', goles: 1, rojas: 0 }
    });
    const row2T = collector.matchRowFromInfo(segundoTiempo, event());
    assert.equal(row2T.ht_home, 1);
    assert.equal(row2T.ht_away, 0);

    const final = infoBase({
        estado: 'FT',
        esEnVivo: false,
        esFinal: true,
        minuto: 90,
        htLocal: 1,
        htVisitante: 0,
        local: { nombre: 'Local FC', goles: 2, rojas: 0 },
        visitante: { nombre: 'Visitante FC', goles: 1, rojas: 0 }
    });
    const rowFT = collector.matchRowFromInfo(final, event());
    assert.equal(rowFT.ht_home, 1);
    assert.equal(rowFT.ht_away, 0);
});

test('updateMatchFT persiste HT y FT en la misma fila', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.upsertMatch(conn, matchRowBase('m-ft'));
        await db.updateMatchFT(conn, 'm-ft', {
            ftHome: 2, ftAway: 1, ft90Home: 2, ft90Away: 1,
            htHome: 1, htAway: 0,
            snapshotAt: '2026-12-01T21:00:00.000Z'
        });
        const row = await db.getMatch(conn, 'm-ft');
        assert.equal(row.status, 'ft');
        assert.equal(row.ht_home, 1);
        assert.equal(row.ht_away, 0);
        assert.equal(row.ft_home, 2);
        assert.equal(row.ft90_away, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('5Dollar rechaza fixture homónimo de otro día/hora', async () => {
    const day = Date.parse('2026-12-01T19:30:00.000Z');
    const fixtures = [
        { id: 101, teams: { home: { name: 'Zeljeznicar' }, away: { name: 'FK Sloga Doboj' } }, kickoff_ts: day / 1000, status: 'in_play' },
        { id: 202, teams: { home: { name: 'Zeljeznicar' }, away: { name: 'FK Sloga Doboj' } }, kickoff_ts: (day + 24 * 3600 * 1000) / 1000, status: 'in_play' }
    ];
    const fetchOverride = async () => ({
        ok: true,
        json: async () => ({ success: 1, data: fixtures, pagination: { has_more: false } })
    });
    const opts = { apiKeyOverride: 'test-key', fetchOverride };
    const local = 'Zeljeznicar';
    const visita = 'FK Sloga Doboj';

    const hoy = await fd.buscarFixtureMatch(local, visita, {
        esEnVivo: true, fecha: '2026-12-01T19:30:00.000Z', opts
    });
    assert.equal(hoy?.id, 101);

    const manana = await fd.buscarFixtureMatch(local, visita, {
        esEnVivo: true, fecha: '2026-12-02T19:30:00.000Z', opts
    });
    assert.equal(manana?.id, 202);

    const otroDia = await fd.buscarFixtureMatch(local, visita, {
        esEnVivo: true, fecha: '2026-12-05T19:30:00.000Z', opts
    });
    assert.equal(otroDia, null);
});

test('5Dollar limita caché live a 10 s y bypass fuerza lecturas de fixtures y estadísticas', async () => {
    let fixtureRequests = 0;
    let statsRequests = 0;
    const fetchOverride = async url => {
        if (url.includes('/fixtures?')) {
            fixtureRequests++;
            return {
                ok: true,
                json: async () => ({
                    success: 1,
                    data: [{ id: 'cache-live-test', status: 'in_play' }],
                    pagination: { has_more: false }
                })
            };
        }
        statsRequests++;
        return {
            ok: true,
            json: async () => ({
                success: 1,
                data: {
                    statistics: {
                        shots_on_target: { home: 3, away: 1 },
                        shots_off_target: { home: 4, away: 2 },
                        possession: { home: 60, away: 40 },
                        dangerous_attacks: { home: 25, away: 13 },
                        attacks: { home: 55, away: 37 }
                    }
                }
            })
        };
    };
    const opts = { apiKeyOverride: 'test-key', fetchOverride };
    await fd.obtenerFixturesHoy({ soloEnVivo: true, opts: { ...opts, bypassCache: true } });
    await fd.obtenerFixturesHoy({ soloEnVivo: true, opts });
    await fd.obtenerFixturesHoy({ soloEnVivo: true, opts: { ...opts, bypassCache: true } });
    assert.equal(fixtureRequests, 2);

    const fixture = { id: 'cache-live-test-stats', status: 'in_play' };
    const statsOptions = { esEnVivo: true, fixtureOverride: fixture, opts };
    await fd.obtenerStatsMatch('Home', 'Away', statsOptions);
    await fd.obtenerStatsMatch('Home', 'Away', statsOptions);
    await fd.obtenerStatsMatch('Home', 'Away', {
        ...statsOptions,
        opts: { ...opts, bypassCache: true }
    });
    assert.equal(statsRequests, 2);
});

test('enVentanaKickoff exige ±4 h y descarta kickoff ausente', () => {
    const ref = '2026-12-01T19:30:00.000Z';
    const refMs = Date.parse(ref);
    assert.equal(fd.enVentanaKickoff({ kickoff_ts: refMs / 1000 }, { fecha: ref, esEnVivo: true }), true);
    assert.equal(fd.enVentanaKickoff({ kickoff_ts: (refMs + 3.9 * 3600 * 1000) / 1000 }, { fecha: ref }), true);
    assert.equal(fd.enVentanaKickoff({ kickoff_ts: (refMs + 4.1 * 3600 * 1000) / 1000 }, { fecha: ref }), false);
    assert.equal(fd.enVentanaKickoff({}, { fecha: ref }), false);
});

test('upsertMarket es idempotente por snapshot/market/selection/bookmaker', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.upsertMatch(conn, matchRowBase('m-mkt'));
        await db.upsertSnapshot(conn, snapshotRowBase('s-mkt', 'm-mkt'));
        const row = {
            snapshot_id: 's-mkt',
            match_id: 'm-mkt',
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 2.5,
            price: 2.0,
            bookmaker: 'bet365',
            suspended: 0,
            implied_prob: 0.5,
            source_ts_utc: '2026-12-01T20:00:00.000Z'
        };
        await db.upsertMarket(conn, row);
        await db.upsertMarket(conn, { ...row, price: 2.2, implied_prob: 0.45 });
        const rows = (await db.query(conn, 'SELECT * FROM snapshot_markets WHERE snapshot_id = ?', ['s-mkt'])).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].price, 2.2);
        assert.equal(rows[0].bookmaker, 'bet365');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('buildMarketRows extrae solo las líneas exactas M1 y M2, con bookmaker', () => {
    const snapshot = {
        snapshot_id: 's-x',
        match_id: 'm-x',
        captured_at_utc: '2026-12-01T20:00:00.000Z',
        score_home: 1,
        score_away: 1
    };
    const info = {
        cuotas: {
            capturadoEn: '2026-12-01T20:00:00.000Z',
            live: {
                fiveDollarTotalesPorLinea: {
                    '1.5': { Over: 1.5, Under: 2.5, bookmaker: 'bet365' },
                    '2.5': { Over: 2.1, Under: 1.667, bookmaker: 'bet365' },
                    '3.5': { Over: 7, Under: 1.083, bookmaker: 'pinnacle' }
                },
                fiveDollarHtTotalesPorLinea: {
                    '0.5': { Over: 3.1, Under: 1.35, bookmaker: 'bet365' },
                    '1.5': { Over: 6.6, Under: 1.11, bookmaker: 'bet365' }
                }
            }
        }
    };
    const rows = collector.buildMarketRows(snapshot, info);
    assert.equal(rows.length, 4);
    const m1 = rows.filter(r => r.market_key === 'OVER_CURRENT_PLUS_0_5');
    assert.deepEqual(m1.map(r => [r.selection, r.line, r.price, r.bookmaker]), [
        ['over', 2.5, 2.1, 'bet365'],
        ['under', 2.5, 1.667, 'bet365']
    ]);
    const m2 = rows.filter(r => r.market_key === 'HT_UNDER_0_5');
    assert.deepEqual(m2.map(r => [r.selection, r.line, r.price, r.bookmaker]), [
        ['over', 0.5, 3.1, 'bet365'],
        ['under', 0.5, 1.35, 'bet365']
    ]);

    // Sin línea exacta o sin bookmaker no se escribe nada (nunca interpolar).
    const sinBookmaker = collector.buildMarketRows(snapshot, {
        cuotas: { live: {
            fiveDollarTotalesPorLinea: { '2.5': { Over: 2.1, Under: 1.667 } },
            fiveDollarHtTotalesPorLinea: { '0.5': { Over: 3.1, Under: 1.35 } }
        } }
    });
    assert.equal(sinBookmaker.length, 0);

    const sinLinea = collector.buildMarketRows(snapshot, {
        cuotas: { live: {
            fiveDollarTotalesPorLinea: { '2.75': { Over: 2.1, Under: 1.667, bookmaker: 'bet365' } },
            fiveDollarHtTotalesPorLinea: { '1.5': { Over: 6.6, Under: 1.11, bookmaker: 'bet365' } }
        } }
    });
    assert.equal(sinLinea.length, 0);
});

test('persist guarda precio real, bookmaker y edge en predicción y alerta', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const match = matchRowBase('m-px');
        const snapshot = {
            ...snapshotRowBase('s-px', 'm-px'),
            data_quality: 'complete',
            score_home: 1,
            score_away: 1
        };
        const market = {
            snapshot_id: 's-px',
            match_id: 'm-px',
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 2.5,
            price: 1.9,
            bookmaker: 'bet365',
            market_phase: 'inplay',
            suspended: 0,
            implied_prob: 0.476,
            source_ts_utc: '2026-12-01T20:00:00.000Z'
        };
        const evaluation = {
            market_key: 'OVER_CURRENT_PLUS_0_5',
            selection: 'over',
            line: 2.5,
            p_model: 0.6,
            passes_context: true,
            verdict: 'ALERTA',
            confidence: 'ALTA',
            reason_codes: [],
            model_version: 'multimarket-v1',
            context: {}
        };
        const res = await collector.persist(conn, match, snapshot, {
            evaluations: [evaluation],
            markets: [market]
        });
        assert.equal(res.predictions, 1);
        assert.equal(res.alerts.length, 1);
        const pred = (await db.query(conn, 'SELECT * FROM model_predictions WHERE match_id = ?', ['m-px'])).rows[0];
        assert.equal(pred.market_odds, 1.9);
        assert.equal(pred.bookmaker, 'bet365');
        assert.equal(pred.edge_pct, 14);
        const alertRow = (await db.query(conn, 'SELECT * FROM alerts WHERE match_id = ?', ['m-px'])).rows[0];
        assert.equal(alertRow.market_odds, 1.9);
        assert.equal(alertRow.bookmaker, 'bet365');
        assert.equal(alertRow.edge_pct, 14);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('qualityFor usa el esquema complete|partial|missing', () => {
    assert.equal(collector.qualityFor({ pressure_source: 'espn_fallback_text' }), 'partial');
    assert.equal(collector.qualityFor({ pressure_source: 'espn_fallback' }), 'partial');
    assert.equal(collector.qualityFor({ pressure_source: 'none' }), 'missing');
    assert.equal(collector.qualityFor({ pressure_source: 'none', sot_home: 1, sot_away: 0 }), 'partial');
    assert.equal(collector.qualityFor({
        pressure_source: 'espn_fallback',
        score_home: 1, score_away: 0, minute: 65,
        sot_home: 4, sot_away: 2,
        shots_home: 12, shots_away: 8,
        possession_home: 58, possession_away: 42,
        corners_home: 5, corners_away: 3,
        dangerous_attacks_home: null, dangerous_attacks_away: null
    }), 'complete');
});
