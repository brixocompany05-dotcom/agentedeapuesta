'use strict';

/**
 * CLIENTE 5DOLLARFOOTBALLAPI (`api.5dollarfootballapi.com/v1`)
 * ============================================================
 * Fuente primaria live y complemento de cuotas multi-mercado para el motor ESPN.
 *
 * Respeta el límite de 10 req/min mediante caché live de 10 s y cachés
 * prepartido más largos, con deduplicación de consultas en vuelo.
 *  - Ventana móvil estricta de máximo 9 peticiones cada 60 segundos
 */

const fs = require('fs');
const path = require('path');
const ODDS = require('./odds_feed');
const { setBounded } = require('../utils/ttl_cache');
const { getProviderBreaker } = require('../utils/resilience');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const TTL_LISTA_MS = 10 * 60 * 1000;
const TTL_LISTA_LIVE_MS = 10 * 1000;
const TTL_ODDS_LIVE_MS = 10 * 1000;
const TTL_ODDS_PRE_MS = 10 * 60 * 1000;
const TTL_STATS_LIVE_MS = 10 * 1000;
const TTL_EVENTS_LIVE_MS = 60 * 1000;
const MAX_CACHE_LISTA = 30;
const MAX_CACHE_ODDS = 500;
const MAX_CACHE_STATS = 300;
const MAX_CACHE_EVENTS = 300;
const MAX_REQ_POR_MIN = 9; // margen de seguridad bajo el tope real de 10/min
const KICKOFF_TOLERANCE_MS = 4 * 60 * 60 * 1000; // ±4 h: evita cruzar partidos de otro día/hora

const PREFERENCIA_BOOKMAKERS = ['pinnacle', 'bet365', 'betfair', 'betano', '1xbet', 'betsson', 'williamhill'];
const PREFIJOS_EQUIPO = new Set([
    'fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'deportivo',
    'atletico', 'real', 'sporting', 'united', 'city', 'inter', 'nacional',
    'union', 'de', 'del', 'la', 'el', 'los', 'las', 'san', 'santa',
    'sv', 'vfl', 'vfb', 'tsv', 'fsv', 'bsc', 'afc', 'fk', 'bk', 'ik', 'if', 'sk',
    'fodbold', 'borussia', '1846', '1899', '1904', '1909', '04', '05'
]);

const ALIAS_5D = {
    'm gladbach': 'monchengladbach',
    'mgladbach': 'monchengladbach',
    'gladbach': 'monchengladbach',
    'spurs': 'tottenham',
    'wolves': 'wolverhampton',
    'man utd': 'manchester united',
    'man city': 'manchester city',
    'psg': 'paris saint germain',
    'inter milan': 'internazionale',
    'athletic bilbao': 'athletic club',
    'bodo glimt': 'bodo'
};

const cacheLista = new Map();
const cacheListaLive = { ts: 0, data: null };
const cacheOdds = new Map();
const oddsEnVuelo = new Map();
const cacheStats = new Map();
const cacheEvents = new Map();
const timestampsReq = [];
let envKeyCache = undefined;
// Promesa en curso del barrido de /fixtures: evita cache stampede cuando
// varios partidos se recolectan en paralelo con la caché fría.
const fixturesEnVuelo = new Map();
let fixturesLiveEnVuelo = null;

function obtenerFiveDollarApiKey() {
    const envVal = String(process.env.FIVE_DOLLAR_API_KEY || '').trim();
    if (envVal) return envVal;
    if (envKeyCache !== undefined) return envKeyCache;
    envKeyCache = '';
    try {
        const envPath = path.resolve(__dirname, '..', '..', '.env');
        if (fs.existsSync(envPath)) {
            const raw = fs.readFileSync(envPath, 'utf8');
            const m = raw.match(/^\s*FIVE_DOLLAR_API_KEY\s*=\s*([^\r\n#]+)/m);
            if (m) envKeyCache = m[1].trim().replace(/^['"]|['"]$/g, '');
        }
    } catch (_) {}
    return envKeyCache;
}

function normTexto(s) {
    let t = String(s || '')
        .replace(/ø/gi, 'o')
        .replace(/æ/gi, 'ae')
        .replace(/ß/gi, 'ss')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’]/g, ' ')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    for (const [k, v] of Object.entries(ALIAS_5D)) {
        if (t.includes(k)) t = t.replace(k, v);
    }
    return t;
}

function tokensEquipo(nombre) {
    return normTexto(nombre)
        .split(' ')
        .filter(w => w.length > 2 && !/^\d+$/.test(w) && !PREFIJOS_EQUIPO.has(w));
}

function diceBigrams(a, b) {
    if (!a || !b || a.length < 4 || b.length < 4) return 0;
    const bg = (s) => {
        const m = new Map();
        for (let i = 0; i < s.length - 1; i++) {
            const p = s.slice(i, i + 2);
            m.set(p, (m.get(p) || 0) + 1);
        }
        return m;
    };
    const ma = bg(a), mb = bg(b);
    let hits = 0;
    for (const [k, va] of ma.entries()) {
        if (mb.has(k)) hits += Math.min(va, mb.get(k));
    }
    return (2 * hits) / ((a.length - 1) + (b.length - 1));
}

function coincideEquipo(a, b) {
    const na = normTexto(a);
    const nb = normTexto(b);
    if (!na || !nb) return false;
    if (na === nb || na.includes(nb) || nb.includes(na)) return true;
    const ta = tokensEquipo(a);
    const tb = tokensEquipo(b);
    if (!ta.length || !tb.length) return false;
    let hits = 0;
    for (const t of ta) {
        if (tb.some(x => x === t || (x.length >= 4 && t.length >= 4 && (x.includes(t) || t.includes(x) || diceBigrams(x, t) >= 0.72)))) {
            hits++;
        }
    }
    return hits >= 1 && hits >= Math.min(ta.length, tb.length) * 0.5;
}

function puedeConsumirCuota() {
    const ahora = Date.now();
    while (timestampsReq.length && (ahora - timestampsReq[0]) >= 60 * 1000) {
        timestampsReq.shift();
    }
    return timestampsReq.length < MAX_REQ_POR_MIN;
}

function registrarLlamada() {
    timestampsReq.push(Date.now());
}

function fechaLocal(value, timeZone = process.env.LA_TIMEZONE || 'America/Lima') {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const date = value === null || value === undefined ? new Date() : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error('fecha prematch invalida');
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function inicioDiaLocalEpoch(fecha, timeZone = process.env.LA_TIMEZONE || 'America/Lima') {
    const match = String(fecha || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) throw new Error('fecha prematch debe ser YYYY-MM-DD');
    const [, year, month, day] = match.map(Number);
    const targetWallTime = Date.UTC(year, month - 1, day);
    let guess = targetWallTime;
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    });
    for (let attempt = 0; attempt < 3; attempt++) {
        const values = Object.fromEntries(formatter.formatToParts(new Date(guess))
            .map(part => [part.type, part.value]));
        const representedWallTime = Date.UTC(
            Number(values.year), Number(values.month) - 1, Number(values.day),
            Number(values.hour), Number(values.minute), Number(values.second)
        );
        guess += targetWallTime - representedWallTime;
    }
    return Math.floor(guess / 1000);
}

function logPrematchApiEvent(diagnostic, event, fields = {}) {
    if (!diagnostic) return;
    const record = {
        event,
        status: fields.status ?? null,
        fixtures_received: Number(diagnostic.fixturesReceived) || 0,
        ...fields
    };
    const logger = diagnostic.logger || console;
    const write = logger.warn || logger.error || logger.log;
    if (typeof write === 'function') write.call(logger, JSON.stringify(record));
}

function notifyApiResponse(callback, data) {
    if (typeof callback !== 'function') return;
    try { callback(data); } catch (_) {}
}

async function fetchFiveDollar(endpoint, {
    apiKeyOverride = null,
    fetchOverride = null,
    rawResponse = false,
    maxIntentos = 2,
    timeoutMs = 4500,
    signal = null,
    prematchDiagnostics = null,
    onApiResponse = null,
    useCircuitBreaker = !fetchOverride,
    circuitBreaker = null,
    retryDelayMs = fetchOverride ? 0 : 250
} = {}) {
    const key = apiKeyOverride || obtenerFiveDollarApiKey();
    if (!key) return null;
    if (process.env.NODE_TEST_CONTEXT && !fetchOverride && !apiKeyOverride) return null;
    const breaker = circuitBreaker || getProviderBreaker('five_dollar');
    if (useCircuitBreaker && !breaker.canRequest()) {
        breaker.recordShortCircuit();
        notifyApiResponse(onApiResponse, { reason: 'circuit_open' });
        logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
            status: null,
            endpoint: endpoint.split('?')[0],
            reason: 'circuit_open'
        });
        return null;
    }
    if (!puedeConsumirCuota()) {
        notifyApiResponse(onApiResponse, { reason: 'local_rate_limit' });
        logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
            status: null,
            endpoint: endpoint.split('?')[0],
            reason: 'local_rate_limit'
        });
        return null;
    }

    const intentos = Math.max(1, Math.min(3, Number(maxIntentos) || 2));
    const doFetch = fetchOverride || fetch;
    const started = Date.now();
    let lastFailure = { status: null, reason: 'network_error' };
    for (let intento = 0; intento < intentos; intento++) {
        if (intento > 0 && !puedeConsumirCuota()) {
            lastFailure = { status: null, reason: 'local_rate_limit' };
            break;
        }
        registrarLlamada();
        try {
            const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
                ? Number(timeoutMs)
                : 4500;
            const res = await doFetch(`${BASE_URL}${endpoint}`, {
                headers: {
                    Authorization: `Bearer ${key}`,
                    Accept: 'application/json'
                },
                signal: signal
                    ? AbortSignal.any([AbortSignal.timeout(effectiveTimeoutMs), signal])
                    : AbortSignal.timeout(effectiveTimeoutMs)
            });
            if (res && res.ok) {
                const json = await res.json().catch(() => null);
                if (json && json.success === 1) {
                    if (useCircuitBreaker) breaker.recordSuccess({ latencyMs: Date.now() - started });
                    notifyApiResponse(onApiResponse, {
                        status: res.status ?? 200,
                        ok: true,
                        success: true,
                        dataType: Array.isArray(json.data) ? 'array' : typeof json.data,
                        dataCount: Array.isArray(json.data) ? json.data.length : null
                    });
                    return rawResponse ? json : json.data;
                }
                if (useCircuitBreaker) {
                    breaker.recordFailure({
                        status: res.status ?? 200,
                        reason: json === null ? 'invalid_json' : 'unexpected_envelope',
                        latencyMs: Date.now() - started
                    });
                }
                notifyApiResponse(onApiResponse, {
                    status: res.status ?? 200,
                    ok: true,
                    success: false,
                    responseFormat: json === null ? 'invalid_json' : 'unexpected_envelope'
                });
                logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
                    status: res.status ?? 200,
                    endpoint: endpoint.split('?')[0],
                    reason: json === null ? 'invalid_json' : 'unexpected_envelope'
                });
                return null;
            }
            let errorCode = null;
            try {
                const body = await res?.json?.();
                errorCode = body?.error?.code || null;
            } catch (_) {}
            lastFailure = { status: res?.status ?? null, reason: errorCode || 'http_error', errorCode };
            notifyApiResponse(onApiResponse, { ...lastFailure, ok: false });
            // No reintentar si es error de autenticación o límite de cuota
            if (res && [400, 401, 403, 404, 429].includes(res.status)) {
                if (useCircuitBreaker && (res.status === 429 || res.status === 401 || res.status === 403)) {
                    breaker.recordFailure({
                        status: res.status,
                        reason: lastFailure.reason,
                        latencyMs: Date.now() - started,
                        tripImmediately: res.status === 429
                    });
                }
                logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
                    status: res.status,
                    endpoint: endpoint.split('?')[0],
                    reason: lastFailure.reason
                });
                return null;
            }
            if (intento < intentos - 1 && retryDelayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, retryDelayMs * (intento + 1)));
            }
        } catch (_) {
            // reintento único ante caída transitoria
            lastFailure = { status: null, reason: 'network_error' };
            if (intento < intentos - 1 && retryDelayMs > 0) {
                await new Promise(resolve => setTimeout(resolve, retryDelayMs * (intento + 1)));
            }
        }
    }
    if (useCircuitBreaker && lastFailure.reason !== 'local_rate_limit') {
        breaker.recordFailure({
            status: lastFailure.status,
            reason: lastFailure.reason,
            latencyMs: Date.now() - started
        });
    }
    logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
        status: lastFailure.status,
        endpoint: endpoint.split('?')[0],
        reason: lastFailure.reason
    });
    notifyApiResponse(onApiResponse, lastFailure);
    return null;
}

function fixturesEndpoint(page, { fecha = null, timeZone, includeOdds = false, soloEnVivo = false } = {}) {
    const params = new URLSearchParams({ per_page: includeOdds ? '50' : '100', page: String(page) });
    if (soloEnVivo) return `/fixtures?${params.toString()}`;
    const startTime = inicioDiaLocalEpoch(fecha, timeZone);
    params.set('start_time', String(startTime));
    params.set('end_time', String(startTime + 24 * 60 * 60));
    params.set('status', 'scheduled');
    if (includeOdds) params.set('include', 'odds');
    return `/fixtures?${params.toString()}`;
}

async function cargarFixturesDesdeApi(opts, {
    soloEnVivo = false,
    fecha = null,
    timeZone = process.env.LA_TIMEZONE || 'America/Lima',
    cacheKey = 'default'
} = {}) {
    const readPages = async includeOdds => {
        const todos = [];
        let receivedPage = false;
        let deniedBulkOdds = false;
        for (let page = 1; page <= 10; page++) {
            let responseInfo = null;
            const endpoint = fixturesEndpoint(page, { fecha, timeZone, includeOdds, soloEnVivo });
            const json = await fetchFiveDollar(endpoint, {
                ...opts,
                rawResponse: true,
                prematchDiagnostics: soloEnVivo ? null : {
                    fixturesReceived: todos.length,
                    logger: opts?.logger
                },
                onApiResponse: info => { responseInfo = info; }
            });
            if (!json || !Array.isArray(json.data)) {
                if (json && !Array.isArray(json.data)) {
                    logPrematchApiEvent(soloEnVivo ? null : { fixturesReceived: todos.length, logger: opts?.logger },
                        'five_dollar_prematch_error', {
                            status: responseInfo?.status ?? 200,
                            endpoint: '/fixtures',
                            reason: 'unexpected_fixture_format'
                        });
                }
                deniedBulkOdds = includeOdds && !receivedPage
                    && responseInfo?.errorCode === 'insufficient_plan';
                break;
            }
            receivedPage = true;
            todos.push(...json.data);
            if (!json.pagination?.has_more) break;
        }
        return { todos, receivedPage, deniedBulkOdds };
    };

    let result = await readPages(!soloEnVivo);
    if (result.deniedBulkOdds) result = await readPages(false);
    if (!soloEnVivo && result.receivedPage && result.todos.length === 0) {
        logPrematchApiEvent({ fixturesReceived: 0, logger: opts?.logger }, 'five_dollar_prematch_empty', {
            status: 200,
            endpoint: '/fixtures',
            reason: 'empty_fixture_list'
        });
    }
    if (result.receivedPage) {
        if (soloEnVivo) {
            cacheListaLive.ts = Date.now();
            cacheListaLive.data = result.todos;
        } else {
            const now = Date.now();
            setBounded(cacheLista, cacheKey, { ts: now, data: result.todos }, {
                now,
                maxEntries: MAX_CACHE_LISTA,
                isExpired: (entry, current) => (current - entry.ts) >= TTL_LISTA_MS
            });
        }
    }
    return result.todos;
}

async function obtenerFixturesHoy({
    soloCache = false,
    soloEnVivo = false,
    fecha = null,
    timeZone = process.env.LA_TIMEZONE || 'America/Lima',
    opts = {}
} = {}) {
    const ahora = Date.now();
    const bypassCache = Boolean(opts?.bypassCache);
    const requestedDate = fechaLocal(fecha, timeZone);
    const cacheKey = `${requestedDate}|${timeZone}`;
    const ttl = soloEnVivo ? TTL_LISTA_LIVE_MS : TTL_LISTA_MS;
    const cached = soloEnVivo ? cacheListaLive : cacheLista.get(cacheKey);
    if (!bypassCache && cached?.data && (ahora - cached.ts) < ttl) {
        return soloEnVivo ? cached.data.filter(esFixtureEnVivo) : cached.data;
    }
    if (!soloEnVivo && cached && (ahora - cached.ts) >= ttl) cacheLista.delete(cacheKey);
    if (soloCache) return [];
    if (bypassCache) {
        const fresh = await cargarFixturesDesdeApi(opts, {
            soloEnVivo, fecha: requestedDate, timeZone, cacheKey
        });
        return soloEnVivo ? fresh.filter(esFixtureEnVivo) : fresh;
    }
    const inFlightKey = soloEnVivo ? 'live' : cacheKey;
    const inFlight = soloEnVivo ? fixturesLiveEnVuelo : fixturesEnVuelo.get(inFlightKey);
    if (!inFlight) {
        const pending = cargarFixturesDesdeApi(opts, {
            soloEnVivo, fecha: requestedDate, timeZone, cacheKey
        }).finally(() => {
            if (soloEnVivo) fixturesLiveEnVuelo = null;
            else if (fixturesEnVuelo.get(inFlightKey) === pending) fixturesEnVuelo.delete(inFlightKey);
        });
        if (soloEnVivo) fixturesLiveEnVuelo = pending;
        else fixturesEnVuelo.set(inFlightKey, pending);
    }
    const todos = await (soloEnVivo ? fixturesLiveEnVuelo : fixturesEnVuelo.get(inFlightKey));
    return soloEnVivo ? todos.filter(esFixtureEnVivo) : todos;
}

function esFixtureEnVivo(fixture) {
    const status = typeof fixture?.status === 'object'
        ? fixture.status.state || fixture.status.short || fixture.status.name
        : fixture?.status;
    return /^(?:in_play|live|inplay|1h|2h|ht|extra_time|penalties)$/i.test(String(status || '').trim());
}

function extraerDatosEnVivoFixture(fixture = {}) {
    const scoreSources = [fixture.score, fixture.scores, fixture.goals, fixture.result, fixture.teams];
    const scoreFor = side => {
        const aliases = side === 'home'
            ? ['home', 'home_score', 'score_home', 'home_goals', 'goals_home']
            : ['away', 'away_score', 'score_away', 'away_goals', 'goals_away'];
        for (const source of scoreSources) {
            if (!source || typeof source !== 'object') continue;
            for (const key of aliases) {
                const raw = source[key];
                const value = typeof raw === 'object' && raw !== null
                    ? raw.goals ?? raw.score ?? raw.total
                    : raw;
                const parsed = Number(value);
                if (value !== null && value !== undefined && Number.isFinite(parsed)) return parsed;
            }
        }
        const direct = Number(fixture[`${side}_score`] ?? fixture[`${side}_goals`]);
        return Number.isFinite(direct) ? direct : null;
    };
    const homeScore = scoreFor('home');
    const awayScore = scoreFor('away');
    const status = typeof fixture.status === 'object'
        ? fixture.status.state || fixture.status.short || fixture.status.name || ''
        : fixture.status || '';
    const minuteCandidates = [
        fixture.minute, fixture.elapsed, fixture.elapsed_minutes,
        fixture.time?.elapsed, fixture.time?.minute,
        fixture.status?.elapsed, fixture.status?.minute
    ];
    let minute = null;
    for (const value of minuteCandidates) {
        const parsed = Number(String(value ?? '').match(/\d+/)?.[0]);
        if (Number.isFinite(parsed)) {
            minute = parsed;
            break;
        }
    }
    const cardValue = side => {
        const red = fixture.cards?.[side]?.red ?? fixture.cards?.red_cards?.[side]
            ?? fixture.statistics?.red_cards?.[side];
        const parsed = Number(red);
        return Number.isFinite(parsed) ? parsed : null;
    };
    return {
        isLive: esFixtureEnVivo(fixture),
        status: String(status),
        minute,
        scoreHome: homeScore,
        scoreAway: awayScore,
        scoreAvailable: homeScore !== null && awayScore !== null,
        redCardsHome: cardValue('home'),
        redCardsAway: cardValue('away')
    };
}

function buscarFixtureEnLista(fixtures, homeName, awayName, { fecha = null, esEnVivo = true } = {}) {
    const candidates = (fixtures || []).filter(fixture => {
        const home = fixture?.teams?.home?.name || fixture?.home_team?.name || '';
        const away = fixture?.teams?.away?.name || fixture?.away_team?.name || '';
        return (!esEnVivo || esFixtureEnVivo(fixture))
            && coincideEquipo(home, homeName)
            && coincideEquipo(away, awayName)
            && enVentanaKickoff(fixture, { fecha, esEnVivo });
    });
    return candidates.sort((a, b) => fixtureKickoffMs(b) - fixtureKickoffMs(a))[0] || null;
}

/**
 * Timestamp UTC del fixture. La API expone `kickoff_ts` (segundos) y
 * `kickoff_utc` (ISO); se aceptan alias por si cambia el contrato.
 */
function fixtureKickoffMs(f) {
    if (!f || typeof f !== 'object') return null;
    if (Number.isFinite(Number(f.kickoff_ts)) && Number(f.kickoff_ts) > 0) {
        return Number(f.kickoff_ts) * 1000;
    }
    for (const key of ['kickoff_utc', 'kickoff', 'date', 'start_time', 'starting_at', 'utc_date']) {
        const value = f[key];
        if (!value) continue;
        const ms = Date.parse(String(value));
        if (Number.isFinite(ms)) return ms;
    }
    return null;
}

/**
 * Ventana de kickoff obligatoria cuando el caller conoce la fecha.
 * Para llamadas live sin fecha explícita se exige que el fixture esté
 * dentro de ±4 h de ahora: así un homónimo de otra jornada no cruza.
 */
function enVentanaKickoff(f, { fecha = null, esEnVivo = false } = {}) {
    const refRaw = fecha ? Date.parse(String(fecha)) : (esEnVivo ? Date.now() : NaN);
    if (!Number.isFinite(refRaw)) return true;
    const kick = fixtureKickoffMs(f);
    if (!Number.isFinite(kick)) return false;
    return Math.abs(kick - refRaw) <= KICKOFF_TOLERANCE_MS;
}

async function buscarFixtureMatch(local, visita, { esEnVivo = false, soloCache = false, fecha = null, opts = {} } = {}) {
    const lista = await obtenerFixturesHoy({ soloCache, soloEnVivo: esEnVivo, opts });
    if (!lista.length) return null;

    const candidatos = lista.filter(f => {
        const h = f?.teams?.home?.name || '';
        const a = f?.teams?.away?.name || '';
        return coincideEquipo(h, local)
            && coincideEquipo(a, visita)
            && enVentanaKickoff(f, { fecha, esEnVivo });
    });
    if (!candidatos.length) return null;
    if (esEnVivo) {
        const enVivo = candidatos.find(esFixtureEnVivo);
        if (enVivo) return enVivo;
        // Un fixture no in_play no sirve para cuotas live.
        return null;
    }
    // Pre-partido: preferir programado sobre finalizado.
    const programado = candidatos.find(f => f.status === 'scheduled' || f.status === 'not_started');
    return programado || candidatos[0];
}

function numValido(v) {
    const n = Number(v);
    return (Number.isFinite(n) && n > 1.01 && n < 1000) ? +n.toFixed(3) : null;
}

function implicitaPct(c) {
    return c > 1.01 ? +(100 / c).toFixed(2) : null;
}

/**
 * Parseo ADITIVO de mercados over/under por línea (card_line, corner_line).
 * Devuelve {opening, closing, inplay} con {line, over, under} cada fase, o null
 * si el mercado no existe o está todo vacío. No toca los campos existentes.
 */
function parsearLineaOMarket(o, clave) {
    const v = o?.[clave];
    if (!v || typeof v !== 'object') return null;
    const fase = (f) => {
        const b = v[f];
        if (!b || typeof b !== 'object') return null;
        const line = Number(b.line);
        const over = numValido(b.over);
        const under = numValido(b.under);
        if (!Number.isFinite(line) || (!over && !under)) return null;
        return { line: +line.toFixed(2), over, under };
    };
    const out = { opening: fase('opening'), closing: fase('closing'), inplay: fase('inplay') };
    return (out.opening || out.closing || out.inplay) ? out : null;
}

/**
 * Parseo ADITIVO de mercados de hándicap por lado (card_asian, corner_asian).
 * Devuelve {opening, closing, inplay} con {line, home, away} cada fase, o null.
 */
function parsearLadoMarket(o, clave) {
    const v = o?.[clave];
    if (!v || typeof v !== 'object') return null;
    const fase = (f) => {
        const b = v[f];
        if (!b || typeof b !== 'object') return null;
        const line = Number(b.line);
        const home = numValido(b.home);
        const away = numValido(b.away);
        if (!Number.isFinite(line) || (!home && !away)) return null;
        return { line: +line.toFixed(2), home, away };
    };
    const out = { opening: fase('opening'), closing: fase('closing'), inplay: fase('inplay') };
    return (out.opening || out.closing || out.inplay) ? out : null;
}

/**
 * Normaliza `/fixtures/{id}/odds` (estructura `bookmakers[]`) al contrato de `src/providers/odds_feed.js`,
 * exponiendo `H/D/A`, `Over/Under`, `totalesPorLinea`, `bttsSi/No`, `apertura`, `cierre` y `live`.
 */
function normalizarCuotasFiveDollar(oddsData) {
    const bms = Array.isArray(oddsData?.bookmakers) ? oddsData.bookmakers : [];
    if (!bms.length) return null;

    const ordenados = bms.slice().sort((a, b) => {
        const ia = PREFERENCIA_BOOKMAKERS.indexOf(String(a?.slug || '').toLowerCase());
        const ib = PREFERENCIA_BOOKMAKERS.indexOf(String(b?.slug || '').toLowerCase());
        const ra = ia === -1 ? 99 : ia;
        const rb = ib === -1 ? 99 : ib;
        return ra - rb;
    });

    const extraerDeBm = (bm) => {
        const bookmaker = String(bm?.slug || bm?.name || '').trim().toLowerCase() || null;
        const o = bm?.odds || {};
        const markets = [];
        const addMarket = (market_key, selection, line, price, phase, derived = false) => {
            const value = numValido(price);
            if (value === null || value <= 1 || !bookmaker) return;
            markets.push({
                market_key,
                selection,
                line: Number.isFinite(Number(line)) ? Number(line) : 0,
                price: value,
                bookmaker,
                phase,
                derived
            });
        };
        const addOneXTwo = (values, phase) => {
            const odds = {
                H: numValido(values?.home),
                D: numValido(values?.draw),
                A: numValido(values?.away)
            };
            addMarket('1X2', 'home', 0, odds.H, phase);
            addMarket('1X2', 'draw', 0, odds.D, phase);
            addMarket('1X2', 'away', 0, odds.A, phase);
            const derived = ODDS.derivarDe1X2(odds);
            addMarket('DOUBLE_CHANCE', '1x', 0, derived.m1X, phase, true);
            addMarket('DOUBLE_CHANCE', 'x2', 0, derived.mX2, phase, true);
            const inverse = [odds.H, odds.D, odds.A].map(value => value > 1 ? 1 / value : 0);
            const total = inverse.reduce((sum, value) => sum + value, 0);
            addMarket('DOUBLE_CHANCE', '12', 0,
                total ? 1 / ((inverse[0] + inverse[2]) / total) : null, phase, true);
            addMarket('DNB', 'home', 0, derived.dnbL, phase, true);
            addMarket('DNB', 'away', 0, derived.dnbV, phase, true);
        };
        const addBtts = (values, phase) => {
            addMarket('BTTS', 'yes', 0, values?.yes, phase);
            addMarket('BTTS', 'no', 0, values?.no, phase);
        };
        const marketBlock = (source, phase) => source?.[phase] || source?.[phase === 'opening' ? 'open' : 'close'] || null;
        const sidePrice = (block, ...keys) => {
            for (const key of keys) {
                const value = block?.[key];
                const price = value && typeof value === 'object' ? (value.price ?? value.odds) : value;
                if (numValido(price) !== null) return price;
            }
            return null;
        };
        const addDirectOutcomeMarket = (marketKey, source, phase) => {
            const block = marketBlock(source, phase);
            if (!block) return;
            if (marketKey === 'DNB') {
                addMarket(marketKey, 'home', 0, sidePrice(block, 'home', 'local'), phase);
                addMarket(marketKey, 'away', 0, sidePrice(block, 'away', 'visitor', 'visita'), phase);
            } else {
                addMarket(marketKey, '1x', 0, sidePrice(block, '1x', '1X', 'home_draw', 'homeOrDraw'), phase);
                addMarket(marketKey, 'x2', 0, sidePrice(block, 'x2', 'X2', 'draw_away', 'drawOrAway'), phase);
                addMarket(marketKey, '12', 0, sidePrice(block, '12', 'home_away', 'homeOrAway'), phase);
            }
        };
        const ox = o['1x2'] || {};
        const open1x2 = ox.opening || {};
        const close1x2 = ox.closing || {};
        const live1x2 = ox.inplay || {};
        addOneXTwo(open1x2, 'opening');
        addOneXTwo(close1x2, 'closing');
        addOneXTwo(live1x2, 'inplay');
        addBtts(o.btts?.opening, 'opening');
        addBtts(o.btts?.closing, 'closing');
        addBtts(o.btts?.inplay, 'inplay');
        for (const phase of ['opening', 'closing', 'inplay']) {
            addDirectOutcomeMarket('DNB', o.dnb || o.draw_no_bet || o.drawNoBet, phase);
            addDirectOutcomeMarket('DOUBLE_CHANCE', o.double_chance || o.doubleChance || o.double_chance_result, phase);
        }

        const gl = o.goal_line || {};
        const glClose = gl.closing || gl.opening || {};
        const glOpen = gl.opening || {};
        const glLive = gl.inplay || {};
        for (const phase of ['opening', 'closing', 'inplay']) {
            const block = gl[phase];
            const line = Number(block?.line);
            if (!Number.isFinite(line)) continue;
            addMarket('OVER_UNDER', 'over', line, block?.over, phase);
            addMarket('OVER_UNDER', 'under', line, block?.under, phase);
        }

        const buildTotalesMapa = (arr, fase) => {
            if (!Array.isArray(arr)) return null;
            const mapa = {};
            for (const item of arr) {
                const lin = Number(item?.line);
                if (!Number.isFinite(lin)) continue;
                const bloque = item?.[fase];
                const ov = numValido(bloque?.over);
                const un = numValido(bloque?.under);
                if (ov || un) {
                    mapa[String(lin)] = { Over: ov, Under: un, bookmaker };
                    addMarket('OVER_UNDER', 'over', lin, ov, fase, false);
                    addMarket('OVER_UNDER', 'under', lin, un, fase, false);
                }
            }
            return Object.keys(mapa).length ? mapa : null;
        };

        const mapaApertura = buildTotalesMapa(o.goal_line_fixed, 'opening') || {};
        const mapaPre = buildTotalesMapa(o.goal_line_fixed, 'closing') || mapaApertura;
        const mapaLive = buildTotalesMapa(o.goal_line_fixed, 'inplay') || {};

        const glHalf = o.goal_line_half?.inplay || null;
        let htTotalesPorLinea = null;
        if (glHalf && Number.isFinite(Number(glHalf.line))) {
            const ov = numValido(glHalf.over);
            const un = numValido(glHalf.under);
            const halfMarket = Number(glHalf.line) === 0.5 ? 'HT_UNDER_0_5' : 'HT_OVER_UNDER';
            if (halfMarket === 'HT_UNDER_0_5') {
                addMarket(halfMarket, 'under', glHalf.line, un, 'inplay');
            } else {
                addMarket(halfMarket, 'over', glHalf.line, ov, 'inplay');
                addMarket(halfMarket, 'under', glHalf.line, un, 'inplay');
            }
            if (ov || un) {
                htTotalesPorLinea = {
                    [String(Number(glHalf.line))]: { Over: ov, Under: un, bookmaker }
                };
            }
        }

        const bttsClose = o.btts?.closing || o.btts?.opening || {};
        const bttsLive = o.btts?.inplay || {};

        const H = numValido(close1x2.home) ?? numValido(open1x2.home);
        const D = numValido(close1x2.draw) ?? numValido(open1x2.draw);
        const A = numValido(close1x2.away) ?? numValido(open1x2.away);

        let lineaTotales = Number.isFinite(Number(glClose.line)) ? Number(glClose.line) : null;
        let Over = numValido(glClose.over);
        let Under = numValido(glClose.under);
        if (lineaTotales !== null && (Over || Under) && !mapaPre[String(lineaTotales)]) {
            mapaPre[String(lineaTotales)] = { Over, Under, bookmaker };
        }
        const par25 = mapaPre['2.5'] || null;
        const par15 = mapaPre['1.5'] || null;
        const par35 = mapaPre['3.5'] || null;
        if ((!Over || !Under) && par25) {
            lineaTotales = 2.5;
            Over = par25.Over;
            Under = par25.Under;
        }

        const bttsSi = numValido(bttsClose.yes);
        const bttsNo = numValido(bttsClose.no);

        const liveH = numValido(live1x2.home);
        const liveD = numValido(live1x2.draw);
        const liveA = numValido(live1x2.away);
        const liveLinea = Number.isFinite(Number(glLive.line)) ? Number(glLive.line) : null;
        const liveOver = numValido(glLive.over);
        const liveUnder = numValido(glLive.under);
        if (liveLinea !== null && (liveOver || liveUnder) && !mapaLive[String(liveLinea)]) {
            mapaLive[String(liveLinea)] = { Over: liveOver, Under: liveUnder, bookmaker };
        }
        const liveBttsSi = numValido(bttsLive.yes);
        const liveBttsNo = numValido(bttsLive.no);

        const tieneMapaPre = Object.keys(mapaPre).length > 0;
        const tieneMapaLive = Object.keys(mapaLive).length > 0;
        const tieneLive = Boolean(
            (liveH && liveD && liveA) ||
            (liveLinea !== null && liveOver && liveUnder) ||
            tieneMapaLive ||
            (liveBttsSi && liveBttsNo)
        );

        const ahClose = o.asian_handicap?.closing || o.asian_handicap?.opening || {};
        const ahLive = o.asian_handicap?.inplay || {};
        const liveSpreadLinea = Number.isFinite(Number(ahLive.line)) ? Number(ahLive.line) : null;
        const liveSpreadLocal = numValido(ahLive.home);
        const liveSpreadVisita = numValido(ahLive.away);

        return {
            proveedor: `5Dollar (${bm.name || bm.slug || 'bookmaker'})`,
            bookmaker,
            markets,
            H, D, A,
            Over, Under, lineaTotales,
            Over15: par15?.Over ?? null, Under15: par15?.Under ?? null,
            Over25: par25?.Over ?? (lineaTotales === 2.5 ? Over : null),
            Under25: par25?.Under ?? (lineaTotales === 2.5 ? Under : null),
            Over35: par35?.Over ?? (lineaTotales === 3.5 ? Over : null),
            Under35: par35?.Under ?? (lineaTotales === 3.5 ? Under : null),
            totalesPorLinea: tieneMapaPre ? mapaPre : null,
            bttsSi, bttsNo,
            spreadLinea: Number.isFinite(Number(ahClose.line)) ? Number(ahClose.line) : null,
            spreadLocal: numValido(ahClose.home),
            spreadVisita: numValido(ahClose.away),
            apertura: {
                H: numValido(open1x2.home),
                D: numValido(open1x2.draw),
                A: numValido(open1x2.away),
                Over: numValido(glOpen.over),
                Under: numValido(glOpen.under),
                bttsSi: numValido(o.btts?.opening?.yes),
                bttsNo: numValido(o.btts?.opening?.no),
                spreadLinea: Number.isFinite(Number(o.asian_handicap?.opening?.line)) ? Number(o.asian_handicap.opening.line) : null,
                spreadLocal: numValido(o.asian_handicap?.opening?.home),
                spreadVisita: numValido(o.asian_handicap?.opening?.away)
            },
            cierre: {
                H: numValido(close1x2.home),
                D: numValido(close1x2.draw),
                A: numValido(close1x2.away),
                Over: numValido(glClose.over),
                Under: numValido(glClose.under),
                bttsSi: numValido(o.btts?.closing?.yes),
                bttsNo: numValido(o.btts?.closing?.no),
                spreadLinea: Number.isFinite(Number(o.asian_handicap?.closing?.line)) ? Number(o.asian_handicap.closing.line) : null,
                spreadLocal: numValido(o.asian_handicap?.closing?.home),
                spreadVisita: numValido(o.asian_handicap?.closing?.away)
            },
            live: (tieneLive || (liveSpreadLinea !== null && (liveSpreadLocal || liveSpreadVisita))) ? {
                proveedor: `5Dollar Live (${bm.name || bm.slug || 'bookmaker'})`,
                bookmaker,
                H: liveH, D: liveD, A: liveA,
                lineaTotales: liveLinea,
                Over: liveOver, Under: liveUnder,
                bttsSi: liveBttsSi, bttsNo: liveBttsNo,
                spreadLinea: liveSpreadLinea,
                spreadLocal: liveSpreadLocal,
                spreadVisita: liveSpreadVisita,
                totalesPorLinea: tieneMapaLive ? mapaLive : null,
                htTotalesPorLinea,
                completo1X2: !!(liveH && liveD && liveA),
                completosTotales: !!(liveLinea !== null && liveOver && liveUnder)
            } : null,
            // Mercados de tarjetas y córners (parseo aditivo; producción actual no los consume)
            cardLine: parsearLineaOMarket(o, 'card_line'),
            cardAsian: parsearLadoMarket(o, 'card_asian'),
            cornerLine: parsearLineaOMarket(o, 'corner_line'),
            cornerAsian: parsearLadoMarket(o, 'corner_asian')
        };
    };

    const extraidos = ordenados.map(extraerDeBm);
    const main = extraidos.find(x => x.H && x.D && x.A) || extraidos[0];
    if (!main || (!main.H && !main.Over && !main.bttsSi && !main.live
        && !main.markets.some(item => !item.derived && ['DNB', 'DOUBLE_CHANCE'].includes(item.market_key)))) return null;

    // Completar mercados faltantes (ej. BTTS o totales) desde casas secundarias
    for (const alt of extraidos) {
        if (alt === main) continue;
        for (const market of alt.markets || []) {
            const exists = main.markets.some(item => item.market_key === market.market_key
                && item.selection === market.selection && Number(item.line) === Number(market.line)
                && item.phase === market.phase && item.derived === market.derived);
            if (!exists) main.markets.push(market);
        }
        if (!main.H && alt.H) { main.H = alt.H; main.D = alt.D; main.A = alt.A; }
        if (!main.Over && alt.Over) { main.Over = alt.Over; main.Under = alt.Under; main.lineaTotales = alt.lineaTotales; }
        if (!main.Over15 && alt.Over15) { main.Over15 = alt.Over15; main.Under15 = alt.Under15; }
        if (!main.Over25 && alt.Over25) { main.Over25 = alt.Over25; main.Under25 = alt.Under25; }
        if (!main.Over35 && alt.Over35) { main.Over35 = alt.Over35; main.Under35 = alt.Under35; }
        if (!main.totalesPorLinea && alt.totalesPorLinea) main.totalesPorLinea = alt.totalesPorLinea;
        if (!main.bttsSi && alt.bttsSi) { main.bttsSi = alt.bttsSi; main.bttsNo = alt.bttsNo; }
        if (!main.cardLine && alt.cardLine) main.cardLine = alt.cardLine;
        if (!main.cardAsian && alt.cardAsian) main.cardAsian = alt.cardAsian;
        if (!main.cornerLine && alt.cornerLine) main.cornerLine = alt.cornerLine;
        if (!main.cornerAsian && alt.cornerAsian) main.cornerAsian = alt.cornerAsian;
        if (!main.live && alt.live) main.live = alt.live;
        else if (main.live && alt.live) {
            if (!main.live.completo1X2 && alt.live.completo1X2) {
                main.live.H = alt.live.H; main.live.D = alt.live.D; main.live.A = alt.live.A;
                main.live.completo1X2 = true;
            }
            if (!main.live.totalesPorLinea && alt.live.totalesPorLinea) main.live.totalesPorLinea = alt.live.totalesPorLinea;
            // M2 depende de goal_line_half: si la casa primaria no la publica,
            // se toma entera de otra casa (cada entrada conserva su bookmaker).
            if (!main.live.htTotalesPorLinea && alt.live.htTotalesPorLinea) main.live.htTotalesPorLinea = alt.live.htTotalesPorLinea;
            if (!main.live.bttsSi && alt.live.bttsSi) { main.live.bttsSi = alt.live.bttsSi; main.live.bttsNo = alt.live.bttsNo; }
        }
    }

    const claves = ['H', 'D', 'A', 'Over', 'Under'];
    const movimientoPp = {};
    for (const k of claves) {
        const ini = main.apertura?.[k], fin = main.cierre?.[k] || main[k];
        movimientoPp[k] = (ini && fin) ? +(implicitaPct(fin) - implicitaPct(ini)).toFixed(2) : null;
    }

    return {
        ...main,
        markets: extraidos.flatMap(item => item.markets || []),
        lineaOverUnder: main.lineaTotales,
        movimientoPp,
        proveedores: ordenados.map(b => b.name || b.slug).filter(Boolean),
        numProveedores: ordenados.length,
        completo1X2: !!(main.H && main.D && main.A),
        completosTotales: !!(main.Over && main.Under && main.lineaTotales !== null),
        fuente: '5dollarfootballapi',
        capturadoEn: new Date().toISOString(),
        esPrecioEnVivoVerificado: !!(main.live && (main.live.completo1X2 || main.live.completosTotales || main.live.totalesPorLinea))
    };
}

function normalizarCuotasFixture(fixture) {
    const odds = fixture?.oddsFull || fixture?.odds;
    if (!odds || typeof odds !== 'object') return null;
    if (Array.isArray(odds.bookmakers)) return normalizarCuotasFiveDollar(odds);
    return normalizarCuotasFiveDollar({
        bookmakers: [{ name: 'Bet365', slug: 'bet365', odds }]
    });
}

/**
 * Normaliza `/fixtures/{id}/statistics` + fixture resumen (`corners`, `cards`)
 * al formato de `statsL`/`statsV` consumido por `modelo_estado.js`.
 */
function normalizarStatsFiveDollar(statsData, fixture = null) {
    const st = statsData?.statistics || null;
    if (!st && !fixture) return null;

    const sotL = Number(st?.shots_on_target?.home);
    const sotV = Number(st?.shots_on_target?.away);
    const soffL = Number(st?.shots_off_target?.home);
    const soffV = Number(st?.shots_off_target?.away);
    const posL = Number(st?.possession?.home);
    const posV = Number(st?.possession?.away);
    const attL = Number(st?.attacks?.home);
    const attV = Number(st?.attacks?.away);
    const dAttL = Number(st?.dangerous_attacks?.home);
    const dAttV = Number(st?.dangerous_attacks?.away);

    const tieneStats = Number.isFinite(sotL) || Number.isFinite(soffL) || Number.isFinite(posL);
    if (!tieneStats) return null;
    const statsAvailability = {
        shotsOnTarget: Number.isFinite(sotL) && Number.isFinite(sotV),
        totalShots: Number.isFinite(sotL) && Number.isFinite(soffL)
            && Number.isFinite(sotV) && Number.isFinite(soffV),
        possession: Number.isFinite(posL) && Number.isFinite(posV) && (posL + posV) > 0,
        dangerousAttacks: Number.isFinite(dAttL) && Number.isFinite(dAttV),
        attacks: Number.isFinite(attL) && Number.isFinite(attV),
        corners: fixture?.corners?.home !== null && fixture?.corners?.home !== undefined
            && fixture?.corners?.away !== null && fixture?.corners?.away !== undefined
            && Number.isFinite(Number(fixture.corners.home))
            && Number.isFinite(Number(fixture.corners.away))
    };

    const sotHome = Number.isFinite(sotL) ? sotL : 0;
    const sotAway = Number.isFinite(sotV) ? sotV : 0;
    const totHome = sotHome + (Number.isFinite(soffL) ? soffL : 0);
    const totAway = sotAway + (Number.isFinite(soffV) ? soffV : 0);
    const tienePosReal = Number.isFinite(posL) && Number.isFinite(posV) && (posL + posV) > 0;

    return {
        statsL: {
            shotsOnTarget: sotHome,
            totalShots: totHome,
            wonCorners: Number(fixture?.corners?.home) || 0,
            // Honesto: 0/0 (o ausente) no es 50/50. El motor viejo aplica su
            // propio default aguas abajo; nunca inventamos posesión en la fuente.
            possessionPct: tienePosReal ? posL : null,
            yellowCards: Number(fixture?.cards?.home?.yellow) || 0,
            redCards: Number(fixture?.cards?.home?.red) || 0,
            attacks: Number.isFinite(attL) ? attL : null,
            dangerousAttacks: Number.isFinite(dAttL) ? dAttL : null
        },
        statsV: {
            shotsOnTarget: sotAway,
            totalShots: totAway,
            wonCorners: Number(fixture?.corners?.away) || 0,
            possessionPct: tienePosReal ? posV : null,
            yellowCards: Number(fixture?.cards?.away?.yellow) || 0,
            redCards: Number(fixture?.cards?.away?.red) || 0,
            attacks: Number.isFinite(attV) ? attV : null,
            dangerousAttacks: Number.isFinite(dAttV) ? dAttV : null
        },
        statsAvailability,
        telemetriaDisponible: (totHome + totAway + sotHome + sotAway + (Number.isFinite(dAttL) ? dAttL + (Number.isFinite(dAttV) ? dAttV : 0) : 0)) > 0 || tienePosReal
    };
}

async function obtenerCuotasMatch(local, visita, {
    esEnVivo = false, soloCache = false, fecha = null, opts = {}, fixtureOverride = null,
    forceEndpoint = false
} = {}) {
    const fix = fixtureOverride || await buscarFixtureMatch(local, visita, { esEnVivo, soloCache, fecha, opts });
    if (!fix?.id) return null;
    const id = String(fix.id);
    const ttl = esEnVivo ? TTL_ODDS_LIVE_MS : TTL_ODDS_PRE_MS;
    const cacheKey = `${esEnVivo ? 'live' : 'prematch'}:${id}`;
    if (!esEnVivo && !forceEndpoint && fixtureOverride) {
        const inlineOdds = normalizarCuotasFixture(fixtureOverride);
        if (inlineOdds?.markets?.length) {
            const now = Date.now();
            setBounded(cacheOdds, `${cacheKey}:inline`, { ts: now, ttl: TTL_ODDS_PRE_MS, data: inlineOdds }, {
                now,
                maxEntries: MAX_CACHE_ODDS,
                isExpired: (entry, current) => (current - entry.ts) >= (entry.ttl || TTL_ODDS_PRE_MS)
            });
            return inlineOdds;
        }
    }
    const cached = cacheOdds.get(cacheKey);
    if (!opts?.bypassCache && cached
        && (Date.now() - cached.ts) < ttl) return cached.data;
    if (cached && (Date.now() - cached.ts) >= ttl) cacheOdds.delete(cacheKey);
    if (soloCache) return null;
    if (!opts?.bypassCache && oddsEnVuelo.has(cacheKey)) return oddsEnVuelo.get(cacheKey);
    const pending = (async () => {
        const prematchDiagnostics = esEnVivo ? null : {
            fixturesReceived: Number(opts?.prematchFixturesCount) || 0,
            logger: opts?.logger
        };
        const raw = await fetchFiveDollar(`/fixtures/${id}/odds`, {
            ...opts,
            prematchDiagnostics
        });
        if (!raw) return null;
        if (!Array.isArray(raw.bookmakers)) {
            logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_error', {
                status: 200,
                endpoint: `/fixtures/${id}/odds`,
                reason: 'unexpected_odds_format'
            });
            return null;
        }
        if (raw.bookmakers.length === 0) {
            logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_empty', {
                status: 200,
                endpoint: `/fixtures/${id}/odds`,
                reason: 'empty_bookmakers'
            });
            return null;
        }
        const norm = normalizarCuotasFiveDollar(raw);
        if (!norm?.markets?.length) {
            logPrematchApiEvent(prematchDiagnostics, 'five_dollar_prematch_empty', {
                status: 200,
                endpoint: `/fixtures/${id}/odds`,
                reason: 'no_prematch_markets'
            });
            return null;
        }
        const now = Date.now();
        setBounded(cacheOdds, cacheKey, { ts: now, ttl, data: norm }, {
            now,
            maxEntries: MAX_CACHE_ODDS,
            isExpired: (entry, current) => (current - entry.ts) >= (entry.ttl || TTL_ODDS_PRE_MS)
        });
        return norm;
    })().finally(() => {
        if (oddsEnVuelo.get(cacheKey) === pending) oddsEnVuelo.delete(cacheKey);
    });
    if (!opts?.bypassCache) oddsEnVuelo.set(cacheKey, pending);
    return pending;
}

async function obtenerStatsMatch(local, visita, {
    esEnVivo = true, soloCache = false, fecha = null, opts = {}, fixtureOverride = null
} = {}) {
    const fix = fixtureOverride || await buscarFixtureMatch(local, visita, { esEnVivo, soloCache, fecha, opts });
    if (!fix?.id) return null;
    const id = String(fix.id);
    const cached = cacheStats.get(id);
    if (!opts?.bypassCache && cached && (Date.now() - cached.ts) < TTL_STATS_LIVE_MS) return cached.data;
    if (cached && (Date.now() - cached.ts) >= TTL_STATS_LIVE_MS) cacheStats.delete(id);
    if (soloCache) return null;

    const raw = await fetchFiveDollar(`/fixtures/${id}/statistics`, opts);
    if (!raw) return null;
    const norm = normalizarStatsFiveDollar(raw, fix);
    if (norm) {
        const now = Date.now();
        setBounded(cacheStats, id, { ts: now, data: norm }, {
            now,
            maxEntries: MAX_CACHE_STATS,
            isExpired: (entry, current) => (current - entry.ts) >= TTL_STATS_LIVE_MS
        });
    }
    return norm;
}

async function obtenerEventosMatch(local, visita, {
    esEnVivo = true, soloCache = false, fecha = null, opts = {}, fixtureOverride = null
} = {}) {
    const fix = fixtureOverride || await buscarFixtureMatch(local, visita, { esEnVivo, soloCache, fecha, opts });
    if (!fix?.id) return null;
    const id = String(fix.id);
    const cached = cacheEvents.get(id);
    if (!opts?.bypassCache && cached && (Date.now() - cached.ts) < TTL_EVENTS_LIVE_MS) return cached.data;
    if (cached && (Date.now() - cached.ts) >= TTL_EVENTS_LIVE_MS) cacheEvents.delete(id);
    if (soloCache) return null;

    const raw = await fetchFiveDollar(`/fixtures/${id}/events`, opts);
    const evs = Array.isArray(raw?.events) ? raw.events : null;
    if (evs) {
        const now = Date.now();
        setBounded(cacheEvents, id, { ts: now, data: evs }, {
            now,
            maxEntries: MAX_CACHE_EVENTS,
            isExpired: (entry, current) => (current - entry.ts) >= TTL_EVENTS_LIVE_MS
        });
    }
    return evs;
}

module.exports = {
    obtenerFiveDollarApiKey,
    coincideEquipo,
    fixtureKickoffMs,
    enVentanaKickoff,
    obtenerFixturesHoy,
    buscarFixtureMatch,
    buscarFixtureEnLista,
    extraerDatosEnVivoFixture,
    normalizarCuotasFiveDollar,
    normalizarStatsFiveDollar,
    obtenerCuotasMatch,
    obtenerStatsMatch,
    obtenerEventosMatch,
    puedeConsumirCuota,
    fechaLocal,
    inicioDiaLocalEpoch,
    fixturesEndpoint,
    normalizarCuotasFixture,
    fetchFiveDollar
};
