/**
 * ALMACÉN DE PARÁMETROS DEL MODELO
 * Separa "candidato" (recién entrenado) de "activos" (que pasaron el gate).
 * El agente en vivo SOLO puede leer `parametros_activos.json`.
 */

const fs = require('fs');
const { RUTAS, UMBRAL } = require('./config');
const { leerJSON, escribirJSON, finito } = require('./util');

function vacio() {
    return {
        version: '3.0.0-ia-real',
        generadoEn: null,
        aprobado: false,
        config: null,
        ligas: {},
        ml: null,
        metricas: null,
        gate: { pasado: false, motivo: 'Sin entrenar' }
    };
}

function leerCandidato() { return leerJSON(RUTAS.candidato, vacio()); }
function leerActivos() { return leerJSON(RUTAS.activos, vacio()); }

/**
 * Parámetros ESTIMADOS disponibles (del último entrenamiento), con independencia
 * de que el gate haya aprobado la RECOMENDACIÓN.
 * Separación clave: la estimación es real siempre; la autorización para apostar
 * depende de haber demostrado ventaja. Así no se vuelve a los defaults quemados
 * (1.15 / 2.45) cuando el gate dice "sin edge".
 */
function leerEntrenado() {
    const a = leerActivos();
    if (a.aprobado && Object.keys(a.ligas || {}).length) return a;
    const c = leerCandidato();
    if (Object.keys(c.ligas || {}).length) return c;
    return a;
}

function escribirCandidato(obj) {
    obj.generadoEn = new Date().toISOString();
    escribirJSON(RUTAS.candidato, obj);
    try { require('./registro_modelos').registrarCandidato(obj); } catch (_) {}
    return obj;
}

/**
 * Promueve candidato -> activos SOLO si el gate lo aprueba.
 * Devuelve { promovido, motivo }.
 */
function promover() {
    const c = leerCandidato();
    const g = c.gate || {};
    const m = c.metricas || {};

    const errores = [];
    if (!c.config) errores.push('el candidato no tiene configuración');
    if (!c.ligas || Object.keys(c.ligas).length === 0) errores.push('el candidato no tiene ligas ajustadas');
    if (!Number.isFinite(m.logLossModelo)) errores.push('falta log-loss del modelo');
    if (!Number.isFinite(m.logLossPinnacle)) errores.push('falta log-loss de Pinnacle');
    if (Number.isFinite(m.n) && m.n < UMBRAL.nMinimo) errores.push(`n=${m.n} < ${UMBRAL.nMinimo}`);
    if (Number.isFinite(m.logLossModelo) && Number.isFinite(m.logLossPinnacle) &&
        m.logLossModelo >= m.logLossPinnacle + UMBRAL.margenMejoraMinimo) {
        errores.push(`log-loss ${m.logLossModelo.toFixed(4)} no supera a Pinnacle ${m.logLossPinnacle.toFixed(4)}`);
    }
    if (Array.isArray(m.yieldIC95) && Number.isFinite(m.yieldIC95[0]) &&
        m.yieldIC95[0] < UMBRAL.yieldIC95Minimo) {
        errores.push(`IC95 del yield ${m.yieldIC95[0]}% < ${UMBRAL.yieldIC95Minimo}%`);
    }

    if (errores.length) {
        c.aprobado = false;
        c.gate = { pasado: false, motivo: errores.join(' | '), evaluadoEn: new Date().toISOString() };
        escribirJSON(RUTAS.candidato, c);
        try { require('./registro_modelos').registrarCandidato(c); } catch (_) {}
        return { promovido: false, motivo: c.gate.motivo };
    }

    c.aprobado = true;
    c.gate = { pasado: true, motivo: 'Supera el benchmark de cierre de Pinnacle en walk-forward', evaluadoEn: new Date().toISOString() };
    escribirJSON(RUTAS.activos, c);
    escribirJSON(RUTAS.candidato, c);
    try {
        const REG = require('./registro_modelos');
        REG.registrarActivo(c);
        REG.registrarCandidato(c);
    } catch (_) {}
    return { promovido: true, motivo: c.gate.motivo };
}

/** Div de football-data.co.uk <- id de liga ESPN (los params se ajustan por Div). */
const DIV = {
    'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1',
    'mex.1': 'MEX', 'bra.1': 'BRA', 'arg.1': 'ARG', 'usa.1': 'USA',
    'ned.1': 'N1', 'por.1': 'P1', 'eng.2': 'E1', 'bel.1': 'B1', 'tur.1': 'T1', 'sco.1': 'SC0'
};

/** Parámetros estimados de una liga (o null si no se ha entrenado). */
function obtenerParametrosLiga(ligaId) {
    const a = leerEntrenado();
    const L = a.ligas?.[DIV[ligaId] || ligaId] || a.ligas?.[ligaId];
    if (!L) return null;
    return {
        mu: finito(L.mu, Math.log(1.25)),
        home: finito(L.home, 0.14),
        rho: finito(L.rho, 0),
        att: L.att || {},
        def: L.def || {},
        n: L.n || 0
    };
}

/** Promedio de goles y ventaja local ESTIMADOS (sustituyen a 2.45 / 1.15 quemados). */
function obtenerCalibracionEstimada(ligaId) {
    const p = obtenerParametrosLiga(ligaId);
    if (!p) return null;
    return {
        promedio_goles: 2 * Math.exp(p.mu),
        factor_local: Math.exp(p.home),
        rho: p.rho,
        n: p.n
    };
}

function estado() {
    const activo = leerActivos();
    const entrenado = leerEntrenado();
    let registro = null;
    try { registro = require('./registro_modelos').resumen(); } catch (_) {}
    return {
        aprobado: !!activo.aprobado,               // autorización para recomendar
        entrenado: Object.keys(entrenado.ligas || {}).length > 0,
        generadoEn: entrenado.generadoEn,
        gate: entrenado.gate || activo.gate,
        metricas: entrenado.metricas,
        ligas: Object.keys(entrenado.ligas || {}),
        config: entrenado.config,
        registro
    };
}

module.exports = {
    vacio, leerCandidato, leerActivos, leerEntrenado, escribirCandidato, promover,
    obtenerParametrosLiga, obtenerCalibracionEstimada, estado
};
