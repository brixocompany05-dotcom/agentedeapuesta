'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimatePrematch } = require('../src/engine/prematch_model');
const { estimateLive } = require('../src/engine/live_model');
const { buildVerdict, classify, filterAvoidPicks } = require('../src/engine/verdict');
const { scoreMatrix } = require('../src/engine/score_matrix');
const service = require('../src/engine/service');
const { formatVerdict } = require('../src/telegram/formatter');
const ESPN = require('../src/providers/espn_cliente');
const FIVE_DOLLAR = require('../src/providers/five_dollar_cliente');
const { buildTickets, legsFromVerdict } = require('../src/engine/tickets');

const tableContext = (homeFor, homeAgainst, awayFor, awayAgainst, h2h = null) => ({
    dataQuality: 'complete',
    standings: {
        home: { gamesPlayed: 20, pointsFor: homeFor, pointsAgainst: homeAgainst },
        away: { gamesPlayed: 20, pointsFor: awayFor, pointsAgainst: awayAgainst },
        entries: [
            { gamesPlayed: 20, pointsFor: 30, pointsAgainst: 22 },
            { gamesPlayed: 20, pointsFor: homeFor, pointsAgainst: homeAgainst },
            { gamesPlayed: 20, pointsFor: awayFor, pointsAgainst: awayAgainst }
        ]
    },
    forms: { home: { splitCasa: { pj: 7, gf: 1.8, gc: 0.7 } }, away: { splitFuera: { pj: 7, gf: 0.8, gc: 1.6 } } },
    h2h
});

test('prematch 5Dollar enriches exact markets and still combines real-price selections', async () => {
    const fixture = {
        id: 'prematch-five-dollar-test',
        kickoff_ts: Date.parse('2026-12-20T15:00:00Z') / 1000,
        status: 'scheduled',
        teams: { home: { name: 'Local FC' }, away: { name: 'Visitante FC' } }
    };
    let listOptions;
    let oddsOptions;
    const context = {
        ...tableContext(45, 20, 31, 28),
        dataQuality: 'complete',
        sourceFlags: { homeSchedule: true, awaySchedule: true },
        openingOdds: { H: 2.1, D: 3.2, A: 3.5, Over: 1.9, Under: 1.9, line: 2.5 },
        match: {
            matchId: 'espn-prematch-five-dollar', state: 'pre',
            kickoff: '2026-12-20T15:00:00Z',
            home: { name: 'Local FC' }, away: { name: 'Visitante FC' }
        }
    };
    const analyzed = await service.analyzeMatch({ matchId: context.match.matchId }, {
        espn: { async fetchPrematchContext() { return context; } },
        fiveDollar: {
            obtenerFiveDollarApiKey: () => 'configured',
            async obtenerFixturesHoy(options) { listOptions = options; return [fixture]; },
            buscarFixtureEnLista: FIVE_DOLLAR.buscarFixtureEnLista,
            async obtenerCuotasMatch(_home, _away, options) {
                oddsOptions = options;
                return { markets: [
                    { market_key: '1X2', selection: 'home', line: 0, price: 2.25, phase: 'closing', derived: false },
                    { market_key: 'DNB', selection: 'home', line: 0, price: 1.62, phase: 'closing', derived: false },
                    { market_key: 'BTTS', selection: 'yes', line: 0, price: 1.88, phase: 'closing', derived: false },
                    { market_key: 'OVER_UNDER', selection: 'over', line: 2.5, price: 2.02, phase: 'closing', derived: false },
                    { market_key: 'DNB', selection: 'home', line: 0, price: 1.99, phase: 'closing', derived: true },
                    { market_key: 'BTTS', selection: 'no', line: 0, price: 2.04, phase: 'inplay', derived: false }
                ] };
            }
        }
    });
    assert.equal(listOptions.soloEnVivo, false);
    assert.equal(listOptions.fecha, '2026-12-20');
    assert.equal(listOptions.timeZone, 'America/Lima');
    assert.equal(oddsOptions.esEnVivo, false);
    assert.equal(oddsOptions.fixtureOverride, fixture);
    assert.equal(analyzed.five_dollar_diagnostics.key_present, true);
    assert.equal(analyzed.five_dollar_diagnostics.fixtures_count, 1);
    assert.equal(analyzed.five_dollar_diagnostics.fixture_matched, true);
    assert.ok(analyzed.five_dollar_diagnostics.odds_markets_count > 0);
    assert.equal(analyzed.mode, 'prematch');
    assert.equal(service.exactOddsForPick({ market_key: '1X2', selection: 'HOME' }, analyzed.available_market_odds), 2.25);
    assert.equal(service.exactOddsForPick({ market_key: 'DNB', selection: 'HOME' }, analyzed.available_market_odds), 1.62);
    assert.equal(service.exactOddsForPick({ market_key: 'BTTS', selection: 'YES' }, analyzed.available_market_odds), 1.88);
    assert.equal(service.exactOddsForPick({ market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5 }, analyzed.available_market_odds), 2.02);
    assert.equal(service.exactOddsForPick({ market_key: 'BTTS', selection: 'NO' }, analyzed.available_market_odds), null);

    const makeVerdict = (matchId, marketKey, selection, probability, price) => ({
        mode: 'prematch', data_quality: 'complete', match: { matchId, home: 'Local', away: 'Visita' },
        markets: { [marketKey]: { [selection]: {
            market_key: marketKey, selection, line: marketKey === 'OVER_UNDER' ? 2.5 : 0,
            probability, market_odds: price, conviction: 'ALTA'
        } } }
    });
    const legs = [
        ...legsFromVerdict(makeVerdict('dnb-match', 'DNB', 'HOME', 0.80, 1.62)),
        ...legsFromVerdict(makeVerdict('btts-match', 'BTTS', 'YES', 0.72, 1.88)),
        ...legsFromVerdict(makeVerdict('totals-match', 'OVER_UNDER', 'OVER', 0.69, 2.02))
    ];
    const tickets = buildTickets(legs);
    assert.ok(tickets.length > 0);
    assert.ok(tickets.some(ticket => ticket.legs.some(leg => leg.market_key === 'DNB')
        && ticket.legs.some(leg => leg.market_key === 'BTTS')));
});

test('5Dollar prematch fixtures and event odds use the ten-minute cache', async () => {
    let fixtureRequests = 0;
    let oddsRequests = 0;
    const requestRecords = [];
    const fixture = { id: 'pre-cache-fixture-2030', status: 'scheduled' };
    const fetchOverride = async (url, options) => {
        requestRecords.push({ url, headers: options.headers });
        if (url.includes('/fixtures?')) {
            fixtureRequests++;
            return { ok: true, json: async () => ({ success: 1, data: [fixture], pagination: { has_more: false } }) };
        }
        oddsRequests++;
        return { ok: true, json: async () => ({ success: 1, data: { bookmakers: [{
            slug: 'pinnacle', name: 'Pinnacle', odds: {
                '1x2': { opening: { home: 2.1, draw: 3.2, away: 3.4 }, closing: { home: 2, draw: 3.3, away: 3.5 } },
                dnb: { opening: { home: 1.62, away: 2.15 } },
                double_chance: { opening: { '1x': 1.28, x2: 1.72, '12': 1.36 } },
                btts: { opening: { yes: 1.85, no: 1.95 } },
                goal_line: { opening: { line: 2.5, over: 1.9, under: 1.9 } }
            }
        }] } }) };
    };
    const opts = { apiKeyOverride: 'cache-test-key', fetchOverride };
    await FIVE_DOLLAR.obtenerFixturesHoy({
        soloEnVivo: false, fecha: '2040-06-01', timeZone: 'America/Lima', opts
    });
    await FIVE_DOLLAR.obtenerFixturesHoy({
        soloEnVivo: false, fecha: '2040-06-01', timeZone: 'America/Lima', opts
    });
    const quoteOptions = { esEnVivo: false, fixtureOverride: fixture, opts };
    const [first, second] = await Promise.all([
        FIVE_DOLLAR.obtenerCuotasMatch('Local', 'Visita', quoteOptions),
        FIVE_DOLLAR.obtenerCuotasMatch('Local', 'Visita', quoteOptions)
    ]);
    const third = await FIVE_DOLLAR.obtenerCuotasMatch('Local', 'Visita', quoteOptions);
    assert.equal(fixtureRequests, 1);
    assert.equal(oddsRequests, 1);
    assert.equal(first, second);
    assert.equal(first, third);
    const catalogUrl = new URL(requestRecords[0].url);
    const startTime = Date.UTC(2040, 5, 1, 5) / 1000;
    assert.equal(catalogUrl.pathname, '/v1/fixtures');
    assert.equal(catalogUrl.searchParams.get('start_time'), String(startTime));
    assert.equal(catalogUrl.searchParams.get('end_time'), String(startTime + 86400));
    assert.equal(catalogUrl.searchParams.get('status'), 'scheduled');
    assert.equal(catalogUrl.searchParams.get('include'), 'odds');
    assert.equal(catalogUrl.searchParams.get('per_page'), '50');
    assert.equal(requestRecords[0].headers.Authorization, 'Bearer cache-test-key');
    assert.equal(requestRecords[0].headers.Accept, 'application/json');
    assert.ok(first.markets.some(item => item.market_key === 'BTTS' && item.phase === 'opening' && item.derived === false));
    assert.ok(first.markets.some(item => item.market_key === 'DNB' && item.selection === 'home'
        && item.phase === 'opening' && item.derived === false && item.price === 1.62));
    assert.ok(first.markets.some(item => item.market_key === 'DOUBLE_CHANCE' && item.selection === '1x'
        && item.phase === 'opening' && item.derived === false && item.price === 1.28));
});

test('5Dollar prematch logs bulk-plan errors and empty fixture catalogs without secrets', async () => {
    const logs = [];
    const requests = [];
    const secret = 'never-log-this-key';
    const fetchOverride = async (url, options) => {
        requests.push({ url, authorization: options.headers.Authorization });
        if (url.includes('include=odds')) {
            return {
                ok: false,
                status: 403,
                json: async () => ({ success: 0, error: { code: 'insufficient_plan' } })
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({ success: 1, data: [], pagination: { has_more: false } })
        };
    };
    const fixtures = await FIVE_DOLLAR.obtenerFixturesHoy({
        fecha: '2041-04-02',
        timeZone: 'America/Lima',
        opts: {
            apiKeyOverride: secret,
            bypassCache: true,
            fetchOverride,
            logger: { warn: line => logs.push(JSON.parse(line)) }
        }
    });
    assert.deepEqual(fixtures, []);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].url.includes('status=scheduled'));
    assert.ok(!logs.map(item => JSON.stringify(item)).join('\n').includes(secret));
    assert.ok(logs.some(item => item.event === 'five_dollar_prematch_error'
        && item.status === 403 && item.fixtures_received === 0
        && item.reason === 'insufficient_plan'));
    assert.ok(logs.some(item => item.event === 'five_dollar_prematch_empty'
        && item.status === 200 && item.fixtures_received === 0));
});

test('5Dollar prematch logs a successful HTTP response with an unexpected payload format', async () => {
    const logs = [];
    const fixtures = await FIVE_DOLLAR.obtenerFixturesHoy({
        fecha: '2042-04-02',
        timeZone: 'America/Lima',
        opts: {
            apiKeyOverride: 'format-test-key',
            bypassCache: true,
            fetchOverride: async () => ({
                ok: true,
                status: 200,
                json: async () => ({ success: 1, data: { fixtures: [] } })
            }),
            logger: { warn: line => logs.push(JSON.parse(line)) }
        }
    });
    assert.deepEqual(fixtures, []);
    assert.ok(logs.some(item => item.event === 'five_dollar_prematch_error'
        && item.status === 200 && item.reason === 'unexpected_fixture_format'
        && item.fixtures_received === 0));
});

test('prematch 5Dollar fallback keeps ESPN odds when key or matching fixture is absent', async () => {
    for (const scenario of ['no-key', 'no-match', 'provider-error']) {
        const configured = scenario !== 'no-key';
        let listRequests = 0;
        const context = {
            ...tableContext(45, 20, 31, 28), dataQuality: 'complete',
            sourceFlags: { homeSchedule: true, awaySchedule: true },
            openingOdds: { H: 1.82, D: 3.4, A: 4.7, Over: 1.9, Under: 2, line: 2.5 },
            match: { state: 'pre', kickoff: '2026-12-20T15:00:00Z', home: { name: 'Local' }, away: { name: 'Visita' } }
        };
        const analyzed = await service.analyzeMatch({ matchId: `fallback-pre-${configured}` }, {
            espn: { async fetchPrematchContext() { return context; } },
            fiveDollar: {
                obtenerFiveDollarApiKey: () => configured ? 'configured' : '',
                async obtenerFixturesHoy() {
                    listRequests++;
                    if (scenario === 'provider-error') throw new Error('temporary 5Dollar outage');
                    return [];
                },
                buscarFixtureEnLista: FIVE_DOLLAR.buscarFixtureEnLista
            }
        });
        assert.equal(listRequests, configured ? 1 : 0);
        assert.equal(analyzed.available_market_odds.H, 1.82);
        assert.equal(service.exactOddsForPick({ market_key: '1X2', selection: 'HOME' }, analyzed.available_market_odds), 1.82);
    }
});

test('prematch model separates a strong favorite from a low-scoring balanced fixture', () => {
    const favorite = estimatePrematch(tableContext(52, 16, 14, 38, { total: 3, gfHome: 2, gfAway: 0.3 }));
    assert.ok(favorite.lambda_home > favorite.lambda_away);
    const balancedContext = tableContext(22, 18, 20, 19);
    balancedContext.forms = {};
    const balanced = estimatePrematch(balancedContext);
    assert.ok(Math.abs(balanced.lambda_home - balanced.lambda_away) < 0.5);
    const open = estimatePrematch(tableContext(49, 31, 44, 35));
    assert.ok(open.lambda_home + open.lambda_away > balanced.lambda_home + balanced.lambda_away);
});

test('knockout-cup form without standings can support a complete prematch estimate', () => {
    const estimate = estimatePrematch({
        dataQuality: 'complete',
        standings: { entries: [], home: null, away: null },
        forms: {
            home: { matches: 8, goalsFor: 1.75, goalsAgainst: 0.875, splitCasa: { pj: 2, gf: 2, gc: 1 } },
            away: { matches: 7, goalsFor: 1.4, goalsAgainst: 1, splitFuera: { pj: 1, gf: 1, gc: 1 } }
        }
    });
    assert.equal(estimate.source, 'recent_form');
    assert.equal(estimate.dataQuality, 'complete');
    assert.ok(estimate.lambda_home > 0 && estimate.lambda_away > 0);
});

test('prematch shrinkage and opening odds keep expected goals calibrated', () => {
    const context = tableContext(52, 16, 14, 38, { total: 5, gfHome: 1.6, gfAway: 0.8 });
    context.openingOdds = {
        H: 1.55,
        D: 4.2,
        A: 6.5,
        Over: 1.95,
        Under: 1.85,
        line: 2.5
    };
    const calibrated = estimatePrematch(context);
    const total = calibrated.lambda_home + calibrated.lambda_away;
    assert.ok(total > 2.2 && total <= 3.6, `unexpected expected-goals total ${total}`);
    assert.equal(calibrated.source, 'standings_form_opening');
    assert.equal(calibrated.sourceFlags.openingOdds, true);
});

test('opening odds preserve a clear home favorite without inflating the away rate', () => {
    const context = {
        dataQuality: 'complete',
        standings: {
            home: { gamesPlayed: 12, pointsFor: 19, pointsAgainst: 11 },
            away: { gamesPlayed: 12, pointsFor: 8, pointsAgainst: 19 },
            entries: [
                { gamesPlayed: 12, pointsFor: 19, pointsAgainst: 11 },
                { gamesPlayed: 12, pointsFor: 8, pointsAgainst: 19 },
                { gamesPlayed: 12, pointsFor: 23, pointsAgainst: 20 }
            ]
        },
        forms: {
            home: { splitCasa: { pj: 5, gf: 2.2, gc: 1 } },
            away: { splitFuera: { pj: 4, gf: 0.5, gc: 1.5 } }
        },
        h2h: { total: 5, gfHome: 2, gfAway: 1 },
        openingOdds: { H: 1.465, D: 4.6, A: 6, Over: 1.606, Under: 2.25, line: 2.5 }
    };
    const estimate = estimatePrematch(context);
    const homeWin = scoreMatrix(estimate.lambda_home, estimate.lambda_away).probabilities['1x2'].home;
    assert.ok(homeWin >= 0.60, `opening favorite probability fell to ${homeWin}`);
    assert.ok(estimate.lambda_away < 0.90, `away expected goals ${estimate.lambda_away} is too high`);
});

test('live model adjusts for red cards, pressure, and late trailing urgency', () => {
    const prior = { lambda_home: 1.7, lambda_away: 1.2, dataQuality: 'complete' };
    const red = estimateLive({ prior, minute: 70, redCardsHome: 1, scoreHome: 0, scoreAway: 0 });
    assert.ok(red.lambda_home_remaining < red.lambda_away_remaining);
    const pressure = estimateLive({
        prior, minute: 70, scoreHome: 0, scoreAway: 0,
        stats: { shotsOnTargetHome: 6, shotsOnTargetAway: 0 },
        deltas: { delta_sot_home_10: 4, delta_dangerous_attacks_home_10: 20 },
        liveStatsAvailable: true
    });
    assert.ok(pressure.lambda_home_remaining > pressure.lambda_away_remaining);
    const urgency = estimateLive({ prior, minute: 75, scoreHome: 0, scoreAway: 1 });
    assert.ok(urgency.lambda_home_remaining > prior.lambda_home * urgency.remaining_minutes / 90);
});

test('live analysis reads fresh snapshots read-only and requests missing 5Dollar attack stats', async () => {
    const now = Date.now();
    const snapshot = (id, ageMinutes, dangerousHome, dangerousAway) => ({
        snapshot_id: id,
        match_id: 'live-1',
        captured_at_utc: new Date(now - ageMinutes * 60000).toISOString(),
        source_ts_utc: new Date(now - ageMinutes * 60000).toISOString(),
        period: '2H',
        minute: 70 - ageMinutes,
        score_home: 1,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        shots_home: 12 - ageMinutes,
        shots_away: 8 - ageMinutes,
        sot_home: 5 - Math.floor(ageMinutes / 5),
        sot_away: 2,
        corners_home: 6 - Math.floor(ageMinutes / 5),
        corners_away: 3,
        possession_home: 58,
        possession_away: 42,
        dangerous_attacks_home: dangerousHome,
        dangerous_attacks_away: dangerousAway
    });
    const snapshots = [
        snapshot('current', 1, 42, 29),
        snapshot('baseline', 11, 22, 14)
    ];
    const marketRows = [{
        market_key: 'BTTS',
        selection: 'yes',
        line: 0,
        price: 2.2,
        bookmaker: 'testbook',
        source_ts_utc: snapshots[0].captured_at_utc,
        captured_at_utc: snapshots[0].captured_at_utc
    }];
    const queries = [];
    let closed = false;
    const readOnlyDb = {
        DEFAULT_DB_PATH: 'not-used-by-injected-db',
        async openDb(options) {
            assert.deepEqual(options, { readOnly: true });
            return { close: async () => { closed = true; } };
        },
        async query(_conn, sql) {
            queries.push(sql);
            return { rows: sql.includes('snapshot_markets') ? marketRows : snapshots };
        }
    };
    const analyzed = await service.analyzeMatch({ matchId: 'live-1', leagueSlug: 'eng.1' }, {
        db: readOnlyDb,
        espn: {
            async fetchPrematchContext() {
                return {
                    dataQuality: 'complete',
                    sourceFlags: { homeSchedule: true, awaySchedule: true },
                    standings: {
                        home: { gamesPlayed: 20, pointsFor: 30, pointsAgainst: 18 },
                        away: { gamesPlayed: 20, pointsFor: 24, pointsAgainst: 25 },
                        entries: [
                            { gamesPlayed: 20, pointsFor: 30, pointsAgainst: 18 },
                            { gamesPlayed: 20, pointsFor: 24, pointsAgainst: 25 }
                        ]
                    },
                    forms: {
                        home: { matches: 8, goalsFor: 2, goalsAgainst: 0.8, splitCasa: { pj: 5, gf: 2, gc: 0.8 } },
                        away: { matches: 7, goalsFor: 1.2, goalsAgainst: 1.4, splitFuera: { pj: 5, gf: 1.2, gc: 1.4 } }
                    },
                    h2h: { total: 0 },
                    match: {
                        state: 'in', leagueSlug: 'eng.1', leagueName: 'Premier League',
                        home: { id: 'h', name: 'Home' }, away: { id: 'a', name: 'Away' }
                    }
                };
            },
            async obtenerResumenEnVivoESPN(_matchId, options) {
                assert.equal(options.usarFiveDollar, true);
                return {
                    minuto: 70,
                    local: { goles: 1, rojas: 0 },
                    visitante: { goles: 0, rojas: 0 },
                    scoreAvailable: true,
                    statsL: { shotsOnTarget: 5, totalShots: 12, wonCorners: 6, possessionPct: 58, dangerousAttacks: null, foulsCommitted: 8 },
                    statsV: { shotsOnTarget: 2, totalShots: 8, wonCorners: 3, possessionPct: 42, dangerousAttacks: null, foulsCommitted: 10 },
                    statsAvailability: {
                        shotsOnTarget: true, totalShots: true, corners: true, possession: true,
                        dangerousAttacks: false
                    },
                    telemetriaDisponible: true,
                    cuotas: null
                };
            }
        },
        fiveDollar: { obtenerFiveDollarApiKey: () => '' }
    });
    assert.equal(closed, true);
    assert.equal(queries.length, 2);
    assert.ok(queries.every(query => /^\s*SELECT/i.test(query)));
    assert.equal(analyzed.data_quality, 'complete');
    assert.deepEqual(analyzed.missing_data, []);
    assert.equal(analyzed.match.stats.dangerousAttacksHome, 42);
    assert.equal(analyzed.match.stats.deltas.delta_dangerous_attacks_home_10, 20);
    assert.equal(analyzed.available_market_odds.live.snapshotMarkets[0].price, 2.2);
});

test('complete ESPN live statistics can yield a strong pick without dangerous attacks', async () => {
    let fiveDollarRequested = false;
    const emptyReadOnlyDb = {
        DEFAULT_DB_PATH: 'not-used-by-injected-db',
        async openDb(options) {
            assert.deepEqual(options, { readOnly: true });
            return { close: async () => {} };
        },
        async query() { return { rows: [] }; }
    };
    const analyzed = await service.analyzeMatch({ matchId: 'live-2', leagueSlug: 'eng.1' }, {
        db: emptyReadOnlyDb,
        espn: {
            async fetchPrematchContext() {
                return {
                    dataQuality: 'complete',
                    sourceFlags: { homeSchedule: true, awaySchedule: true },
                    standings: {
                        home: { gamesPlayed: 20, pointsFor: 60, pointsAgainst: 15 },
                        away: { gamesPlayed: 20, pointsFor: 15, pointsAgainst: 45 },
                        entries: [
                            { gamesPlayed: 20, pointsFor: 60, pointsAgainst: 15 },
                            { gamesPlayed: 20, pointsFor: 15, pointsAgainst: 45 }
                        ]
                    },
                    forms: {
                        home: { matches: 8, goalsFor: 2.5, goalsAgainst: 0.6, splitCasa: { pj: 5, gf: 2.5, gc: 0.6 } },
                        away: { matches: 8, goalsFor: 0.7, goalsAgainst: 2, splitFuera: { pj: 5, gf: 0.7, gc: 2 } }
                    },
                    h2h: { total: 0 },
                    openingOdds: { H: 1.3, D: 4.8, A: 8.5 },
                    match: {
                        state: 'in', leagueSlug: 'eng.1', leagueName: 'Premier League',
                        home: { id: 'h', name: 'Home' }, away: { id: 'a', name: 'Away' }
                    }
                };
            },
            async obtenerResumenEnVivoESPN(_matchId, options) {
                fiveDollarRequested = options.usarFiveDollar;
                return {
                    minuto: 20,
                    local: { goles: 0, rojas: 0 },
                    visitante: { goles: 0, rojas: 0 },
                    scoreAvailable: true,
                    statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 3, possessionPct: 64, dangerousAttacks: null },
                    statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 0, possessionPct: 36, dangerousAttacks: null },
                    statsAvailability: {
                        shotsOnTarget: true, totalShots: true, corners: true,
                        possession: true, dangerousAttacks: false
                    },
                    telemetriaDisponible: true,
                    cuotas: { H: 1.3, D: 4.8, A: 8.5 }
                };
            }
        },
        fiveDollar: { obtenerFiveDollarApiKey: () => '' }
    });
    assert.equal(fiveDollarRequested, true);
    assert.equal(analyzed.data_quality, 'complete');
    assert.equal(analyzed.available_market_odds, null);
    assert.ok(analyzed.top_picks.some(pick => pick.conviction === 'ALTA'));
    assert.deepEqual(analyzed.missing_data, ['ataques peligrosos', 'ritmo de los últimos 10 min']);
});

test('mocked 5Dollar stats and ten-minute snapshots render attacks and match rhythm', async () => {
    const now = Date.now();
    const snapshot = (id, ageMinutes, dangerousHome, dangerousAway) => ({
        snapshot_id: id,
        match_id: 'live-3',
        captured_at_utc: new Date(now - ageMinutes * 60000).toISOString(),
        source_ts_utc: new Date(now - ageMinutes * 60000).toISOString(),
        period: '2H',
        minute: 70 - ageMinutes,
        score_home: 0,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        shots_home: 10 - ageMinutes,
        shots_away: 6 - ageMinutes,
        sot_home: 4 - Math.floor(ageMinutes / 5),
        sot_away: 2 - Math.floor(ageMinutes / 10),
        corners_home: 4 - Math.floor(ageMinutes / 5),
        corners_away: 2,
        possession_home: 55,
        possession_away: 45,
        dangerous_attacks_home: dangerousHome,
        dangerous_attacks_away: dangerousAway
    });

    await test('5Dollar live feed wins newer score and minute while ESPN enriches missing live data', async () => {
        const kickoff = '2026-04-04T15:00:00Z';
        const liveFixture = {
            id: 'five-dollar-88',
            kickoff_ts: Date.parse(kickoff) / 1000,
            status: 'in_play',
            minute: 82,
            score: { home: 2, away: 1 },
            teams: {
                home: { name: 'Bayer 04 Leverkusen' },
                away: { name: 'Atletico Madrid' }
            },
            cards: { home: { red: 0 }, away: { red: 1 } },
            corners: { home: 7, away: 4 }
        };
        const providerCalls = [];
        const fiveDollar = {
            obtenerFiveDollarApiKey: () => 'configured',
            async obtenerFixturesHoy(options) {
                providerCalls.push(['fixtures', options]);
                return [liveFixture];
            },
            buscarFixtureEnLista: FIVE_DOLLAR.buscarFixtureEnLista,
            extraerDatosEnVivoFixture: FIVE_DOLLAR.extraerDatosEnVivoFixture,
            async obtenerStatsMatch(home, away, options) {
                providerCalls.push(['stats', home, away, options]);
                return {
                    statsL: { shotsOnTarget: 6, totalShots: 13, wonCorners: 7, possessionPct: 61, dangerousAttacks: 48, redCards: 0 },
                    statsV: { shotsOnTarget: 3, totalShots: 8, wonCorners: 4, possessionPct: 39, dangerousAttacks: 27, redCards: 1 },
                    statsAvailability: {
                        shotsOnTarget: true, totalShots: true, corners: true, possession: true,
                        dangerousAttacks: true, attacks: true
                    },
                    telemetriaDisponible: true
                };
            },
            async obtenerCuotasMatch(_home, _away, options) {
                providerCalls.push(['odds', options]);
                return {
                    esPrecioEnVivoVerificado: true,
                    live: { H: 1.8, D: 3.4, A: 4.5 }
                };
            }
        };
        const readOnlyDb = {
            DEFAULT_DB_PATH: 'not-used-by-injected-db',
            async openDb(options) {
                assert.deepEqual(options, { readOnly: true });
                return { close: async () => {} };
            },
            async query() { return { rows: [] }; }
        };
        const espn = {
            async fetchPrematchContext() {
                return {
                    dataQuality: 'complete',
                    sourceFlags: { homeSchedule: true, awaySchedule: true },
                    standings: {
                        home: { gamesPlayed: 20, pointsFor: 48, pointsAgainst: 24 },
                        away: { gamesPlayed: 20, pointsFor: 42, pointsAgainst: 28 },
                        entries: [
                            { gamesPlayed: 20, pointsFor: 48, pointsAgainst: 24 },
                            { gamesPlayed: 20, pointsFor: 42, pointsAgainst: 28 }
                        ]
                    },
                    forms: {
                        home: { matches: 8, goalsFor: 2, goalsAgainst: 1, splitCasa: { pj: 5, gf: 2, gc: 1 } },
                        away: { matches: 8, goalsFor: 1.6, goalsAgainst: 1, splitFuera: { pj: 5, gf: 1.6, gc: 1 } }
                    },
                    h2h: { total: 4 },
                    match: {
                        state: 'in', kickoff, leagueSlug: 'ger.1',
                        home: { id: 'h', name: 'Bayer Leverkusen' },
                        away: { id: 'a', name: 'Atlético de Madrid' }
                    }
                };
            },
            async obtenerResumenEnVivoESPN(_matchId, options) {
                assert.equal(options.usarFiveDollar, false);
                assert.equal(options.bypassCache, true);
                return {
                    minuto: 77,
                    scoreAvailable: true,
                    local: { goles: 1, rojas: 0 },
                    visitante: { goles: 0, rojas: 0 },
                    statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 5, possessionPct: 57 },
                    statsV: { shotsOnTarget: 2, totalShots: 7, wonCorners: 3, possessionPct: 43 },
                    statsAvailability: { shotsOnTarget: true, totalShots: true, corners: true, possession: true },
                    telemetriaDisponible: true
                };
            }
        };
        const analyzed = await service.analyzeMatch({
            matchId: 'espn-88', leagueSlug: 'ger.1', bypassCache: true
        }, { db: readOnlyDb, espn, fiveDollar });

        assert.deepEqual(analyzed.match.score, { home: 2, away: 1 });
        assert.equal(analyzed.match.minute, 82);
        assert.equal(analyzed.match.stats.totalShotsHome, 13);
        assert.equal(analyzed.match.stats.dangerousAttacksHome, 48);
        assert.equal(analyzed.source_flags.fiveDollarStats, 'loaded');
        assert.equal(analyzed.source_flags.fiveDollarOdds, 'loaded');
        assert.equal(analyzed.available_market_odds.live.H, 1.8);
        assert.equal(providerCalls[0][1].opts.bypassCache, true);
        assert.ok(providerCalls.some(call => call[0] === 'stats'
            && call[1] === 'Bayer Leverkusen' && call[2] === 'Atlético de Madrid'
            && call[3].fixtureOverride === liveFixture));
    });

    await test('live analysis falls back to ESPN when 5Dollar is unconfigured or has no matching fixture', async () => {
        const readOnlyDb = {
            DEFAULT_DB_PATH: 'not-used-by-injected-db',
            async openDb() { return { close: async () => {} }; },
            async query() { return { rows: [] }; }
        };
        const context = {
            dataQuality: 'complete',
            sourceFlags: { homeSchedule: true, awaySchedule: true },
            standings: { entries: [] },
            forms: {
                home: { matches: 6, goalsFor: 1.5, goalsAgainst: 1 },
                away: { matches: 6, goalsFor: 1.2, goalsAgainst: 1.1 }
            },
            match: {
                state: 'in',
                home: { name: 'Home' },
                away: { name: 'Away' }
            }
        };
        for (const configured of [false, true]) {
            let fixtureRequests = 0;
            const fiveDollar = {
                obtenerFiveDollarApiKey: () => configured ? 'configured' : '',
                async obtenerFixturesHoy() {
                    fixtureRequests++;
                    return [];
                },
                buscarFixtureEnLista: FIVE_DOLLAR.buscarFixtureEnLista,
                extraerDatosEnVivoFixture: FIVE_DOLLAR.extraerDatosEnVivoFixture
            };
            const result = await service.analyzeMatch({ matchId: `fallback-${configured}` }, {
                db: readOnlyDb,
                fiveDollar,
                espn: {
                    async fetchPrematchContext() { return context; },
                    async obtenerResumenEnVivoESPN() {
                        return {
                            minuto: 55, scoreAvailable: true,
                            local: { goles: 1, rojas: 0 }, visitante: { goles: 0, rojas: 0 },
                            statsL: { shotsOnTarget: 3 }, statsV: { shotsOnTarget: 1 },
                            statsAvailability: { shotsOnTarget: true },
                            telemetriaDisponible: true
                        };
                    }
                }
            });
            assert.deepEqual(result.match.score, { home: 1, away: 0 });
            assert.equal(result.match.minute, 55);
            assert.equal(fixtureRequests, configured ? 1 : 0);
        }
    });
    const snapshots = [
        snapshot('past-current', 4, 30, 18),
        snapshot('past-baseline', 14, 14, 8)
    ];
    const fakeReadOnlyDb = {
        DEFAULT_DB_PATH: 'not-used-by-injected-db',
        async openDb(options) {
            assert.deepEqual(options, { readOnly: true });
            return { close: async () => {} };
        },
        async query(_conn, sql) {
            return { rows: sql.includes('snapshot_markets') ? [] : snapshots };
        }
    };
    const summary = {
        header: {
            league: { slug: 'ger.dfb_pokal', name: 'German Cup' },
            competitions: [{
                status: { type: { state: 'in', detail: "70'" } },
                competitors: [
                    { id: 'h', homeAway: 'home', score: '0', team: { id: 'h', displayName: 'Bayer 04 Leverkusen' } },
                    { id: 'a', homeAway: 'away', score: '0', team: { id: 'a', displayName: 'RB Leipzig' } }
                ]
            }]
        },
        boxscore: {
            teams: [
                { team: { id: 'h' }, statistics: [
                    { name: 'shotsOnTarget', value: 5, displayValue: '5' },
                    { name: 'totalShots', value: 11, displayValue: '11' },
                    { name: 'wonCorners', value: 5, displayValue: '5' },
                    { name: 'possessionPct', value: 56, displayValue: '56' },
                    { name: 'foulsCommitted', value: 7, displayValue: '7' }
                ] },
                { team: { id: 'a' }, statistics: [
                    { name: 'shotsOnTarget', value: 2, displayValue: '2' },
                    { name: 'totalShots', value: 7, displayValue: '7' },
                    { name: 'wonCorners', value: 2, displayValue: '2' },
                    { name: 'possessionPct', value: 44, displayValue: '44' },
                    { name: 'foulsCommitted', value: 9, displayValue: '9' }
                ] }
            ]
        }
    };
    const originalStatsMatch = FIVE_DOLLAR.obtenerStatsMatch;
    FIVE_DOLLAR.obtenerStatsMatch = async (home, away) => {
        assert.equal(home, 'Bayer 04 Leverkusen');
        assert.equal(away, 'RB Leipzig');
        return {
            telemetriaDisponible: true,
            statsAvailability: { dangerousAttacks: true, attacks: true },
            statsL: { attacks: 90, dangerousAttacks: 42 },
            statsV: { attacks: 68, dangerousAttacks: 27 }
        };
    };
    let analyzed;
    try {
        analyzed = await service.analyzeMatch({ matchId: 'live-3', leagueSlug: 'ger.dfb_pokal' }, {
            db: fakeReadOnlyDb,
            espn: {
                async fetchPrematchContext() {
                    return {
                        dataQuality: 'complete',
                        sourceFlags: { homeSchedule: true, awaySchedule: true },
                        ...tableContext(52, 16, 14, 38),
                        rawSummary: summary,
                        match: {
                            state: 'in', leagueSlug: 'ger.dfb_pokal', leagueName: 'German Cup',
                            home: { id: 'h', name: 'Bayer 04 Leverkusen' },
                            away: { id: 'a', name: 'RB Leipzig' }
                        }
                    };
                },
                obtenerResumenEnVivoESPN: (matchId, options) =>
                    ESPN.obtenerResumenEnVivoESPN(matchId, options)
            },
            fiveDollar: { obtenerFiveDollarApiKey: () => '' }
        });
    } finally {
        FIVE_DOLLAR.obtenerStatsMatch = originalStatsMatch;
    }
    const rendered = formatVerdict(analyzed);
    assert.equal(analyzed.data_quality, 'complete');
    assert.equal(analyzed.source_flags.fiveDollarStats, 'loaded');
    assert.match(rendered, /Ataques peligrosos: 42 a 27/);
    assert.match(rendered, /Últimos 10 min: .*Ataques peligrosos 16 a 10/);
});

test('verdict discards inadequate/no-signal data and settled trivial BTTS picks', () => {
    const missing = buildVerdict({ lambdaHome: 0.9, lambdaAway: 0.8, dataQuality: 'minimal' });
    assert.equal(missing.top_picks.length, 0);
    const strong = buildVerdict({
        lambdaHome: 3.8, lambdaAway: 0.25, dataQuality: 'complete'
    });
    assert.equal(strong.markets['1X2'].HOME.conviction, 'ALTA');
    assert.ok(strong.top_picks.every(pick => !(pick.market_key === 'OVER_UNDER' && pick.line === 0.5)));
    assert.equal(strong.markets.OVER_UNDER['0.5'].OVER.conviction, 'DESCARTAR');
    assert.equal(strong.markets.OVER_UNDER['0.5'].OVER.blocked_reason, 'prematch_line_excluded');
    const live = buildVerdict({
        mode: 'live', lambdaHome: 0.8, lambdaAway: 0.7,
        scoreHome: 1, scoreAway: 1, dataQuality: 'complete'
    });
    assert.equal(live.markets.BTTS.YES.conviction, 'DESCARTAR');
    assert.ok(live.markets.OVER_UNDER['2.5']);
    assert.ok(live.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5);
    assert.equal(
        live.markets.OVER_UNDER['2.5'].OVER.probability,
        live.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5.OVER.probability
    );
    const balanced = buildVerdict({
        lambdaHome: 2, lambdaAway: 1.9, dataQuality: 'complete'
    });
    const groups = balanced.top_picks.map(pick => ['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5']
        .includes(pick.market_key) ? 'goal_totals' : pick.market_key);
    assert.equal(new Set(groups).size, groups.length);
    assert.ok(balanced.top_picks.some(pick => pick.market_key === 'BTTS'));
    assert.ok(balanced.top_picks.some(pick => pick.market_key === 'OVER_UNDER'));
    const decided = buildVerdict({
        mode: 'live', lambdaHome: 0.4, lambdaAway: 0.2,
        scoreHome: 3, scoreAway: 0, dataQuality: 'complete',
        match: { minute: 75 }
    });
    assert.equal(decided.top_picks.length, 0);
    assert.ok(decided.reasons.some(reason => reason.includes('se descartan nuevas entradas en vivo')));
});

test('live verdict removes trivial unders and avoids opposing a supported side', () => {
    const live45 = buildVerdict({
        mode: 'live',
        lambdaHome: 0.8,
        lambdaAway: 0.7,
        scoreHome: 0,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 45 }
    });
    assert.equal(live45.markets.OVER_UNDER['3.5'].UNDER.blocked_reason, 'live_under_line_too_conservative');
    assert.equal(live45.markets.OVER_UNDER['2.5'].UNDER.blocked_reason, 'live_under_line_too_conservative');
    assert.ok(!live45.top_picks.some(pick =>
        pick.market_key === 'OVER_UNDER' && pick.selection === 'UNDER' && pick.line === 3.5));

    const liveFirstHalf = buildVerdict({
        mode: 'live',
        lambdaHome: 0.8,
        lambdaAway: 0.7,
        scoreHome: 0,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 44 }
    });
    assert.notEqual(liveFirstHalf.markets.OVER_UNDER['2.5'].UNDER.blocked_reason, 'live_under_line_too_conservative');
    assert.equal(liveFirstHalf.markets.OVER_UNDER['3.5'].UNDER.blocked_reason, 'live_under_line_too_conservative');

    const discardedAwayWin = { market_key: '1X2', selection: 'AWAY', conviction: 'DESCARTAR' };
    for (const recommendation of [
        { market_key: 'DNB', selection: 'AWAY', conviction: 'ALTA' },
        { market_key: 'DOUBLE_CHANCE', selection: 'X2', conviction: 'MEDIA' }
    ]) {
        assert.deepEqual(filterAvoidPicks([discardedAwayWin], [recommendation]), []);
    }
    assert.deepEqual(
        filterAvoidPicks(
            [{ market_key: 'OVER_UNDER', selection: 'OVER', line: 3.5, conviction: 'DESCARTAR' }],
            [{ market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, conviction: 'ALTA' }]
        ),
        []
    );
});

test('market-specific thresholds gate conviction and low-quality data never yields ALTA', () => {
    const policy = {
        lambdaHome: 1.2,
        lambdaAway: 1.1,
        marketProbabilities: { '1x2': { home: 0.4, draw: 0.34, away: 0.3 } }
    };
    assert.equal(classify(0.62, 'complete', '1X2', 'HOME', null, policy), 'ALTA');
    assert.equal(classify(0.34, 'complete', '1X2', 'DRAW', null, policy), 'ALTA');
    assert.equal(classify(0.79, 'complete', 'DOUBLE_CHANCE', '1X', null, policy), 'MEDIA');
    assert.equal(classify(0.72, 'complete', 'DNB', 'HOME', null, policy), 'ALTA');
    assert.equal(classify(0.66, 'complete', 'BTTS', 'YES', null, policy), 'ALTA');
    assert.equal(classify(0.72, 'complete', 'OVER_UNDER', 'OVER', 1.5, policy), 'ALTA');
    assert.equal(classify(0.85, 'minimal', 'DNB', 'HOME', null, policy), 'DESCARTAR');
    const weakTwoWay = {
        lambdaHome: 1.2,
        lambdaAway: 0.9,
        marketProbabilities: { '1x2': { home: 0.55, draw: 0.25, away: 0.2 } }
    };
    assert.equal(classify(0.86, 'complete', 'DOUBLE_CHANCE', '12', null, weakTwoWay), 'MEDIA');
});

test('prematch total thresholds are asymmetric and line selection favors conviction then 2.5', () => {
    const prematchPolicy = {
        mode: 'prematch',
        lambdaHome: 1.2,
        lambdaAway: 1.1,
        marketProbabilities: { '1x2': { home: 0.4, draw: 0.34, away: 0.3 } }
    };
    assert.equal(classify(0.78, 'complete', 'OVER_UNDER', 'OVER', 1.5, prematchPolicy), 'ALTA');
    assert.equal(classify(0.72, 'complete', 'OVER_UNDER', 'OVER', 1.5, prematchPolicy), 'MEDIA');
    assert.equal(classify(0.71, 'complete', 'OVER_UNDER', 'OVER', 1.5, prematchPolicy), 'DESCARTAR');
    assert.equal(classify(0.78, 'complete', 'OVER_UNDER', 'UNDER', 3.5, prematchPolicy), 'ALTA');
    assert.equal(classify(0.57, 'complete', 'OVER_UNDER', 'UNDER', 3.5, prematchPolicy), 'DESCARTAR');
    assert.equal(classify(0.64, 'complete', 'OVER_UNDER', 'OVER', 2.5, prematchPolicy), 'ALTA');
    assert.equal(classify(0.57, 'complete', 'OVER_UNDER', 'UNDER', 2.5, prematchPolicy), 'MEDIA');
    assert.equal(classify(0.60, 'complete', 'OVER_UNDER', 'OVER', 3.5, prematchPolicy), 'ALTA');
    assert.equal(classify(0.52, 'complete', 'OVER_UNDER', 'UNDER', 1.5, prematchPolicy), 'MEDIA');

    const centralWinsTie = buildVerdict({
        lambdaHome: 2.1,
        lambdaAway: 1.3,
        dataQuality: 'complete'
    });
    const over25 = centralWinsTie.markets.OVER_UNDER['2.5'].OVER;
    const over15 = centralWinsTie.markets.OVER_UNDER['1.5'].OVER;
    const under35 = centralWinsTie.markets.OVER_UNDER['3.5'].UNDER;
    assert.equal(over25.conviction, 'ALTA');
    assert.equal(over15.conviction, 'ALTA');
    assert.equal(under35.conviction, 'DESCARTAR');
    assert.equal(centralWinsTie.top_picks.find(pick => pick.market_key === 'OVER_UNDER')?.line, 2.5);

    const higherConvictionWins = buildVerdict({
        lambdaHome: 1.7,
        lambdaAway: 1.3,
        dataQuality: 'complete'
    });
    assert.equal(higherConvictionWins.markets.OVER_UNDER['1.5'].OVER.conviction, 'ALTA');
    assert.equal(higherConvictionWins.markets.OVER_UNDER['2.5'].OVER.conviction, 'MEDIA');
    assert.equal(higherConvictionWins.top_picks.find(pick => pick.market_key === 'OVER_UNDER')?.line, 1.5);
});

test('/top prioriza edge exacto dentro de la misma convicción', () => {
    const verdict = {
        top_picks: [
            { market_key: '1X2', selection: 'HOME', line: 0, probability: 0.8, conviction: 'ALTA' },
            { market_key: '1X2', selection: 'AWAY', line: 0, probability: 0.65, conviction: 'ALTA' },
            { market_key: 'BTTS', selection: 'YES', line: 0, probability: 0.9, conviction: 'MEDIA' }
        ]
    };
    service.attachMarketEdges(verdict, {
        snapshotMarkets: [
            { market_key: '1X2', selection: 'HOME', line: 0, price: 1.1 },
            { market_key: '1X2', selection: 'AWAY', line: 0, price: 2 }
        ]
    });

    assert.equal(verdict.top_picks[0].edge, -0.12);
    assert.equal(verdict.top_picks[1].edge, 0.3);
    assert.deepEqual(verdict.top_picks.slice(0, 2).sort(service.compareTopPicks).map(pick => pick.selection), [
        'AWAY', 'HOME'
    ]);
    assert.ok(service.compareTopPicks(
        { conviction: 'ALTA', probability: 0.6 },
        { conviction: 'MEDIA', probability: 0.99 }
    ) < 0);
    assert.ok(service.compareTopPicks(
        { conviction: 'ALTA', probability: 0.6, edge: -0.3 },
        { conviction: 'ALTA', probability: 0.99 }
    ) < 0);
    assert.ok(service.compareTopPicks(
        { conviction: 'ALTA', probability: 0.8 },
        { conviction: 'ALTA', probability: 0.7 }
    ) < 0);
});

test('verdict reasons use actual prematch and live evidence without mixing discard wording', () => {
    const prematch = buildVerdict({
        lambdaHome: 1.8,
        lambdaAway: 1.1,
        dataQuality: 'complete',
        match: { home: { name: 'Local FC' }, away: { name: 'Visitante FC' } },
        analysisContext: {
            standings: {
                home: { rank: 2, pointsFor: 32, pointsAgainst: 14, points: 28 },
                away: { rank: 8, pointsFor: 22, pointsAgainst: 24, points: 18 }
            },
            forms: {
                home: { matches: 8, splitCasa: { pj: 4, gf: 2, gc: 0.5 } },
                away: { matches: 7, splitFuera: { pj: 3, gf: 1, gc: 1.7 } }
            },
            h2h: { total: 4, goalsAverage: 2.5, bttsPct: 0.5, homeWins: 2, draws: 1, awayWins: 1 }
        }
    });
    assert.match(prematch.reasons[0], /Local FC.*posición 2.*32 GF.*14 GA/);
    assert.match(prematch.reasons[1], /4PJ en casa.*2\.00 GF\/0\.50 GA/);
    assert.match(prematch.reasons[2], /H2H \(4 cruces\).*Goles esperados/);
    assert.ok(!prematch.reasons.join(' ').includes('línea ya ocurrió'));

    const live = buildVerdict({
        mode: 'live',
        lambdaHome: 0.4,
        lambdaAway: 0.2,
        scoreHome: 1,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 72, score: { home: 1, away: 0 } },
        analysisContext: {
            live: {
                minute: 72, scoreHome: 1, scoreAway: 0,
                redCardsHome: 0, redCardsAway: 1,
                shotsOnTargetHome: 5, shotsOnTargetAway: 2,
                dangerousAttacksHome: 31, dangerousAttacksAway: 14,
                deltas: {
                    delta_sot_home_10: 2, delta_sot_away_10: 1,
                    delta_dangerous_attacks_home_10: 9, delta_dangerous_attacks_away_10: 3
                }
            }
        }
    });
    assert.match(live.reasons[0], /72'.*marcador 1-0.*tarjetas rojas 0-1/);
    assert.match(live.reasons[1], /tiros al arco 5-2.*ataques peligrosos 31-14/);
    assert.match(live.reasons[2], /En los últimos 10 minutos: tiros al arco 2\.00-1\.00/);
});
