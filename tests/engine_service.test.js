'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../src/engine/service');

function context(matchId, state = 'pre') {
    return {
        match: {
            matchId,
            leagueSlug: 'eng.1',
            state,
            minute: 0,
            scoreHome: 0,
            scoreAway: 0,
            home: { id: '363', name: 'Arsenal' },
            away: { id: '384', name: 'Crystal Palace' }
        },
        standings: {
            home: { gamesPlayed: 12, pointsFor: 24, pointsAgainst: 9 },
            away: { gamesPlayed: 12, pointsFor: 13, pointsAgainst: 20 },
            entries: [
                { gamesPlayed: 12, pointsFor: 24, pointsAgainst: 9 },
                { gamesPlayed: 12, pointsFor: 13, pointsAgainst: 20 },
                { gamesPlayed: 12, pointsFor: 19, pointsAgainst: 15 }
            ]
        },
        forms: {
            home: { matches: 8, splitCasa: { pj: 5, gf: 2, gc: 0.8 } },
            away: { matches: 8, splitFuera: { pj: 5, gf: 0.8, gc: 1.6 } }
        },
        h2h: { total: 3, gfHome: 1.7, gfAway: 0.7 },
        openingOdds: { H: 1.8, D: 3.5, A: 4.5, Over: 1.9, Under: 1.9, line: 2.5 },
        dataQuality: 'complete',
        sourceFlags: { summary: true, standings: true, homeSchedule: true, awaySchedule: true },
        rawSummary: { test: true }
    };
}

test('analyzeMatch returns a consistent prematch multimarket verdict', async () => {
    const result = await service.analyzeMatch({ matchId: '401879222', leagueSlug: 'eng.1' }, {
        espn: { fetchPrematchContext: async () => context('401879222') }
    });
    assert.equal(result.mode, 'prematch');
    assert.equal(result.model_version, 'multimarket-v1');
    assert.ok(result.expected_goals.home > result.expected_goals.away);
    assert.ok(result.markets['1X2'].HOME);
    assert.ok(result.markets.DOUBLE_CHANCE['1X']);
    assert.ok(result.markets.DNB.HOME);
    assert.ok(result.markets.BTTS.YES);
    assert.ok(result.markets.OVER_UNDER['2.5'].OVER);
    assert.ok(result.reasons.length >= 2 && result.reasons.length <= 3);
});

test('analyzeMatch refuses recommendations when no usable prior data exists', async () => {
    const result = await service.analyzeMatch({ matchId: 'without-data' }, {
        espn: {
            fetchPrematchContext: async () => ({
                match: { matchId: 'without-data', state: 'pre' },
                dataQuality: 'complete',
                standings: {},
                sourceFlags: {}
            })
        }
    });
    assert.equal(result.data_quality, 'minimal');
    assert.equal(result.top_picks.length, 0);
    assert.ok(Object.values(result.markets['1X2']).every(pick => pick.conviction === 'DESCARTAR'));
});

test('analyzeMatch uses the live snapshot and discards a decided match', async () => {
    let options;
    const result = await service.analyzeMatch({ matchId: 'live-1', leagueSlug: 'eng.1' }, {
        espn: {
            fetchPrematchContext: async () => context('live-1', 'in'),
            obtenerResumenEnVivoESPN: async (_id, receivedOptions) => {
                options = receivedOptions;
                return {
                    minuto: 75,
                    local: { goles: 3, rojas: 0 },
                    visitante: { goles: 0, rojas: 0 },
                    statsL: { shotsOnTarget: 6, possessionPct: 62, dangerousAttacks: 30 },
                    statsV: { shotsOnTarget: 1, possessionPct: 38, dangerousAttacks: 9 },
                    telemetriaDisponible: true,
                    cuotas: { markets: [] }
                };
            }
        }
    });
    assert.equal(options.usarFiveDollar, true);
    assert.equal(result.mode, 'live');
    assert.equal(result.match.score.home, 3);
    assert.equal(result.match.minute, 75);
    assert.equal(result.top_picks.length, 0);
});

test('analyzeTodayMatches skips finished fixtures', async () => {
    const espn = {
        obtenerPartidosPorFecha: async () => [
            { id: 'scheduled', ligaId: 'eng.1', local: { id: '363' }, visitante: { id: '384' }, esFinal: false },
            { id: 'finished', ligaId: 'eng.1', local: { id: '363' }, visitante: { id: '384' }, esFinal: true }
        ],
        fetchPrematchContext: async ({ matchId }) => context(matchId)
    };
    const result = await service.analyzeTodayMatches({ date: '2026-11-28' }, { espn });
    assert.equal(result.scanned, 1);
    assert.equal(result.matches.every(match => match.match_id === 'scheduled'), true);
});
