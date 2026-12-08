'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../src/live/settlement');
const db = require('../src/db/db');

test('M1 gana con un gol más y pierde si el total queda igual a la línea', () => {
    assert.deepEqual(S.settleM1(1.5, 2, 0), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleM1(1.5, 1, 0), { status: 'lost', profit_1u: null });
});

test('M2 gana solo si el HT termina 0-0', () => {
    assert.deepEqual(S.settleM2(0, 0), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleM2(1, 0), { status: 'lost', profit_1u: null });
});

test('M3 liquida por goles del equipo seleccionado', () => {
    assert.deepEqual(S.settleM3('home', 1.5, 2, 0), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleM3('home', 1.5, 1, 0), { status: 'lost', profit_1u: null });
    assert.deepEqual(S.settleM3('away', 0.5, 0, 1), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleM3('away', 1.5, 0, 1), { status: 'lost', profit_1u: null });
});

test('void/abandonado no genera profit', () => {
    assert.deepEqual(S.settleAbandoned(), { status: 'void', profit_1u: null });
    assert.deepEqual(S.settleByMarket('DESCONOCIDO', 'home', 1.5, {}), { status: 'void', profit_1u: null });
});

test('datos inválidos quedan void', () => {
    assert.deepEqual(S.settleM1(0.5, null, 0), { status: 'void', profit_1u: null });
});

test('settleByMarket enruta los mercados soportados', () => {
    const scores = {
        htHome: 0, htAway: 0, ft90Home: 2, ft90Away: 0,
        initialGoals: 1, goalDelta: 0.5, absoluteLine: 1.5
    };
    assert.equal(S.settleByMarket('HT_UNDER_0_5', 'under', 0.5, scores).status, 'won');
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'over', 1.5, scores).status, 'won');
    assert.equal(S.settleByMarket('TEAM_OVER_CURRENT_PLUS_0_5', 'home', 1.5, scores).status, 'won');
});

test('goles live valida la línea absoluta contra marcador inicial más delta', () => {
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'OVER', 1.5, {
        ft90Home: 2, ft90Away: 0, initialGoals: 1, goalDelta: 0.5, absoluteLine: 1.5
    }).status, 'won');
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_1_5', 'OVER', 2.5, {
        ft90Home: 3, ft90Away: 0, initialGoals: 1, goalDelta: 1.5, absoluteLine: 2.5
    }).status, 'won');
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'OVER', null, {
        ft90Home: 2, ft90Away: 0, initialGoals: 1, goalDelta: 0.5
    }).status, 'won');
    assert.throws(() => S.settleByMarket('OVER_CURRENT_PLUS_1_5', 'OVER', 1.5, {
        ft90Home: 3, ft90Away: 0, initialGoals: 1, goalDelta: 1.5
    }), /inconsistent with initialGoals \+ delta/);
    assert.throws(() => S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'OVER', null, {
        ft90Home: 2, ft90Away: 0
    }), /initialGoals/);
});

test('profit_1u se calcula con market_odds válido y queda null sin cuota', () => {
    assert.deepEqual(S.settleM1(1.5, 2, 0, 1.5), { status: 'won', profit_1u: 0.5 });
    assert.deepEqual(S.settleM1(1.5, 1, 0, 1.5), { status: 'lost', profit_1u: -1 });
    assert.deepEqual(S.settleM1(1.5, 2, 0, null), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleM1(1.5, 2, 0, 1), { status: 'won', profit_1u: null });
    assert.deepEqual(S.settleAbandoned(1.8), { status: 'void', profit_1u: 0 });
    const scores = {
        htHome: 0, htAway: 0, ft90Home: 2, ft90Away: 0, marketOdds: 1.25,
        initialGoals: 1, goalDelta: 0.5, absoluteLine: 1.5
    };
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'over', 1.5, scores).profit_1u, 0.25);
    assert.equal(S.settleByMarket('HT_UNDER_0_5', 'under', 0.5, scores).profit_1u, 0.25);
});

test('liquida 1X2, doble oportunidad, DNB, BTTS y totales con push correcto', () => {
    const scores = { ft90Home: 2, ft90Away: 1, marketOdds: 1.8 };
    assert.deepEqual(S.settleByMarket('1X2', 'HOME', 0, scores), { status: 'won', profit_1u: 0.8 });
    assert.equal(S.settleByMarket('1X2', 'DRAW', 0, scores).status, 'lost');
    assert.equal(S.settleByMarket('DOUBLE_CHANCE', '1X', 0, scores).status, 'won');
    assert.equal(S.settleByMarket('DOUBLE_CHANCE', 'X2', 0, scores).status, 'lost');
    assert.equal(S.settleByMarket('DNB', 'HOME', 0, scores).status, 'won');
    assert.equal(S.settleByMarket('BTTS', 'YES', 0, scores).status, 'won');
    assert.equal(S.settleByMarket('BTTS', 'NO', 0, scores).status, 'lost');
    assert.equal(S.settleByMarket('OVER_UNDER', 'OVER', 2.5, scores).status, 'won');
    assert.equal(S.settleByMarket('OVER_UNDER', 'UNDER', 2.5, scores).status, 'lost');
    assert.deepEqual(S.settleByMarket('OVER_UNDER', 'OVER', 3, scores), { status: 'void', profit_1u: 0 });
    assert.deepEqual(S.settleByMarket('DNB', 'HOME', 0, { ...scores, ft90Away: 2 }), {
        status: 'void', profit_1u: 0
    });
    assert.deepEqual(S.settleByMarket('DNB', 'HOME', 0, {
        ft90Home: 1, ft90Away: 1
    }), { status: 'void', profit_1u: 0 });
});

test('liquidacion prematch consulta ESPN y cierra ganadas, perdidas y anuladas tras dos horas', async () => {
    const conn = await db.openDb({ dbPath: ':memory:' });
    const now = Date.parse('2026-12-02T12:00:00.000Z');
    const rows = [
        { match_id: 'prematch-win', market: '1X2', selection: 'HOME', line: null, odds: 1.8 },
        { match_id: 'prematch-loss', market: '1X2', selection: 'HOME', line: null, odds: 1.9 },
        { match_id: 'prematch-void', market: 'BTTS', selection: 'YES', line: null, odds: 2 }
    ];
    for (const [index, row] of rows.entries()) {
        const prediction = {
            ...row,
            id: db.prematchPredictionId({ ...row, model_version: 'multimarket-v1' }),
            league_slug: 'eng.1',
            home_team: 'Local',
            away_team: 'Visita',
            kickoff_at: new Date(now - 3 * 60 * 60 * 1000).toISOString(),
            probability: 0.6,
            fair_odds_market: null,
            conviction: 'ALTA',
            model_version: 'multimarket-v1',
            data_quality: 'complete',
            status: 'open',
            profit_1u: null,
            settled_at: null,
            created_at: new Date(now - 4 * 60 * 60 * 1000 + index).toISOString()
        };
        await db.insertPrematchPrediction(conn, prediction);
    }
    const espn = {
        async obtenerResumenEnVivoESPN(matchId) {
            if (matchId === 'prematch-win') return {
                esFinal: true, estado: 'FT', local: { goles: 2 }, visitante: { goles: 1 }
            };
            if (matchId === 'prematch-loss') return {
                esFinal: true, estado: 'FT', local: { goles: 0 }, visitante: { goles: 1 }
            };
            return {
                esFinal: false, estado: 'Postponed', local: { goles: null }, visitante: { goles: null }
            };
        }
    };
    try {
        const result = await S.settlePendingPrematchPredictions(conn, {
            db, espn, now: () => now, logger: { info() {} }
        });
        assert.deepEqual(result, { checked_matches: 3, settled: 3, deferred: 0, errors: 0 });
        const settled = await db.query(conn,
            'SELECT match_id, status, profit_1u, settled_at FROM prematch_predictions ORDER BY match_id');
        assert.deepEqual(settled.rows.map(row => [row.match_id, row.status]), [
            ['prematch-loss', 'lost'],
            ['prematch-void', 'void'],
            ['prematch-win', 'won']
        ]);
        assert.equal(Number(settled.rows.find(row => row.match_id === 'prematch-win').profit_1u), 0.8);
        assert.equal(Number(settled.rows.find(row => row.match_id === 'prematch-loss').profit_1u), -1);
        assert.equal(Number(settled.rows.find(row => row.match_id === 'prematch-void').profit_1u), 0);
        assert.ok(settled.rows.every(row => row.settled_at));
        const repeated = await S.settlePendingPrematchPredictions(conn, {
            db, espn, now: () => now, logger: { info() {} }
        });
        assert.equal(repeated.settled, 0);
    } finally {
        await conn.close();
    }
});

test('liquida por event_id un partido guardado la noche anterior que cruza medianoche UTC', async () => {
    const conn = await db.openDb({ dbPath: ':memory:' });
    const now = Date.parse('2026-12-03T07:00:00.000Z');
    const prediction = {
        match_id: '401234567',
        league_slug: 'col.1',
        home_team: 'Atlético Nacional',
        away_team: 'Santa Fe',
        kickoff_at: '2026-12-03T01:30:00.000Z',
        market: '1X2',
        selection: 'HOME',
        line: null,
        probability: 0.62,
        odds: 1.9,
        fair_odds_market: null,
        conviction: 'ALTA',
        model_version: 'multimarket-v1',
        data_quality: 'complete',
        status: 'open',
        profit_1u: null,
        settled_at: null,
        created_at: '2026-12-02T23:33:00.000Z'
    };
    prediction.id = db.prematchPredictionId(prediction);
    await db.insertPrematchPrediction(conn, prediction);
    const requestedEvents = [];
    const logs = [];
    const espn = {
        async obtenerResumenEnVivoESPN(eventId, options) {
            requestedEvents.push({ eventId, options });
            return {
                esFinal: true,
                estado: 'FT',
                local: { goles: 2 },
                visitante: { goles: 0 }
            };
        }
    };
    try {
        const result = await S.settlePendingPrematchPredictions(conn, {
            db,
            espn,
            now: () => now,
            logger: { info(line) { logs.push(JSON.parse(line)); } }
        });
        assert.equal(result.settled, 1);
        assert.deepEqual(requestedEvents.map(item => item.eventId), ['401234567']);
        const settled = await db.query(conn,
            'SELECT status, profit_1u FROM prematch_predictions WHERE match_id = ?',
            ['401234567']);
        assert.equal(settled.rows[0].status, 'won');
        assert.equal(Number(settled.rows[0].profit_1u), 0.9);
        assert.deepEqual(logs.at(-1), {
            event: 'prematch_settlement_run', open_found: 1, settled: 1
        });
    } finally {
        await conn.close();
    }
});

test('liquida una sola vez por partido y prioriza kickoff_at DESC', async () => {
    const requests = [];
    const settledIds = [];
    const predictions = [
        { id: 'old-1', match_id: 'old-match', kickoff_at: '2026-12-01T20:00:00Z', market: '1X2', selection: 'HOME', line: null, odds: 1.8 },
        { id: 'new-1', match_id: 'new-match', kickoff_at: '2026-12-03T20:00:00Z', market: '1X2', selection: 'HOME', line: null, odds: 1.7 },
        { id: 'new-2', match_id: 'new-match', kickoff_at: '2026-12-03T20:00:00Z', market: 'BTTS', selection: 'YES', line: null, odds: 2 },
        { id: 'old-2', match_id: 'old-match', kickoff_at: '2026-12-01T20:00:00Z', market: 'BTTS', selection: 'NO', line: null, odds: 1.9 }
    ];
    let active = 0;
    let maxActive = 0;
    const result = await S.settlePendingPrematchPredictions({}, {
        db: {
            async getPendingPrematchPredictions(_conn, _cutoff, _limit, filters) {
                assert.deepEqual(filters, { localDate: undefined });
                return predictions;
            },
            async settlePrematchPrediction(_conn, id) {
                settledIds.push(id);
                return { changes: 1 };
            }
        },
        espn: {
            async obtenerResumenEnVivoESPN(matchId) {
                requests.push(matchId);
                active++;
                maxActive = Math.max(maxActive, active);
                await Promise.resolve();
                active--;
                return { esFinal: true, estado: 'FT', local: { goles: 2 }, visitante: { goles: 1 } };
            }
        },
        now: () => Date.parse('2026-12-04T12:00:00Z'),
        logger: { info() {} }
    });
    assert.deepEqual(requests, ['new-match', 'old-match']);
    assert.equal(new Set(requests).size, 2);
    assert.deepEqual(settledIds.sort(), ['new-1', 'new-2', 'old-1', 'old-2']);
    assert.equal(maxActive, 2);
    assert.equal(result.checked_matches, 2);
    assert.equal(result.settled, 4);
});

test('liquida como void los partidos prematch finalizados en AET o FT-Pens y difiere ET en juego', async () => {
    const conn = await db.openDb({ dbPath: ':memory:' });
    const now = Date.parse('2026-12-08T12:00:00.000Z');
    const fixtures = [
        { id: 'match-pens', estado: 'FT-Pens', esFinal: true, goals: [0, 0] },
        { id: 'match-aet', estado: 'AET', esFinal: true, goals: [0, 1] },
        { id: 'match-et-live', estado: 'ET', esFinal: false, goals: [1, 1] }
    ];
    for (let i = 0; i < fixtures.length; i++) {
        const f = fixtures[i];
        const prediction = {
            match_id: f.id,
            league_slug: 'eng.fa',
            home_team: 'Local',
            away_team: 'Visita',
            kickoff_at: '2026-12-06T17:30:00.000Z',
            market: '1X2',
            selection: 'HOME',
            line: null,
            probability: 0.55,
            odds: 1.9,
            fair_odds_market: null,
            conviction: 'MEDIA',
            model_version: 'multimarket-v1',
            data_quality: 'complete',
            status: 'open',
            profit_1u: null,
            settled_at: null,
            created_at: `2026-12-06T15:00:0${i}.000Z`
        };
        prediction.id = db.prematchPredictionId(prediction);
        await db.insertPrematchPrediction(conn, prediction);
    }
    const espn = {
        async obtenerResumenEnVivoESPN(matchId) {
            const f = fixtures.find(item => item.id === matchId);
            return {
                esFinal: f.esFinal,
                estado: f.estado,
                local: { goles: f.goals[0] },
                visitante: { goles: f.goals[1] }
            };
        }
    };
    try {
        const result = await S.settlePendingPrematchPredictions(conn, {
            db, espn, now: () => now, logger: { info() {} }
        });
        assert.deepEqual(result, { checked_matches: 3, settled: 2, deferred: 1, errors: 0 });
        const rows = (await db.query(conn,
            'SELECT match_id, status, profit_1u FROM prematch_predictions ORDER BY match_id')).rows;
        assert.deepEqual(rows.map(r => [r.match_id, r.status, r.profit_1u]), [
            ['match-aet', 'void', 0],
            ['match-et-live', 'open', null],
            ['match-pens', 'void', 0]
        ]);
    } finally {
        await conn.close();
    }
});
