'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const footballData = require('../src/providers/football_data_cliente');
const { coincideNombre } = require('../src/providers/espn_matching');
const scores365 = require('../src/providers/scores365_cliente');
const { extractLineups365 } = require('../src/engine/lineup_impact');
const ratings = require('../src/engine/ratings');
const ratingsStore = require('../src/engine/ratings_store');
const db = require('../src/db/db');
const ml = require('../src/engine/ml_calibration');
const { buildVerdict } = require('../src/engine/verdict');
const service = require('../src/engine/service');
const collector = require('../src/live/collector');

const ROOT = path.join(__dirname, '..');

test('Football-Data: códigos reales E0, alias ENG y rutas /new/ con PSCH', () => {
    assert.equal(footballData.footballDataUrl('E0', '2425'), 'https://www.football-data.co.uk/mmz4281/2425/E0.csv');
    assert.equal(footballData.footballDataUrl('ENG', '2425'), 'https://www.football-data.co.uk/mmz4281/2425/E0.csv');
    assert.equal(footballData.competitionKeyForDivision('ENG'), 'eng.1');
    assert.equal(footballData.competitionKeyForDivision('E0'), 'eng.1');
    assert.equal(footballData.footballDataUrl('BRA', '2425'), 'https://www.football-data.co.uk/new/BRA.csv');
    assert.equal(footballData.competitionKeyForDivision('BRA'), 'bra.1');
    assert.equal(footballData.competitionKeyForDivision('G1'), 'gre.1');

    const csv = [
        'Div,Season,Date,HomeTeam,AwayTeam,FTHG,FTAG,HST,AST,PSCH,PSCD,PSCA',
        'BRA,2023/2024,01/05/2024,Old FC,Other FC,1,0,4,2,2.50,3.20,2.80',
        'BRA,2024/2025,01/05/2025,New FC,Other FC,2,1,6,3,2.10,3.10,3.40'
    ].join('\n');
    const matches = footballData.parseFootballDataCsv(csv, { division: 'BRA', season: '2425' });
    assert.equal(matches.length, 1);
    assert.equal(matches[0].homeTeam, 'New FC');
    assert.equal(matches[0].closingHome, 2.10);
    assert.equal(matches[0].closingAway, 3.40);
    assert.equal(matches[0].competitionKey, 'bra.1');
});

test('matching: abreviaturas Football-Data/365 contra ESPN en ambos sentidos', () => {
    const cases = [
        ['Man City', 'Manchester City'],
        ['Man United', 'Manchester United'],
        ['Man Utd', 'Manchester United'],
        ["M'gladbach", 'Borussia Monchengladbach'],
        ['M gladbach', 'Borussia Monchengladbach'],
        ["Nott'm Forest", 'Nottingham Forest'],
        ['Sheff United', 'Sheffield United'],
        ['Sheff Utd', 'Sheffield United'],
        ['Wolves', 'Wolverhampton Wanderers'],
        ['Ath Madrid', 'Atletico Madrid'],
        ['Ath Bilbao', 'Athletic Club'],
        ['Ein Frankfurt', 'Eintracht Frankfurt'],
        ['Paris SG', 'Paris Saint-Germain'],
        ['Inter', 'Internazionale']
    ];
    for (const [shortName, longName] of cases) {
        assert.equal(coincideNombre(shortName, longName), true, `${shortName} <-> ${longName}`);
        assert.equal(coincideNombre(longName, shortName), true, `${longName} <-> ${shortName}`);
    }
});

test('365Scores real: perfiles consolidados desde athletesStats.tables con share acotado', () => {
    const payload = {
        competitors: {
            1: { name: 'Arsenal' },
            2: { name: 'Chelsea' }
        },
        stats: {
            athletesStats: {
                tables: [
                    {
                        name: 'Expected Goals',
                        rows: [
                            { entity: { id: 10, name: 'Star Striker', competitorId: 1, positionName: 'ST' }, stats: [{ value: 8 }] },
                            { entity: { id: 11, name: 'Mate', competitorId: 1, positionName: 'MID' }, stats: [{ value: 3 }] }
                        ]
                    },
                    {
                        name: 'Expected Assists',
                        rows: [
                            { entity: { id: 10, name: 'Star Striker', competitorId: 1, positionName: 'ST' }, stats: [{ value: 2 }] }
                        ]
                    },
                    {
                        name: '365 Ratings',
                        rows: [
                            { entity: { id: 10, name: 'Star Striker', competitorId: 1, positionName: 'ST' }, stats: [{ value: 7.5 }] }
                        ]
                    }
                ]
            }
        }
    };
    const profiles = scores365.parsePlayerProfiles365(payload, { competitionId: 7 });
    const star = profiles.find(p => p.playerKey === '10');
    assert.ok(star);
    assert.equal(star.xg, 8);
    assert.equal(star.xa, 2);
    assert.equal(star.rating, 7.5);
    assert.equal(star.teamName, 'Arsenal');
    assert.equal(star.position, 'ST');
    assert.equal(star.expectedStarter, true);
    assert.equal(star.competitionKey, 'eng.1');
    assert.ok(star.contributionShare <= 0.45);
    assert.equal(profiles.filter(p => p.playerKey === '10').length, 1);
});

test('365Scores real: alineaciones desde game.members + lineups.members por status', () => {
    const payload = {
        game: {
            members: {
                101: { name: 'Star One', shortName: 'Star', athleteId: 101, competitorId: 1 },
                102: { name: 'Bench One', athleteId: 102, competitorId: 1 },
                103: { name: 'Injured One', athleteId: 103, competitorId: 1 },
                201: { name: 'Away Star', athleteId: 201, competitorId: 2 }
            },
            homeCompetitor: {
                id: 1,
                lineups: {
                    status: 'Confirmed',
                    members: [
                        { id: 101, status: 1, position: { name: 'ST' } },
                        { id: 102, status: 2, position: { name: 'MID' } },
                        { id: 103, status: 3, statusText: 'Missing', position: { name: 'GK' }, injury: { reason: 'Knee injury' } }
                    ]
                }
            },
            awayCompetitor: {
                id: 2,
                lineups: {
                    status: 'Confirmed',
                    members: [{ id: 201, status: 1, position: { name: 'RW' } }]
                }
            }
        }
    };
    const lineups = extractLineups365(payload);
    assert.equal(lineups.status, 'confirmed');
    assert.deepEqual(lineups.home.starters.map(p => p.name), ['Star One']);
    assert.deepEqual(lineups.home.bench.map(p => p.name), ['Bench One']);
    assert.equal(lineups.injuries.length, 1);
    assert.equal(lineups.injuries[0].side, 'home');
    assert.equal(lineups.injuries[0].name, 'Injured One');
    assert.equal(lineups.injuries[0].reason, 'Knee injury');
    assert.equal(lineups.injuries[0].position, 'GK');
});

test('365Scores real: game.members como Array devuelve 11 titulares y bajas status 3', () => {
    const members = [];
    for (let i = 0; i < 11; i++) {
        members.push({
            id: 100 + i,
            athleteId: 900 + i,
            name: `Home Player ${i + 1}`,
            shortName: `H${i + 1}`,
            competitorId: 1
        });
    }
    members.push(
        { id: 111, athleteId: 911, name: 'Bench One', shortName: 'B1', competitorId: 1 },
        { id: 112, athleteId: 912, name: 'Injured One', shortName: 'I1', competitorId: 1 },
        { id: 113, athleteId: 913, name: 'Injured Two', shortName: 'I2', competitorId: 1 },
        { id: 201, athleteId: 1201, name: 'Away Star', shortName: 'A1', competitorId: 2 }
    );
    const homeMembers = [
        { athleteId: 900, status: 1, position: { name: 'GK' } },
        ...Array.from({ length: 10 }, (_, i) => ({
            id: 101 + i,
            status: 1,
            position: { name: i % 2 ? 'DEF' : 'ST' }
        })),
        { id: 111, status: 2, position: { name: 'MID' } },
        { id: 112, status: 3, statusText: 'Missing', position: { name: 'ST' }, injury: { reason: 'Hamstring' } },
        { athleteId: 913, status: 3, statusText: 'Missing', position: { name: 'CB' }, injury: { reason: 'Ankle' } }
    ];
    const payload = {
        game: {
            members,
            homeCompetitor: {
                id: 1,
                lineups: { status: 'Confirmed', members: homeMembers }
            },
            awayCompetitor: {
                id: 2,
                lineups: {
                    status: 'Confirmed',
                    members: [{ id: 201, status: 1, position: { name: 'RW' } }]
                }
            }
        }
    };
    const lineups = extractLineups365(payload);
    assert.equal(lineups.status, 'confirmed');
    assert.equal(lineups.home.confirmed, true);
    assert.equal(lineups.home.starters.length, 11);
    assert.deepEqual(
        lineups.home.starters.map(p => p.name),
        Array.from({ length: 11 }, (_, i) => `Home Player ${i + 1}`)
    );
    assert.deepEqual(lineups.home.bench.map(p => p.name), ['Bench One']);
    assert.equal(lineups.injuries.length, 2);
    assert.deepEqual(lineups.injuries.map(i => i.name), ['Injured One', 'Injured Two']);
    assert.deepEqual(lineups.injuries.map(i => i.side), ['home', 'home']);
    assert.equal(lineups.injuries[0].reason, 'Hamstring');
    assert.equal(lineups.injuries[1].reason, 'Ankle');
});

test('365Scores: IDs reales corregidos y guardia sportId/goles en finalizados', () => {
    assert.equal(scores365.competitionKeyFor365Id(57), 'ned.1');
    assert.equal(scores365.competitionKeyFor365Id(73), 'por.1');
    assert.equal(scores365.competitionKeyFor365Id(27), null);
    assert.equal(scores365.competitionKeyFor365Id(37), null);
    assert.equal(scores365.competitionKeyFor365Id(8), null);
    const game = (id, sportId, hg, ag) => ({
        id, startTime: '2025-01-10T20:00:00Z', status: { type: 'finished' }, sportId,
        competitionDisplayName: 'League',
        homeCompetitor: { id: 1, name: 'Home FC', score: hg },
        awayCompetitor: { id: 2, name: 'Away FC', score: ag }
    });
    const parsed = scores365.parseFinishedGames365({ games: [
        game(1, 1, 2, 1),
        game(2, 2, 2, 1),
        game(3, 1, 45, 40),
        game(4, undefined, 1, 0)
    ] }, { competitionId: 57 });
    assert.deepEqual(parsed.map(m => m.sourceMatchId), ['1', '4']);
    assert.ok(parsed.every(m => m.competitionKey === 'ned.1'));
});

test('Football-Data: DNK/SWZ reales con alias DEN/SUI', () => {
    assert.equal(footballData.footballDataUrl('DNK'), 'https://www.football-data.co.uk/new/DNK.csv');
    assert.equal(footballData.footballDataUrl('DEN'), 'https://www.football-data.co.uk/new/DNK.csv');
    assert.equal(footballData.competitionKeyForDivision('DEN'), 'den.1');
    assert.equal(footballData.footballDataUrl('SWZ'), 'https://www.football-data.co.uk/new/SWZ.csv');
    assert.equal(footballData.footballDataUrl('SUI'), 'https://www.football-data.co.uk/new/SWZ.csv');
    assert.equal(footballData.competitionKeyForDivision('SUI'), 'sui.1');
});

test('signalPair: sin xG mezcla goles+SOT; con xG ignora SOT', () => {
    const noXg = ratings.signalPair(
        { homeGoals: 2, awayGoals: 1, xgHome: null, xgAway: null, xgotHome: null, xgotAway: null, sotHome: 10, sotAway: 5 },
        0.3
    );
    assert.ok(Math.abs(noXg.home.value - 2.4) < 1e-9); // 0.6*2 + 0.4*(10*0.3)
    assert.equal(noXg.home.quality, 'shots');

    const withXg = ratings.signalPair(
        { homeGoals: 2, awayGoals: 1, xgHome: 3, xgAway: 1, xgotHome: 2, xgotAway: 1, sotHome: 100, sotAway: 100 },
        0.3
    );
    assert.equal(withXg.home.value, 2.45); // 3*.45 + 2*.25 + 2*.30
    assert.equal(withXg.home.quality, 'xg');
});

test('ratings Nivel 2 (goles+SOT) superan al baseline simple en backtest sintético', () => {
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const strength = { Alpha: 1.9, Beta: 1.25, Gamma: 0.75, Delta: 1.0 };
    const teams = Object.keys(strength);
    const matches = [];
    const sampleGoals = lambda => {
        let goals = 0;
        let acc = Math.exp(-lambda);
        let cumulative = acc;
        const r = rand();
        while (r > cumulative && goals < 6) { goals++; acc *= lambda / goals; cumulative += acc; }
        return goals;
    };
    const start = Date.parse('2023-08-05T15:00:00.000Z');
    for (let i = 0; i < 220; i++) {
        const home = teams[i % teams.length];
        const away = teams[(i + 2) % teams.length];
        const lh = strength[home] * 1.15;
        const la = strength[away] * 0.85;
        const hg = sampleGoals(lh);
        const ag = sampleGoals(la);
        matches.push(ratings.normalizeHistoricalMatch({
            source: 'test',
            sourceMatchId: `sot-${i}`,
            competitionKey: 'eng.1',
            kickoffUtc: new Date(start + i * 3 * 86_400_000).toISOString(),
            homeTeam: home,
            awayTeam: away,
            homeGoals: hg,
            awayGoals: ag,
            sotHome: Math.round(lh * 3 + rand() * 2),
            sotAway: Math.round(la * 3 + rand() * 2)
        }));
    }
    const result = ratings.backtestRatingsVsBaseline(matches.filter(Boolean), { folds: 3, minTrain: 60 });
    assert.ok(result.testMatches > 50);
    assert.ok(result.improvement.log_loss > 0, `logloss ratings ${result.ratings.log_loss_1x2} vs baseline ${result.baseline.log_loss_1x2}`);
    assert.ok(result.improvement.rps > 0, `rps ratings ${result.ratings.rps_1x2} vs baseline ${result.baseline.rps_1x2}`);
});

test('ratings: Football-Data Man City (sin id) y 365 Manchester City (id 110) son 1 solo equipo', () => {
    const fdMatch = ratings.normalizeHistoricalMatch({
        source: 'football-data',
        sourceMatchId: 'fd-man-city-1',
        competitionKey: 'eng.1',
        kickoffUtc: '2025-01-05T15:00:00.000Z',
        homeTeam: 'Man City',
        awayTeam: 'Chelsea',
        homeGoals: 2,
        awayGoals: 1
    });
    const s365Match = ratings.normalizeHistoricalMatch({
        source: 'scores365',
        sourceMatchId: '365-man-city-2',
        competitionKey: 'eng.1',
        kickoffUtc: '2025-02-05T15:00:00.000Z',
        homeTeam: { id: '110', name: 'Manchester City' },
        awayTeam: { id: '999', name: 'Chelsea' },
        homeGoals: 3,
        awayGoals: 0,
        xgHome: 2.8,
        xgAway: 0.7
    });
    const computed = ratings.computeRatings([fdMatch, s365Match], {
        asOf: '2025-03-01T00:00:00.000Z',
        competitionKey: 'eng.1'
    });
    const cityTeams = Object.values(computed.teams).filter(team =>
        coincideNombre(team.teamName, 'Manchester City') || coincideNombre(team.teamName, 'Man City'));
    assert.equal(cityTeams.length, 1);
    const city = ratings.findTeamRating(computed, { name: 'Man City' });
    assert.ok(city);
    assert.equal(city.games, 2);
    assert.equal(String(city.teamId), '110');
    assert.equal(computed.teams[ratings.teamKeyOf(null, 'Man City')].games, 2);
});

test('ratings_store: refrescar borra team_ratings viejos duplicados id:* de la fecha', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-ratings-dedupe-'));
    const file = path.join(dir, 'dedupe.sqlite');
    const conn = await db.openDb(file);
    try {
        const now = new Date().toISOString();
        const matches = [
            ratings.normalizeHistoricalMatch({
                source: 'football-data', sourceMatchId: 'dedupe-fd-1', competitionKey: 'eng.1',
                kickoffUtc: '2025-01-05T15:00:00.000Z', homeTeam: 'Man City', awayTeam: 'Chelsea',
                homeGoals: 2, awayGoals: 1
            }),
            ratings.normalizeHistoricalMatch({
                source: 'scores365', sourceMatchId: 'dedupe-365-1', competitionKey: 'eng.1',
                kickoffUtc: '2025-02-05T15:00:00.000Z',
                homeTeam: { id: '110', name: 'Manchester City' },
                awayTeam: { id: '999', name: 'Chelsea' },
                homeGoals: 3, awayGoals: 0
            })
        ];
        await db.upsertHistoricalMatches(conn, matches.map(m => ratingsStore.matchToHistoricalRow(m, now)));
        await db.upsertTeamRatings(conn, [{
            competition_key: 'eng.1',
            team_key: 'id:110',
            team_id: '110',
            team_name: 'Manchester City',
            as_of: '2030-01-01',
            attack_home: 9,
            updated_at: now
        }]);
        const refreshed = await ratingsStore.refreshRatingsForCompetition(db, conn, 'eng.1', {
            asOf: '2030-01-01T00:00:00.000Z'
        });
        assert.equal(refreshed.teams, 2);
        const rows = await db.getTeamRatings(conn, 'eng.1', { asOf: '2030-01-01T00:00:00.000Z' });
        assert.equal(rows.length, 2);
        assert.ok(!rows.some(row => row.team_key === 'id:110'));
        const city = rows.find(row => row.team_key === 'name:manchester city');
        assert.ok(city);
        assert.equal(Number(city.games), 2);
        assert.equal(String(city.team_id), '110');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('ML: loadMlCalibration separa prematch/live por kind y caché', async () => {
    ml.clearMlCache();
    const rowFor = (kind, version, createdAt) => ({
        model_version: version,
        created_at: createdAt,
        active: 0,
        mode: 'shadow',
        params_json: JSON.stringify({ kind, modelVersion: version, groups: { '1X2': { weights: [0, 1], kind } } }),
        train_window_json: JSON.stringify({ kind }),
        metrics_json: JSON.stringify({})
    });
    const rows = [
        rowFor('live', 'ml-live-new', '2026-01-02T00:00:00.000Z'),
        rowFor('prematch', 'ml-pre-old', '2026-01-01T00:00:00.000Z')
    ];
    const fakeDb = {
        async openDb() { return {}; },
        async listModelVersions() { return rows; }
    };
    const prematch = await ml.loadMlCalibration({ kind: 'prematch', database: fakeDb, env: { LA_ML_MODE: 'shadow' } });
    assert.equal(prematch.model.modelVersion, 'ml-pre-old');
    assert.equal(prematch.kind, 'prematch');
    const live = await ml.loadMlCalibration({ kind: 'live', database: fakeDb, env: { LA_ML_MODE: 'shadow' } });
    assert.equal(live.model.modelVersion, 'ml-live-new');
    assert.equal(live.kind, 'live');
    const prematchAgain = await ml.loadMlCalibration({ kind: 'prematch', database: fakeDb, env: { LA_ML_MODE: 'shadow' } });
    assert.equal(prematchAgain.model.modelVersion, 'ml-pre-old');

    const mismatch = await ml.loadMlCalibration({
        kind: 'live',
        model: { kind: 'prematch', modelVersion: 'x', groups: {} },
        env: {}
    });
    assert.equal(mismatch.model, null);
    assert.equal(mismatch.reason, 'kind_mismatch');
});

test('ML: DC y DNB calibrados derivan exactamente del 1X2 calibrado', () => {
    const verdict = buildVerdict({
        mode: 'prematch', lambdaHome: 1.9, lambdaAway: 0.9, dataQuality: 'complete',
        match: { home: { name: 'Local FC' }, away: { name: 'Visita FC' } },
        analysisContext: { standings: {}, forms: {}, h2h: { total: 0 } }
    });
    const model = {
        modelVersion: 'coherent-v1',
        kind: 'prematch',
        groups: {
            '1X2': { weights: [0.2, 0.6, 0, 0, 0, 0, 0, 0], kind: 'prematch' },
            DOUBLE_CHANCE: { weights: [5, 0.1, 0, 0, 0, 0, 0, 0], kind: 'prematch' },
            DNB: { weights: [-5, 0.1, 0, 0, 0, 0, 0, 0], kind: 'prematch' }
        }
    };
    ml.applyMlCalibrationToVerdict(verdict, model, 'shadow');
    const pH = verdict.markets['1X2'].HOME.p_calibrated;
    const pD = verdict.markets['1X2'].DRAW.p_calibrated;
    const pA = verdict.markets['1X2'].AWAY.p_calibrated;
    assert.ok(Math.abs(verdict.markets.DOUBLE_CHANCE['1X'].p_calibrated - (pH + pD)) < 2e-6);
    assert.ok(Math.abs(verdict.markets.DOUBLE_CHANCE.X2.p_calibrated - (pD + pA)) < 2e-6);
    assert.ok(Math.abs(verdict.markets.DNB.HOME.p_calibrated - (pH / (pH + pA))) < 2e-6);
    assert.ok(Math.abs(verdict.markets.DNB.AWAY.p_calibrated - (pA / (pH + pA))) < 2e-6);
});

test('train_ml_shadow --kind live no falla por readOnly (BD temporal)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-ml-live-'));
    const file = path.join(dir, 'train.sqlite');
    const env = { ...process.env, LA_DB_PATH: file };
    delete env.LA_TURSO_URL;
    delete env.LA_TURSO_AUTH_TOKEN;
    try {
        const script = fs.readFileSync(path.join(ROOT, 'scripts/train_ml_shadow.js'), 'utf8');
        assert.ok(script.includes('const loadConn = await db.openDb()'));
        assert.ok(!script.includes("kind === 'live' ? await db.openDb({ readOnly: true })"));
        const res = spawnSync(process.execPath, ['scripts/train_ml_shadow.js', '--kind', 'live'], {
            cwd: ROOT,
            encoding: 'utf8',
            env,
            timeout: 120000
        });
        assert.equal(res.status, 0, res.stderr || res.stdout);
        assert.match(res.stdout, /ml-calibration-live/);
        assert.ok(fs.existsSync(file));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function serviceContext365(matchId) {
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
        lineups: { status: 'unavailable', home: { starters: [], bench: [] }, away: { starters: [], bench: [] }, injuries: [] }
    };
}

test('service: sin confirmación ESPN complementa bajas desde 365Scores sin bloquear', async () => {
    const payload365 = {
        game: {
            members: {
                1: { name: 'Star Striker', competitorId: 1 },
                2: { name: 'Home Starter', competitorId: 1 },
                3: { name: 'Away Starter', competitorId: 2 }
            },
            homeCompetitor: {
                id: 1,
                lineups: {
                    status: 'Confirmed',
                    members: [
                        { id: 2, status: 1, position: { name: 'MID' } },
                        { id: 1, status: 3, statusText: 'Missing', position: { name: 'ST' }, injury: { reason: 'Hamstring' } }
                    ]
                }
            },
            awayCompetitor: {
                id: 2,
                lineups: { status: 'Confirmed', members: [{ id: 3, status: 1, position: { name: 'ST' } }] }
            }
        }
    };
    const result = await service.analyzeMatch({ matchId: 'audit-365-1' }, {
        espn: { fetchPrematchContext: async () => serviceContext365('audit-365-1') },
        scores365LineupsProvider: async () => payload365,
        lineupProfilesProvider: async () => [
            { name: 'Star Striker', teamName: 'Arsenal', position: 'ST', xg: 8, xa: 2, expectedStarter: true },
            { name: 'Mate', teamName: 'Arsenal', position: 'MID', xg: 15, xa: 0, expectedStarter: true }
        ]
    });
    assert.equal(result.lineup_impact.status, 'confirmed');
    assert.equal(result.lineup_impact.applied, true);
    assert.match(result.reasons.join(' '), /Star Striker/);
});

test('collector: DESCARTAR compactContext y alertas conservan lambda y 4 deltas aunque ml_adjustment sea null', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-compact-ctx-'));
    const file = path.join(dir, 'collector.sqlite');
    const conn = await db.openDb(file);
    try {
        const nowMs = Date.now();
        const baselineCaptured = new Date(nowMs - 10 * 60 * 1000).toISOString();
        const baseMatch = {
            match_id: 'live-compact-1',
            league_id: 'esp.1',
            league_name: 'LaLiga',
            season: '2026/27',
            kickoff_utc: new Date(nowMs - 30 * 60 * 1000).toISOString(),
            home_team: 'Home FC',
            away_team: 'Away FC',
            status: 'live',
            created_at: baselineCaptured
        };
        await db.upsertMatch(conn, baseMatch);
        await db.upsertSnapshot(conn, {
            snapshot_id: 'snap-base-10m',
            match_id: 'live-compact-1',
            league_id: 'esp.1',
            league_name: 'LaLiga',
            season: '2026/27',
            kickoff_utc: baseMatch.kickoff_utc,
            captured_at_utc: baselineCaptured,
            source_ts_utc: baselineCaptured,
            period: '1H',
            minute: 10,
            is_final: 0,
            status: 'live',
            score_home: 0,
            score_away: 0,
            red_home: 0,
            red_away: 0,
            shots_home: 2,
            shots_away: 1,
            sot_home: 1,
            sot_away: 0,
            corners_home: 1,
            corners_away: 0,
            dangerous_attacks_home: 10,
            dangerous_attacks_away: 5,
            data_quality: 'complete',
            created_at: baselineCaptured
        });

        const info = {
            partidoId: 'live-compact-1',
            ligaId: 'esp.1',
            ligaNombre: 'LaLiga',
            minuto: 20,
            periodo: '1H',
            esEnVivo: true,
            esFinal: false,
            telemetriaDisponible: true,
            scoreAvailable: true,
            local: { id: 'h-1', nombre: 'Home FC', goles: 0, rojas: 0 },
            visitante: { id: 'a-1', nombre: 'Away FC', goles: 0, rojas: 0 },
            statsL: { totalShots: 6, shotsOnTarget: 4, wonCorners: 3, possessionPct: 60, dangerousAttacks: 24 },
            statsV: { totalShots: 2, shotsOnTarget: 1, wonCorners: 1, possessionPct: 40, dangerousAttacks: 10 },
            statsAvailability: {
                totalShots: true, shotsOnTarget: true, corners: true, possession: true, dangerousAttacks: true
            },
            tabla: {
                local: { gamesPlayed: 10, pointsFor: 18, pointsAgainst: 9 },
                visita: { gamesPlayed: 10, pointsFor: 11, pointsAgainst: 13 },
                entries: [
                    { gamesPlayed: 10, pointsFor: 18, pointsAgainst: 9 },
                    { gamesPlayed: 10, pointsFor: 11, pointsAgainst: 13 }
                ]
            },
            cuotas: {
                lineaTotales: 2.5,
                Over: 2.35,
                Under: 1.60,
                H: 1.95,
                D: 3.30,
                A: 4.10,
                proveedor: 'Bet365',
                markets: [
                    { market_key: '1X2', selection: 'HOME', line: 0, price: 1.95, phase: 'inplay', bookmaker: 'Bet365' },
                    { market_key: '1X2', selection: 'DRAW', line: 0, price: 3.30, phase: 'inplay', bookmaker: 'Bet365' },
                    { market_key: '1X2', selection: 'AWAY', line: 0, price: 4.10, phase: 'inplay', bookmaker: 'Bet365' },
                    { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, price: 2.35, phase: 'inplay', bookmaker: 'Bet365' },
                    { market_key: 'OVER_UNDER', selection: 'UNDER', line: 2.5, price: 1.60, phase: 'inplay', bookmaker: 'Bet365' }
                ]
            }
        };
        const event = {
            id: 'live-compact-1',
            ligaId: 'esp.1',
            ligaNombre: 'LaLiga',
            fecha: new Date(baseMatch.kickoff_utc),
            local: { nombre: 'Home FC' },
            visitante: { nombre: 'Away FC' }
        };
        const data = await collector.fetchLiveMatchData(event, {
            deps: {
                espn: {
                    async obtenerResumenEnVivoESPN() { return info; },
                    async fetchPrematchContext() {
                        return {
                            forms: {
                                home: { matches: 5, goalsFor: 1.6, goalsAgainst: 0.9, splitCasa: { pj: 3, gf: 1.8, gc: 0.8 } },
                                away: { matches: 5, goalsFor: 1.1, goalsAgainst: 1.2, splitFuera: { pj: 3, gf: 1.0, gc: 1.3 } }
                            },
                            dataQuality: 'complete'
                        };
                    }
                }
            }
        });

        await collector.persistLiveMatchData(conn, event, data, {
            enableAi: false,
            mlCalibrationProvider: async () => null
        });

        const preds = (await db.query(conn,
            'SELECT conviction, context_json FROM model_predictions WHERE match_id = ?',
            ['live-compact-1'])).rows;
        const descartar = preds.filter(row => row.conviction === 'DESCARTAR');
        assert.ok(descartar.length > 0);
        for (const row of descartar) {
            const ctx = JSON.parse(row.context_json);
            assert.ok(Number.isFinite(ctx.lambda_home) && ctx.lambda_home > 0);
            assert.ok(Number.isFinite(ctx.lambda_away) && ctx.lambda_away > 0);
            assert.ok(Math.abs(ctx.delta_sot_home_10 - 3) < 0.1);
            assert.ok(Math.abs(ctx.delta_sot_away_10 - 1) < 0.1);
            assert.ok(Math.abs(ctx.delta_dangerous_attacks_home_10 - 14) < 0.2);
            assert.ok(Math.abs(ctx.delta_dangerous_attacks_away_10 - 5) < 0.1);
            assert.equal(ctx.ml_model, undefined);
        }

        // Además verifica buildAlertRow cuando evaluation.context viene sin ml_adjustment
        const snapNow = (await db.query(conn,
            'SELECT * FROM snapshots WHERE match_id = ? ORDER BY captured_at_utc DESC LIMIT 1',
            ['live-compact-1'])).rows[0];
        const alertRow = require('../src/live/alerts').buildAlertRow({
            snapshot: snapNow,
            match: baseMatch,
            predictionId: 'pred-test-alert',
            market: { price: 1.95, bookmaker: 'Bet365' },
            evaluation: {
                market_key: '1X2',
                selection: 'HOME',
                line: 0,
                p_model: 0.58,
                verdict: 'ALERTA',
                confidence: 'ALTA',
                conviction: 'ALTA',
                mode: 'live',
                model_version: 'multimarket-v1',
                context: {
                    lambda_home: 1.12,
                    lambda_away: 0.64,
                    delta_sot_home_10: 3,
                    delta_sot_away_10: 1,
                    delta_dangerous_attacks_home_10: 14,
                    delta_dangerous_attacks_away_10: 5
                }
            }
        });
        const alertCtx = JSON.parse(alertRow.context_json);
        assert.equal(alertCtx.lambda_home, 1.12);
        assert.equal(alertCtx.lambda_away, 0.64);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('ML live: buildLiveTrainingRows rellena deltas desde snapshots en filas históricas DESCARTAR', () => {
    const rows = ml.buildLiveTrainingRows([{
        match_id: 'm-hist-1',
        created_at: '2026-12-07T18:00:00.000Z',
        market_key: 'OVER_UNDER',
        selection: 'OVER',
        line: 2.5,
        p_model: 0.42,
        status: 'lost',
        minute: 35,
        score_home: 1,
        score_away: 0,
        market_odds: 2.1,
        context_json: JSON.stringify({ data_quality: 'complete', score_home: 1, score_away: 0, minute: 35 }),
        snap_delta_sot_home_10: 2.5,
        snap_delta_sot_away_10: 1.2,
        snap_delta_dangerous_attacks_home_10: 11,
        snap_delta_dangerous_attacks_away_10: 6
    }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].deltaSotHome10, 2.5);
    assert.equal(rows[0].deltaSotAway10, 1.2);
    assert.equal(rows[0].deltaDangerHome10, 11);
    assert.equal(rows[0].deltaDangerAway10, 6);
});
