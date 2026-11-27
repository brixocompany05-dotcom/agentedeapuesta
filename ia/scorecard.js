'use strict';

/**
 * SCORECARD ÚNICO DE VALIDACIÓN
 * =============================
 * Una sola salida para responder: ¿el modelo pasó el gate?, ¿cuánta muestra
 * real hay?, ¿la IA tiene decisiones cerradas?, ¿se permite apostar?
 *
 * Uso: node ia/scorecard.js
 */

const path = require('path');
const U = require('./util');
const PARAM = require('./parametros');
const MODO = require('./modo_operacion');

function leerCounts() {
    const out = {};
    let db = null;
    try { db = require('../base_datos_quant').obtenerDB(); } catch (_) { return out; }
    for (const t of ['decisiones_ia', 'decisiones_ia_log', 'predicciones_ia', 'predicciones_previa', 'observaciones_vivo']) {
        try { out[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; }
        catch (_) { out[t] = null; }
    }
    return out;
}

function main() {
    const informe = U.leerJSON(path.join(__dirname, 'informe_validacion.json'), null);
    const umbral = U.leerJSON(path.join(__dirname, 'umbral_aceptacion.json'), null);
    const estado = PARAM.estado();
    const gate = MODO.apuestasPermitidas();
    const m = informe?.metricas || umbral?.metricas || {};
    const counts = leerCounts();

    let ia = null;
    try { ia = require('./auditoria_ia').obtenerResumenAuditoriaIA(); } catch (_) {}

    const salida = {
        gate: {
            aprobado: Boolean(gate.gateAprobado),
            apuestasPermitidas: Boolean(gate.permitido),
            motivo: gate.motivo,
            reglas: umbral?.reglas || null
        },
        modelo: {
            n: m.n ?? null,
            logLossModelo: m.logLossModelo ?? null,
            logLossPinnacle: m.logLossPinnacle ?? null,
            brierModelo: m.brierModelo ?? null,
            brierPinnacle: m.brierPinnacle ?? null,
            apuestas: m.apuestas ?? null,
            aciertoPct: m.aciertoPct ?? null,
            yieldPct: m.yieldPct ?? null,
            yieldIC95: m.yieldIC95 ?? null,
            ligasConHoldout: ['E0', 'SP1', 'I1', 'D1', 'F1'],
            ligasEnParametros: Object.keys(estado?.ligas || []),
            registro: estado?.registro || null
        },
        ia: ia ? {
            pendientes: ia.pendientes,
            cerradas: ia.totalCerradas,
            vetos: ia.vetos,
            cambios: ia.cambios,
            aprobadas: ia.aprobadas,
            criterio: ia.criterio
        } : null,
        muestra: counts
    };

    console.log('\n===== SCORECARD DE VALIDACIÓN =====');
    console.log(`Gate: ${salida.gate.aprobado ? 'APROBADO' : 'RECHAZADO'} · apuestas: ${salida.gate.apuestasPermitidas ? 'PERMITIDAS' : 'BLOQUEADAS'}`);
    if (salida.gate.motivo) console.log(`Motivo: ${salida.gate.motivo}`);
    console.log(`Modelo: n=${salida.modelo.n ?? 'n/d'} · log-loss=${salida.modelo.logLossModelo ?? 'n/d'} vs Pinnacle=${salida.modelo.logLossPinnacle ?? 'n/d'} · yield=${salida.modelo.yieldPct ?? 'n/d'} pct · IC95=${JSON.stringify(salida.modelo.yieldIC95)}`);
    console.log(`Ligas con holdout: ${salida.modelo.ligasConHoldout.join(', ')} · ligas en params: ${salida.modelo.ligasEnParametros.length}`);
    if (salida.ia) {
        console.log(`IA: ${salida.ia.cerradas} cerradas · ${salida.ia.vetos.resueltos} vetos resueltos · ${salida.ia.cambios.resueltos} cambios resueltos · estado=${salida.ia.criterio?.estado || 'n/d'}`);
    } else {
        console.log('IA: sin datos de auditoría');
    }
    console.log(`Muestra: ${Object.entries(salida.muestra).map(([k, v]) => `${k}=${v ?? 'n/d'}`).join(' · ')}`);
    console.log('===================================\n');
    console.log(JSON.stringify(salida, null, 2));
    return salida;
}

if (require.main === module) main();

module.exports = { main };
