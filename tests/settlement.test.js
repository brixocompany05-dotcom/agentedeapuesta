'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../src/live/settlement');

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
