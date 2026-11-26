'use strict';

/**
 * CONECTOR API-FOOTBALL (v3.football.api-sports.io)
 * =================================================
 * Enriquece partidos EN VIVO con:
 *  - Tiros dentro del área (`Shots insidebox`) vs fuera (`Shots outsidebox`)
 *  - Expected Goals reales (`expected_goals` / xG) cuando la liga los entrega
 *  - Tiros al arco / totales / córners / atajadas (cubre huecos SOT=0 de ESPN)
 *  - Cuotas en vivo reales (`/odds/live`: 1X2, Over/Under multi-línea, 1T, BTTS)
 *
 * Incluye guarda estricta de cuota diaria (Free 100/día o Pro 7,500/día),
 * caché adaptativo y degradación automática a ESPN sin lanzar errores.
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://v3.football.api-sports.io';
const ENV_PATH = path.resolve(__dirname, '..', '..', '.env');

let keyCache = undefined;
const estadoCuota = {
    limiteDia: 100,
    restantes: null,
    usadosSesion: 0,
    diaUtc: '',
    ultimoError: null
};

const cacheLiveList = { ts: 0, data: null };
let inFlightLiveList = null;
const ventanasMinutoAF = [];
const MAX_REQ_POR_MIN_FREE = 8; // Límite oficial Free es 10/min -> tope seguro 8/min
const cacheStats = new Map();
const cacheOdds = new Map();
const cacheFechaFixtures = new Map();
const cacheLesiones = new Map();
const TTL_PREVIA_MS = 6 * 60 * 60 * 1000;

function normSimple(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const PREFIJOS_COMUNES = new Set([
    'fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'deportivo',
    'atletico', 'real', 'sporting', 'united', 'city', 'inter', 'nacional',
    'union', 'de', 'del', 'la', 'el', 'los', 'las', 'san', 'santa', 'sv', 'fk', 'sk'
]);

function tokensEquipoAF(nombre) {
    return normSimple(nombre)
        .split(' ')
        .filter(t => t.length >= 2 && !PREFIJOS_COMUNES.has(t));
}

function coincideEquipoAF(a, b) {
    const na = normSimple(a);
    const nb = normSimple(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;
    const ta = tokensEquipoAF(a);
    const tb = tokensEquipoAF(b);
    if (!ta.length || !tb.length) return false;
    const setB = new Set(tb);
    let hits = 0;
    for (const t of ta) {
        if (setB.has(t)) { hits++; continue; }
        if (t.length >= 4 && tb.some(x => x.length >= 4 && (x.startsWith(t) || t.startsWith(x)))) hits++;
    }
    return hits >= 1 && hits >= Math.min(ta.length, tb.length) * 0.5;
}

function obtenerApiKey() {
    const envVal = String(process.env.API_FOOTBALL_KEY || '').trim();
    if (envVal) return envVal;
    if (keyCache !== undefined) return keyCache;
    try {
        if (fs.existsSync(ENV_PATH)) {
            const txt = fs.readFileSync(ENV_PATH, 'utf8');
            const m = txt.match(/^\s*API_FOOTBALL_KEY\s*=\s*(.+?)\s*$/m);
            if (m && m[1]) {
                keyCache = m[1].replace(/^['"]|['"]$/g, '').trim();
                return keyCache;
            }
        }
    } catch (_) {}
    keyCache = '';
    return '';
}

function esPlanPro() {
    return Number(estadoCuota.limiteDia) >= 1000;
}

function ttlLiveListMs() {
    return esPlanPro() ? 25 * 1000 : 90 * 1000;
}

function ttlDetalleMs() {
    return esPlanPro() ? 45 * 1000 : 150 * 1000;
}

function reservaMinimaCuota() {
    return esPlanPro() ? 50 : 6;
}

function cuentaSuspendida() {
    return /suspend/i.test(String(estadoCuota.ultimoError || ''));
}

function tieneCuotaDisponible(costo = 1) {
    const hoy = new Date().toISOString().slice(0, 10);
    if (estadoCuota.diaUtc !== hoy) {
        estadoCuota.diaUtc = hoy;
        estadoCuota.usadosSesion = 0;
        estadoCuota.ultimoError = null;
        if (estadoCuota.restantes !== null && estadoCuota.restantes <= reservaMinimaCuota()) {
            estadoCuota.restantes = null;
        }
    }
    if (cuentaSuspendida()) return false;
    if (estadoCuota.restantes !== null) {
        return (estadoCuota.restantes - costo) >= reservaMinimaCuota();
    }
    return true;
}

function estaDisponible(opts = {}) {
    if (process.env.NODE_TEST_CONTEXT && !opts.forzarEnTest) return false;
    if (process.env.API_FOOTBALL_DISABLE === '1') return false;
    return Boolean(obtenerApiKey()) && tieneCuotaDisponible(1);
}

function obtenerEstadoCuota() {
    return {
        configurada: Boolean(obtenerApiKey()),
        planEstimado: esPlanPro() ? 'Pro+' : 'Free',
        limiteDia: estadoCuota.limiteDia,
        restantes: estadoCuota.restantes,
        usadosSesion: estadoCuota.usadosSesion,
        diaUtc: estadoCuota.diaUtc || new Date().toISOString().slice(0, 10),
        suspendida: cuentaSuspendida(),
        ultimoError: estadoCuota.ultimoError
    };
}

function dentroLimiteMinutoAF() {
    if (esPlanPro()) return true;
    const ahora = Date.now();
    while (ventanasMinutoAF.length && (ahora - ventanasMinutoAF[0]) >= 62000) {
        ventanasMinutoAF.shift();
    }
    return ventanasMinutoAF.length < MAX_REQ_POR_MIN_FREE;
}

async function fetchAF(endpoint, { timeoutMs = 8000 } = {}) {
    const key = obtenerApiKey();
    if (!key || !tieneCuotaDisponible(1) || !dentroLimiteMinutoAF()) return null;
    if (!esPlanPro()) ventanasMinutoAF.push(Date.now());
    try {
        const resp = await fetch(`${BASE_URL}${endpoint}`, {
            headers: { 'x-apisports-key': key },
            signal: AbortSignal.timeout(timeoutMs)
        });
        const lim = Number(resp.headers.get('x-ratelimit-requests-limit'));
        const rem = Number(resp.headers.get('x-ratelimit-requests-remaining'));
        if (Number.isFinite(lim) && lim > 0) estadoCuota.limiteDia = lim;
        if (Number.isFinite(rem) && rem >= 0) estadoCuota.restantes = rem;
        estadoCuota.usadosSesion += 1;
        if (!resp.ok) {
            estadoCuota.ultimoError = `HTTP ${resp.status}`;
            return null;
        }
        const json = await resp.json();
        if (json?.errors && (Array.isArray(json.errors) ? json.errors.length > 0 : Object.keys(json.errors).length > 0)) {
            estadoCuota.ultimoError = JSON.stringify(json.errors);
            return null;
        }
        estadoCuota.ultimoError = null;
        return json?.response ?? null;
    } catch (e) {
        estadoCuota.ultimoError = e.message;
        return null;
    }
}

async function obtenerPartidosEnVivoAF(opts = {}) {
    if (!estaDisponible(opts)) return [];
    const ahora = Date.now();
    if (!opts.sinCache && cacheLiveList.data && (ahora - cacheLiveList.ts) < ttlLiveListMs()) {
        return cacheLiveList.data;
    }
    if (inFlightLiveList) return inFlightLiveList;
    inFlightLiveList = (async () => {
        try {
            const resp = await fetchAF('/fixtures?live=all');
            if (!Array.isArray(resp)) return cacheLiveList.data || [];
            cacheLiveList.ts = Date.now();
            cacheLiveList.data = resp;
            return resp;
        } finally {
            inFlightLiveList = null;
        }
    })();
    return inFlightLiveList;
}

async function buscarFixtureVivoPorEquipos(local, visita, opts = {}) {
    if (!local || !visita) return null;
    const lista = Array.isArray(opts.fixturesOverride)
        ? opts.fixturesOverride
        : await obtenerPartidosEnVivoAF(opts);
    if (!Array.isArray(lista) || !lista.length) return null;

    // Coincidencia directa Home vs Away
    let match = lista.find(f =>
        coincideEquipoAF(f?.teams?.home?.name, local) &&
        coincideEquipoAF(f?.teams?.away?.name, visita)
    );
    let invertido = false;
    if (!match) {
        match = lista.find(f =>
            coincideEquipoAF(f?.teams?.home?.name, visita) &&
            coincideEquipoAF(f?.teams?.away?.name, local)
        );
        if (match) invertido = true;
    }
    if (!match) return null;
    return {
        fixtureId: match.fixture?.id,
        minuto: Number(match.fixture?.status?.elapsed) || 0,
        estadoCorto: match.fixture?.status?.short || '',
        liga: match.league?.name || '',
        homeId: match.teams?.home?.id || null,
        awayId: match.teams?.away?.id || null,
        homeName: match.teams?.home?.name || '',
        awayName: match.teams?.away?.name || '',
        golesHome: Number(match.goals?.home) || 0,
        golesAway: Number(match.goals?.away) || 0,
        invertido
    };
}

function numStat(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    const s = String(val).replace('%', '').trim();
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

/**
 * Parsea la respuesta de `/fixtures/statistics` a formato compatible con `statsL`/`statsV`
 * agregando `shotsInsideBox`, `shotsOutsideBox` y `expectedGoals` (xG real).
 */
function parsearEstadisticasAF(respStats, teamHomeId = null, teamAwayId = null, invertido = false) {
    if (!Array.isArray(respStats) || respStats.length < 2) return null;

    const mapOne = (entry) => {
        const arr = Array.isArray(entry?.statistics) ? entry.statistics : [];
        const byType = {};
        for (const item of arr) {
            if (!item?.type) continue;
            byType[String(item.type).toLowerCase()] = numStat(item.value);
        }
        const out = {};
        if (byType['shots on goal'] !== null && byType['shots on goal'] !== undefined) out.shotsOnTarget = byType['shots on goal'];
        if (byType['total shots'] !== null && byType['total shots'] !== undefined) out.totalShots = byType['total shots'];
        if (byType['shots insidebox'] !== null && byType['shots insidebox'] !== undefined) out.shotsInsideBox = byType['shots insidebox'];
        if (byType['shots outsidebox'] !== null && byType['shots outsidebox'] !== undefined) out.shotsOutsideBox = byType['shots outsidebox'];
        if (byType['blocked shots'] !== null && byType['blocked shots'] !== undefined) out.blockedShots = byType['blocked shots'];
        if (byType['corner kicks'] !== null && byType['corner kicks'] !== undefined) out.wonCorners = byType['corner kicks'];
        if (byType['ball possession'] !== null && byType['ball possession'] !== undefined) out.possessionPct = byType['ball possession'];
        if (byType['goalkeeper saves'] !== null && byType['goalkeeper saves'] !== undefined) out.saves = byType['goalkeeper saves'];
        if (byType['yellow cards'] !== null && byType['yellow cards'] !== undefined) out.yellowCards = byType['yellow cards'];
        if (byType['red cards'] !== null && byType['red cards'] !== undefined) out.redCards = byType['red cards'];
        if (byType['total passes'] !== null && byType['total passes'] !== undefined) out.totalPasses = byType['total passes'];
        if (byType['passes accurate'] !== null && byType['passes accurate'] !== undefined) out.accuratePasses = byType['passes accurate'];
        if (byType['expected_goals'] !== null && byType['expected_goals'] !== undefined) out.expectedGoals = +Number(byType['expected_goals']).toFixed(2);
        return out;
    };

    let idxHome = 0, idxAway = 1;
    if (teamHomeId && teamAwayId) {
        const iH = respStats.findIndex(e => Number(e?.team?.id) === Number(teamHomeId));
        const iA = respStats.findIndex(e => Number(e?.team?.id) === Number(teamAwayId));
        if (iH >= 0 && iA >= 0) { idxHome = iH; idxAway = iA; }
    }
    const rawH = mapOne(respStats[idxHome]);
    const rawA = mapOne(respStats[idxAway]);
    const statsL = invertido ? rawA : rawH;
    const statsV = invertido ? rawH : rawA;

    const tieneXG = Number.isFinite(statsL.expectedGoals) && Number.isFinite(statsV.expectedGoals);
    const tieneArea = Number.isFinite(statsL.shotsInsideBox) && Number.isFinite(statsV.shotsInsideBox);
    const tieneAlgunDato = Object.keys(statsL).length > 0 || Object.keys(statsV).length > 0;
    if (!tieneAlgunDato) return null;

    return { statsL, statsV, tieneXG, tieneArea };
}

/**
 * Parsea la respuesta de `/odds/live` extrayendo cuotas live activas (no suspendidas):
 *  - 1X2 (`H`, `D`, `A`)
 *  - Over/Under en línea inmediata (`golesActuales + 0.5`) y mapa completo `totalesPorLinea`
 *  - Over/Under 1er Tiempo (`htOver05`, `htUnder05`, `htTotalesPorLinea`)
 *  - Doble Oportunidad (`m1X`, `mX2`, `m12`) y Ambos Anotan (`bttsSi`, `bttsNo`)
 */
function parsearCuotasLiveAF(respOdds, golesActuales = 0, invertido = false) {
    const item = Array.isArray(respOdds) ? respOdds[0] : respOdds;
    const bets = Array.isArray(item?.odds) ? item.odds : [];
    if (!bets.length) return null;

    const oddVal = v => {
        if (!v || v.suspended) return null;
        const n = Number(v.odd);
        return (Number.isFinite(n) && n > 1.01 && n < 500) ? +n.toFixed(3) : null;
    };

    const out = {
        proveedor: 'API-Football Live',
        H: null, D: null, A: null,
        lineaTotales: null, Over: null, Under: null,
        Over25: null, Under25: null,
        totalesPorLinea: {},
        htTotalesPorLinea: {},
        m1X: null, mX2: null, m12: null,
        bttsSi: null, bttsNo: null,
        completo1X2: false,
        completosTotales: false
    };

    for (const bet of bets) {
        const id = Number(bet?.id);
        const name = String(bet?.name || '').toLowerCase().trim();
        const vals = Array.isArray(bet?.values) ? bet.values : [];
        if (!vals.length) continue;

        // 1X2 Fulltime Result (id 59 o nombre exacto fulltime result / match winner / 1x2)
        if (id === 59 || /^(fulltime result|match winner|1x2)$/.test(name)) {
            let h = null, d = null, a = null;
            for (const v of vals) {
                const lbl = String(v.value || '').toLowerCase();
                const o = oddVal(v);
                if (!o) continue;
                if (lbl === 'home' || lbl === '1') h = o;
                else if (lbl === 'draw' || lbl === 'x') d = o;
                else if (lbl === 'away' || lbl === '2') a = o;
            }
            if (h && d && a) {
                out.H = invertido ? a : h;
                out.D = d;
                out.A = invertido ? h : a;
            }
        }

        // Totales Over/Under Fulltime (id 25 Match Goals o id 36 Over/Under Line)
        if (id === 25 || id === 36 || /^(match goals|over\/under line|goals over\/under)$/.test(name)) {
            for (const v of vals) {
                const o = oddVal(v);
                const lin = Number(v.handicap);
                if (!o || !Number.isFinite(lin)) continue;
                const keyLin = String(lin);
                if (!out.totalesPorLinea[keyLin]) out.totalesPorLinea[keyLin] = {};
                const lbl = String(v.value || '').toLowerCase();
                if (lbl === 'over') out.totalesPorLinea[keyLin].Over = o;
                else if (lbl === 'under') out.totalesPorLinea[keyLin].Under = o;
            }
        }

        // Totales Over/Under 1er Tiempo (id 49)
        if (id === 49 || /^over\/under\s*\(1st half\)$/.test(name)) {
            for (const v of vals) {
                const o = oddVal(v);
                const lin = Number(v.handicap);
                if (!o || !Number.isFinite(lin)) continue;
                const keyLin = String(lin);
                if (!out.htTotalesPorLinea[keyLin]) out.htTotalesPorLinea[keyLin] = {};
                const lbl = String(v.value || '').toLowerCase();
                if (lbl === 'over') out.htTotalesPorLinea[keyLin].Over = o;
                else if (lbl === 'under') out.htTotalesPorLinea[keyLin].Under = o;
            }
        }

        // Doble Oportunidad
        if (id === 2 || /^double chance$/.test(name)) {
            for (const v of vals) {
                const o = oddVal(v);
                if (!o) continue;
                const lbl = String(v.value || '').toLowerCase().replace(/\s+/g, '');
                if (lbl === 'home/draw' || lbl === '1x') out[invertido ? 'mX2' : 'm1X'] = o;
                else if (lbl === 'draw/away' || lbl === 'x2') out[invertido ? 'm1X' : 'mX2'] = o;
                else if (lbl === 'home/away' || lbl === '12') out.m12 = o;
            }
        }

        // Ambos Equipos Anotan (BTTS)
        if (id === 69 || /^both teams.*score$/.test(name)) {
            for (const v of vals) {
                const o = oddVal(v);
                if (!o) continue;
                const lbl = String(v.value || '').toLowerCase();
                if (lbl === 'yes') out.bttsSi = o;
                else if (lbl === 'no') out.bttsNo = o;
            }
        }
    }

    // Elegir la línea principal más útil: prioriza línea inmediata (golesActuales + 0.5) o 2.5
    const lineaInm = String((Number(golesActuales) || 0) + 0.5);
    const candInm = out.totalesPorLinea[lineaInm];
    const cand25 = out.totalesPorLinea['2.5'];
    if (cand25?.Over && cand25?.Under) {
        out.Over25 = cand25.Over;
        out.Under25 = cand25.Under;
    }
    if (candInm?.Over && candInm?.Under) {
        out.lineaTotales = Number(lineaInm);
        out.Over = candInm.Over;
        out.Under = candInm.Under;
    } else if (cand25?.Over && cand25?.Under) {
        out.lineaTotales = 2.5;
        out.Over = cand25.Over;
        out.Under = cand25.Under;
    } else {
        // Buscar la línea completa más cercana a golesActuales + 0.5
        const lineas = Object.keys(out.totalesPorLinea)
            .map(Number)
            .filter(l => Number.isFinite(l) && out.totalesPorLinea[String(l)]?.Over && out.totalesPorLinea[String(l)]?.Under)
            .sort((a, b) => Math.abs(a - Number(lineaInm)) - Math.abs(b - Number(lineaInm)));
        if (lineas.length) {
            const best = lineas[0];
            out.lineaTotales = best;
            out.Over = out.totalesPorLinea[String(best)].Over;
            out.Under = out.totalesPorLinea[String(best)].Under;
        }
    }

    out.completo1X2 = Boolean(out.H && out.D && out.A);
    out.completosTotales = Boolean(Number.isFinite(out.lineaTotales) && out.Over && out.Under);
    if (!out.completo1X2 && !out.completosTotales && !out.m1X && !out.bttsSi) return null;
    return out;
}

/**
 * Enriquece un partido EN VIVO con stats detalladas (xG + tiros dentro del área)
 * y opcionalmente cuotas live reales (`/odds/live`). Respeta cachés y cuota diaria.
 */
async function enriquecerPartidoEnVivoAF({
    local,
    visita,
    golesLocal = 0,
    golesVisita = 0,
    incluirCuotasLive = true,
    opts = {}
} = {}) {
    if (!estaDisponible(opts) || !local || !visita) return null;
    const fx = await buscarFixtureVivoPorEquipos(local, visita, opts);
    if (!fx || !fx.fixtureId) return null;

    const ahora = Date.now();
    const ttl = ttlDetalleMs();
    const fid = String(fx.fixtureId);

    // 1. Estadísticas en vivo (tiros dentro del área + xG + SOT)
    let stats = null;
    const cSt = cacheStats.get(fid);
    if (cSt && (ahora - cSt.ts) < ttl) {
        stats = cSt.data;
    } else if (tieneCuotaDisponible(1)) {
        const respSt = await fetchAF(`/fixtures/statistics?fixture=${fid}`);
        stats = parsearEstadisticasAF(respSt, fx.homeId, fx.awayId, fx.invertido);
        cacheStats.set(fid, { ts: ahora, data: stats });
    }

    // 2. Cuotas live (1X2 + Over/Under + 1T + BTTS)
    let cuotasLive = null;
    const gTot = (Number(golesLocal) || 0) + (Number(golesVisita) || 0);
    if (incluirCuotasLive) {
        const cOd = cacheOdds.get(fid);
        if (cOd && (ahora - cOd.ts) < ttl) {
            cuotasLive = cOd.data;
        } else if (tieneCuotaDisponible(1)) {
            const respOd = await fetchAF(`/odds/live?fixture=${fid}`);
            cuotasLive = parsearCuotasLiveAF(respOd, gTot, fx.invertido);
            cacheOdds.set(fid, { ts: ahora, data: cuotasLive });
        }
    }

    if (!stats && !cuotasLive) return null;
    return {
        fixtureId: fx.fixtureId,
        fuente: 'API-Football',
        stats,
        cuotasLive
    };
}

/**
 * Parsea la respuesta de `/injuries?fixture={id}` separando bajas confirmadas
 * (`Missing Fixture`) por equipo local y visitante (deduplicadas por jugador).
 */
function parsearLesionesAF(respInjuries, teamHomeId = null, teamAwayId = null, invertido = false) {
    if (!Array.isArray(respInjuries) || !respInjuries.length) {
        return { bajasL: [], bajasV: [], dudasL: [], dudasV: [], bajasMasivasL: false, bajasMasivasV: false };
    }
    const bajasH = new Map(), bajasA = new Map();
    const dudasH = new Map(), dudasA = new Map();

    for (const item of respInjuries) {
        const tid = Number(item?.team?.id);
        const pid = String(item?.player?.id || item?.player?.name || '');
        if (!pid) continue;
        const nombre = item?.player?.name || 'Jugador';
        const tipo = String(item?.player?.type || '').toLowerCase();
        const razon = item?.player?.reason || 'lesión';
        const esDuda = /questionable|doubt/i.test(tipo);
        const reg = { nombre, razon, tipo: item?.player?.type || '' };

        const esHome = teamHomeId ? (tid === Number(teamHomeId)) : false;
        const esAway = teamAwayId ? (tid === Number(teamAwayId)) : false;
        if (esHome) (esDuda ? dudasH : bajasH).set(pid, reg);
        else if (esAway) (esDuda ? dudasA : bajasA).set(pid, reg);
    }

    const listH = [...bajasH.values()];
    const listA = [...bajasA.values()];
    const dH = [...dudasH.values()];
    const dA = [...dudasA.values()];
    const bajasL = invertido ? listA : listH;
    const bajasV = invertido ? listH : listA;
    const dudasL = invertido ? dA : dH;
    const dudasV = invertido ? dH : dA;

    return {
        bajasL,
        bajasV,
        dudasL,
        dudasV,
        bajasMasivasL: bajasL.length >= 3,
        bajasMasivasV: bajasV.length >= 3
    };
}

/**
 * Consulta bajas/lesiones previas (`/injuries`) solo para partidos finalistas de `/hoy`.
 * Protege la cuota Free: se salta automáticamente si quedan < 25 peticiones hoy
 * (para que `/radar` y Alertas Oro en vivo siempre tengan prioridad).
 */
async function obtenerLesionesPreviaAF({ local, visita, fecha = null } = {}, opts = {}) {
    if (!estaDisponible(opts) || !local || !visita) return null;
    if (!esPlanPro() && estadoCuota.restantes !== null && estadoCuota.restantes < 25) {
        return null;
    }

    const dObj = fecha instanceof Date && !Number.isNaN(fecha.getTime())
        ? fecha
        : (fecha ? new Date(fecha) : new Date());
    const dia = !Number.isNaN(dObj.getTime()) ? dObj.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);

    // 1. Obtener lista del día (1 sola llamada compartida por 6 horas)
    let fixturesDia = null;
    const cDia = cacheFechaFixtures.get(dia);
    if (cDia && (Date.now() - cDia.ts) < TTL_PREVIA_MS) {
        fixturesDia = cDia.data;
    } else if (tieneCuotaDisponible(2)) {
        const respDia = await fetchAF(`/fixtures?date=${dia}`);
        if (Array.isArray(respDia)) {
            fixturesDia = respDia;
            cacheFechaFixtures.set(dia, { ts: Date.now(), data: respDia });
        }
    }
    if (!Array.isArray(fixturesDia) || !fixturesDia.length) return null;

    const fx = await buscarFixtureVivoPorEquipos(local, visita, { fixturesOverride: fixturesDia });
    if (!fx || !fx.fixtureId) return null;

    const fid = String(fx.fixtureId);
    const cLes = cacheLesiones.get(fid);
    if (cLes && (Date.now() - cLes.ts) < TTL_PREVIA_MS) {
        return cLes.data;
    }
    if (!tieneCuotaDisponible(1)) return null;

    const respInj = await fetchAF(`/injuries?fixture=${fid}`);
    const parsed = parsearLesionesAF(respInj, fx.homeId, fx.awayId, fx.invertido);
    const out = { fixtureId: fx.fixtureId, ...parsed };
    cacheLesiones.set(fid, { ts: Date.now(), data: out });
    return out;
}

module.exports = {
    obtenerApiKey,
    esPlanPro,
    estaDisponible,
    obtenerEstadoCuota,
    coincideEquipoAF,
    obtenerPartidosEnVivoAF,
    buscarFixtureVivoPorEquipos,
    parsearEstadisticasAF,
    parsearCuotasLiveAF,
    parsearLesionesAF,
    enriquecerPartidoEnVivoAF,
    obtenerLesionesPreviaAF
};
