'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const SCORES365 = require('../src/providers/scores365_cliente');
const ESPN = require('../src/providers/espn_cliente');
const collector = require('../src/live/collector');
const collectorRows = require('../src/live/collector_rows');
const { estimateLive } = require('../src/engine/live_model');
const { evaluateLiveMatchAI, clearAiCache } = require('../src/engine/ai_context');

const HOME_ID = 101;
const AWAY_ID = 202;
const GAME_ID = 9001;
const HOME_NAME = 'Strong Home';
const AWAY_NAME = 'Weak Away';

function gameFixture(overrides = {}) {
    return {
        id: GAME_ID,
        statusText: '2nd Half',
        homeCompetitor: { id: HOME_ID, name: HOME_NAME },
        awayCompetitor: { id: AWAY_ID, name: AWAY_NAME },
        ...overrides
    };
}

function statsPayloadSg() {
    return {
        sg: {
            statistics: [
                { name: 'Expected Goals', competitorId: HOME_ID, value: '1.85' },
                { name: 'Expected Goals', competitorId: AWAY_ID, value: '0.40' },
                { name: 'Expected Goals On Target', competitorId: HOME_ID, value: '1.20' },
                { name: 'Expected Goals On Target', competitorId: AWAY_ID, value: '0.10' },
                { name: 'Expected Assists', competitorId: HOME_ID, value: '0.84' },
                { name: 'Shots Inside The Box', competitorId: HOME_ID, value: '7' },
                { name: 'Shots Inside The Box', competitorId: AWAY_ID, value: '2' },
                { name: 'Shots Outside The Box', competitorId: HOME_ID, value: '5' },
                { name: 'Shots Outside The Box', competitorId: AWAY_ID, value: '4' },
                { name: 'Big Chances Created', competitorId: HOME_ID, value: '3' },
                { name: 'Big Chances Created', competitorId: AWAY_ID, value: '1' },
                { name: 'Big Chances Missed', competitorId: HOME_ID, value: '2' },
                { name: 'Big Chances Missed', competitorId: AWAY_ID, value: '1' },
                { name: 'Hit Woodwork', competitorId: HOME_ID, value: '1' },
                { name: 'Hit Woodwork', competitorId: AWAY_ID, value: '0' },
                { name: 'Passes Into Final Third', competitorId: HOME_ID, value: '52' },
                { name: 'Passes Into Final Third', competitorId: AWAY_ID, value: '31' },
                { name: 'Total Shots', competitorId: HOME_ID, value: '15' },
                { name: 'Total Shots', competitorId: AWAY_ID, value: '9' },
                { name: 'Shots On Target', competitorId: HOME_ID, value: '6' },
                { name: 'Shots On Target', competitorId: AWAY_ID, value: '3' },
                { name: 'Corners', competitorId: HOME_ID, value: '8' },
                { name: 'Corners', competitorId: AWAY_ID, value: '4' },
                { name: 'Possession', competitorId: HOME_ID, value: '62%' },
                { name: 'Possession', competitorId: AWAY_ID, value: '38%' },
                { name: 'Attacks', competitorId: HOME_ID, value: '98' },
                { name: 'Attacks', competitorId: AWAY_ID, value: '71' }
            ]
        }
    };
}

function okJson(payload) {
    return { ok: true, status: 200, json: async () => payload };
}

function fetchRouter({ games = [gameFixture()], stats = statsPayloadSg(), listStatus = 200, statsStatus = 200 } = {}) {
    const calls = [];
    const fetchImpl = async url => {
        calls.push(String(url));
        if (String(url).includes('/web/games/allscores')) {
            return listStatus === 200 ? okJson({ games }) : { ok: false, status: listStatus, json: async () => ({}) };
        }
        if (String(url).includes('/web/game/stats/')) {
            return statsStatus === 200 ? okJson(stats) : { ok: false, status: statsStatus, json: async () => ({}) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    fetchImpl.calls = calls;
    return fetchImpl;
}

function reset365() {
    SCORES365.clearCaches();
    clearAiCache();
}

test('365Scores: emparejamiento correcto y rechazo de invertido/ambiguo', async () => {
    reset365();
    const found = SCORES365.findGame365([gameFixture()], HOME_NAME, AWAY_NAME);
    assert.equal(found.gameId, GAME_ID);
    assert.equal(found.homeCompId, HOME_ID);
    assert.equal(found.awayCompId, AWAY_ID);

    // Invertido (local/visita cruzados): nunca se invierte el orden.
    const inverted = [gameFixture({
        homeCompetitor: { id: AWAY_ID, name: AWAY_NAME },
        awayCompetitor: { id: HOME_ID, name: HOME_NAME }
    })];
    assert.equal(SCORES365.findGame365(inverted, HOME_NAME, AWAY_NAME), null);

    // Ambiguo: dos partidos con los mismos equipos -> no adivinar.
    const ambiguous = [gameFixture(), gameFixture({ id: GAME_ID + 1 })];
    assert.equal(SCORES365.findGame365(ambiguous, HOME_NAME, AWAY_NAME), null);

    const resAmbiguous = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-amb',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: fetchRouter({ games: ambiguous })
    });
    assert.equal(resAmbiguous.status, 'no_match');
    assert.equal(resAmbiguous.statsL, null);

    const resInverted = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-inv',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: fetchRouter({ games: inverted })
    });
    assert.equal(resInverted.status, 'no_match');
});

test('365Scores: parseo exacto por competitorId (sg.statistics y forma real statistics[])', () => {
    reset365();
    const parsed = SCORES365.parseGameStats365(statsPayloadSg(), HOME_ID, AWAY_ID);
    assert.equal(parsed.home.xg, 1.85);
    assert.equal(parsed.away.xg, 0.4);
    assert.equal(parsed.home.xgot, 1.2);
    assert.equal(parsed.away.xgot, 0.1);
    assert.equal(parsed.home.xa, 0.84);
    // Campo ausente para un lado: null honesto, nunca 0 inventado.
    assert.equal(parsed.away.xa, null);
    assert.equal(parsed.home.shotsInsideBox, 7);
    assert.equal(parsed.away.shotsInsideBox, 2);
    assert.equal(parsed.home.shotsOutsideBox, 5);
    assert.equal(parsed.home.bigChances, 3);
    assert.equal(parsed.away.bigChances, 1);
    assert.equal(parsed.home.bigChancesMissed, 2);
    assert.equal(parsed.away.bigChancesMissed, 1);
    assert.equal(parsed.home.hitWoodwork, 1);
    assert.equal(parsed.away.hitWoodwork, 0);
    assert.equal(parsed.home.passesIntoFinalThird, 52);
    assert.equal(parsed.home.totalShots, 15);
    assert.equal(parsed.home.possessionPct, 62);
    assert.equal(parsed.away.possessionPct, 38);

    // Forma real actual de webws: `statistics[]` + `games[0]` con competitor ids.
    const realShape = {
        statistics: [
            { name: 'Expected Goals', competitorId: HOME_ID, value: '2.91' },
            { name: 'Expected Goals', competitorId: AWAY_ID, value: '0.65' },
            { name: 'Hit Woodwork', competitorId: HOME_ID, value: '0' }
        ],
        games: [{
            id: GAME_ID,
            homeCompetitor: { id: HOME_ID, name: HOME_NAME },
            awayCompetitor: { id: AWAY_ID, name: AWAY_NAME }
        }]
    };
    const parsedReal = SCORES365.parseGameStats365(realShape);
    assert.equal(parsedReal.home.xg, 2.91);
    assert.equal(parsedReal.away.xg, 0.65);
    assert.equal(parsedReal.home.hitWoodwork, 0);
    assert.equal(parsedReal.home.bigChances, null);

    assert.equal(SCORES365.parseGameStats365({}), null);
    assert.equal(SCORES365.parseStatNumber('63%'), 63);
    assert.equal(SCORES365.parseStatNumber(''), null);
    assert.equal(SCORES365.parseStatNumber(undefined), null);
});

test('365Scores: degradación silenciosa ante 403/500/timeout (devuelve null/status, nunca lanza)', async () => {
    reset365();
    // Lista live 403.
    const res403 = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-403',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: fetchRouter({ listStatus: 403 })
    });
    assert.equal(res403.status, 'error');
    assert.equal(res403.statsL, null);
    assert.equal(await SCORES365.fetchLiveGames365({
        fetchImpl: fetchRouter({ listStatus: 403 }),
        bypassCache: true
    }), null);

    // Stats 500 con lista OK.
    reset365();
    const res500 = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-500',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: fetchRouter({ statsStatus: 500 })
    });
    assert.equal(res500.status, 'error');
    assert.equal(res500.statsV, null);
    assert.equal(res500.gameId, GAME_ID);

    // Timeout real del cliente (3500 ms): mock que solo rechaza al abortar.
    reset365();
    const slowFetch = (_url, opts = {}) => new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('late response')), 10_000);
        opts.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
    });
    const started = Date.now();
    const resTimeout = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-timeout',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: slowFetch
    });
    const elapsed = Date.now() - started;
    assert.equal(resTimeout.status, 'error');
    assert.equal(resTimeout.statsL, null);
    assert.ok(elapsed < 7000, `el timeout debe cortar cerca de 3500 ms, tardó ${elapsed} ms`);
});

test('365Scores: kill switch LA_SCORES365_ENABLED=0 y cachés (lista/mapping/stats)', async () => {
    reset365();
    assert.equal(SCORES365.isScores365Enabled({}), true);
    assert.equal(SCORES365.isScores365Enabled({ LA_SCORES365_ENABLED: '0' }), false);
    assert.equal(SCORES365.isScores365Enabled({ LA_SCORES365_ENABLED: '1' }), true);

    let calls = 0;
    const counting = async url => {
        calls++;
        return fetchRouter({})(url);
    };
    const disabled = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-off',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: counting,
        env: { LA_SCORES365_ENABLED: '0' }
    });
    assert.equal(disabled.status, 'disabled');
    assert.equal(calls, 0);

    const first = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-cache',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: counting
    });
    assert.equal(first.status, 'loaded');
    const callsAfterFirst = calls;
    assert.ok(callsAfterFirst >= 2);

    // Segunda llamada: mapping (3 h) + stats (45 s) cacheados -> cero red nueva.
    const exploding = async () => { throw new Error('no debería llamarse: caché activa'); };
    const second = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-cache',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        fetchImpl: exploding
    });
    assert.equal(second.status, 'loaded');
    assert.equal(second.statsL.xg, 1.85);
    assert.equal(calls, callsAfterFirst);
});

function infoCon365(overrides = {}) {
    return {
        partidoId: '365-match',
        ligaId: 'eng.1',
        ligaNombre: 'Premier League',
        estado: "55'",
        esEnVivo: true,
        esFinal: false,
        minuto: 55,
        telemetriaDisponible: true,
        local: { nombre: HOME_NAME, goles: 1, rojas: 0 },
        visitante: { nombre: AWAY_NAME, goles: 0, rojas: 0 },
        statsL: {
            totalShots: 12, shotsOnTarget: 5, wonCorners: 6, possessionPct: 62,
            xg: 1.85, xgot: 1.2, shotsInsideBox: 7, bigChances: 3, bigChancesMissed: 2, hitWoodwork: 1
        },
        statsV: {
            totalShots: 6, shotsOnTarget: 2, wonCorners: 3, possessionPct: 38,
            xg: 0.4, xgot: 0.1, shotsInsideBox: 2, bigChances: 1, bigChancesMissed: 1, hitWoodwork: 0
        },
        contextoVivo: {
            tieneComentario: true,
            xgShotL: 0.9, xgShotV: 0.3,
            ocasionClaraL: 2, ocasionClaraV: 1,
            tirosAreaL: 1, tirosAreaV: 0,
            palosL: 1, palosV: 0
        },
        ...overrides
    };
}

test('persistencia: snapshotRowFromInfo guarda xG/xGOT/missed de 365 y conserva columnas ESPN', () => {
    reset365();
    const info = infoCon365();
    const match = collectorRows.matchRowFromInfo(info, {});
    const snap = collectorRows.snapshotRowFromInfo(info, match);
    assert.equal(snap.xg_home, 1.85);
    assert.equal(snap.xg_away, 0.4);
    assert.equal(snap.xgot_home, 1.2);
    assert.equal(snap.xgot_away, 0.1);
    assert.equal(snap.big_chances_missed_home, 2);
    assert.equal(snap.big_chances_missed_away, 1);
    // Dato directo 365Scores priorizado en shots_in_box_*/big_chances_*...
    assert.equal(snap.shots_in_box_home, 7);
    assert.equal(snap.big_chances_home, 3);
    // ...sin contaminar las columnas ESPN (estimación por texto).
    assert.equal(snap.espn_xg_text_home, 0.9);
    assert.equal(snap.espn_xg_text_away, 0.3);
    assert.equal(snap.espn_shots_in_box_home, 3);
    assert.equal(snap.espn_big_chances_home, 2);

    // Sin datos 365Scores: null honesto en todas las columnas nuevas.
    const sin365 = infoCon365({
        statsL: { totalShots: 12, shotsOnTarget: 5, wonCorners: 6, possessionPct: 62 },
        statsV: { totalShots: 6, shotsOnTarget: 2, wonCorners: 3, possessionPct: 38 }
    });
    const snapNull = collectorRows.snapshotRowFromInfo(sin365, collectorRows.matchRowFromInfo(sin365, {}));
    assert.equal(snapNull.xg_home, null);
    assert.equal(snapNull.xg_away, null);
    assert.equal(snapNull.xgot_home, null);
    assert.equal(snapNull.xgot_away, null);
    assert.equal(snapNull.big_chances_missed_home, null);
    assert.equal(snapNull.big_chances_missed_away, null);
});

test('estimateLive: prioriza xG/xGOT real de 365Scores y cae limpio a espn_text', () => {
    reset365();
    const prior = { lambda_home: 1.8, lambda_away: 1.4, rho: -0.10, cov: 0.04, dataQuality: 'complete' };
    const contextoVivo = {
        tieneComentario: true,
        xgShotL: 0.10,
        xgShotV: 0.10,
        peligroRec10XGL: 0,
        peligroRec10XGV: 0,
        rematesParsedL: 5,
        rematesParsedV: 5
    };
    const base = {
        prior,
        minute: 65,
        scoreHome: 0,
        scoreAway: 0,
        liveStatsAvailable: true,
        contextoVivo
    };

    const con365 = estimateLive({
        ...base,
        stats: { xgHome: 2.90, xgotHome: 1.80, xgAway: 0.60, xgotAway: 0.75 },
        deltas: { delta_xg_home_10: 0.8, delta_xg_away_10: 0.1 }
    });
    assert.equal(con365.adjustments.xg_source, 'scores365');
    assert.ok(con365.adjustments.xg_mult_home > 1.15,
        `xG 365 alto debe empujar el multiplicador, fue ${con365.adjustments.xg_mult_home}`);

    const soloTexto = estimateLive({ ...base, stats: {}, deltas: {} });
    assert.equal(soloTexto.adjustments.xg_source, 'espn_text');
    assert.ok(con365.lambda_home_remaining > soloTexto.lambda_home_remaining + 0.15,
        `365 (${con365.lambda_home_remaining}) debe superar al texto ESPN (${soloTexto.lambda_home_remaining})`);

    // Un solo lado con xG 365 no alcanza: fallback limpio a ESPN text.
    const unLado = estimateLive({ ...base, stats: { xgHome: 2.90, xgotHome: 1.80 }, deltas: {} });
    assert.equal(unLado.adjustments.xg_source, 'espn_text');

    // Sin xG de ninguna fuente.
    const sinXg = estimateLive({ prior, minute: 65, scoreHome: 0, scoreAway: 0, liveStatsAvailable: true });
    assert.equal(sinXg.adjustments.xg_source, 'none');
    assert.equal(sinXg.adjustments.xg_mult_home, null);
});

function summaryEspnFixture() {
    const stat = (name, value) => ({ name, value, displayValue: String(value) });
    const team = (id, name, homeAway) => ({ id, homeAway, score: '0', team: { id, displayName: name } });
    return {
        header: {
            league: { slug: 'eng.1', name: 'Premier League' },
            competitions: [{
                date: '2026-01-01T00:00:00.000Z',
                status: { type: { state: 'in', detail: "55'" } },
                competitors: [team('h1', HOME_NAME, 'home'), team('a1', AWAY_NAME, 'away')]
            }]
        },
        boxscore: {
            teams: [
                { team: { id: 'h1' }, statistics: [stat('possessionPct', 62), stat('totalShots', 8), stat('shotsOnTarget', 3), stat('wonCorners', 4), stat('foulsCommitted', 5)] },
                { team: { id: 'a1' }, statistics: [stat('possessionPct', 38), stat('totalShots', 5), stat('shotsOnTarget', 1), stat('wonCorners', 2), stat('foulsCommitted', 7)] }
            ]
        }
    };
}

test('ESPN: obtenerResumenEnVivoESPN fusiona 365Scores en paralelo y degrada sin romper ESPN', async () => {
    reset365();
    const info = await ESPN.obtenerResumenEnVivoESPN('espn-365-1', {
        summaryData: summaryEspnFixture(),
        usarFiveDollar: false,
        omitirExtrasLentos: true,
        omitirAlineaciones: true,
        scores365FetchImpl: fetchRouter({})
    });
    assert.equal(info.scores365StatsStatus, 'loaded');
    assert.equal(info.statsL.xg, 1.85);
    assert.equal(info.statsL.xgot, 1.2);
    assert.equal(info.statsV.xg, 0.4);
    assert.equal(info.statsL.shotsInsideBox, 7);
    assert.equal(info.statsL.bigChances, 3);
    assert.equal(info.statsL.bigChancesMissed, 2);
    assert.equal(info.statsL.xa, 0.84);
    // Básico de ESPN presente y con telemetría: 365Scores NO lo pisa (15).
    assert.equal(info.statsL.totalShots, 8);
    assert.equal(info.statsL.possessionPct, 62);
    // Palo de 365Scores reflejado en contextoVivo (ESPN trajo 0).
    assert.equal(info.contextoVivo.palosL, 1);
    // Foto ESPN-only antes de la fusión (sin commentary: null).
    assert.equal(info.statsL.espnShotsInsideBox, null);

    // La foto preserva la comparación al persistir desde este info ya fusionado.
    const snap = collectorRows.snapshotRowFromInfo(
        info, collectorRows.matchRowFromInfo(info, { id: 'espn-365-1' }));
    assert.equal(snap.xg_home, 1.85);
    assert.equal(snap.shots_in_box_home, 7);
    assert.equal(snap.espn_shots_in_box_home, null);

    // Degradación: 365 devuelve 403 -> ESPN intacto, sin excepción.
    reset365();
    const degradado = await ESPN.obtenerResumenEnVivoESPN('espn-365-2', {
        summaryData: summaryEspnFixture(),
        usarFiveDollar: false,
        omitirExtrasLentos: true,
        omitirAlineaciones: true,
        scores365FetchImpl: fetchRouter({ listStatus: 403 })
    });
    assert.equal(degradado.scores365StatsStatus, 'error');
    assert.equal(degradado.statsL.xg, undefined);
    assert.equal(degradado.statsL.totalShots, 8);
    assert.equal(degradado.telemetriaDisponible, true);

    // Apagado explícito: not_requested y cero red.
    reset365();
    let calls = 0;
    const apagado = await ESPN.obtenerResumenEnVivoESPN('espn-365-3', {
        summaryData: summaryEspnFixture(),
        usarFiveDollar: false,
        usarScores365: false,
        omitirExtrasLentos: true,
        scores365FetchImpl: async url => { calls++; return fetchRouter({})(url); }
    });
    assert.equal(apagado.scores365StatsStatus, 'not_requested');
    assert.equal(calls, 0);
});

test('collector: fetchLiveMatchData pasa usarScores365 solo en hot', async () => {
    reset365();
    const seen = [];
    const deps = {
        espn: {
            async obtenerResumenEnVivoESPN(_id, opts) {
                seen.push(opts);
                return {
                    esEnVivo: true,
                    esFinal: false,
                    estado: "27'",
                    minuto: 27,
                    ligaId: 'eng.1',
                    local: { id: 'h', nombre: HOME_NAME, goles: 0, rojas: 0 },
                    visitante: { id: 'a', nombre: AWAY_NAME, goles: 0, rojas: 0 }
                };
            }
        }
    };
    const event = { id: 'm-365-opts', ligaId: 'eng.1', ligaNombre: 'Premier League' };
    const hot = await collector.fetchLiveMatchData(event, { deps });
    assert.equal(hot.skipped, false);
    assert.equal(seen[0].usarScores365, true);
    await collector.fetchLiveMatchData(event, { deps, warmOnly: true });
    assert.equal(seen[1].usarScores365, false);
});

test('ai_context: factPayload incluye xg/xgot/shots_in_box/big_chances sin cambiar cotas', async () => {
    reset365();
    let capturedUser = null;
    const client = {
        async chatJson(args) {
            capturedUser = args.user;
            return {
                data: {
                    tempo: 'intenso',
                    dominant_side: 'home',
                    home_lambda_mult: 1.10,
                    away_lambda_mult: 0.95,
                    confidence: 0.9,
                    red_flags: [],
                    evidence: 'presión alta con xG local'
                },
                model: 'mock-model'
            };
        }
    };
    const signal = await evaluateLiveMatchAI({
        matchId: 'm-ai-365',
        homeName: HOME_NAME,
        awayName: AWAY_NAME,
        league: 'Premier League',
        minute: 55,
        scoreHome: 1,
        scoreAway: 0,
        redCardsHome: 0,
        redCardsAway: 0,
        lambdaHomeBase: 0.8,
        lambdaAwayBase: 0.5,
        stats: {
            shotsOnTargetHome: 5,
            shotsOnTargetAway: 2,
            xgHome: 1.85,
            xgAway: 0.4,
            xgotHome: 1.2,
            xgotAway: 0.1,
            shotsInBoxHome: 7,
            shotsInBoxAway: 2,
            bigChancesHome: 3,
            bigChancesAway: 1,
            bigChancesMissedHome: 2,
            bigChancesMissedAway: 1
        },
        deltas: { delta_xg_home_10: 0.8, delta_xg_away_10: 0.1 },
        contextoVivo: { tieneComentario: true, xgShotL: 0.9, xgShotV: 0.3 },
        recentCommentary: [
            { min: "50'", text: 'tiro al arco local' },
            { min: "52'", text: 'córner local' },
            { min: "54'", text: 'falta en mediocampo' }
        ]
    }, { client });
    assert.ok(signal);
    assert.ok(signal.home_lambda_mult >= 0.85 && signal.home_lambda_mult <= 1.15);
    const payload = JSON.parse(capturedUser);
    assert.equal(payload.tactical_signals.xg.home, 1.85);
    assert.equal(payload.tactical_signals.xg.away, 0.4);
    assert.equal(payload.tactical_signals.xgot.home, 1.2);
    assert.equal(payload.tactical_signals.shots_in_box.home, 7);
    assert.equal(payload.tactical_signals.big_chances.home, 3);
    assert.equal(payload.tactical_signals.big_chances_missed.away, 1);
    // El xG por texto de ESPN sigue presente para contrastar.
    assert.equal(payload.tactical_signals.xg_text.home, 0.9);
});

function game365({ id, comp = '', homeId, home, awayId, away }) {
    return {
        id,
        competitionDisplayName: comp,
        statusText: '2nd Half',
        homeCompetitor: { id: homeId, name: home },
        awayCompetitor: { id: awayId, name: away }
    };
}

test('365Scores: paridad de categoría (rechaza senior vs U21/Women y acepta misma categoría)', async () => {
    reset365();
    // Helper directo: sin falso positivo con Wolverhampton.
    assert.equal(SCORES365.esCategoriaFemenina('', '', 'Wolverhampton Wanderers', 'Chelsea'), false);
    assert.equal(SCORES365.esCategoriaFemenina('eng.1', 'Premier League', 'Arsenal', 'Chelsea'), false);
    assert.equal(SCORES365.esCategoriaFemenina('eng.wsl', '', 'Arsenal', 'Chelsea'), true);
    assert.equal(SCORES365.esCategoriaFemenina('', 'Women Premier League', 'Arsenal', 'Chelsea'), true);
    assert.equal(SCORES365.esCategoriaFemenina('', '', 'Austria (W)', 'Switzerland'), true);

    const sub21 = game365({
        id: 9101, comp: 'Premier League 2',
        homeId: 301, home: 'Arsenal U21', awayId: 302, away: 'Chelsea U21'
    });
    const women = game365({
        id: 9102, comp: 'Women Super League',
        homeId: 401, home: 'Arsenal W', awayId: 402, away: 'Chelsea W'
    });

    // Senior ESPN vs U21 en 365Scores: los nombres coinciden, la categoría no.
    assert.equal(
        SCORES365.findGame365([sub21], 'Arsenal', 'Chelsea', { leagueId: 'eng.1', leagueName: 'Premier League' }),
        null);
    assert.equal(SCORES365.findGame365([sub21], 'Arsenal', 'Chelsea'), null);

    // Senior ESPN vs Women en 365Scores.
    assert.equal(
        SCORES365.findGame365([women], 'Arsenal', 'Chelsea', { leagueId: 'eng.1', leagueName: 'Premier League' }),
        null);

    // Viceversa: ESPN U21 contra 365Scores senior también se descarta.
    assert.equal(
        SCORES365.findGame365([gameFixture()], HOME_NAME, AWAY_NAME, { leagueId: 'eng.1', leagueName: 'Premier League 2' }),
        null);

    // Misma categoría en ambos lados: se acepta.
    const foundU21 = SCORES365.findGame365(
        [sub21], 'Arsenal U21', 'Chelsea U21', { leagueId: 'eng.1', leagueName: 'Premier League 2' });
    assert.equal(foundU21.gameId, 9101);
    const foundWomen = SCORES365.findGame365(
        [women], 'Arsenal W', 'Chelsea W', { leagueId: 'eng.wsl', leagueName: 'Women Super League' });
    assert.equal(foundWomen.gameId, 9102);
    // Senior contra senior sigue pasando (regresión).
    assert.equal(
        SCORES365.findGame365([gameFixture()], HOME_NAME, AWAY_NAME, { leagueId: 'eng.1', leagueName: 'Premier League' }).gameId,
        GAME_ID);

    // Integración: obtenerStats365 con paridad rota devuelve no_match sin bajar stats.
    reset365();
    const fetchImpl = fetchRouter({ games: [sub21] });
    const res = await SCORES365.obtenerStats365({
        espnMatchId: 'espn-senior-vs-u21',
        homeName: 'Arsenal',
        awayName: 'Chelsea',
        leagueId: 'eng.1',
        leagueName: 'Premier League',
        fetchImpl
    });
    assert.equal(res.status, 'no_match');
    assert.equal(res.statsL, null);
    assert.equal(fetchImpl.calls.length, 1);
    assert.ok(fetchImpl.calls[0].includes('/web/games/allscores'));
});

test('estimateLive: xg_source none en minuto 2 aunque haya xgHome/xgAway de 365Scores', () => {
    reset365();
    const prior = { lambda_home: 1.8, lambda_away: 1.4, rho: -0.10, cov: 0.04, dataQuality: 'complete' };
    const early = estimateLive({
        prior,
        minute: 2,
        scoreHome: 0,
        scoreAway: 0,
        liveStatsAvailable: true,
        stats: { xgHome: 1.2, xgotHome: 0.8, xgAway: 0.9, xgotAway: 0.5 },
        deltas: { delta_xg_home_10: 0.5, delta_xg_away_10: 0.4 }
    });
    assert.equal(early.adjustments.xg_mult_home, null);
    assert.equal(early.adjustments.xg_mult_away, null);
    assert.equal(early.adjustments.xg_source, 'none');
});

test('collector: el context persistido incluye xg_home/xg_away/xgot y xg_source', async () => {
    reset365();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-365ctx-'));
    const file = path.join(dir, 'test.sqlite');
    const conn = await db.openDb(file);
    try {
        const markets = [];
        const addMarket = (market_key, selections, lines) => {
            for (const selection of selections) for (const line of lines) {
                markets.push({ market_key, selection, line, price: 1.9, bookmaker: 'TestBook', phase: 'inplay' });
            }
        };
        addMarket('1X2', ['HOME', 'DRAW', 'AWAY'], [0]);
        addMarket('DOUBLE_CHANCE', ['1X', 'X2', '12'], [0]);
        addMarket('DNB', ['HOME', 'AWAY'], [0]);
        addMarket('BTTS', ['YES', 'NO'], [0]);
        addMarket('OVER_UNDER', ['OVER', 'UNDER'], [0.5, 1.5, 2.5, 3.5]);
        addMarket('HT_UNDER_0_5', ['UNDER'], [0.5]);
        const info = {
            partidoId: 'm-365ctx',
            ligaId: 'eng.1',
            ligaNombre: 'Premier League',
            estado: "27'",
            esEnVivo: true,
            esFinal: false,
            minuto: 27,
            telemetriaDisponible: true,
            scoreAvailable: true,
            local: { id: 'h1', nombre: 'Strong Home', goles: 0, rojas: 0 },
            visitante: { id: 'a1', nombre: 'Weak Away', goles: 0, rojas: 0 },
            statsL: {
                totalShots: 12, shotsOnTarget: 5, wonCorners: 6, possessionPct: 62,
                dangerousAttacks: 40, shotsInsideBox: 5,
                xg: 1.85, xgot: 1.2, bigChancesMissed: 2
            },
            statsV: {
                totalShots: 6, shotsOnTarget: 2, wonCorners: 3, possessionPct: 38,
                dangerousAttacks: 20, shotsInsideBox: 2,
                xg: 0.4, xgot: 0.1, bigChancesMissed: 1
            },
            statsAvailability: { totalShots: true, shotsOnTarget: true, corners: true, possession: true, dangerousAttacks: true },
            tabla: {
                local: { gamesPlayed: 20, points: 45, pointsFor: 60, pointsAgainst: 15, rank: 1, totalEquipos: 20 },
                visita: { gamesPlayed: 20, points: 10, pointsFor: 15, pointsAgainst: 45, rank: 18, totalEquipos: 20 },
                entries: [
                    { gamesPlayed: 20, pointsFor: 60, pointsAgainst: 15 },
                    { gamesPlayed: 20, pointsFor: 15, pointsAgainst: 45 }
                ]
            },
            cuotas: { markets, esPrecioEnVivoVerificado: true, live: {}, apertura: null }
        };
        const res = await collector.processLiveMatch(conn, {
            id: 'm-365ctx',
            ligaId: 'eng.1',
            ligaNombre: 'Premier League',
            fecha: new Date('2026-01-01T00:00:00.000Z'),
            local: { nombre: 'Strong Home', goles: 0 },
            visitante: { nombre: 'Weak Away', goles: 0 }
        }, {
            enableAi: false,
            deps: {
                espn: {
                    async obtenerResumenEnVivoESPN() {
                        return info;
                    }
                }
            }
        });
        assert.equal(res.skipped, false);
        const rows = (await db.query(conn,
            "SELECT context_json FROM model_predictions WHERE match_id = ? AND conviction != 'DESCARTAR' LIMIT 5",
            ['m-365ctx'])).rows;
        assert.ok(rows.length >= 1, 'debe haber al menos una predicción no DESCARTAR');
        const ctx = JSON.parse(rows[0].context_json);
        assert.equal(ctx.xg_home, 1.85);
        assert.equal(ctx.xg_away, 0.4);
        assert.equal(ctx.xgot_home, 1.2);
        assert.equal(ctx.xgot_away, 0.1);
        assert.equal(ctx.xg_source, 'scores365');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
