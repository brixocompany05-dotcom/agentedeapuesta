'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ESPN = require('../src/providers/espn_cliente');
const FIVE_DOLLAR = require('../src/providers/five_dollar_cliente');
const collector = require('../src/live/collector');
const service = require('../src/engine/service');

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
            ...[1, 2, 3].map((daysAgo, index) => ({
                id: `${id}-official-${index}`,
                date: new Date(now - daysAgo * 86400000).toISOString(),
                name: 'League match',
                season: { displayName: '2026-27 English Premier League' },
                seasonType: { name: '2026-27 English Premier League' },
                status: 'post',
                statusType: { completed: true, state: 'post' },
                competitions: [{}],
                competitors: [
                    team(id, 'Current Team', index + 1, 'home'),
                    team('opponent', 'Opponent', 1, 'away')
                ]
            })),
            {
                id: `${id}-friendly`,
                date: new Date(now - 4 * 86400000).toISOString(),
                name: 'International Friendly',
                season: { displayName: '2026 Club Friendly' },
                seasonType: { name: 'Club Friendly' },
                statusType: { completed: true, state: 'post' },
                competitors: [
                    team(id, 'Current Team', 5, 'home'),
                    team('other', 'Other', 0, 'away')
                ]
            }
        ]
    });
    const h2hEvent = (homeId, homeScore, awayId, awayScore, id) => ({
        id,
        status: 'post',
        statusType: { completed: true, state: 'post' },
        competitionName: 'English Premier League',
        competitors: [
            team(homeId, homeId, homeScore, 'home'),
            team(awayId, awayId, awayScore, 'away')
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
            summary: 'CHE leads series 2-0-3',
            totalCompetitions: 5,
            events: [
                h2hEvent('384', 1, '363', 3, '740820'),
                h2hEvent('363', 0, '384', 0, '740603'),
                h2hEvent('384', 1, '363', 1, '704478'),
                h2hEvent('363', 1, '384', 1, '704301'),
                h2hEvent('384', 1, '363', 3, '671267')
            ]
        }],
        odds: [{
            provider: { name: 'Testbook' },
            moneyline: {
                home: { open: { odds: '-120' } },
                draw: { open: { odds: '+230' } },
                away: { open: { odds: '+300' } }
            },
            total: {
                over: { open: { odds: '-110', line: 'o2.5' } },
                under: { open: { odds: '-110', line: 'u2.5' } }
            },
            overUnder: 3.5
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
    const requestedUrls = [];
    const fetchImpl = async url => {
        requestedUrls.push(String(url));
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
    assert.equal(context.forms.home.matches, 3);
    assert.equal(context.forms.home.goalsFor, 2);
    assert.equal(context.forms.home.officialFilterDegraded, false);
    assert.equal(context.h2h.total, 5);
    assert.equal(context.h2h.homeWins, 2);
    assert.equal(context.h2h.draws, 3);
    assert.equal(context.h2h.awayWins, 0);
    assert.equal(context.h2h.goalsAverage, 2.4);
    assert.equal(context.h2h.bttsPct, 0.8);
    assert.equal(context.sourceFlags.h2h, true);
    assert.ok(context.openingOdds.H > 1);
    assert.equal(context.openingOdds.line, 2.5);
    assert.equal(context.dataQuality, 'complete');
    assert.equal(context.sourceFlags.officialCompetitionFilterDegraded, false);

    requestedUrls.length = 0;
    const analysisWithoutTeamIds = await service.analyzeMatch({
        matchId: '401879222',
        leagueSlug: 'eng.1'
    }, {
        espn: ESPN,
        providerOptions: { fetchImpl }
    });
    assert.equal(analysisWithoutTeamIds.data_quality, 'complete');
    assert.equal(analysisWithoutTeamIds.source_flags.homeSchedule, true);
    assert.equal(analysisWithoutTeamIds.source_flags.awaySchedule, true);
    assert.ok(analysisWithoutTeamIds.reasons.some(reason => /Forma reciente \([1-9]\d*\/[1-9]\d* partidos\)/.test(reason)));
    assert.ok(requestedUrls.some(url => url.includes('/teams/363/schedule')));
    assert.ok(requestedUrls.some(url => url.includes('/teams/384/schedule')));

    summary.seasonseries = [];
    const withoutH2H = await ESPN.fetchPrematchContext({
        matchId: '401879222',
        leagueSlug: 'eng.1',
        homeTeamId: '363',
        awayTeamId: '384'
    }, { fetchImpl });
    assert.equal(withoutH2H.h2h.total, 0);
    assert.equal(withoutH2H.sourceFlags.h2h, false);
    assert.equal(withoutH2H.dataQuality, 'complete');
});

test('ESPN live boxscore fields, cup form without standings, and 5Dollar team names are recognized', async () => {
    const now = Date.now();
    const homeId = '9001';
    const awayId = '9002';
    const teamSchedule = (teamId, isHome) => ({
        events: Array.from({ length: 5 }, (_, index) => {
            const home = isHome
                ? team(teamId, 'Bayer 04 Leverkusen', 2, 'home')
                : team(`opponent-${index}`, 'Opponent', 0, 'home');
            const away = isHome
                ? team(`opponent-${index}`, 'Opponent', 0, 'away')
                : team(teamId, 'RB Leipzig', 1, 'away');
            return {
                id: `${teamId}-cup-${index}`,
                date: new Date(now - (index + 2) * 86400000).toISOString(),
                statusType: { completed: true, state: 'post' },
                competitions: [{
                    status: { type: { completed: true, state: 'post' } },
                    competitors: [home, away]
                }]
            };
        })
    });
    const summary = {
        header: {
            league: { slug: 'ger.dfb_pokal', name: 'German Cup' },
            competitions: [{
                date: new Date().toISOString(),
                name: 'Quarterfinal',
                status: { type: { state: 'in', detail: "65'" } },
                competitors: [
                    team(homeId, 'Bayer 04 Leverkusen', 2, 'home'),
                    team(awayId, 'RB Leipzig', 1, 'away')
                ]
            }]
        },
        boxscore: {
            teams: [
                { team: { id: homeId }, statistics: [
                    stat('possessionPct', 58), stat('totalShots', 14), stat('shotsOnTarget', 6),
                    stat('wonCorners', 5), stat('foulsCommitted', 9)
                ] },
                { team: { id: awayId }, statistics: [
                    stat('possessionPct', 42), stat('totalShots', 8), stat('shotsOnTarget', 3),
                    stat('wonCorners', 2), stat('foulsCommitted', 11)
                ] }
            ]
        }
    };
    const fetchImpl = async url => {
        const address = String(url);
        const payload = address.includes('/summary?')
            ? summary
            : address.includes('/standings')
                ? { children: [{ standings: { entries: [] } }] }
                : address.includes(`/teams/${homeId}/`)
                    ? teamSchedule(homeId, true)
                    : teamSchedule(awayId, false);
        return { ok: true, status: 200, json: async () => payload };
    };
    const context = await ESPN.fetchPrematchContext({
        matchId: 'live-cup-1',
        leagueSlug: 'ger.dfb_pokal'
    }, { fetchImpl });
    assert.equal(context.dataQuality, 'complete');
    assert.equal(context.sourceFlags.cupWithoutStandings, true);
    assert.equal(context.forms.home.matches, 5);
    assert.equal(context.forms.away.matches, 5);

    const live = await ESPN.obtenerResumenEnVivoESPN('live-cup-1', {
        summaryData: summary,
        usarFiveDollar: false
    });
    assert.equal(live.scoreAvailable, true);
    assert.equal(live.statsL.totalShots, 14);
    assert.equal(live.statsL.shotsOnTarget, 6);
    assert.equal(live.statsL.possessionPct, 58);
    assert.equal(live.statsL.wonCorners, 5);
    assert.equal(live.statsL.foulsCommitted, 9);
    assert.equal(live.statsAvailability.totalShots, true);
    assert.equal(live.statsAvailability.shotsOnTarget, true);
    assert.equal(live.statsAvailability.corners, true);
    assert.equal(live.statsAvailability.possession, true);

    assert.equal(FIVE_DOLLAR.coincideEquipo('Bayer 04 Leverkusen', 'Leverkusen'), true);
    assert.equal(FIVE_DOLLAR.coincideEquipo('RB Leipzig', 'Leipzig'), true);
    assert.equal(FIVE_DOLLAR.coincideEquipo('Atlético Madrid', 'Atletico Madrid'), true);
});

test('ESPN resolves a canonical league when the scoreboard supplies a season slug', async () => {
    const requestedUrls = [];
    const fetchImpl = async url => {
        requestedUrls.push(String(url));
        if (String(url).includes('/summary?')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    header: {
                        league: { slug: 'eng.1' },
                        competitions: [{
                            competitors: [
                                team('363', 'Home FC', 0, 'home'),
                                team('384', 'Away FC', 0, 'away')
                            ]
                        }]
                    }
                })
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => String(url).includes('/standings')
                ? { children: [{ standings: { entries: [] } }] }
                : { events: [] }
        };
    };
    const context = await ESPN.fetchPrematchContext({
        matchId: '401879222',
        leagueSlug: '2026-27-english-premier-league',
        homeTeamId: '363',
        awayTeamId: '384'
    }, { fetchImpl });
    assert.ok(requestedUrls.some(url => url.includes('/soccer/all/summary?event=401879222')));
    assert.ok(requestedUrls.some(url => url.includes('/soccer/eng.1/standings')));
    assert.equal(context.match.leagueSlug, 'eng.1');
});

test('ESPN prematch context applies a bounded timeout to each HTTP request', async () => {
    const options = [];
    await ESPN.fetchPrematchContext({
        matchId: 'timeout-context',
        leagueSlug: 'eng.1',
        homeTeamId: '363',
        awayTeamId: '384'
    }, {
        timeoutMs: 2500,
        fetchImpl: async (_url, requestOptions) => {
            options.push(requestOptions);
            return { ok: true, status: 200, json: async () => ({}) };
        }
    });
    assert.ok(options.length >= 1);
    assert.ok(options.every(item => item.signal instanceof AbortSignal));
    assert.ok(options.every(item => item.signal.aborted === false));
});

test('ESPN scoreboard requests have a bounded timeout', async () => {
    let requestOptions;
    await ESPN.obtenerPartidosPorFecha('2026-12-02', {
        fetchImpl: async (_url, options) => {
            requestOptions = options;
            return { ok: true, json: async () => ({ events: [] }) };
        }
    });
    assert.ok(requestOptions.signal instanceof AbortSignal);
    assert.equal(requestOptions.signal.aborted, false);
});

test('global scoreboard resolves real competition metadata instead of round names', async () => {
    const events = [
        {
            id: '991201',
            uid: 's:600~l:991~e:991201~c:991201',
            date: '2026-12-02T18:00:00Z',
            season: { slug: 'round-of-16' },
            status: { type: { state: 'pre', completed: false } },
            competitions: [{
                competitors: [
                    { homeAway: 'home', team: { id: '10', displayName: 'Leverkusen' } },
                    { homeAway: 'away', team: { id: '11', displayName: 'Leipzig' } }
                ]
            }]
        },
        {
            id: '991202',
            uid: 's:600~l:992~e:991202~c:991202',
            date: '2026-12-02T19:00:00Z',
            season: { slug: 'second-round' },
            status: { type: { state: 'pre', completed: false } },
            competitions: [{
                competitors: [
                    { homeAway: 'home', team: { id: '12', displayName: 'Ceuta' } },
                    { homeAway: 'away', team: { id: '13', displayName: 'Cádiz' } }
                ]
            }]
        },
        {
            id: '991203',
            uid: 's:600~l:993~e:991203~c:991203',
            date: '2026-12-02T20:00:00Z',
            season: { slug: 'final' },
            status: { type: { state: 'pre', completed: false } },
            competitions: [{
                competitors: [
                    { homeAway: 'home', team: { id: '14', displayName: 'Home' } },
                    { homeAway: 'away', team: { id: '15', displayName: 'Away' } }
                ]
            }]
        }
    ];
    const summaries = {
        '991201': { slug: 'ger.dfb_pokal', name: 'German Cup' },
        '991202': { slug: 'esp.copa_del_rey', name: 'Spanish Copa del Rey' },
        '991203': { slug: 'cup.final', name: 'Final' }
    };
    const fetchImpl = async url => {
        const requestUrl = String(url);
        if (requestUrl.includes('/scoreboard?')) {
            return { ok: true, json: async () => ({ events }) };
        }
        const eventId = new URL(requestUrl).searchParams.get('event');
        const league = summaries[eventId];
        return {
            ok: true,
            json: async () => ({ header: { league } })
        };
    };
    const fixtures = await ESPN.obtenerPartidosPorFecha('2026-12-02', {
        fetchImpl,
        logger: { error() {} }
    });

    assert.deepEqual(fixtures.map(({ ligaId, ligaNombre }) => [ligaId, ligaNombre]), [
        ['ger.dfb_pokal', 'German Cup'],
        ['esp.copa_del_rey', 'Spanish Copa del Rey'],
        [null, 'Competencia no disponible']
    ]);
    assert.ok(fixtures.every(item => !/round|phase|play in|final/i.test(item.ligaNombre)));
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
