'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../src/db/db');
const ratings = require('../src/engine/ratings');
const ratingsStore = require('../src/engine/ratings_store');
const { estimatePrematch } = require('../src/engine/prematch_model');
const { assessLineupImpact, extractLineups365 } = require('../src/engine/lineup_impact');
const footballData = require('../src/providers/football_data_cliente');
const scores365 = require('../src/providers/scores365_cliente');
const ESPN = require('../src/providers/espn_cliente');
const ml = require('../src/engine/ml_calibration');
const { buildVerdict } = require('../src/engine/verdict');
const service = require('../src/engine/service');
const scheduler = require('../src/live/scheduler');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-quant-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

let matchCounter = 0;
function histMatch(date, home, away, hg, ag, extra = {}) {
    matchCounter++;
    return ratings.normalizeHistoricalMatch({
        source: 'test',
        sourceMatchId: `t-${matchCounter}`,
        competitionKey: 'eng.1',
        kickoffUtc: date,
        homeTeam: home,
        awayTeam: away,
        homeGoals: hg,
        awayGoals: ag,
        ...extra
    });
}

function syntheticLeague(count = 180) {
    const teams = ['Strong FC', 'Mid FC', 'Weak FC', 'Other FC'];
    const strength = { 'Strong FC': 2.1, 'Mid FC': 1.25, 'Weak FC': 0.7, 'Other FC': 1.0 };
    let seed = 42;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const matches = [];
    const start = Date.parse('2024-08-10T15:00:00.000Z');
    for (let i = 0; i < count; i++) {
        const home = teams[i % teams.length];
        const away = teams[(i + 1 + (i % 2)) % teams.length];
        const lh = strength[home] * 1.12;
        const la = strength[away] * 0.9;
        const sample = lambda => {
            let goals = 0;
            let acc = Math.exp(-lambda);
            const r = rand();
            let cumulative = acc;
            while (r > cumulative && goals < 6) { goals++; acc *= lambda / goals; cumulative += acc; }
            return goals;
        };
        const hg = sample(lh);
        const ag = sample(la);
        matches.push(histMatch(
            new Date(start + i * 3 * 86_400_000).toISOString(),
            home, away, hg, ag,
            { xgHome: Number((lh * (0.85 + rand() * 0.3)).toFixed(2)), xgAway: Number((la * (0.85 + rand() * 0.3)).toFixed(2)) }
        ));
    }
    return matches.filter(Boolean);
}

test('ratings: ajusta por rival, respeta el corte temporal y separa categorías', () => {
    const matches = [];
    for (let i = 0; i < 8; i++) {
        matches.push(histMatch(`2025-01-${String(5 + i).padStart(2, '0')}T15:00:00.000Z`, 'Strong FC', 'Weak FC', 2, 0, { xgHome: 2.2, xgAway: 0.5 }));
        matches.push(histMatch(`2025-02-${String(5 + i).padStart(2, '0')}T15:00:00.000Z`, 'Weak FC', 'Strong FC', 0, 2, { xgHome: 0.5, xgAway: 2.0 }));
    }
    // Victoria enorme posterior al corte: no debe contaminar el rating previo.
    matches.push(histMatch('2025-04-01T15:00:00.000Z', 'Weak FC', 'Strong FC', 5, 0, { xgHome: 3, xgAway: 0.4 }));
    const before = ratings.computeRatings(matches, { asOf: '2025-03-15T00:00:00.000Z' });
    const pair = ratings.deriveRatingsPair(before, { name: 'Strong FC' }, { name: 'Weak FC' });
    assert.ok(pair.lambdaHome > pair.lambdaAway);
    assert.ok(pair.homeRating.attackHome > 1);
    assert.ok(pair.awayRating.defenseAway > 1);
    assert.equal(pair.level, 1);

    const senior = ratings.canonicalCompetitionKey({ leagueSlug: 'eng.1', homeTeam: 'Arsenal', awayTeam: 'Chelsea' });
    const women = ratings.canonicalCompetitionKey({ leagueSlug: 'eng.1', leagueName: 'Womens Super League', homeTeam: 'Arsenal Women', awayTeam: 'Chelsea Women' });
    assert.notEqual(senior, women);
    assert.match(women, /:women$/);
});

test('ratings: backtest walk-forward produce métricas sin fuga', () => {
    const result = ratings.backtestRatingsVsBaseline(syntheticLeague(180), { folds: 3, minTrain: 60 });
    assert.ok(result.testMatches > 50);
    assert.notEqual(result.ratings.log_loss_1x2, null);
    assert.notEqual(result.baseline.log_loss_1x2, null);
    assert.notEqual(result.improvement, null);
});

test('Football-Data: parser CSV con cuotas de cierre y parser 365Scores con xG', () => {
    const csv = [
        'Div,Date,HomeTeam,AwayTeam,FTHG,FTAG,HS,AS,HST,AST,B365H,B365D,B365A,PSH,PSD,PSA',
        'E0,10/08/2024,Arsenal,Chelsea,2,1,14,9,6,3,2.10,3.40,3.60,2.00,3.50,3.80'
    ].join('\n');
    const fd = footballData.parseFootballDataCsv(csv, { division: 'ENG', season: '2425' });
    assert.equal(fd.length, 1);
    assert.equal(fd[0].competitionKey, 'eng.1');
    assert.equal(fd[0].closingHome, 2.0);
    assert.equal(fd[0].sotHome, 6);

    const payload = {
        games: [{
            id: 999,
            startTime: '2025-01-10T20:00:00Z',
            status: { type: 'finished' },
            competitionDisplayName: 'Premier League',
            homeCompetitor: { id: 1, name: 'Arsenal', score: 2 },
            awayCompetitor: { id: 2, name: 'Chelsea', score: 1 }
        }]
    };
    const stats = {
        statistics: [
            { name: 'Expected Goals', competitorId: 1, value: '2.31' },
            { name: 'Expected Goals', competitorId: 2, value: '1.05' }
        ]
    };
    const finished = scores365.parseFinishedGames365(payload, { statsByGameId: { 999: stats } });
    assert.equal(finished.length, 1);
    assert.equal(finished[0].xgHome, 2.31);
    assert.equal(finished[0].xgAway, 1.05);

    const profiles = scores365.parsePlayerProfiles365({
        players: [
            { id: 10, name: 'Star', teamId: 1, xg: 8, xa: 2 },
            { id: 11, name: 'Mate', teamId: 1, xg: 3, xa: 2 }
        ]
    }, { competitionKey: 'eng.1' });
    assert.equal(profiles.length, 2);
    assert.ok(profiles[0].contributionShare > profiles[1].contributionShare);
});

test('ratings_store: persiste históricos y refresca ratings en DB temporal', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const matches = syntheticLeague(48);
        const now = new Date().toISOString();
        await db.upsertHistoricalMatches(conn, matches.map(m => ratingsStore.matchToHistoricalRow(m, now)));
        const stored = await db.getHistoricalMatches(conn, 'eng.1');
        assert.equal(stored.length, 48);
        const refreshed = await ratingsStore.refreshRatingsForCompetition(db, conn, 'eng.1', { asOf: '2030-01-01T00:00:00.000Z' });
        assert.equal(refreshed.teams, 4);
        const rows = await db.getTeamRatings(conn, 'eng.1', { asOf: '2030-01-02T00:00:00.000Z' });
        assert.equal(rows.length, 4);
        const pair = ratingsStore.derivePairFromRows(rows, { name: 'Strong FC' }, { name: 'Weak FC' }, 'eng.1');
        assert.ok(pair.lambdaHome > 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('Fase 2: baja estrella acotada a 12%, suplente irrelevante sin efecto, portero rival penaliza', () => {
    const benchNames = Array.from({ length: 11 }, (_, i) => `Starter ${i}`);
    const lineups = {
        home: { confirmed: true, starters: benchNames },
        away: { confirmed: true, starters: benchNames }
    };
    const starProfiles = [
        { name: 'Star Striker', teamName: 'Local FC', position: 'ST', xg: 8, xa: 2, expectedStarter: true },
        { name: 'Mate', teamName: 'Local FC', position: 'MID', xg: 10, xa: 5, expectedStarter: true }
    ].concat(Array.from({ length: 10 }, (_, i) => ({
        name: `Starter ${i}`, teamName: 'Local FC', position: 'MID', xg: 0.2, xa: 0.2
    })));
    const starOut = assessLineupImpact(lineups, starProfiles, {
        homeTeam: { name: 'Local FC' }, awayTeam: { name: 'Visita FC' }
    });
    assert.equal(starOut.applied, true);
    assert.equal(starOut.multiplierHome, 0.88);
    assert.match(starOut.summary, /Baja clave local: Star Striker/);

    const irrelevant = assessLineupImpact(lineups, [
        { name: 'Bench Kid', teamName: 'Local FC', position: 'MID', xg: 0.1, xa: 0.1, expectedStarter: false }
    ], { homeTeam: { name: 'Local FC' }, awayTeam: { name: 'Visita FC' } });
    assert.equal(irrelevant.applied, false);

    const gkOut = assessLineupImpact(lineups, [
        { name: 'Away Keeper', teamName: 'Visita FC', position: 'GK', importance: 0.5, expectedStarter: true }
    ], { homeTeam: { name: 'Local FC' }, awayTeam: { name: 'Visita FC' } });
    assert.ok(gkOut.multiplierHome > 1);
    assert.match(gkOut.summary, /Baja clave visita: Away Keeper/);
});

test('Fase 2: extracción ESPN de alineaciones/lesiones y parser 365', () => {
    const roster = side => ({
        homeAway: side,
        formation: '4-3-3',
        roster: Array.from({ length: 11 }, (_, i) => ({
            starter: true,
            position: { abbreviation: i === 0 ? 'GK' : 'ST' },
            athlete: { id: `${side}-${i}`, displayName: `${side} player ${i}` }
        }))
    });
    const summary = {
        rosters: [roster('home'), roster('away')],
        injuries: [{
            team: { id: 'away-1' },
            injuries: [{ athlete: { displayName: 'Away player 2' }, status: 'Out', position: { abbreviation: 'DEF' } }]
        }]
    };
    const extracted = ESPN.extraerAlineacionesPrematchESPN(summary, 'home-1', 'away-1', 'home player 0', 'away player 0');
    assert.equal(extracted.status, 'confirmed');
    assert.equal(extracted.home.starters.length, 11);

    const from365 = extractLineups365({
        lineups: {
            home: [{ name: 'H One', starter: true }, { name: 'H Two', starter: false }],
            away: [{ name: 'A One', starter: true }]
        }
    });
    assert.equal(from365.home.starters[0].name, 'H One');
});

test('prematch_model: mezcla ratings por nivel y aplica impacto de bajas tras mercado', () => {
    const baseContext = {
        leagueSlug: 'eng.1',
        standings: {
            home: { gamesPlayed: 10, pointsFor: 18, pointsAgainst: 10 },
            away: { gamesPlayed: 10, pointsFor: 12, pointsAgainst: 16 },
            entries: [
                { gamesPlayed: 10, pointsFor: 18, pointsAgainst: 10 },
                { gamesPlayed: 10, pointsFor: 12, pointsAgainst: 16 },
                { gamesPlayed: 10, pointsFor: 15, pointsAgainst: 13 }
            ]
        },
        forms: {},
        dataQuality: 'complete'
    };
    const without = estimatePrematch({ ...baseContext });
    const withRatings = estimatePrematch({
        ...baseContext,
        ratingsPrior: { lambdaHome: 2.6, lambdaAway: 0.6, level: 1, summary: 'Ratings ajustados por rival (Nivel 1)' }
    });
    assert.ok(withRatings.lambda_home > without.lambda_home);
    assert.match(withRatings.source, /ratings/);

    const withLineup = estimatePrematch({
        ...baseContext,
        lineupImpact: { multiplierHome: 0.88, multiplierAway: 1.0 }
    });
    assert.ok(Math.abs(withLineup.lambda_home - without.lambda_home * 0.88) < 0.15);
    assert.deepEqual(withLineup.lineupAdjustment, { multiplierHome: 0.88, multiplierAway: 1 });
});

test('Fase 3: walk-forward sin fuga, compuerta estricta y sombra no muta probabilidades', () => {
    const rows = ml.buildPrematchTrainingRows(syntheticLeague(260), { minTrain: 120, batchSize: 70 });
    assert.ok(rows.length > 500);
    const evaluation = ml.evaluateWalkForward(rows, { folds: 2, iterations: 40 });
    assert.ok(evaluation.testRows > 100);
    assert.equal(evaluation.base.n, evaluation.testRows);
    assert.equal(ml.promotionGate(evaluation, { minTestRows: 100000 }).eligible, false);
    const passing = ml.promotionGate({
        testRows: 600,
        base: { log_loss: 0.6 }, calibrated: { log_loss: 0.55 },
        rps: { base: 0.2, calibrated: 0.19 }, clv: { base: 0, calibrated: 0.2 }
    }, { minTestRows: 500 });
    assert.equal(passing.eligible, true);

    const verdict = buildVerdict({
        mode: 'prematch', lambdaHome: 1.8, lambdaAway: 1.0, dataQuality: 'complete',
        match: { home: { name: 'Local FC' }, away: { name: 'Visita FC' } },
        analysisContext: { standings: {}, forms: {}, h2h: { total: 0 } }
    });
    const before = verdict.markets['1X2'].HOME.probability;
    const model = {
        modelVersion: 'test-shadow',
        groups: {
            '1X2': { weights: [0, 0.6, 0, 0, 0, 0, 0, 0], kind: 'prematch' },
            BTTS: { weights: [0, 0.6, 0, 0, 0, 0, 0], kind: 'prematch' },
            OVER_UNDER: { weights: [0, 0.6, 0, 0, 0, 0, 0, 0], kind: 'prematch' }
        }
    };
    ml.applyMlCalibrationToVerdict(verdict, model, 'shadow');
    assert.equal(verdict.markets['1X2'].HOME.probability, before);
    assert.notEqual(verdict.markets['1X2'].HOME.p_ml_shadow, before);
    const sum1x2 = ['HOME', 'DRAW', 'AWAY'].reduce((s, k) => s + verdict.markets['1X2'][k].p_ml_shadow, 0);
    assert.ok(Math.abs(sum1x2 - 1) < 0.01);
    ml.applyMlCalibrationToVerdict(verdict, model, 'active');
    assert.notEqual(verdict.markets['1X2'].HOME.probability, before);
});

test('Fase 3: kill switch apaga el runtime ML', async () => {
    const loaded = await ml.loadMlCalibration({ env: { LA_ML_KILL_SWITCH: '1', LA_ML_MODE: 'active' } });
    assert.equal(loaded.mode, 'off');
    assert.equal(loaded.model, null);
});

function serviceContext(matchId) {
    return {
        match: {
            matchId,
            leagueSlug: 'eng.1',
            leagueName: 'Premier League',
            state: 'pre',
            minute: 0,
            scoreHome: 0,
            scoreAway: 0,
            kickoff: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            home: { id: 'h1', name: 'Arsenal' },
            away: { id: 'a1', name: 'Chelsea' }
        },
        standings: {
            home: { gamesPlayed: 12, pointsFor: 24, pointsAgainst: 9 },
            away: { gamesPlayed: 12, pointsFor: 18, pointsAgainst: 15 },
            entries: [
                { gamesPlayed: 12, pointsFor: 24, pointsAgainst: 9 },
                { gamesPlayed: 12, pointsFor: 18, pointsAgainst: 15 },
                { gamesPlayed: 12, pointsFor: 15, pointsAgainst: 14 }
            ]
        },
        forms: {
            home: { matches: 8, splitCasa: { pj: 5, gf: 2, gc: 0.8 } },
            away: { matches: 8, splitFuera: { pj: 5, gf: 1, gc: 1 } }
        },
        h2h: { total: 3, gfHome: 1.7, gfAway: 0.7 },
        openingOdds: { H: 1.9, D: 3.4, A: 3.8, Over: 1.9, Under: 1.9, line: 2.5 },
        dataQuality: 'complete',
        sourceFlags: { summary: true, standings: true, homeSchedule: true, awaySchedule: true },
        lineups: {
            status: 'confirmed',
            home: {
                confirmed: true,
                starters: Array.from({ length: 11 }, (_, i) => `Home Starter ${i}`),
                bench: []
            },
            away: {
                confirmed: true,
                starters: Array.from({ length: 11 }, (_, i) => `Away Starter ${i}`),
                bench: []
            },
            injuries: []
        }
    };
}

test('service: ratings + bajas confirmadas entran al λ y ML sombra no muta la probabilidad', async () => {
    const profiles = [
        { name: 'Star Striker', teamName: 'Arsenal', position: 'ST', xg: 8, xa: 2, expectedStarter: true },
        { name: 'Mate One', teamName: 'Arsenal', position: 'MID', xg: 15, xa: 0, expectedStarter: true }
    ];
    const result = await service.analyzeMatch({ matchId: 'quant-1' }, {
        espn: { fetchPrematchContext: async () => serviceContext('quant-1') },
        ratingsProvider: async () => ({
            lambdaHome: 2.4, lambdaAway: 0.7, level: 1, eloDiff: 200, xgCoverage: 0.8,
            summary: 'Ratings ajustados por rival (Nivel 1): ataque/defensa 1.40/0.80'
        }),
        lineupProfilesProvider: async () => profiles,
        mlModel: {
            modelVersion: 'shadow-v1',
            groups: {
                '1X2': { weights: [0, 0.6, 0, 0, 0, 0, 0, 0], kind: 'prematch' },
                BTTS: { weights: [0, 0.6, 0, 0, 0, 0, 0], kind: 'prematch' },
                OVER_UNDER: { weights: [0, 0.6, 0, 0, 0, 0, 0, 0], kind: 'prematch' }
            }
        },
        mlMode: 'shadow'
    });
    assert.ok(result.historical_ratings);
    assert.equal(result.source_flags.ratings, true);
    assert.equal(result.lineup_impact.applied, true);
    assert.match(result.reasons.join(' '), /Baja clave local: Star Striker/);
    assert.equal(result.ml_adjustment.mode, 'shadow');
    assert.equal(result.ml_adjustment.applied, false);
    assert.ok(result.markets['1X2'].HOME.p_ml_shadow !== undefined);
});

test('scheduler: refresco de ratings opt-in persiste desde históricos', async () => {
    const { dir, file } = tempDb();
    const prevPath = process.env.LA_DB_PATH;
    process.env.LA_DB_PATH = file;
    try {
        const conn = await db.openDb(file);
        const now = new Date().toISOString();
        await db.upsertHistoricalMatches(conn, syntheticLeague(36).map(m => ratingsStore.matchToHistoricalRow(m, now)));
        await conn.close();
        const summary = await scheduler.runRatingsRefresh({ logger: { info() {}, error() {}, warn() {} } });
        assert.equal(summary.ok, true);
        assert.equal(summary.teams, 4);
    } finally {
        if (prevPath === undefined) delete process.env.LA_DB_PATH;
        else process.env.LA_DB_PATH = prevPath;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
