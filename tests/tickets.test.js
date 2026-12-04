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

test('calcula EV exacto con devolucion en DNB y lineas enteras sin inflar ventaja fantasma', () => {
    const { legExpectedReturn, combinationTotals } = require('../src/engine/tickets');
    // DNB: p_dnb = 0.75, draw = 0.28 => win = 0.54, odds = 1.60
    // EV exacto = 0.54 * 1.60 + 0.28 - 1 = 0.144 (vs naive 0.75 * 1.60 - 1 = 0.200)
    const dnbLeg = leg('m1', { market_key: 'DNB', probability: 0.75, push_probability: 0.28, odds: 1.60 });
    const cleanLeg = leg('m2', { market_key: '1X2', probability: 0.75, push_probability: 0, odds: 1.60 });
    assert.ok(Math.abs(legExpectedReturn(dnbLeg) - 1.144) < 1e-6);
    assert.ok(Math.abs(legExpectedReturn(cleanLeg) - 1.200) < 1e-6);

    const totals = combinationTotals([dnbLeg, cleanLeg]);
    const expectedExactEv = 1.144 * 1.200 - 1;
    assert.ok(Math.abs(totals.exact_ev - expectedExactEv) < 1e-5);
    assert.ok(totals.exact_ev < totals.combined_edge);
    assert.ok(totals.kelly_pct > 0 && totals.kelly_pct <= 3.0);
    assert.equal(totals.fair_total_odds, Number((1 / (0.75 * 0.75)).toFixed(2)));
});

test('rechaza patas podridas (EV < -18%), bloqueadas o cuotas extremas (>6.0) y prioriza tickets limpios +EV', () => {
    const { isUsableLeg } = require('../src/engine/tickets');
    assert.equal(isUsableLeg(leg('rotten', { odds: 1.12, probability: 0.65 })), false); // -27.2% EV
    assert.equal(isUsableLeg(leg('blocked', { odds: 1.85, probability: 0.72, blocked_reason: 'live_too_late' })), false);
    assert.equal(isUsableLeg(leg('lottery', { odds: 6.50, probability: 0.30 })), false);

    // Entre un ticket limpio de 2 patas ALTA (+EV ambas) y otro con pata negativa de arrastre, gana el limpio
    const legs = [
        leg('clean1', { odds: 1.62, probability: 0.69, conviction: 'ALTA' }), // +11.8%
        leg('clean2', { odds: 1.65, probability: 0.68, conviction: 'ALTA' }), // +12.2% => odds 2.673, EV +25.4%
        leg('drag1', { odds: 2.35, probability: 0.62, conviction: 'MEDIA' }), // +45.7% (outlier gap >22%)
        leg('drag2', { odds: 1.14, probability: 0.76, conviction: 'ALTA' })   // -13.4% rotten drag => odds 2.679
    ];
    const tickets = buildTickets(legs);
    const eq = tickets.find(t => t.profile === 'equilibrado');
    assert.ok(eq);
    assert.deepEqual(eq.legs.map(l => l.match_id).sort(), ['clean1', 'clean2']);
    assert.ok(eq.min_leg_edge > 0.10);
});

test('amortigua cuotas sospechosamente infladas frente al mercado y diversifica ante empates cercanos', () => {
    const { credibleLegReturn } = require('../src/engine/tickets');
    // Cuota sospechosa 3.80 (implícita 26.3%) vs modelo 75% (brecha +48.7 pts) queda acotada
    const suspect = leg('stale', { odds: 3.80, probability: 0.75 });
    assert.ok(credibleLegReturn(suspect) <= 1.45);

    // Con dos pares frescos equivalentes en la misma banda, el segundo perfil diversifica partidos
    const freshLegs = [
        leg('m1', { odds: 1.40, probability: 0.78 }),
        leg('m2', { odds: 1.42, probability: 0.77 }),
        leg('m3', { odds: 1.40, probability: 0.78 }),
        leg('m4', { odds: 1.42, probability: 0.77 })
    ];
    const twoProfiles = [
        { key: 'p1', name: 'Perfil 1', min_odds: 1.80, max_odds: 2.10, min_selections: 2, max_selections: 2, min_probability: 0.45 },
        { key: 'p2', name: 'Perfil 2', min_odds: 1.80, max_odds: 2.10, min_selections: 2, max_selections: 2, min_probability: 0.45 }
    ];
    const tickets = buildTickets(freshLegs, { profiles: twoProfiles });
    assert.equal(tickets.length, 2);
    const allIds = tickets.flatMap(t => t.legs.map(l => l.match_id));
    assert.equal(new Set(allIds).size, 4, 'debe diversificar los 4 partidos frescos entre perfiles equivalentes');
});

