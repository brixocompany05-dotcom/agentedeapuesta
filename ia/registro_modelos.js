'use strict';

/**
 * REGISTRO DE MODELOS
 * ===================
 * Guarda un hash SHA-256 del candidato y del modelo activo, junto con la fecha,
 * el gate y las métricas. Sirve para saber si el artefacto que corre en
 * producción es exactamente el que fue validado.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const U = require('./util');
const { RUTAS } = require('./config');

const RUTA_REGISTRO = path.join(__dirname, 'registro_modelos.json');
const VACIO = Object.freeze({ version: 1, actualizadoEn: null, candidato: null, activo: null });

function hashArchivo(ruta) {
    try {
        if (!ruta || !fs.existsSync(ruta)) return null;
        return crypto.createHash('sha256').update(fs.readFileSync(ruta)).digest('hex');
    } catch (_) {
        return null;
    }
}

function hashJson(obj) {
    try {
        return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
    } catch (_) {
        return null;
    }
}

function leerRegistro() {
    return U.leerJSON(RUTA_REGISTRO, { ...VACIO });
}

function escribirRegistro(reg) {
    reg.version = 1;
    reg.actualizadoEn = new Date().toISOString();
    U.escribirJSON(RUTA_REGISTRO, reg);
    return reg;
}

function resumirModelo(data, hash, tipo) {
    if (!data || !hash) return null;
    return {
        tipo,
        hash,
        generadoEn: data.generadoEn || null,
        aprobado: Boolean(data.aprobado),
        gate: data.gate || null,
        metricas: data.metricas ? {
            n: data.metricas.n ?? null,
            logLossModelo: data.metricas.logLossModelo ?? null,
            logLossPinnacle: data.metricas.logLossPinnacle ?? null,
            yieldPct: data.metricas.yieldPct ?? null,
            yieldIC95: data.metricas.yieldIC95 ?? null
        } : null,
        ligas: Object.keys(data.ligas || {}).length,
        registradoEn: new Date().toISOString()
    };
}

function registrarCandidato(dataOverride = null) {
    try {
        const data = dataOverride || U.leerJSON(RUTAS.candidato, null);
        const hash = hashArchivo(RUTAS.candidato) || hashJson(data);
        if (!data || !hash) return null;
        const reg = leerRegistro();
        reg.candidato = resumirModelo(data, hash, 'candidato');
        return escribirRegistro(reg);
    } catch (_) {
        return null;
    }
}

function registrarActivo(dataOverride = null) {
    try {
        const data = dataOverride || U.leerJSON(RUTAS.activos, null);
        const hash = hashArchivo(RUTAS.activos) || hashJson(data);
        if (!data || !hash) return null;
        const reg = leerRegistro();
        reg.activo = resumirModelo(data, hash, 'activo');
        return escribirRegistro(reg);
    } catch (_) {
        return null;
    }
}

function estado() {
    const reg = leerRegistro();
    const hashCandidatoActual = hashArchivo(RUTAS.candidato);
    const hashActivoActual = hashArchivo(RUTAS.activos);
    return {
        ...reg,
        hashCandidatoActual,
        hashActivoActual,
        coincideCandidato: Boolean(reg.candidato?.hash && hashCandidatoActual && reg.candidato.hash === hashCandidatoActual),
        coincideActivo: Boolean(reg.activo?.hash && hashActivoActual && reg.activo.hash === hashActivoActual),
        tieneActivoAprobado: Boolean(reg.activo?.aprobado && hashActivoActual)
    };
}

function resumen() {
    const e = estado();
    const cand = U.leerJSON(RUTAS.candidato, null);
    const act = U.leerJSON(RUTAS.activos, null);
    return {
        candidatoHash: e.candidato?.hash || e.hashCandidatoActual || null,
        activoHash: e.activo?.hash || e.hashActivoActual || null,
        candidatoGeneradoEn: e.candidato?.generadoEn || cand?.generadoEn || null,
        activoGeneradoEn: e.activo?.generadoEn || act?.generadoEn || null,
        candidatoAprobado: Boolean(e.candidato?.aprobado ?? cand?.aprobado),
        activoAprobado: Boolean(e.activo?.aprobado ?? act?.aprobado),
        registrado: Boolean(e.candidato || e.activo),
        coincideCandidato: e.coincideCandidato,
        coincideActivo: e.coincideActivo,
        actualizadoEn: e.actualizadoEn || null
    };
}

module.exports = {
    RUTA_REGISTRO,
    hashArchivo,
    hashJson,
    leerRegistro,
    registrarCandidato,
    registrarActivo,
    estado,
    resumen
};
