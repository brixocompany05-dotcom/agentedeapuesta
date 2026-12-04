'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const service = require('../src/engine/service');
const database = require('../src/db/db');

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

test('analyzeMatch keeps ESPN analysis when the 5Dollar odds catalog fails', async () => {
    let providerOptions;
    let fiveDollarOptions;
    const result = await service.analyzeMatch({ matchId: 'odds-failure', leagueSlug: 'eng.1' }, {
        espn: {
            fetchPrematchContext: async (_input, options) => {
                providerOptions = options;
                return context('odds-failure');
            }
        },
        fiveDollar: {
            obtenerFiveDollarApiKey: () => 'test-key',
            async obtenerFixturesHoy({ opts }) {
                fiveDollarOptions = opts;
                throw new Error('odds timeout');
            }
        }
    });
    assert.equal(providerOptions.timeoutMs, 4500);
    assert.equal(providerOptions.fiveDollarTimeoutMs, 4500);
    assert.equal(fiveDollarOptions.timeoutMs, 4500);
    assert.equal(result.mode, 'prematch');
    assert.ok(result.top_picks.length > 0);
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
        },
        fiveDollar: { obtenerFiveDollarApiKey: () => '' }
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

test('persistPrematchPredictions guarda todos los mercados, calcula cuota justa y deduplica', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-prematch-predictions-'));
    const dbPath = path.join(dir, 'prematch.sqlite');
    const now = Date.now();
    const pick = (market_key, selection, probability, line = null, market_odds = null) => ({
        market_key, selection, probability, line, market_odds, conviction: 'ALTA'
    });
    const verdict = {
        match_id: 'prematch-100',
        mode: 'prematch',
        model_version: 'multimarket-v1',
        data_quality: 'complete',
        match: {
            leagueSlug: 'eng.1',
            home: 'Arsenal',
            away: 'Chelsea',
            kickoff: new Date(now + 24 * 60 * 60 * 1000).toISOString()
        },
        markets: {
            '1X2': {
                HOME: pick('1X2', 'HOME', 0.55, null, 2),
                DRAW: pick('1X2', 'DRAW', 0.25, null, 3.8),
                AWAY: pick('1X2', 'AWAY', 0.20, null, 4.5)
            },
            DNB: {
                HOME: pick('DNB', 'HOME', 0.68, null, 1.48),
                AWAY: pick('DNB', 'AWAY', 0.32, null, 2.9)
            },
            BTTS: {
                YES: pick('BTTS', 'YES', 0.61, null, 1.75),
                NO: pick('BTTS', 'NO', 0.39, null, 2.05)
            },
            OVER_UNDER: {
                '2.5': {
                    OVER: pick('OVER_UNDER', 'OVER', 0.57, 2.5, 1.85),
                    UNDER: pick('OVER_UNDER', 'UNDER', 0.43, 2.5, 2.0)
                }
            }
        },
        available_market_odds: {
            markets: [
                ['1X2', 'HOME', 0, 2], ['1X2', 'DRAW', 0, 3.8], ['1X2', 'AWAY', 0, 4.5],
                ['DNB', 'HOME', 0, 1.48], ['DNB', 'AWAY', 0, 2.9],
                ['BTTS', 'YES', 0, 1.75], ['BTTS', 'NO', 0, 2.05],
                ['OVER_UNDER', 'OVER', 2.5, 1.85], ['OVER_UNDER', 'UNDER', 2.5, 2.0]
            ].map(([market_key, selection, line, price]) => ({ market_key, selection, line, price }))
        }
    };
    const analyzed = [{
        fixture: { id: 'prematch-100', ligaId: 'eng.1', local: { nombre: 'Arsenal' }, visitante: { nombre: 'Chelsea' } },
        verdict
    }];
    let schemaReadyCalls = 0;
    const batchSizes = [];
    const db = {
        ...database,
        async ensureSchemaReady() { schemaReadyCalls++; return true; },
        async insertPrematchPredictionsBatch(conn, rows) {
            batchSizes.push(rows.length);
            return database.insertPrematchPredictionsBatch(conn, rows);
        },
        openDb: () => database.openDb({ dbPath })
    };
    try {
        const first = await service.persistPrematchPredictions(analyzed, { db, now: () => now });
        const second = await service.persistPrematchPredictions(analyzed, { db, now: () => now + 1000 });
        assert.equal(first.candidates, 9);
        assert.equal(first.inserted, 9);
        assert.equal(second.candidates, 9);
        assert.equal(second.inserted, 0);
        assert.deepEqual(batchSizes, [9, 9]);
        assert.equal(schemaReadyCalls, 2);

        const conn = await database.openDb({ dbPath });
        try {
            const rows = await database.query(conn,
                'SELECT market, selection, line, line_key, probability, odds, fair_odds_market, status FROM prematch_predictions ORDER BY market, selection');
            assert.equal(rows.rows.length, 9);
            const home = rows.rows.find(row => row.market === '1X2' && row.selection === 'HOME');
            assert.equal(Number(home.line_key), -1);
            assert.equal(Number(home.odds), 2);
            assert.equal(Number(home.fair_odds_market), 1.97076);
            assert.equal(home.status, 'open');
            const over = rows.rows.find(row => row.market === 'OVER_UNDER' && row.selection === 'OVER');
            assert.equal(Number(over.line_key), Number(over.line));
        } finally {
            await conn.close();
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
