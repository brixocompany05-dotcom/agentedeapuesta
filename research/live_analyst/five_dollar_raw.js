'use strict';

/**
 * five_dollar_raw.js — lectura cruda y acotada de 5Dollar para F0.
 *
 * ¿Por qué no usar directamente normalizarCuotasFiveDollar?
 * Porque ese normalizador elige el "mejor" bookmaker (Pinnacle primero) y
 * mezcla mercados; F0 necesita la cuota EXACTA de Bet365. Acá se lee el JSON
 * crudo y se selecciona bookmakers[].slug === 'bet365'.
 *
 * Protecciones:
 *  - mínimo 1.2 s entre llamadas a 5Dollar
 *  - backoff ante 429 (retry-after o 5/10/20 s)
 *  - caché de fixtures 5 min y de odds 90 s
 *  - nunca imprime la API key
 */

const FIVE = require('../../ia/vivo/five_dollar_cliente');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const MIN_GAP_MS = 1200;
const FIXTURES_TTL_MS = 5 * 60 * 1000;
const ODDS_TTL_MS = 90 * 1000;
const LATE_WINDOW_LOOKBACK_MS = 6 * 60 * 60 * 1000;

let lastCall = 0;
let callCount = 0;
// Dos ventanas: "today" (00:00–24:00 UTC) y "late" (18:00 ayer–18:00 hoy),
// para no perder partidos que arrancaron antes de medianoche UTC y siguen live.
let fixturesCache = { ts: 0, data: null };
let lateFixturesCache = { ts: 0, data: null };
const oddsCache = new Map();

function utcDayStartMs(now = Date.now()) {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function fixtureWindow(lateWindow = false, now = Date.now()) {
    const today = utcDayStartMs(now);
    const start = lateWindow ? today - LATE_WINDOW_LOOKBACK_MS : today;
    return {
        start_time: Math.floor(start / 1000),
        end_time: Math.floor((start + 24 * 60 * 60 * 1000) / 1000)
    };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function _throttle() {
    const wait = MIN_GAP_MS - (Date.now() - lastCall);
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
}

async function fetchJson(endpoint, { retries = 3, timeoutMs = 10000 } = {}) {
    const key = FIVE.obtenerFiveDollarApiKey();
    if (!key) throw new Error('FIVE_DOLLAR_API_KEY no configurada');
    let lastError = null;

    for (let attempt = 1; attempt <= retries; attempt++) {
        await _throttle();
        callCount++;
        let res;
        try {
            res = await fetch(`${BASE_URL}${endpoint}`, {
                headers: {
                    Authorization: `Bearer ${key}`,
                    Accept: 'application/json'
                },
                signal: AbortSignal.timeout(timeoutMs)
            });
        } catch (err) {
            lastError = err;
            if (attempt < retries) await sleep(1000 * attempt);
            continue;
        }

        if (res.status === 429) {
            const retryAfter = Number(res.headers.get('retry-after'));
            const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
                ? retryAfter * 1000
                : 5000 * attempt;
            lastError = new Error(`5Dollar HTTP 429 (reintento ${attempt}/${retries})`);
            if (attempt < retries) await sleep(waitMs);
            continue;
        }
        if (!res.ok) {
            const err = new Error(`5Dollar HTTP ${res.status} en ${endpoint}`);
            err.status = res.status;
            throw err;
        }
        const json = await res.json();
        if (json?.success !== 1) throw new Error(`5Dollar success!=1 en ${endpoint}`);
        return json;
    }
    throw lastError || new Error(`5Dollar falló en ${endpoint}`);
}

async function getFixtures({ force = false, lateWindow = false } = {}) {
    const cache = lateWindow ? lateFixturesCache : fixturesCache;
    if (!force && cache.data && (Date.now() - cache.ts) < FIXTURES_TTL_MS) {
        return cache.data;
    }
    const window = fixtureWindow(lateWindow);
    const all = [];
    for (let page = 1; page <= 3; page++) {
        const qs = `per_page=100&page=${page}&start_time=${window.start_time}&end_time=${window.end_time}`;
        const json = await fetchJson(`/fixtures?${qs}`);
        const batch = Array.isArray(json.data) ? json.data : [];
        all.push(...batch);
        if (!json.pagination?.has_more) break;
    }
    const next = { ts: Date.now(), data: all };
    if (lateWindow) lateFixturesCache = next;
    else fixturesCache = next;
    return all;
}

function findFixture(fixtures, home, away, { preferLive = true } = {}) {
    const candidates = (Array.isArray(fixtures) ? fixtures : []).filter(f => {
        const h = f?.teams?.home?.name || '';
        const a = f?.teams?.away?.name || '';
        return teamsMatch(h, home) && teamsMatch(a, away);
    });
    if (!candidates.length) return null;
    if (preferLive) {
        const live = candidates.find(f => String(f.status || '').toLowerCase() === 'in_play');
        if (live) return live;
    }
    return candidates[0];
}

const TEAM_ALIASES = new Map([
    ['atletico mg', 'atletico mineiro'],
    ['atletico mineiro', 'atletico mineiro'],
    ['athletico pr', 'athletico paranaense'],
    ['athletico paranaense', 'athletico paranaense']
]);

function canonicalTeamName(name) {
    const key = String(name || '')
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\s._-]+/g, ' ');
    return TEAM_ALIASES.get(key) || name;
}

/**
 * 5Dollar suele abreviar clubes brasileños (Atletico Mineiro vs Atlético-MG).
 * El normalizador compartido descarta tokens de 2 letras y "atletico", así que
 * acá se resuelven esos alias antes de rendirse.
 */
function teamsMatch(a, b) {
    if (FIVE.coincideEquipo(a, b)) return true;
    return FIVE.coincideEquipo(canonicalTeamName(a), canonicalTeamName(b));
}

async function getOdds(fixtureId) {
    const id = String(fixtureId);
    const cached = oddsCache.get(id);
    if (cached && (Date.now() - cached.ts) < ODDS_TTL_MS) return cached.data;
    const json = await fetchJson(`/fixtures/${id}/odds`);
    const data = json.data || null;
    if (data) oddsCache.set(id, { ts: Date.now(), data });
    return data;
}

function bet365Odds(oddsData) {
    const bms = Array.isArray(oddsData?.bookmakers) ? oddsData.bookmakers : [];
    const bm = bms.find(b => String(b?.slug || b?.name || '').toLowerCase().includes('bet365'));
    return bm?.odds || null;
}

function validPrice(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 1.01 && n < 1000 ? Number(n.toFixed(3)) : null;
}

function _inplayBlock(odds, key) {
    return odds?.[key]?.inplay || null;
}

/**
 * M1: Over (total actual + 0.5). Busca la línea exacta en goal_line_fixed.inplay
 * y, si no, en goal_line.inplay. Si no está exacta, no hay mercado.
 */
function extractM1(odds, currentTotal) {
    const line = Number(currentTotal) + 0.5;
    if (!Number.isFinite(line)) return null;

    const fixed = Array.isArray(odds?.goal_line_fixed) ? odds.goal_line_fixed : [];
    for (const item of fixed) {
        if (Number(item?.line) !== line) continue;
        const blk = item?.inplay;
        const price = validPrice(blk?.over);
        if (price) {
            return {
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line,
                price,
                bookmaker: 'Bet365',
                source: 'goal_line_fixed.inplay'
            };
        }
    }

    const gl = odds?.goal_line?.inplay;
    if (gl && Number(gl.line) === line) {
        const price = validPrice(gl.over);
        if (price) {
            return {
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line,
                price,
                bookmaker: 'Bet365',
                source: 'goal_line.inplay'
            };
        }
    }
    return null;
}

/**
 * M2: Under 0.5 HT. 5Dollar publica una sola línea en goal_line_half.inplay.
 * Si esa línea no es exactamente 0.5, no hay mercado HT_UNDER_0_5.
 */
function extractM2(odds) {
    const blk = _inplayBlock(odds, 'goal_line_half');
    if (!blk || Number(blk.line) !== 0.5) return null;
    const price = validPrice(blk.under);
    if (!price) return null;
    return {
        market_key: 'HT_UNDER_0_5',
        selection: 'under',
        line: 0.5,
        price,
        bookmaker: 'Bet365',
        source: 'goal_line_half.inplay'
    };
}

/**
 * Diagnóstico de solo lectura para M2: no altera la regla de extracción.
 * Devuelve un resumen acotado de lo que Bet365/5Dollar trajo realmente.
 */
function describeGoalLineHalf(odds) {
    const keys = odds && typeof odds === 'object' ? Object.keys(odds) : [];
    const present = Boolean(odds && Object.prototype.hasOwnProperty.call(odds, 'goal_line_half'));
    const raw = present ? odds.goal_line_half : null;
    const inplay = raw?.inplay || null;
    const rawLine = inplay?.line;
    const line = rawLine === null || rawLine === undefined ? null : Number(rawLine);
    let status;
    if (!odds) status = 'no_bet365_odds';
    else if (!present) status = 'goal_line_half_missing';
    else if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) status = 'goal_line_half_empty';
    else if (!inplay) status = 'inplay_missing';
    else if (line === null || !Number.isFinite(line)) status = 'line_missing';
    else if (line !== 0.5) status = 'other_line';
    else if (!validPrice(inplay.under)) status = 'line_0.5_no_valid_under';
    else status = 'line_0.5';

    let rawJson = null;
    if (present) {
        try { rawJson = JSON.stringify(raw); } catch (_) { rawJson = null; }
        if (rawJson && rawJson.length > 1200) rawJson = `${rawJson.slice(0, 1200)}...`;
    }
    return {
        status,
        odds_present: Boolean(odds),
        market_keys: keys,
        goal_line_half_present: present,
        goal_line_half: raw ?? null,
        goal_line_half_json: rawJson,
        line,
        inplay_under: validPrice(inplay?.under),
        inplay_over: validPrice(inplay?.over)
    };
}

/**
 * M3: team totals / next goal. El probe F0 no los encontró en 5Dollar.
 * Si en el futuro aparecen, esta función devuelve null a propósito hasta
 * validar el parser y la línea exacta; nunca inventa una cuota.
 */
function extractM3() {
    return null;
}

/**
 * Resumen acotado del payload 5Dollar para auditoría M2. Incluye bookmakers,
 * sus keys y el bloque goal_line_half de cada uno (sin guardar el payload
 * completo).
 */
function describeFiveDollarMarkets(oddsData) {
    const bookmakers = Array.isArray(oddsData?.bookmakers) ? oddsData.bookmakers : [];
    return {
        five_dollar_present: Boolean(oddsData),
        bookmaker_count: bookmakers.length,
        bookmakers: bookmakers.slice(0, 12).map(b => ({
            slug: b?.slug || b?.name || null,
            keys: b?.odds && typeof b.odds === 'object' ? Object.keys(b.odds) : [],
            goal_line_half: b?.odds?.goal_line_half ?? null
        })),
        top_keys: oddsData && typeof oddsData === 'object' ? Object.keys(oddsData) : []
    };
}

function m3Keys(oddsData) {
    const found = [];
    const seen = new Set();
    const walk = (value, prefix, depth = 0) => {
        if (depth > 6 || value === null || value === undefined) return;
        if (Array.isArray(value)) {
            value.slice(0, 8).forEach((v, i) => walk(v, `${prefix}[${i}]`, depth + 1));
            return;
        }
        if (typeof value !== 'object') return;
        for (const [k, v] of Object.entries(value)) {
            const p = prefix ? `${prefix}.${k}` : k;
            const text = String(k).toLowerCase();
            if (/(team[_-]?total|team[_-]?goal|team[_-]?over|team[_-]?line|next[_-]?goal)/.test(text)
                && !seen.has(p)) {
                seen.add(p);
                found.push(p);
            }
            if (typeof v === 'string' && /(team[_-]?total|team[_-]?goal|next[_-]?goal)/i.test(v)
                && !seen.has(`${p}=${v}`)) {
                seen.add(`${p}=${v}`);
                found.push(`${p}=${v}`);
            }
            walk(v, p, depth + 1);
        }
    };
    walk(oddsData, '');
    return found;
}

function stats() {
    return {
        calls: callCount,
        lastCall,
        fixturesCached: Boolean(fixturesCache.data),
        lateFixturesCached: Boolean(lateFixturesCache.data)
    };
}

function clearCache() {
    fixturesCache = { ts: 0, data: null };
    lateFixturesCache = { ts: 0, data: null };
    oddsCache.clear();
    lastCall = 0;
    callCount = 0;
}

module.exports = {
    BASE_URL,
    MIN_GAP_MS,
    LATE_WINDOW_LOOKBACK_MS,
    fetchJson,
    getFixtures,
    findFixture,
    canonicalTeamName,
    teamsMatch,
    getOdds,
    bet365Odds,
    extractM1,
    extractM2,
    describeGoalLineHalf,
    describeFiveDollarMarkets,
    extractM3,
    m3Keys,
    validPrice,
    stats,
    clearCache,
    fixtureWindow
};
