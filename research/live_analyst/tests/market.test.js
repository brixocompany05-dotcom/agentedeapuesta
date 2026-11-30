'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const raw = require('../five_dollar_raw');

function bet365Odds() {
    return {
        goal_line_fixed: [
            { line: 0.5, inplay: { over: 1.5, under: 2.5 } },
            { line: 1.5, inplay: { over: 2.0, under: 1.8 } }
        ],
        goal_line: { inplay: { line: 2.25, over: 1.8, under: 2.0 } },
        goal_line_half: { inplay: { line: 1.5, over: 2.1, under: 1.7 } }
    };
}

test('M1 usa la línea exacta currentTotal + 0.5 y cuota Bet365', () => {
    const m = raw.extractM1(bet365Odds(), 1);
    assert.ok(m);
    assert.equal(m.line, 1.5);
    assert.equal(m.price, 2.0);
    assert.equal(m.market_key, 'OVER_CURRENT_PLUS_0_5');
});

test('M1 no inventa línea si no existe exactamente', () => {
    assert.equal(raw.extractM1(bet365Odds(), 3), null);
});

test('diagnóstico M2 distingue sin odds, sin key, vacío y otra línea', () => {
    assert.equal(raw.describeGoalLineHalf(null).status, 'no_bet365_odds');
    assert.equal(raw.describeGoalLineHalf({ goal_line: {} }).status, 'goal_line_half_missing');
    assert.equal(raw.describeGoalLineHalf({ goal_line_half: {} }).status, 'goal_line_half_empty');
    assert.equal(raw.describeGoalLineHalf({ goal_line_half: { inplay: null } }).status, 'inplay_missing');
    assert.equal(raw.describeGoalLineHalf({ goal_line_half: { inplay: {} } }).status, 'line_missing');

    const other = raw.describeGoalLineHalf({
        goal_line_half: { inplay: { line: 1.5, over: 2.1, under: 1.7 } }
    });
    assert.equal(other.status, 'other_line');
    assert.equal(other.line, 1.5);
    assert.equal(other.inplay_under, 1.7);
    assert.ok(other.market_keys.includes('goal_line_half'));

    const exact = raw.describeGoalLineHalf({
        goal_line_half: { inplay: { line: 0.5, over: 4.6, under: 1.18 } }
    });
    assert.equal(exact.status, 'line_0.5');
    assert.equal(exact.line, 0.5);
});

test('describeFiveDollarMarkets resume bookmakers y goal_line_half', () => {
    const none = raw.describeFiveDollarMarkets(null);
    assert.equal(none.five_dollar_present, false);
    assert.equal(none.bookmaker_count, 0);

    const summary = raw.describeFiveDollarMarkets({
        bookmakers: [
            { slug: 'bet365', odds: { goal_line_half: { inplay: { line: 1.5, under: 1.2 } }, goal_line_fixed: [] } },
            { slug: 'pinnacle', odds: { goal_line_half: null } }
        ]
    });
    assert.equal(summary.bookmaker_count, 2);
    assert.equal(summary.bookmakers[0].slug, 'bet365');
    assert.ok(summary.bookmakers[0].keys.includes('goal_line_half'));
    assert.equal(summary.bookmakers[0].goal_line_half.inplay.line, 1.5);
});

test('M2 solo existe si goal_line_half es exactamente 0.5', () => {
    assert.equal(raw.extractM2(bet365Odds()), null);
    const m2 = raw.extractM2({ goal_line_half: { inplay: { line: 0.5, over: 2.4, under: 1.8 } } });
    assert.ok(m2);
    assert.equal(m2.line, 0.5);
    assert.equal(m2.price, 1.8);
});

test('M3 no se inventa si el probe no encontró team totals/next goal', () => {
    assert.equal(raw.extractM3(bet365Odds()), null);
    assert.deepEqual(raw.m3Keys({ bookmakers: [{ slug: 'bet365', odds: bet365Odds() }] }), []);
});

test('bet365Odds selecciona Bet365 y no Pinnacle', () => {
    const data = {
        bookmakers: [
            { slug: 'pinnacle', odds: { goal_line: { inplay: { line: 1.5, over: 9.9, under: 1.01 } } } },
            { slug: 'bet365', odds: bet365Odds() }
        ]
    };
    const o = raw.bet365Odds(data);
    assert.equal(raw.extractM1(o, 1).price, 2.0);
});

test('findFixture prefiere el partido live', () => {
    const fixtures = [
        { id: 1, status: 'finished', teams: { home: { name: 'Real Betis' }, away: { name: 'Rayo Vallecano' } } },
        { id: 2, status: 'in_play', teams: { home: { name: 'Real Betis' }, away: { name: 'Rayo Vallecano' } } }
    ];
    const f = raw.findFixture(fixtures, 'Real Betis', 'Rayo Vallecano');
    assert.equal(f.id, 2);
});

test('findFixture resuelve abreviaturas brasileñas (Atlético-MG vs Atletico Mineiro)', () => {
    const fixtures = [{
        id: 12462087,
        status: 'in_play',
        league: { name: 'Brazil Serie A' },
        teams: { home: { name: 'Atletico Mineiro' }, away: { name: 'Vasco da Gama' } }
    }];
    assert.equal(raw.canonicalTeamName('Atlético-MG'), 'atletico mineiro');
    const f = raw.findFixture(fixtures, 'Atlético-MG', 'Vasco da Gama');
    assert.ok(f);
    assert.equal(f.id, 12462087);
});
