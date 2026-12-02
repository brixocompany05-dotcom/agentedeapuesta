'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ESPN = require('../src/providers/espn_cliente');
const FIVE_DOLLAR = require('../src/providers/five_dollar_cliente');
const collector = require('../src/live/collector');

function stat(name, value) {
    return { name, value, displayValue: String(value) };
}

function team(id, name, score, homeAway) {
    return { id: String(id), homeAway, score: String(score), team: { id: String(id), displayName: name } };
}

test('ESPN prematch context normalizes standings, recent split, H2H and opening odds', async () => {
    const now = Date.now();
    const schedule = id => ({
        events: [
            {
                id: `${id}-official`,
                date: new Date(now - 86400000).toISOString(),
                name: 'League match',
                competitions: [{
                    status: { type: { completed: true, state: 'post' } },
                    competitors: [
                        team(id, 'Current Team', 2, 'home'),
                        team('opponent', 'Opponent', 1, 'away')
                    ]
                }]
            },
            {
                id: `${id}-friendly`,
                date: new Date(now - 2 * 86400000).toISOString(),
                name: 'International Friendly',
                competitions: [{
                    status: { type: { completed: true, state: 'post' } },
                    competitors: [
                        team(id, 'Current Team', 5, 'home'),
                        team('other', 'Other', 0, 'away')
                    ]
                }]
            }
        ]
    });
    const summary = {
        header: {
            league: { slug: 'eng.1' },
            competitions: [{
                date: new Date(now + 86400000).toISOString(),
                status: { type: { state: 'pre', detail: 'Scheduled' } },
                competitors: [
                    team('363', 'Home FC', 0, 'home'),
                    team('384', 'Away FC', 0, 'away')
                ]
            }]
        },
        seasonseries: [{
            events: [{
                status: { type: { completed: true } },
                competitors: [team('363', 'Home FC', 2, 'home'), team('384', 'Away FC', 1, 'away')]
            }, {
                status: { type: { completed: true } },
                competitors: [team('384', 'Away FC', 0, 'home'), team('363', 'Home FC', 0, 'away')]
            }, {
                status: { type: { completed: true } },
                competitors: [team('363', 'Home FC', 1, 'home'), team('384', 'Away FC', 1, 'away')]
            }]
        }],
        odds: [{
            provider: { name: 'Testbook' },
            moneyline: {
                home: { open: { odds: '-120' } },
                draw: { open: { odds: '+230' } },
                away: { open: { odds: '+300' } }
            },
            total: {
                over: { open: { odds: '-110', line: 2.5 } },
                under: { open: { odds: '-110', line: 2.5 } }
            },
            overUnder: 2.5
        }]
    };
    const standings = {
        children: [{
            standings: {
                entries: ['363', '384', 'other'].map((id, index) => ({
                    team: { id, displayName: id },
                    stats: [
                        stat('rank', index + 1), stat('points', 30 - index),
                        stat('gamesPlayed', 12), stat('wins', 8),
                        stat('ties', 2), stat('losses', 2),
                        stat('pointsFor', 24 - index), stat('pointsAgainst', 10 + index),
                        stat('pointDifferential', 14 - index)
                    ]
                }))
            }
        }]
    };
    const fetchImpl = async url => {
        const value = String(url).includes('/summary?')
            ? summary
            : String(url).includes('/standings') ? standings
                : String(url).includes('/teams/363/') ? schedule('363')
                    : schedule('384');
        return { ok: true, status: 200, json: async () => value };
    };
    const context = await ESPN.fetchPrematchContext({
        matchId: '401879222',
        leagueSlug: 'eng.1',
        homeTeamId: '363',
        awayTeamId: '384'
    }, { fetchImpl });
    assert.equal(context.standings.home.pointsFor, 24);
    assert.equal(context.standings.away.pointsAgainst, 11);
    assert.equal(context.forms.home.matches, 1);
    assert.equal(context.forms.home.goalsFor, 2);
    assert.equal(context.forms.home.officialFilterDegraded, true);
    assert.equal(context.h2h.total, 3);
    assert.equal(context.h2h.homeWins, 1);
    assert.equal(context.h2h.draws, 2);
    assert.equal(context.h2h.bttsPct, 0.6667);
    assert.ok(context.openingOdds.H > 1);
    assert.equal(context.openingOdds.line, 2.5);
    assert.equal(context.dataQuality, 'partial');
    assert.equal(context.sourceFlags.officialCompetitionFilterDegraded, true);
});

test('FiveDollar odds response exposes all published and derived markets without extra requests', () => {
    const normalized = FIVE_DOLLAR.normalizarCuotasFiveDollar({
        bookmakers: [{
            name: 'Bookie',
            slug: 'bookie',
            odds: {
                '1x2': {
                    opening: { home: 2.1, draw: 3.2, away: 3.6 },
                    closing: { home: 2, draw: 3.3, away: 3.8 },
                    inplay: { home: 1.8, draw: 3.4, away: 5 }
                },
                goal_line: { inplay: { line: 2.5, over: 1.9, under: 1.9 } },
                goal_line_fixed: [{
                    line: 1.5,
                    opening: { over: 1.35, under: 3.2 },
                    closing: { over: 1.4, under: 3 },
                    inplay: { over: 1.5, under: 2.6 }
                }, {
                    line: 3.5,
                    inplay: { over: 2.4, under: 1.55 }
                }],
                goal_line_half: { inplay: { line: 0.5, over: 2.8, under: 1.4 } },
                btts: {
                    opening: { yes: 1.8, no: 2 },
                    closing: { yes: 1.75, no: 2.05 }
                }
            }
        }]
    });
    const markets = normalized.markets;
    assert.ok(markets.some(row => row.market_key === '1X2' && row.selection === 'home' && row.phase === 'inplay'));
    assert.ok(markets.some(row => row.market_key === 'DOUBLE_CHANCE' && row.selection === '1x' && row.derived));
    assert.ok(markets.some(row => row.market_key === 'DNB' && row.selection === 'away' && row.derived));
    assert.ok(markets.some(row => row.market_key === 'BTTS' && row.selection === 'yes'));
    assert.ok(markets.some(row => row.market_key === 'OVER_UNDER' && row.line === 3.5 && row.selection === 'over'));
    assert.ok(markets.some(row => row.market_key === 'HT_UNDER_0_5' && row.selection === 'under'));
    const snapshotRows = collector.buildMarketRows({
        snapshot_id: 'snapshot-1',
        match_id: '401',
        score_home: 1,
        score_away: 0,
        captured_at_utc: new Date().toISOString()
    }, { cuotas: { markets, capturadoEn: new Date().toISOString(), live: null } });
    assert.ok(snapshotRows.some(row => row.market_key === '1X2'));
    assert.ok(snapshotRows.some(row => row.market_key === 'DOUBLE_CHANCE' && row.derived === 1));
    assert.ok(snapshotRows.some(row => row.market_key === 'OVER_UNDER' && row.line === 3.5));
    assert.ok(snapshotRows.some(row => row.market_key === 'HT_UNDER_0_5'));
});
