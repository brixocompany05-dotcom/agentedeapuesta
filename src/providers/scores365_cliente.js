'use strict';

/**
 * CLIENTE 365SCORES (webws.365scores.com) — capa de enriquecimiento EN VIVO.
 * =========================================================================
 * Fuente opcional y NO bloqueante sobre ESPN: aporta xG/xGOT/xA, tiros dentro
 * del área, grandes ocasiones (creadas/falladas), tiros al palo y pases al
 * último tercio, métricas que ESPN no publica de forma consistente.
 *
 * Garantías estrictas:
 *  - Kill switch `LA_SCORES365_ENABLED` (activo por defecto salvo '0').
 *  - En `NODE_TEST_CONTEXT` nunca hay red real salvo `fetchImpl` inyectado.
 *  - Timeout corto (3500 ms) y máximo 1 intento por pedido.
 *  - Cualquier error HTTP/timeout/JSON inesperado devuelve `null` en silencio:
 *    este módulo NUNCA lanza y nunca debe ensuciar `errors` de `collector_runs`.
 *  - Emparejamiento estricto con ESPN: ambos equipos en el mismo orden; si hay
 *    más de un candidato ambiguo se devuelve `null` (no se adivina).
 */

const { pruneMap } = require('../utils/ttl_cache');
const { getProviderBreaker } = require('../utils/resilience');
const { coincideNombre, esCategoriaJuvenilOReserva, norm } = require('./espn_matching');
const { normalizeHistoricalMatch } = require('../engine/ratings');

const LIVE_GAMES_URL = 'https://webws.365scores.com/web/games/allscores/?appTypeId=5&langId=1&timezoneName=UTC&sports=1&onlyLiveGames=true';
const ALL_GAMES_URL = 'https://webws.365scores.com/web/games/allscores/?appTypeId=5&langId=1&timezoneName=UTC&sports=1';
const STATS_BASE_URL = 'https://webws.365scores.com/web/game/stats/?appTypeId=5&langId=1&timezoneName=UTC&games=';
const RESULTS_BASE_URL = 'https://webws.365scores.com/web/games/results/?appTypeId=5&langId=1&timezoneName=UTC&competitions=';
const COMPETITION_STATS_BASE_URL = 'https://webws.365scores.com/web/stats/?appTypeId=5&langId=1&competitions=';
const GAME_BASE_URL = 'https://webws.365scores.com/web/game/?appTypeId=5&langId=1&gameId=';

/** competitionId 365Scores (verificado) -> competitionKey canónico interno. */
const COMPETITION_ID_TO_KEY = {
    7: 'eng.1', 11: 'esp.1', 17: 'ita.1', 25: 'ger.1', 35: 'fra.1',
    57: 'ned.1', 73: 'por.1', 72: 'arg.1', 104: 'usa.1', 113: 'bra.1', 141: 'mex.1', 572: 'uefa.champions'
};

/**
 * sportId del juego/competición cuando el payload lo trae (fútbol = 1).
 * IDs incorrectos históricos: 27 era baloncesto alemán y 37 Coupe de France.
 */
function sportIdOf365Game(game) {
    const raw = game?.sportId ?? game?.sport?.id ?? game?.competition?.sportId ?? game?.competition?.sport?.id ?? null;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

/** Guardia anti-deporte-equivocado: sportId != 1 (si existe) o goles > 20. */
function isFootball365Game(game) {
    const sportId = sportIdOf365Game(game);
    if (sportId !== null && sportId !== 1) return false;
    const homeGoals = Number(game?.homeCompetitor?.score ?? game?.homeCompetitor?.goals ?? game?.homeScore);
    const awayGoals = Number(game?.awayCompetitor?.score ?? game?.awayCompetitor?.goals ?? game?.awayScore);
    if (Number.isFinite(homeGoals) && homeGoals > 20) return false;
    if (Number.isFinite(awayGoals) && awayGoals > 20) return false;
    return true;
}

function competitionKeyFor365Id(competitionId) {
    if (competitionId === null || competitionId === undefined || competitionId === '') return null;
    return COMPETITION_ID_TO_KEY[String(competitionId)] || null;
}

function results365Url(competitionId, page = 1) {
    const base = `${RESULTS_BASE_URL}${encodeURIComponent(String(competitionId))}`;
    const n = Math.trunc(Number(page) || 1);
    return n > 1 ? `${base}&page=${n}` : base;
}

function gameStats365Url(gameId) {
    return `${STATS_BASE_URL}${encodeURIComponent(String(gameId))}`;
}

function competitionStats365Url(competitionId) {
    return `${COMPETITION_STATS_BASE_URL}${encodeURIComponent(String(competitionId))}`;
}

function game365Url(gameId) {
    return `${GAME_BASE_URL}${encodeURIComponent(String(gameId))}`;
}

const TIMEOUT_MS = 3500;
const LIVE_LIST_TTL_MS = 45 * 1000;
const STATS_TTL_MS = 45 * 1000;
const MAPPING_TTL_MS = 3 * 60 * 60 * 1000;
const MAX_STATS_CACHE_ENTRIES = 300;
const MAX_MAPPING_CACHE_ENTRIES = 500;

const cacheLiveGames = new Map();
const cacheStatsByGame = new Map();
const cacheMapping = new Map();
let liveGamesInFlight = null;

const FIELD_BY_STAT_NAME = {
    'expected goals': 'xg',
    'expected goals on target': 'xgot',
    'expected assists': 'xa',
    'shots inside the box': 'shotsInsideBox',
    'shots outside the box': 'shotsOutsideBox',
    'big chances created': 'bigChances',
    'big chances missed': 'bigChancesMissed',
    'hit woodwork': 'hitWoodwork',
    'passes into final third': 'passesIntoFinalThird',
    'total shots': 'totalShots',
    'shots on target': 'shotsOnTarget',
    corners: 'wonCorners',
    possession: 'possessionPct',
    attacks: 'attacks'
};

const SIDE_FIELDS = [
    'xg', 'xgot', 'xa', 'shotsInsideBox', 'shotsOutsideBox', 'bigChances',
    'bigChancesMissed', 'hitWoodwork', 'passesIntoFinalThird',
    'totalShots', 'shotsOnTarget', 'wonCorners', 'possessionPct', 'attacks'
];

function isScores365Enabled(env = process.env) {
  return String(env?.LA_SCORES365_ENABLED ?? '').trim() !== '0';
}

function emptySide() {
    const side = {};
    for (const field of SIDE_FIELDS) side[field] = null;
    return side;
}

/**
 * Parsea un valor de 365Scores de forma segura: decimales (`"2.91"`), enteros
 * (`"13"`) y porcentajes (`"63%"` -> 63). Ausente/vacío/no numérico -> `null`
 * (nunca se inventa un 0).
 */
function parseStatNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const cleaned = String(value).trim().replace(/%$/, '').replace(',', '.').trim();
    if (cleaned === '' || cleaned === '-') return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
}

function getBreaker() {
    try {
        return getProviderBreaker('scores365') || null;
    } catch (_) {
        return null;
    }
}

/**
 * GET JSON con timeout único de 3500 ms y cortacircuitos por proveedor.
 * Devuelve `{ ok: true, data }` o `{ ok: false, reason }`; NUNCA lanza.
 * El cortacircuitos solo se usa sin `fetchImpl` inyectado (con mock de test
 * no se contamina el estado global del breaker).
 */
async function fetchJson365(url, { fetchImpl = null, signal = null, env = process.env } = {}) {
    if (!isScores365Enabled(env)) return { ok: false, reason: 'disabled' };
    const injected = typeof fetchImpl === 'function';
    if (process.env.NODE_TEST_CONTEXT && !injected) return { ok: false, reason: 'disabled' };

    const breaker = injected ? null : getBreaker();
    if (breaker && !breaker.canRequest()) {
        breaker.recordShortCircuit();
        return { ok: false, reason: 'circuit_open' };
    }

    const started = Date.now();
    try {
        const doFetch = injected ? fetchImpl : globalThis.fetch;
        const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS);
        const effectiveSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
        const res = await doFetch(url, {
            signal: effectiveSignal,
            headers: { Accept: 'application/json' }
        });
        if (!res || !res.ok) {
            const status = res?.status ?? null;
            if (breaker) {
                breaker.recordFailure({
                    status,
                    reason: `http_${status ?? 'no_response'}`,
                    latencyMs: Date.now() - started,
                    tripImmediately: status === 429
                });
            }
            return { ok: false, reason: 'http', status };
        }
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object') {
            if (breaker) {
                breaker.recordFailure({
                    status: res.status ?? 200,
                    reason: 'invalid_json',
                    latencyMs: Date.now() - started
                });
            }
            return { ok: false, reason: 'invalid_json', status: res.status ?? 200 };
        }
        if (breaker) breaker.recordSuccess({ latencyMs: Date.now() - started });
        return { ok: true, data };
    } catch (_) {
        if (breaker) {
            breaker.recordFailure({
                status: null,
                reason: 'network_error',
                latencyMs: Date.now() - started
            });
        }
        return { ok: false, reason: 'network_error' };
    }
}

function pruneCache(map, ttlMs, maxEntries) {
    pruneMap(map, {
        maxEntries,
        isExpired: (entry, now) => !entry || (now - entry.ts) >= ttlMs
    });
}

function readCache(map, key, ttlMs) {
    const entry = map.get(key);
    if (!entry) return null;
    if ((Date.now() - entry.ts) >= ttlMs) {
        map.delete(key);
        return null;
    }
    return entry.data;
}

function writeCache(map, key, data, ttlMs, maxEntries) {
    const now = Date.now();
    map.set(key, { ts: now, data });
    pruneCache(map, ttlMs, maxEntries);
}

/**
 * Lista de partidos en vivo de 365Scores (caché global de 45 s: se llama una
 * vez por ventana, no una vez por partido). Devuelve el array `games` o
 * `null` ante cualquier error/disabled.
 */
async function fetchLiveGames365({ fetchImpl = null, signal = null, env = process.env, bypassCache = false } = {}) {
    if (!bypassCache) {
        const cached = readCache(cacheLiveGames, 'live', LIVE_LIST_TTL_MS);
        if (cached) return cached;
    }
    if (liveGamesInFlight && !bypassCache) return liveGamesInFlight;
    const pending = (async () => {
        const result = await fetchJson365(LIVE_GAMES_URL, { fetchImpl, signal, env });
        if (!result.ok) return null;
        const games = Array.isArray(result.data.games) ? result.data.games : null;
        if (!games) return null;
        writeCache(cacheLiveGames, 'live', games, LIVE_LIST_TTL_MS, 5);
        return games;
    })().catch(() => null).finally(() => {
        if (liveGamesInFlight === pending) liveGamesInFlight = null;
    });
    liveGamesInFlight = pending;
    return pending;
}

function gameCompetitorNames(game) {
    return {
        homeName: game?.homeCompetitor?.name || game?.teams?.home?.name || game?.home?.name || '',
        awayName: game?.awayCompetitor?.name || game?.teams?.away?.name || game?.away?.name || ''
    };
}

function gameCompetitorIds(game) {
    return {
        gameId: game?.id ?? game?.gameId ?? null,
        homeCompId: game?.homeCompetitor?.id ?? game?.teams?.home?.id ?? game?.homeCompetitorId ?? null,
        awayCompId: game?.awayCompetitor?.id ?? game?.teams?.away?.id ?? game?.awayCompetitorId ?? null
    };
}

/**
 * Categoría femenina acotada por delimitadores: la alternativa `w` suelta
 * exige borde, así nombres como "Wolverhampton" no disparan falso positivo.
 * Misma firma que `esCategoriaJuvenilOReserva`: (ligaId, ligaNombre, local, visita).
 */
function esCategoriaFemenina(ligaId = '', ligaNombre = '', local = '', visita = '') {
    const loc = typeof local === 'object' ? (local?.nombre || '') : String(local || '');
    const vis = typeof visita === 'object' ? (visita?.nombre || '') : String(visita || '');
    const texto = `${ligaId || ''} ${ligaNombre || ''} ${loc} ${vis}`;
    return /(?:^|[\s._\-\/(])(women|womens|woman|femenin[ao]?|feminin[eo]?|ladies|wsl|nwsl|w)(?=$|[\s._\-\/)])/i.test(texto);
}

function categoriaDe365(game) {
    const { homeName, awayName } = gameCompetitorNames(game);
    const liga365 = game?.competitionDisplayName || game?.competition?.name || '';
    return {
        juvenilReserva: esCategoriaJuvenilOReserva(liga365, '', homeName, awayName),
        femenina: esCategoriaFemenina(liga365, '', homeName, awayName)
    };
}

function categoriaDeEspn(homeName, awayName, { leagueId = '', leagueName = '' } = {}) {
    return {
        juvenilReserva: esCategoriaJuvenilOReserva(leagueId, leagueName, homeName, awayName),
        femenina: esCategoriaFemenina(leagueId, leagueName, homeName, awayName)
    };
}

function mismaCategoria365Espn(cat365, catEspn) {
    return cat365.juvenilReserva === catEspn.juvenilReserva
        && cat365.femenina === catEspn.femenina;
}

/**
 * Emparejamiento estricto en el MISMO orden (home con home, away con away),
 * sin invertir local/visita, y con PARIDAD DE CATEGORÍA: si el partido de
 * 365Scores es juvenil/reserva o femenino y el de ESPN no (o viceversa), el
 * candidato se descarta (evita cruzar primera división con U19/U21/Women).
 * Si hay ≠1 candidato (0 o ambiguo) devuelve null.
 * @param {string} [opts.leagueId] liga ESPN (slug) para la categoría ESPN
 * @param {string} [opts.leagueName] liga ESPN (nombre) para la categoría ESPN
 * @returns {{ gameId: any, homeCompId: any, awayCompId: any, game: any } | null}
 */
function findGame365(games, homeName, awayName, { leagueId = '', leagueName = '' } = {}) {
    if (!Array.isArray(games) || !homeName || !awayName) return null;
    const catEspn = categoriaDeEspn(homeName, awayName, { leagueId, leagueName });
    const candidates = games.filter(game => {
        const { homeName: hName, awayName: aName } = gameCompetitorNames(game);
        if (!hName || !aName) return false;
        if (!coincideNombre(homeName, hName) || !coincideNombre(awayName, aName)) return false;
        return mismaCategoria365Espn(categoriaDe365(game), catEspn);
    });
    if (candidates.length !== 1) return null;
    const game = candidates[0];
    const ids = gameCompetitorIds(game);
    if (ids.gameId === null || ids.gameId === undefined) return null;
    return { ...ids, game };
}

/**
 * Ubica el array de estadísticas en las formas conocidas del payload:
 *  - `sg.statistics` (forma documentada/testeada)
 *  - `statistics` (forma real actual de webws.365scores.com)
 *  - `gameStats[].statistics`
 */
function extractStatisticsArray(data) {
    if (!data || typeof data !== 'object') return null;
    if (Array.isArray(data.sg?.statistics)) return data.sg.statistics;
    if (Array.isArray(data.statistics)) return data.statistics;
    if (Array.isArray(data.gameStats)) {
        for (const gs of data.gameStats) {
            if (Array.isArray(gs?.statistics)) return gs.statistics;
        }
    }
    return null;
}

function statEntryName(entry) {
    return String(entry?.name || entry?.statisticName || entry?.label || entry?.title || '')
        .trim()
        .toLowerCase();
}

function statEntryValue(entry) {
    return entry?.value ?? entry?.displayValue ?? entry?.statValue ?? entry?.val ?? null;
}

/**
 * Parsea las estadísticas separando por `competitorId === homeCompId` versus
 * `awayCompId`. Campos ausentes -> `null` (nunca 0 inventado).
 * @returns {{ home: Record<string, number|null>, away: Record<string, number|null> } | null}
 */
function parseGameStats365(data, homeCompId = null, awayCompId = null) {
    const statistics = extractStatisticsArray(data);
    if (!statistics || !statistics.length) return null;

    let homeId = homeCompId;
    let awayId = awayCompId;
    if ((homeId === null || homeId === undefined) || (awayId === null || awayId === undefined)) {
        const game = Array.isArray(data.games) ? data.games[0] : null;
        if (game) {
            const ids = gameCompetitorIds(game);
            if (homeId === null || homeId === undefined) homeId = ids.homeCompId;
            if (awayId === null || awayId === undefined) awayId = ids.awayCompId;
        }
    }

    const home = emptySide();
    const away = emptySide();
    let sawAny = false;

    for (const entry of statistics) {
        if (!entry || typeof entry !== 'object') continue;
        const field = FIELD_BY_STAT_NAME[statEntryName(entry)];
        if (!field) continue;

        // Forma alternativa por lados: { name, homeValue, awayValue } / { home, away }
        const homeAlt = entry.homeValue ?? entry.home;
        const awayAlt = entry.awayValue ?? entry.away;
        const competitorId = entry.competitorId ?? entry.competitorID ?? entry.teamId ?? null;

        if (competitorId === null || competitorId === undefined) {
            if (homeAlt !== undefined || awayAlt !== undefined) {
                home[field] = parseStatNumber(homeAlt);
                away[field] = parseStatNumber(awayAlt);
                sawAny = true;
            }
            continue;
        }
        if (homeId !== null && homeId !== undefined && String(competitorId) === String(homeId)) {
            home[field] = parseStatNumber(statEntryValue(entry));
            sawAny = true;
        } else if (awayId !== null && awayId !== undefined && String(competitorId) === String(awayId)) {
            away[field] = parseStatNumber(statEntryValue(entry));
            sawAny = true;
        }
    }

    return sawAny ? { home, away } : null;
}

async function fetchGameStatsDetailed(gameId, { fetchImpl = null, signal = null, env = process.env, homeCompId = null, awayCompId = null, bypassCache = false } = {}) {
    const cacheKey = String(gameId);
    if (!bypassCache) {
        const cached = readCache(cacheStatsByGame, cacheKey, STATS_TTL_MS);
        if (cached) return { parsed: cached, error: false };
    }
    const url = `${STATS_BASE_URL}${encodeURIComponent(String(gameId))}`;
    const result = await fetchJson365(url, { fetchImpl, signal, env });
    if (!result.ok) return { parsed: null, error: true };
    const parsed = parseGameStats365(result.data, homeCompId, awayCompId);
    if (parsed) writeCache(cacheStatsByGame, cacheKey, parsed, STATS_TTL_MS, MAX_STATS_CACHE_ENTRIES);
    return { parsed, error: false };
}

/**
 * Estadísticas parseadas de un partido (`{ home, away }`) o `null` ante
 * cualquier error/sin datos. Nunca lanza.
 */
async function fetchGameStats365(gameId, opts = {}) {
    try {
        const { parsed } = await fetchGameStatsDetailed(gameId, opts);
        return parsed;
    } catch (_) {
        return null;
    }
}

function getMapping(espnMatchId) {
    return readCache(cacheMapping, espnMatchId, MAPPING_TTL_MS);
}

function setMapping(espnMatchId, mapping) {
    writeCache(cacheMapping, espnMatchId, mapping, MAPPING_TTL_MS, MAX_MAPPING_CACHE_ENTRIES);
}

/**
 * Enriquecimiento completo para un partido ESPN: resuelve el mapping
 * `espnMatchId -> { gameId, homeCompId, awayCompId }` (caché 3 h) desde la
 * lista live global (caché 45 s) y baja las stats (caché 45 s por partido).
 *
 * @returns {Promise<{ status: 'loaded'|'no_match'|'no_stats'|'disabled'|'error',
 *   gameId: any, homeCompId: any, awayCompId: any,
 *   statsL: object|null, statsV: object|null, home: object|null, away: object|null }>}
 *   Nunca lanza excepciones.
 */
async function obtenerStats365({ espnMatchId = null, homeName = '', awayName = '', leagueId = '', leagueName = '', fetchImpl = null, signal = null, env = process.env, bypassCache = false } = {}) {
    const empty = (status, extra = {}) => ({
        status,
        gameId: null,
        homeCompId: null,
        awayCompId: null,
        statsL: null,
        statsV: null,
        home: null,
        away: null,
        ...extra
    });
    try {
        if (!isScores365Enabled(env)) return empty('disabled');
        if (process.env.NODE_TEST_CONTEXT && typeof fetchImpl !== 'function') return empty('disabled');
        if (!homeName || !awayName) return empty('no_match');

        const mappingKey = espnMatchId !== null && espnMatchId !== undefined ? String(espnMatchId) : null;
        let mapping = (!bypassCache && mappingKey) ? getMapping(mappingKey) : null;

        if (!mapping) {
            const games = await fetchLiveGames365({ fetchImpl, signal, env, bypassCache });
            if (!games) return empty('error');
            const found = findGame365(games, homeName, awayName, { leagueId, leagueName });
            if (!found) return empty('no_match');
            mapping = found;
            if (mappingKey) setMapping(mappingKey, mapping);
        }

        const ids = {
            gameId: mapping.gameId,
            homeCompId: mapping.homeCompId,
            awayCompId: mapping.awayCompId
        };
        const { parsed, error } = await fetchGameStatsDetailed(mapping.gameId, {
            fetchImpl,
            signal,
            env,
            homeCompId: mapping.homeCompId,
            awayCompId: mapping.awayCompId,
            bypassCache
        });
        if (error) return empty('error', ids);
        if (!parsed) return empty('no_stats', ids);
        return {
            status: 'loaded',
            ...ids,
            statsL: parsed.home,
            statsV: parsed.away,
            home: parsed.home,
            away: parsed.away
        };
    } catch (_) {
        return empty('error');
    }
}

function isFinished365Game(game) {
    const statusText = [
        game?.status?.type, game?.status?.name, game?.status, game?.gameStatus?.type,
        game?.gameStatus, game?.statusText, game?.state
    ].filter(value => typeof value === 'string').join(' ');
    if (/\b(ft|final|finished|ended|completed|cerrado|finalizado)\b/i.test(statusText)) return true;
    if (game?.statusCode === 1 || game?.status === 1 || game?.finished === true || game?.isFinished === true) return true;
    if (statusText) return false;
    const start = Date.parse(game?.startTime || game?.startDate || game?.gameDate || '');
    const hasScore = [game?.homeCompetitor?.score, game?.awayCompetitor?.score, game?.homeScore, game?.awayScore]
        .some(value => value !== null && value !== undefined && String(value).trim() !== '');
    return hasScore && Number.isFinite(start) && start < Date.now() - 90 * 60 * 1000;
}

function embeddedStats365(game, homeCompId, awayCompId) {
    const candidates = [
        game?.statistics ? { statistics: game.statistics } : null,
        game?.gameStats ? { gameStats: game.gameStats } : null,
        game?.stats ? { statistics: game.stats } : null
    ].filter(Boolean);
    for (const candidate of candidates) {
        const parsed = parseGameStats365(candidate, homeCompId, awayCompId);
        if (parsed) return parsed;
    }
    return null;
}

/**
 * Normaliza partidos finalizados de 365Scores (lista allscores) a la forma
 * histórica interna. `statsByGameId` permite inyectar payloads de
 * `/web/game/stats/` ya obtenidos por juego para adjuntar xG/xGOT.
 */
function parseFinishedGames365(payload, opts = {}) {
    const games = Array.isArray(payload?.games) ? payload.games
        : Array.isArray(payload?.data?.games) ? payload.data.games
            : Array.isArray(payload) ? payload : [];
    const out = [];
    for (const game of games) {
        if (!game || typeof game !== 'object') continue;
        if (opts.requireFinished !== false && !isFinished365Game(game)) continue;
        if (!isFootball365Game(game)) continue;
        const ids = gameCompetitorIds(game);
        const { homeName, awayName } = gameCompetitorNames(game);
        if (!homeName || !awayName) continue;
        let stats = embeddedStats365(game, ids.homeCompId, ids.awayCompId);
        const statsPayload = opts.statsByGameId?.[String(ids.gameId)] || opts.statsByGameId?.[ids.gameId];
        if (!stats && statsPayload) stats = parseGameStats365(statsPayload, ids.homeCompId, ids.awayCompId);
        const competitionName = game.competitionDisplayName || game.competition?.name || opts.leagueName || null;
        const country = game.competition?.countryName || game.country || opts.country || null;
        const competitionId = game.competitionId ?? game.competition?.id ?? opts.competitionId ?? null;
        const competitionKey = opts.competitionKey || competitionKeyFor365Id(competitionId);
        const match = normalizeHistoricalMatch({
            source: 'scores365',
            sourceMatchId: ids.gameId ? String(ids.gameId) : null,
            competitionKey,
            country,
            leagueName: competitionName,
            season: opts.season || game.season || null,
            kickoffUtc: game.startTime || game.startDate || game.gameDate || game.date || null,
            homeTeam: { id: ids.homeCompId, name: homeName },
            awayTeam: { id: ids.awayCompId, name: awayName },
            homeGoals: game.homeCompetitor?.score ?? game.homeCompetitor?.goals ?? game.homeScore,
            awayGoals: game.awayCompetitor?.score ?? game.awayCompetitor?.goals ?? game.awayScore,
            xgHome: stats?.home?.xg ?? null,
            xgAway: stats?.away?.xg ?? null,
            xgotHome: stats?.home?.xgot ?? null,
            xgotAway: stats?.away?.xgot ?? null,
            shotsHome: stats?.home?.totalShots ?? null,
            shotsAway: stats?.away?.totalShots ?? null,
            sotHome: stats?.home?.shotsOnTarget ?? null,
            sotAway: stats?.away?.shotsOnTarget ?? null,
            bigChancesHome: stats?.home?.bigChances ?? null,
            bigChancesAway: stats?.away?.bigChances ?? null
        });
        if (match) out.push(match);
    }
    return out;
}

/**
 * Descarga la lista allscores (sin onlyLiveGames) y devuelve solo finalizados
 * normalizados. No bloqueante: cualquier fallo devuelve [].
 */
async function fetchFinishedGames365({ fromDate = null, toDate = null, fetchImpl = null, signal = null, env = process.env, statsByGameId = null, competitionKey = null, country = null, leagueName = null, season = null } = {}) {
    try {
        const params = new URLSearchParams();
        if (fromDate) params.set('fromDate', String(fromDate));
        if (toDate) params.set('toDate', String(toDate));
        const query = params.toString();
        const url = query ? `${ALL_GAMES_URL}&${query}` : ALL_GAMES_URL;
        const result = await fetchJson365(url, { fetchImpl, signal, env });
        if (!result.ok) return [];
        return parseFinishedGames365(result.data, {
            statsByGameId: statsByGameId || {}, competitionKey, country, leagueName, season
        });
    } catch (_) {
        return [];
    }
}

function profileEntryName(entry) {
    return String(entry?.name || entry?.playerName || entry?.athlete?.displayName || entry?.displayName || '').trim();
}

function finalizePlayerProfiles(rows) {
    const contribOf = row => {
        const fromParts = (row.xg !== null && row.xg !== undefined ? row.xg : 0)
            + (row.xa !== null && row.xa !== undefined ? row.xa : 0);
        if (fromParts > 0) return fromParts;
        return row.xgPlusXa !== null && row.xgPlusXa !== undefined ? row.xgPlusXa : 0;
    };
    const totals = new Map();
    for (const row of rows) {
        totals.set(row.teamKey, (totals.get(row.teamKey) || 0) + contribOf(row));
    }
    for (const row of rows) {
        const total = totals.get(row.teamKey) || 0;
        const contrib = contribOf(row);
        // El top-20 por liga puede traer 1 solo jugador de un equipo: no
        // inflar su share a 1.0. Denominador mínimo 22 y techo 0.45.
        const share = contrib > 0 ? contrib / Math.max(total, 22) : 0;
        row.contributionShare = Number(Math.max(0, Math.min(0.45, share)).toFixed(4));
    }
    return rows.sort((a, b) => (b.contributionShare || 0) - (a.contributionShare || 0));
}

function competitorName365(payload, competitorId) {
    const competitors = payload?.competitors;
    if (!competitors || competitorId === null || competitorId === undefined) return '';
    if (!Array.isArray(competitors)) {
        const entry = competitors[String(competitorId)] || competitors[competitorId];
        if (typeof entry === 'string') return entry;
        return String(entry?.name || entry?.displayName || '');
    }
    const found = competitors.find(item => String(item?.id ?? item?.competitorId ?? '') === String(competitorId));
    return String(found?.name || found?.displayName || '');
}

/**
 * Extrae perfiles individuales (xG+xA / rating) desde 365Scores.
 * Formato real: `payload.stats.athletesStats.tables[]` con
 * `competitors: id -> name` y filas `entity` + `stats[0].value`.
 * Se mantiene compatibilidad con listas planas de jugadores.
 */
function parsePlayerProfiles365(payload, opts = {}) {
    if (!payload || typeof payload !== 'object') return [];
    const competitionKey = opts.competitionKey || competitionKeyFor365Id(opts.competitionId);
    const tables = payload.stats?.athletesStats?.tables;
    if (Array.isArray(tables)) {
        /** @type {Map<string, any>} */
        const byPlayer = new Map();
        for (const table of tables) {
            const tableName = String(table?.name || '').trim().toLowerCase();
            const metric = tableName.includes('goals + assists') || tableName.includes('goals + assist')
                ? 'xgPlusXa'
                : tableName === 'expected goals' ? 'xg'
                    : tableName === 'expected assists' ? 'xa'
                        : tableName.includes('rating') ? 'rating' : null;
            if (!metric) continue;
            const tableRows = Array.isArray(table.rows) ? table.rows
                : Array.isArray(table.athletes) ? table.athletes : [];
            for (const row of tableRows) {
                const entity = row?.entity || row?.athlete || row;
                const name = String(entity?.name || entity?.displayName || row?.name || '').trim();
                if (!name) continue;
                const teamId = entity?.competitorId ?? entity?.teamId ?? row?.competitorId ?? null;
                const teamName = competitorName365(payload, teamId)
                    || String(entity?.competitor?.name || entity?.teamName || '').trim();
                const playerId = entity?.id ?? entity?.athleteId ?? row?.id ?? null;
                const key = String(playerId || `${teamId || teamName}|${norm(name)}`);
                if (!byPlayer.has(key)) {
                    byPlayer.set(key, {
                        competitionKey,
                        teamKey: teamId ? `id:${teamId}` : `name:${norm(teamName)}`,
                        teamId: teamId ? String(teamId) : null,
                        teamName: teamName || null,
                        playerKey: String(playerId || norm(name)),
                        playerName: name,
                        position: String(entity?.positionName || entity?.position?.name || entity?.position || ''),
                        xg: null,
                        xa: null,
                        xgPlusXa: null,
                        rating: null,
                        contributionShare: null,
                        importance: null,
                        // Top de la liga: se tratan como titulares esperados.
                        expectedStarter: true,
                        season: opts.season || null
                    });
                }
                const profile = byPlayer.get(key);
                const value = parseStatNumber(row?.stats?.[0]?.value ?? row?.value);
                if (value !== null) profile[metric] = value;
            }
        }
        return finalizePlayerProfiles([...byPlayer.values()].filter(row =>
            row.xg !== null || row.xa !== null || row.xgPlusXa !== null || row.rating !== null));
    }

    const lists = [
        payload.players, payload.topPlayers, payload.playerStatistics, payload.statistics,
        payload.rankings, payload.data?.players, payload.data?.topPlayers
    ].filter(Array.isArray);
    const entries = lists.flat();
    const rows = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const name = profileEntryName(entry);
        if (!name) continue;
        const teamName = String(entry.team?.name || entry.teamName || entry.competitor?.name || opts.teamName || '').trim();
        const teamId = entry.team?.id || entry.teamId || entry.competitorId || opts.teamId || null;
        const xg = parseStatNumber(entry.xg ?? entry.expectedGoals ?? entry.xG);
        const xa = parseStatNumber(entry.xa ?? entry.expectedAssists ?? entry.xA);
        const rating = parseStatNumber(entry.rating ?? entry.playerRating ?? entry.score);
        if (xg === null && xa === null && rating === null) continue;
        rows.push({
            competitionKey,
            teamKey: teamId ? `id:${teamId}` : `name:${norm(teamName)}`,
            teamId: teamId ? String(teamId) : null,
            teamName: teamName || null,
            playerKey: entry.id || entry.playerId ? String(entry.id || entry.playerId) : norm(name),
            playerName: name,
            position: String(entry.position?.name || entry.position || entry.posicion || ''),
            xg,
            xa,
            xgPlusXa: null,
            rating,
            contributionShare: null,
            importance: parseStatNumber(entry.importance),
            expectedStarter: Boolean(entry.expectedStarter ?? entry.starter),
            season: opts.season || null
        });
    }
    return finalizePlayerProfiles(rows);
}

async function fetchFinishedGamesPage365(competitionId, page = 1, opts = {}) {
    const result = await fetchJson365(results365Url(competitionId, page), {
        fetchImpl: opts.fetchImpl || null, signal: opts.signal || null, env: opts.env || process.env
    });
    if (!result.ok) return [];
    return parseFinishedGames365(result.data, {
        competitionId,
        competitionKey: opts.competitionKey || competitionKeyFor365Id(competitionId),
        requireFinished: opts.requireFinished
    });
}

async function fetchCompetitionStats365(competitionId, opts = {}) {
    const result = await fetchJson365(competitionStats365Url(competitionId), {
        fetchImpl: opts.fetchImpl || null, signal: opts.signal || null, env: opts.env || process.env
    });
    return result.ok ? result.data : null;
}

async function fetchGameLineups365(gameId, opts = {}) {
    const result = await fetchJson365(game365Url(gameId), {
        fetchImpl: opts.fetchImpl || null, signal: opts.signal || null, env: opts.env || process.env
    });
    return result.ok ? result.data : null;
}

function clearCaches() {
    cacheLiveGames.clear();
    cacheStatsByGame.clear();
    cacheMapping.clear();
    liveGamesInFlight = null;
}

module.exports = {
    LIVE_GAMES_URL,
    ALL_GAMES_URL,
    STATS_BASE_URL,
    RESULTS_BASE_URL,
    COMPETITION_STATS_BASE_URL,
    GAME_BASE_URL,
    COMPETITION_ID_TO_KEY,
    competitionKeyFor365Id,
    results365Url,
    gameStats365Url,
    competitionStats365Url,
    game365Url,
    fetchJson365,
    fetchFinishedGamesPage365,
    fetchCompetitionStats365,
    fetchGameLineups365,
    TIMEOUT_MS,
    LIVE_LIST_TTL_MS,
    STATS_TTL_MS,
    MAPPING_TTL_MS,
    isScores365Enabled,
    esCategoriaFemenina,
    parseStatNumber,
    fetchLiveGames365,
    fetchGameStats365,
    findGame365,
    findMapping365: findGame365,
    parseGameStats365,
    extractStatisticsArray,
    obtenerStats365,
    obtenerEnriquecimiento365: obtenerStats365,
    isFinished365Game,
    sportIdOf365Game,
    isFootball365Game,
    parseFinishedGames365,
    fetchFinishedGames365,
    parsePlayerProfiles365,
    clearCaches,
    limpiarCaches: clearCaches
};
