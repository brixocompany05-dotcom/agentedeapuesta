'use strict';

/**
 * MODO DE OPERACIÓN
 * =================
 * El gate de validación no es un adorno: si el modelo no superó el holdout,
 * el sistema no debe armar tickets ni recomendar apuestas reales.
 *
 * `PERMITIR_APUESTAS_SIN_GATE=1` es la única excepción explícita, pensada para
 * paper trading/manual y para los tests. Por defecto, sin gate aprobado,
 * `apuestasPermitidas().permitido === false`.
 */

let PARAM = null;
function parametros() {
    if (!PARAM) {
        try { PARAM = require('./parametros'); } catch (_) { PARAM = null; }
    }
    return PARAM;
}

function gateAprobado() {
    try {
        return Boolean(parametros()?.estado()?.aprobado);
    } catch (_) {
        return false;
    }
}

function decidirApuestas(aprobado, permitirSinGate = false) {
    if (aprobado) return { permitido: true, gateAprobado: true, motivo: null };
    if (permitirSinGate) {
        return {
            permitido: true,
            gateAprobado: false,
            motivo: 'Override explícito PERMITIR_APUESTAS_SIN_GATE=1 (paper/manual)'
        };
    }
    return {
        permitido: false,
        gateAprobado: false,
        motivo: 'Modelo no aprobado por el gate de validación (sin edge demostrado).'
    };
}

function apuestasPermitidas() {
    const permitirSinGate = String(process.env.PERMITIR_APUESTAS_SIN_GATE || '').trim() === '1';
    return decidirApuestas(gateAprobado(), permitirSinGate);
}

module.exports = { gateAprobado, apuestasPermitidas, decidirApuestas };
