'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../settlement');

test('M1 gana con un gol más y pierde si el total queda igual a la línea', () => {
    assert.deepEqual(S.settleM1(1.5, 2, 0, 1.9), { status: 'won', profit_1u: 0.9 });
    assert.deepEqual(S.settleM1(1.5, 1, 0, 1.9), { status: 'lost', profit_1u: -1 });
});

test('M2 gana solo si el HT termina 0-0', () => {
    assert.deepEqual(S.settleM2(0, 0, 1.8), { status: 'won', profit_1u: 0.8 });
    assert.deepEqual(S.settleM2(1, 0, 1.8), { status: 'lost', profit_1u: -1 });
});

test('M3 liquida por goles del equipo seleccionado', () => {
    assert.deepEqual(S.settleM3('home', 1.5, 2, 0, 2.0), { status: 'won', profit_1u: 1 });
    assert.deepEqual(S.settleM3('home', 1.5, 1, 0, 2.0), { status: 'lost', profit_1u: -1 });
    assert.deepEqual(S.settleM3('away', 0.5, 0, 1, 2.1), { status: 'won', profit_1u: 1.1 });
    assert.deepEqual(S.settleM3('away', 1.5, 0, 1, 2.1), { status: 'lost', profit_1u: -1 });
});

test('void/abandonado no genera profit', () => {
    assert.deepEqual(S.settleAbandoned(), { status: 'void', profit_1u: 0 });
    assert.deepEqual(S.settleByMarket('DESCONOCIDO', 'home', 1.5, {}, 2.0), { status: 'void', profit_1u: 0 });
});

test('cuota inválida en una victoria queda void, no profit', () => {
    assert.deepEqual(S.settleM1(0.5, 1, 0, null), { status: 'void', profit_1u: 0 });
});

test('settleByMarket enruta los 3 mercados', () => {
    const scores = { htHome: 0, htAway: 0, ft90Home: 2, ft90Away: 0 };
    assert.equal(S.settleByMarket('HT_UNDER_0_5', 'under', 0.5, scores, 1.8).status, 'won');
    assert.equal(S.settleByMarket('OVER_CURRENT_PLUS_0_5', 'over', 1.5, scores, 2.0).status, 'won');
    assert.equal(S.settleByMarket('TEAM_OVER_CURRENT_PLUS_0_5', 'home', 1.5, scores, 2.0).status, 'won');
});
