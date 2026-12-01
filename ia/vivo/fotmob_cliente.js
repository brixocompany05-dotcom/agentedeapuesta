'use strict';

/**
 * CLIENTE FOTMOB ($0 · SIN API KEY)
 * =================================
 * Aporta datos reales que ESPN suele omitir o publicar tarde:
 *  - Árbitro asignado y estadísticas (tarjetas amarillas/rojas, penales y faltas por partido)
 *  - Lista completa de bajas/lesionados/suspendidos horas o días antes del XI oficial
 *  - xG oficial en vivo (expected_goals) y toques en el área rival en >90 ligas del mundo
 *  - Insights y H2H previos del partido
 */

const { coincideEquipo } = require('./five_dollar_cliente');

const BASE_FOTMOB = 'https://www.fotmob.com/api/data';
const HEADERS_FOTMOB = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept': 'application/json',
    'Referer': 'https://www.fotmob.com/'
};

const TTL_LISTA_DIA_MS = 5 * 60 * 1000;
const TTL_MATCH_PRE_MS = 15 * 60 * 1000;
const TTL_MATCH_LIVE_MS = 90 * 1000;

const cacheListaDia = new Map();
const cacheDetalle = new Map();

// Barrido simple: evita crecimiento sin límite en procesos 24/7 (Render).
function purgeExpiredCache(map, isExpired) {
    if (map.size <= 200) return;
    const now = Date.now();
    for (const [key, value] of map) {
        if (isExpired(value, now)) map.delete(key);
    }
}

function formatoFechaYYYYMMDD(fecha = null) {
    const d = (fecha instanceof Date && !Number.isNaN(fecha.getTime())) ? fecha : new Date();
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}${m}${day}`;
}

async function fetchJsonFotMob(url, timeoutMs = 5500, fetchOverride = null) {
    if (process.env.NODE_TEST_CONTEXT && !fetchOverride) return null;
    const doFetch = fetchOverride || fetch;
    try {
        const res = await doFetch(url, {
            headers: HEADERS_FOTMOB,
            signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res || !res.ok) return null;
        return await res.json().catch(() => null);
    } catch (_) {
        return null;
    }
}

async function obtenerPartidosDiaFotMob(fecha = null, opts = {}) {
    const key = formatoFechaYYYYMMDD(fecha);
    const cached = cacheListaDia.get(key);
    if (cached && (Date.now() - cached.ts) < TTL_LISTA_DIA_MS) return cached.data;
    if (cached) cacheListaDia.delete(key);

    const json = await fetchJsonFotMob(`${BASE_FOTMOB}/matches?date=${key}`, 6000, opts.fetchOverride);
    const leagues = Array.isArray(json?.leagues) ? json.leagues : [];
    const lista = [];
    for (const l of leagues) {
        for (const m of (l?.matches || [])) {
            if (!m?.id) continue;
            lista.push({
                id: String(m.id),
                liga: l.name || '',
                home: m.home?.name || '',
                away: m.away?.name || '',
                started: Boolean(m.status?.started),
                finished: Boolean(m.status?.finished)
            });
        }
    }
    if (lista.length) {
        cacheListaDia.set(key, { ts: Date.now(), data: lista });
        purgeExpiredCache(cacheListaDia, (v, now) => (now - v.ts) >= TTL_LISTA_DIA_MS);
    }
    return lista;
}

async function buscarMatchFotMob(local, visita, { fecha = null, fetchOverride = null } = {}) {
    if (!local || !visita) return null;
    const fechas = [fecha ? new Date(fecha) : new Date()];
    if (!fecha) {
        fechas.push(new Date(Date.now() + 86400000));
    }
    for (const f of fechas) {
        const lista = await obtenerPartidosDiaFotMob(f, { fetchOverride });
        const hit = lista.find(m => coincideEquipo(m.home, local) && coincideEquipo(m.away, visita));
        if (hit) return hit;
    }
    return null;
}

function parsearEstadisticasFotMob(rawJson) {
    const c = rawJson?.content || {};
    const infoBox = c.matchFacts?.infoBox || {};
    const refRaw = infoBox.Referee || null;
    let arbitro = null;
    if (refRaw && refRaw.text) {
        const statsRef = Array.isArray(refRaw.stats) ? refRaw.stats : [];
        const getVal = (t) => statsRef.find(s => s.type === t)?.value ?? null;
        const ycObj = statsRef.find(s => s.type === 'yellowCards') || null;
        const fObj = statsRef.find(s => s.type === 'fouls') || null;
        arbitro = {
            nombre: String(refRaw.text).trim(),
            partidos: Number(getVal('matches')) || null,
            amarillasPorPartido: Number.isFinite(Number(ycObj?.value)) ? Number(ycObj.value) : null,
            mediaLigaAmarillas: Number.isFinite(Number(ycObj?.average)) ? Number(ycObj.average) : null,
            tendenciaAmarillas: ycObj?.averageType || null,
            rojasTotales: Number(getVal('redCards')) || 0,
            penalesTotales: Number(getVal('penalties')) || 0,
            faltasPorPartido: Number.isFinite(Number(fObj?.value)) ? Number(fObj.value) : null
        };
    }

    const mapUnavail = (arr) => Array.isArray(arr)
        ? arr.map(p => ({
            nombre: String(p?.name || '').trim(),
            razon: String(p?.unavailability?.type || p?.injury || 'baja').trim()
        })).filter(p => p.nombre)
        : [];

    const unavailableL = mapUnavail(c.lineup?.homeTeam?.unavailable);
    const unavailableV = mapUnavail(c.lineup?.awayTeam?.unavailable);

    let liveStats = null;
    const allGroups = c.stats?.Periods?.All?.stats;
    if (Array.isArray(allGroups)) {
        const flat = [];
        for (const grp of allGroups) {
            for (const st of (grp?.stats || [])) flat.push(st);
        }
        const findPair = (key) => {
            const it = flat.find(s => String(s?.key || '').toLowerCase() === key.toLowerCase());
            if (!it || !Array.isArray(it.stats) || it.stats.length < 2) return [null, null];
            const a = Number(it.stats[0]), b = Number(it.stats[1]);
            return [Number.isFinite(a) ? a : null, Number.isFinite(b) ? b : null];
        };
        const [xgL, xgV] = findPair('expected_goals');
        const [boxL, boxV] = findPair('touches_opp_box');
        const [sotL, sotV] = findPair('ShotsOnTarget');
        const [shotsL, shotsV] = findPair('total_shots');
        const [bigL, bigV] = findPair('big_chance');
        const [xgotL, xgotV] = findPair('expected_goals_on_target');
        const [inBoxL, inBoxV] = findPair('shots_inside_box');
        const [bigMissedL, bigMissedV] = findPair('big_chance_missed_title');
        const [oppHalfL, oppHalfV] = findPair('opposition_half_passes');
        if (xgL !== null || boxL !== null || sotL !== null || shotsL !== null ||
            xgotL !== null || inBoxL !== null || bigMissedL !== null || oppHalfL !== null) {
            liveStats = {
                xgL, xgV, touchesBoxL: boxL, touchesBoxV: boxV, sotL, sotV, shotsL, shotsV, bigChancesL: bigL, bigChancesV: bigV,
                xgotL, xgotV, shotsInBoxL: inBoxL, shotsInBoxV: inBoxV,
                bigChancesMissedL: bigMissedL, bigChancesMissedV: bigMissedV,
                oppHalfPassesL: oppHalfL, oppHalfPassesV: oppHalfV
            };
        }
    }

    const insights = Array.isArray(c.matchFacts?.insights)
        ? c.matchFacts.insights.slice(0, 4).map(i => String(i?.text || '').trim()).filter(Boolean)
        : [];

    const h2hArr = Array.isArray(c.h2h?.summary) && c.h2h.summary.length >= 3 ? c.h2h.summary : null;

    return {
        matchId: rawJson?.general?.matchId ? String(rawJson.general.matchId) : null,
        arbitro,
        unavailableL,
        unavailableV,
        lineupType: c.lineup?.lineupType || null,
        liveStats,
        insights,
        h2h: h2hArr ? { winsL: Number(h2hArr[0]) || 0, draws: Number(h2hArr[1]) || 0, winsV: Number(h2hArr[2]) || 0 } : null
    };
}

async function obtenerDatosPartidoFotMob(local, visita, { fecha = null, esEnVivo = false, fetchOverride = null } = {}) {
    if (process.env.NODE_TEST_CONTEXT && !fetchOverride) return null;
    const match = await buscarMatchFotMob(local, visita, { fecha, fetchOverride });
    if (!match?.id) return null;

    const id = String(match.id);
    const ttl = esEnVivo ? TTL_MATCH_LIVE_MS : TTL_MATCH_PRE_MS;
    const cached = cacheDetalle.get(id);
    if (cached && cached.esEnVivo === Boolean(esEnVivo) && (Date.now() - cached.ts) < ttl) {
        return cached.data;
    }
    if (cached) cacheDetalle.delete(id);

    const raw = await fetchJsonFotMob(`${BASE_FOTMOB}/matchDetails?matchId=${id}`, 5500, fetchOverride);
    if (!raw) return null;
    const parsed = parsearEstadisticasFotMob(raw);
    cacheDetalle.set(id, { ts: Date.now(), esEnVivo: Boolean(esEnVivo), data: parsed });
    purgeExpiredCache(cacheDetalle, (v, now) => (now - v.ts) >= (v.esEnVivo ? TTL_MATCH_LIVE_MS : TTL_MATCH_PRE_MS));
    return parsed;
}

module.exports = {
    formatoFechaYYYYMMDD,
    obtenerPartidosDiaFotMob,
    buscarMatchFotMob,
    parsearEstadisticasFotMob,
    obtenerDatosPartidoFotMob
};
