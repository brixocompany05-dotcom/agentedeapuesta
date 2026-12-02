'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const collector = require('../src/live/collector');

const SEASON_SLUGS = {
    '2026-27-english-premier-league': 'eng.1',
    '2026-27-laliga': 'esp.1',
    '2026-27-italian-serie-a': 'ita.1',
    '2026-27-german-bundesliga': 'ger.1',
    '2026-27-french-ligue-1': 'fra.1',
    '2026-27-uefa-champions-league': 'uefa.champions',
    '2026-27-uefa-europa-league': 'uefa.europa',
    '2026-27-uefa-europa-conference-league': 'uefa.europa.conf',
    '2026-27-dutch-eredivisie': 'ned.1',
    '2026-27-portuguese-primeira-liga': 'por.1',
    '2026-27-english-league-championship': 'eng.2',
    '2026-27-brazilian-serie-a': 'bra.1',
    '2026-27-argentine-liga-profesional': 'arg.1',
    '2026-27-mexican-liga-mx': 'mex.1',
    '2026-27-major-league-soccer': 'usa.1',
    '2026-27-colombian-primera-a': 'col.1',
    '2026-27-chilean-primera-division': 'chi.1',
    '2026-27-copa-libertadores': 'conmebol.libertadores',
    '2026-27-copa-sudamericana': 'conmebol.sudamericana',
    '2026-27-belgian-pro-league': 'bel.1',
    '2026-27-turkish-super-lig': 'tur.1',
    '2026-27-scottish-premiership': 'sco.1'
};

test('canonicaliza todos los slugs de temporada de P1/P2', () => {
    for (const [slug, expected] of Object.entries(SEASON_SLUGS)) {
        assert.equal(collector.canonicalLeagueId(slug), expected, slug);
        assert.equal(collector.canonicalLeagueId(expected), expected, expected);
        assert.ok(collector.priorityOf(slug) <= 2, `${slug} debe ser elegible`);
    }
});

test('dedupe: global con slug de temporada pierde contra fallback canónico', () => {
    const globalEvent = {
        id: '401875019',
        ligaId: '2026-27-italian-serie-a',
        ligaNombre: '2026-27-italian-serie-a',
        estado: "11'",
        local: { nombre: 'Cagliari', goles: 0 },
        visitante: { nombre: 'AC Milan', goles: 0 }
    };
    const fallbackEvent = {
        ...globalEvent,
        ligaId: 'ita.1',
        ligaNombre: 'Serie A'
    };
    const merged = collector.mergeLiveCandidates([globalEvent], [fallbackEvent]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].ligaId, 'ita.1');
    assert.equal(merged[0].ligaNombre, 'Serie A');
    assert.equal(collector.priorityOf(merged[0].ligaId), 1);
    assert.equal(collector.isEligible(merged[0]), true);
});

test('dedupe: si el global no se puede canonicalizar, gana el fallback por prioridad', () => {
    const globalEvent = {
        id: 'regular-1',
        ligaId: 'regular-season',
        ligaNombre: 'regular-season',
        estado: "20'",
        local: { nombre: 'A', goles: 0 },
        visitante: { nombre: 'B', goles: 0 }
    };
    const fallbackEvent = { ...globalEvent, ligaId: 'ita.1', ligaNombre: 'Serie A' };
    assert.equal(collector.priorityOf(globalEvent.ligaId), 99);
    const merged = collector.mergeLiveCandidates([globalEvent], [fallbackEvent]);
    assert.equal(merged[0].ligaId, 'ita.1');
});

test('exclusión se aplica después de canonicalizar el slug de temporada', async () => {
    const prev = process.env.LA_EXCLUDED_LEAGUES;
    process.env.LA_EXCLUDED_LEAGUES = 'ita.1';
    try {
        const event = {
            id: 'excluded-1',
            ligaId: '2026-27-italian-serie-a',
            ligaNombre: '2026-27-italian-serie-a',
            estado: "11'",
            local: { nombre: 'Cagliari', goles: 0 },
            visitante: { nombre: 'AC Milan', goles: 0 }
        };
        assert.equal(collector.isExcluded(event), true);
        const selected = await collector.selectEligible([event], null);
        assert.equal(selected.length, 0);
    } finally {
        if (prev === undefined) delete process.env.LA_EXCLUDED_LEAGUES;
        else process.env.LA_EXCLUDED_LEAGUES = prev;
    }
});

test('canonicaliza el evento y actualiza el nombre de liga', () => {
    const ev = collector.canonicalizeEventLeague({
        id: 'x',
        ligaId: '2026-27-italian-serie-a',
        ligaNombre: '2026-27-italian-serie-a'
    });
    assert.equal(ev.ligaId, 'ita.1');
    assert.equal(ev.ligaNombre, 'Serie A');
});
