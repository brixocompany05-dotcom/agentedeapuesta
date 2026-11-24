'use strict';

/**
 * CLIMA REAL DEL ESTADIO (Open-Meteo — 100% gratis, sin API key)
 * ===============================================================
 * Consulta precipitación y viento en la ciudad del estadio para la hora del partido
 * y detecta condiciones severas (lluvia intensa, viento > 38 km/h o tormenta) que
 * reducen drásticamente la producción real de goles (veto/freno a Over).
 */

const cacheGeo = new Map();
const cacheClima = new Map();
const TTL_GEO_MS = 24 * 60 * 60 * 1000;
const TTL_CLIMA_MS = 3 * 60 * 60 * 1000;

function evaluarClimaEstadio({ precipitacionMm = 0, vientoKmh = 0, weatherCode = 0 } = {}) {
    const p = Number(precipitacionMm) || 0;
    const v = Number(vientoKmh) || 0;
    const wc = Number(weatherCode) || 0;

    const esTormentaElectrica = wc >= 95;
    const lluviaIntensa = p >= 4.0;
    const vientoFuerte = v >= 38;
    const comboHostil = p >= 2.0 && v >= 28;
    const severo = esTormentaElectrica || lluviaIntensa || vientoFuerte || comboHostil;

    const motivos = [];
    if (esTormentaElectrica) motivos.push('tormenta eléctrica');
    if (lluviaIntensa || comboHostil) motivos.push(`lluvia intensa (${p.toFixed(1)} mm/h)`);
    if (vientoFuerte || comboHostil) motivos.push(`viento fuerte (${Math.round(v)} km/h)`);

    return {
        precipitacionMm: +p.toFixed(2),
        vientoKmh: +v.toFixed(1),
        weatherCode: wc,
        severo,
        penalizaOver: severo,
        resumen: motivos.length ? motivos.join(' y ') : 'normal'
    };
}

function limpiarNombreCiudad(ciudad) {
    return String(ciudad || '')
        .split(/[\/,(]/)[0]
        .trim();
}

async function geocodificarCiudad(ciudad, pais = '') {
    const q = limpiarNombreCiudad(ciudad);
    if (!q || q.length < 2) return null;
    const clave = `${q.toLowerCase()}|${String(pais || '').toLowerCase()}`;
    const cached = cacheGeo.get(clave);
    if (cached && (Date.now() - cached.ts) < TTL_GEO_MS) return cached.data;

    try {
        const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=3&language=es&format=json`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (!resp.ok) return null;
        const json = await resp.json();
        const res = Array.isArray(json?.results) ? json.results : [];
        if (!res.length) {
            cacheGeo.set(clave, { ts: Date.now(), data: null });
            return null;
        }
        const pNorm = String(pais || '').toLowerCase();
        const elegido = (pNorm && res.find(r => String(r.country || '').toLowerCase().includes(pNorm))) || res[0];
        const coords = { lat: elegido.latitude, lon: elegido.longitude, ciudad: elegido.name, pais: elegido.country || '' };
        cacheGeo.set(clave, { ts: Date.now(), data: coords });
        return coords;
    } catch (_) {
        return null;
    }
}

async function obtenerClimaEstadio({ ciudad, pais = '', fecha = null } = {}, opts = {}) {
    if (process.env.NODE_TEST_CONTEXT && !opts.forzarEnTest) return null;
    if (!ciudad) return null;

    const coords = await geocodificarCiudad(ciudad, pais);
    if (!coords) return null;

    const targetDate = fecha instanceof Date && !Number.isNaN(fecha.getTime())
        ? fecha
        : (fecha ? new Date(fecha) : new Date());
    const horaIso = !Number.isNaN(targetDate.getTime())
        ? targetDate.toISOString().slice(0, 13) + ':00'
        : new Date().toISOString().slice(0, 13) + ':00';

    const keyClima = `${coords.lat.toFixed(2)},${coords.lon.toFixed(2)}`;
    let hourly = null;
    const cached = cacheClima.get(keyClima);
    if (cached && (Date.now() - cached.ts) < TTL_CLIMA_MS) {
        hourly = cached.data;
    } else {
        try {
            const url = `https://api.open-meteo.com/v1/forecast?latitude=${coords.lat}&longitude=${coords.lon}&hourly=precipitation,wind_speed_10m,weather_code&forecast_days=2&timezone=UTC`;
            const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
            if (!resp.ok) return null;
            const json = await resp.json();
            hourly = json?.hourly || null;
            cacheClima.set(keyClima, { ts: Date.now(), data: hourly });
        } catch (_) {
            return null;
        }
    }

    if (!hourly || !Array.isArray(hourly.time)) return null;
    let idx = hourly.time.indexOf(horaIso);
    if (idx < 0) idx = 0;

    const evalRes = evaluarClimaEstadio({
        precipitacionMm: hourly.precipitation?.[idx] ?? 0,
        vientoKmh: hourly.wind_speed_10m?.[idx] ?? 0,
        weatherCode: hourly.weather_code?.[idx] ?? 0
    });
    return {
        ...evalRes,
        ciudad: coords.ciudad,
        horaUtc: hourly.time[idx]
    };
}

module.exports = {
    limpiarNombreCiudad,
    evaluarClimaEstadio,
    obtenerClimaEstadio
};
