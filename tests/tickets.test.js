'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTickets, legsFromVerdict, TICKET_PROFILES } = require('../src/engine/tickets');

function leg(matchId, overrides = {}) {
    return {
        match_id: matchId,
        home: `Local ${matchId}`,
        away: `Visitante ${matchId}`,
        kickoff: '2026-04-04T15:00:00Z',
        mode: 'prematch',
        data_quality: 'complete',
        market_key: '1X2',
        selection: 'HOME',
        line: null,
        probability: 0.75,
        odds: 1.85,
        conviction: 'ALTA',
        ...overrides
    };
}

/**
 * Cinco jugadas que permiten armar los tres perfiles:
 * conservador (c+d), equilibrado (a+b) y cuota alta (a+c).
 */
function fullSet() {
    return [
        leg('a', { odds: 1.90, probability: 0.72 }),
        leg('b', { odds: 1.25, probability: 0.72 }),
        leg('c', { odds: 1.85, probability: 0.76 }),
        leg('d', { odds: 1.10, probability: 0.76 }),
        leg('e', { odds: 1.70, probability: 0.75 })
    ];
}

function profileFor(key) {
    return TICKET_PROFILES.find(profile => profile.key === key);
}

test('nunca combina dos jugadas del mismo partido', () => {
    const legs = [
        leg('a', { odds: 1.80, probability: 0.75 }),
        leg('a', { odds: 3.20, probability: 0.45, market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5 }),
        leg('b', { odds: 1.15, probability: 0.76 }),
        leg('c', { odds: 1.75, probability: 0.74 })
    ];
    const tickets = buildTickets(legs);
    assert.ok(tickets.length >= 1);
    for (const ticket of tickets) {
        const ids = ticket.legs.map(item => item.match_id);
        assert.equal(new Set(ids).size, ids.length, 'el ticket repite partido');
        assert.ok(ids.length >= 2 && ids.length <= 3);
    }
});

test('respeta los rangos de cuota, el maximo de selecciones y el piso de probabilidad', () => {
    const tickets = buildTickets(fullSet());
    assert.equal(tickets.length, 3);
    for (const ticket of tickets) {
        const profile = profileFor(ticket.profile);
        assert.ok(profile, 'perfil desconocido');
        assert.ok(ticket.total_odds >= profile.min_odds - 1e-9);
        assert.ok(ticket.total_odds <= profile.max_odds + 1e-9);
        assert.ok(ticket.legs.length >= profile.min_selections);
        assert.ok(ticket.legs.length <= profile.max_selections);
        assert.ok(ticket.legs.length <= 3, 'nunca 4 patas');
        assert.ok(ticket.combined_probability >= profile.min_probability - 1e-9);
        const product = ticket.legs.reduce((total, item) => total * item.odds, 1);
        const probability = ticket.legs.reduce((total, item) => total * item.probability, 1);
        assert.ok(Math.abs(product - ticket.total_odds) < 1e-9);
        assert.ok(Math.abs(probability - ticket.combined_probability) < 1e-9);
        assert.ok(Math.abs(ticket.combined_probability * ticket.total_odds - 1 - ticket.combined_edge) < 1e-9);
    }
});

test('usa los nuevos pisos y excluye tickets con valor combinado menor a -0.05', () => {
    assert.deepEqual(TICKET_PROFILES.map(profile => profile.min_probability), [0.42, 0.30, 0.20]);
    assert.deepEqual(TICKET_PROFILES.map(profile => profile.min_odds), [1.65, 2.15, 3.10]);
    assert.deepEqual(TICKET_PROFILES.map(profile => profile.max_odds), [2.15, 3.10, 4.80]);
    assert.deepEqual(buildTickets([
        leg('a', { odds: 1.80, probability: 0.50 }),
        leg('b', { odds: 1.20, probability: 0.60 })
    ]), []);
});

test('prioriza la combinacion con mejor edge combinado dentro de cada perfil', () => {
    const tickets = buildTickets(fullSet());
    const conservador = tickets.find(ticket => ticket.profile === 'conservador');
    assert.deepEqual(conservador.legs.map(item => item.match_id).sort(), ['c', 'd']);
    assert.ok(Math.abs(conservador.total_odds - 2.035) < 1e-9);

    const equilibrado = tickets.find(ticket => ticket.profile === 'equilibrado');
    assert.deepEqual(equilibrado.legs.map(item => item.match_id).sort(), ['b', 'c']);
    assert.ok(Math.abs(equilibrado.total_odds - 2.3125) < 1e-9);
    assert.ok(equilibrado.combined_edge > conservador.combined_edge);

    const cuotaAlta = tickets.find(ticket => ticket.profile === 'cuota-alta');
    assert.deepEqual(cuotaAlta.legs.map(item => item.match_id).sort(), ['a', 'c']);
});

test('no repite la misma combinacion entre perfiles', () => {
    const tickets = buildTickets(fullSet());
    const keys = tickets.map(ticket => ticket.legs
        .map(item => `${item.match_id}|${item.market_key}|${item.selection}`)
        .sort()
        .join('&'));
    assert.equal(new Set(keys).size, keys.length);
});

test('omite el perfil sin combinacion valida', () => {
    const tickets = buildTickets([
        leg('c', { odds: 1.85, probability: 0.76 }),
        leg('d', { odds: 1.10, probability: 0.76 })
    ]);
    assert.equal(tickets.length, 1);
    assert.equal(tickets[0].profile, 'conservador');
});

test('devuelve lista vacia cuando no hay cuotas reales verificadas', () => {
    assert.deepEqual(buildTickets([]), []);
    assert.deepEqual(buildTickets([leg('a', { odds: null })]), []);
    assert.deepEqual(buildTickets([leg('a', { odds: 1.05 })]), []);
    assert.deepEqual(buildTickets([leg('a', { odds: 1.04 })]), []);
    assert.deepEqual(buildTickets([leg('a'), leg('b')].map(item => ({ ...item, odds: undefined }))), []);
    // un solo partido no alcanza: nunca se combinan dos jugadas del mismo partido
    assert.deepEqual(buildTickets([
        leg('a', { odds: 1.80 }),
        leg('a', { odds: 1.20, market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5 })
    ]), []);
    // sin calidad completa, sin conviccion fuerte o en vivo tampoco entran
    assert.deepEqual(buildTickets([
        leg('a', { data_quality: 'partial' }),
        leg('b', { conviction: 'MEDIA' }),
        leg('c', { mode: 'live' })
    ]), []);
});

test('legsFromVerdict solo acepta previas completas con conviccion fuerte y cuota verificada', () => {
    const base = {
        mode: 'prematch',
        data_quality: 'complete',
        match: { matchId: '401', home: 'Chelsea', away: 'Crystal Palace', kickoff: '2026-04-04T15:00:00Z' }
    };
    const strong = { market_key: '1X2', selection: 'HOME', probability: 0.67, conviction: 'ALTA', market_odds: 1.90 };
    const legs = legsFromVerdict({ ...base, top_picks: [strong] });
    assert.equal(legs.length, 1);
    assert.equal(legs[0].match_id, '401');
    assert.equal(legs[0].home, 'Chelsea');
    assert.equal(legs[0].odds, 1.90);
    assert.equal(legs[0].probability, 0.67);

    assert.deepEqual(legsFromVerdict({ ...base, mode: 'live', top_picks: [strong] }), []);
    assert.deepEqual(legsFromVerdict({ ...base, data_quality: 'partial', top_picks: [strong] }), []);
    assert.equal(legsFromVerdict({ ...base, top_picks: [{ ...strong, conviction: 'MEDIA' }] }).length, 1);
    assert.deepEqual(legsFromVerdict({ ...base, top_picks: [{ ...strong, conviction: 'MEDIA', probability: 0.59 }] }), []);
    assert.deepEqual(legsFromVerdict({ ...base, top_picks: [{ ...strong, market_odds: null }] }), []);
    assert.deepEqual(legsFromVerdict({ ...base, top_picks: [{ ...strong, probability: null }] }), []);
});

test('legsFromVerdict cubre todos los mercados con cuota real y acepta MEDIA desde 0.60', () => {
    const pick = (market_key, selection, probability, market_odds, conviction = 'ALTA', line = null) => ({
        market_key, selection, probability, market_odds, conviction, line
    });
    const verdict = {
        mode: 'prematch', data_quality: 'complete',
        match: { matchId: 'multi', home: 'Local', away: 'Visita' },
        top_picks: [pick('1X2', 'HOME', 0.70, 1.80)],
        markets: {
            '1X2': { HOME: pick('1X2', 'HOME', 0.70, 1.80), DRAW: pick('1X2', 'DRAW', 0.62, 3.40, 'MEDIA') },
            BTTS: { YES: pick('BTTS', 'YES', 0.60, 1.95, 'MEDIA') },
            OVER_UNDER: { '2.5': {
                line: 2.5,
                OVER: pick('OVER_UNDER', 'OVER', 0.66, 1.90, 'ALTA', 2.5),
                UNDER: pick('OVER_UNDER', 'UNDER', 0.61, null, 'MEDIA', 2.5)
            } }
        }
    };
    const legs = legsFromVerdict(verdict);
    assert.deepEqual(legs.map(item => `${item.market_key}:${item.selection}`), [
        '1X2:HOME', '1X2:DRAW', 'BTTS:YES', 'OVER_UNDER:OVER'
    ]);
    assert.equal(legs[1].conviction, 'MEDIA');
});

test('DNB, ambos equipos anotan y goles con cuotas verificadas pueden formar una combinada', () => {
    const verdictFor = (matchId, market_key, selection, probability, market_odds, extra = {}) => ({
        mode: 'prematch',
        data_quality: 'complete',
        match: { matchId, home: `Local ${matchId}`, away: `Visita ${matchId}` },
        markets: {
            [market_key]: {
                [selection]: {
                    market_key, selection,
                    line: market_key === 'OVER_UNDER' ? 2.5 : 0,
                    probability, market_odds, conviction: 'ALTA', ...extra
                }
            }
        }
    });
    const candidates = [
        ...legsFromVerdict(verdictFor('dnb', 'DNB', 'HOME', 0.80, 1.62)),
        ...legsFromVerdict(verdictFor('btts', 'BTTS', 'YES', 0.72, 1.88)),
        ...legsFromVerdict(verdictFor('totals', 'OVER_UNDER', 'OVER', 0.69, 2.02))
    ];
    const tickets = buildTickets(candidates);
    assert.ok(tickets.some(ticket => ticket.legs.some(item => item.market_key === 'DNB')
        && ticket.legs.some(item => item.market_key === 'BTTS')));
    assert.deepEqual(legsFromVerdict(verdictFor('missing', 'DNB', 'HOME', 0.80, null)), []);
});
