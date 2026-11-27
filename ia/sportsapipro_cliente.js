'use strict';

/**
 * CLIENTE SPORTSAPIPRO (plan Free: 100 requests/día)
 * ===================================================
 * - Partidos por fecha (V2 schedule).
 * - Alineaciones confirmadas con valor de mercado por jugador y bajas.
 * - Estadísticas y shotmap por partido.
 *
 * La key se lee de SPORTSAPIPRO_KEY o de .env. Nunca se imprime.
 */

const fs = require('fs');
const path = require('path');

const BASE_V2 = 'https://v2.football.sportsapipro.com/api';

let keyCache = null;

function cargarKey() {
    if (keyCache !== null) return keyCache;
    keyCache = String(process.env.SPORTSAPIPRO_KEY || '').trim();
    if (!keyCache) {
        try {
            const envPath = path.join(__dirname, '..', '.env');
            if (fs.existsSync(envPath)) {
                const raw = fs.readFileSync(envPath, 'utf8');
                const m = raw.match(/^\s*SPORTSAPIPRO_KEY\s*=\s*([^\r\n#]+)/m);
                if (m) keyCache = m[1].trim().replace(/^['"]|['"]$/g, '');
            }
        } catch (_) {}
    }
    return keyCache;
}

async function fetchJson(url, { timeout = 15000 } = {}) {
    const key = cargarKey();
    if (!key) throw new Error('Falta SPORTSAPIPRO_KEY');
    const res = await fetch(url, {
        headers: { 'x-api-key': key, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(timeout)
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
        const msg = json?.message || json?.error || `HTTP ${res.status}`;
        const err = new Error(`SportsAPIPro ${res.status}: ${msg}`);
        err.status = res.status;
        throw err;
    }
    return json;
}

async function obtenerPartidosDia(fechaISO) {
    return fetchJson(`${BASE_V2}/schedule/${fechaISO}`);
}

async function obtenerAlineaciones(matchId) {
    return fetchJson(`${BASE_V2}/match/${matchId}/lineups`);
}

async function obtenerEstadisticas(matchId) {
    return fetchJson(`${BASE_V2}/match/${matchId}/statistics`);
}

async function obtenerShotmap(matchId) {
    return fetchJson(`${BASE_V2}/match/${matchId}/shotmap`);
}

module.exports = {
    cargarKey,
    fetchJson,
    obtenerPartidosDia,
    obtenerAlineaciones,
    obtenerEstadisticas,
    obtenerShotmap
};
