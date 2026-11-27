'use strict';

/**
 * REGISTRO ÚNICO DE PAPER
 * =======================
 * Cualquier análisis que produzca una jugada (menú, /hoy, /radar, /ticket)
 * se guarda acá. Deduplica por partido (pre) y partido+mercado (live).
 *
 * No apuesta dinero real. No llama APIs.
 */

const fs = require('fs');
const path = require('path');

const RUTA_PRE = path.join(__dirname, 'paper_agent_decisiones.json');
const RUTA_RADAR = path.join(__dirname, 'paper_radar_decisiones.json');

function deshabilitado() {
    if (process.env.PAPER_DISABLE === '1' || process.env.NODE_TEST_CONTEXT === '1') return true;
    // Evita contaminar el paper cuando corre la suite de tests.
    return process.argv.some(a => /(^|[\\/])test_.*\.js$/i.test(a));
}

function leer(ruta, def) {
    try {
        if (!fs.existsSync(ruta)) return def;
        return JSON.parse(fs.readFileSync(ruta, 'utf8'));
    } catch (_) {
        return def;
    }
}

function resumenJugada(j) {
    if (!j) return null;
    return {
        clave: j.clave || null,
        jugada: j.jugadaLimpia || j.mercado || null,
        cuota: Number.isFinite(Number(j.cuotaMercado)) ? Number(j.cuotaMercado) : null,
        prob: Number.isFinite(Number(j.prob)) ? Number(j.prob) : null,
        ev: Number.isFinite(Number(j.ev)) ? Number(j.ev) : null,
        tipo: j.tipo || null
    };
}

function fechaISO(info) {
    const f = info?.fecha;
    if (f instanceof Date && !Number.isNaN(f.getTime())) return f.toISOString();
    if (typeof f === 'string' && f) return f;
    return new Date().toISOString();
}

function guardarPre(decisiones) {
    fs.writeFileSync(RUTA_PRE, JSON.stringify({
        generadoEn: new Date().toISOString(),
        paper: true,
        iaPermitirCambios: String(process.env.IA_PERMITIR_CAMBIOS ?? '1') !== '0',
        total: decisiones.length,
        decisiones
    }, null, 2), 'utf8');
}

function guardarRadar(data) {
    fs.writeFileSync(RUTA_RADAR, JSON.stringify({
        generadoEn: new Date().toISOString(),
        paper: true,
        nota: 'Live: solo profit/yield. CLV no aplica.',
        escaneos: Array.isArray(data.escaneos) ? data.escaneos.slice(-50) : [],
        decisiones: Array.isArray(data.decisiones) ? data.decisiones : []
    }, null, 2), 'utf8');
}

/** Guarda un análisis pre-partido. Deduplica por partidoId. */
function registrarPre(analisis, { origen = 'ANALISIS' } = {}) {
    if (deshabilitado()) return null;
    const info = analisis?.info;
    const sel = analisis?.seleccion;
    if (!info || !sel) return null;
    const partidoId = String(info.partidoId || info.id || '');
    if (!partidoId) return null;

    const data = leer(RUTA_PRE, { decisiones: [] });
    const decisiones = Array.isArray(data.decisiones) ? data.decisiones : [];
    if (decisiones.some(d => String(d.partidoId) === partidoId)) return null;

    const final = sel.operar && sel.jugada ? resumenJugada(sel.jugada) : null;
    const top = Array.isArray(sel.candidatosTop) ? sel.candidatosTop[0] : null;
    const modelo = sel.jugadaOriginal
        ? resumenJugada(sel.jugadaOriginal)
        : (final ? null : resumenJugada(top));

    const candidatosDetalle = (Array.isArray(sel.candidatosTodos) ? sel.candidatosTodos : [])
        .slice(0, 12)
        .map(c => ({
            clave: c.clave || null,
            prob: Number.isFinite(Number(c.prob)) ? Number(c.prob) : null,
            cuota: Number.isFinite(Number(c.cuota ?? c.cuotaMercado)) ? Number(c.cuota ?? c.cuotaMercado) : null,
            ev: Number.isFinite(Number(c.ev)) ? Number(c.ev) : null,
            bloqueo: c.bloqueo || null
        }));

    const decision = {
        partidoId,
        fecha: fechaISO(info),
        local: info.local?.nombre || 'Local',
        visita: info.visitante?.nombre || 'Visitante',
        liga: info.ligaNombre || info.ligaId || '',
        estado: info.estado || null,
        candidatos: Array.isArray(sel.candidatosTodos) ? sel.candidatosTodos.length : 0,
        candidatosTop: Array.isArray(sel.candidatosTop) ? sel.candidatosTop.length : 0,
        candidatosDetalle,
        modelo,
        ia: {
            aplicada: Boolean(sel.iaAplicada),
            fallo: Boolean(sel.iaFallo),
            motivoFallo: sel.iaFalloMotivo || null,
            decision: sel.decision || null,
            origen: sel.origen || null,
            rechazoCambio: sel.iaRechazoCambio || null,
            modeloAprobaba: sel.modeloAprobaba ?? null,
            razon: sel.razonIA || null,
            lectura: sel.lecturaIA || null,
            riesgos: sel.riesgosIA || null,
            confianza: sel.confianzaIA || null
        },
        final,
        cuotas: info.cuotas || null,
        origen,
        registradoEn: new Date().toISOString()
    };

    decisiones.push(decision);
    guardarPre(decisiones);
    return decision;
}

/** Guarda una jugada live. Deduplica por partidoId+clave. */
function registrarLive(oportunidad, { origen = 'RADAR' } = {}) {
    if (deshabilitado()) return null;
    const info = oportunidad?.info;
    const sel = oportunidad?.seleccion;
    const j = sel?.jugada;
    if (!info || !sel || sel.operar === false || !j?.clave || !(Number(j.cuotaMercado) > 1.01)) return null;

    const partidoId = String(info.partidoId || info.id || '');
    if (!partidoId) return null;
    const clave = String(j.clave);
    const data = leer(RUTA_RADAR, { escaneos: [], decisiones: [] });
    const decisiones = Array.isArray(data.decisiones) ? data.decisiones : [];
    if (decisiones.some(d => String(d.partidoId) === partidoId && String(d.clave) === clave)) return null;

    const decision = {
        partidoId,
        fecha: fechaISO(info),
        local: info.local?.nombre || 'Local',
        visita: info.visitante?.nombre || 'Visitante',
        liga: info.ligaNombre || info.ligaId || '',
        minuto: info.minuto ?? null,
        golesL: info.local?.goles ?? null,
        golesV: info.visitante?.goles ?? null,
        clave,
        jugada: j.jugadaLimpia || j.mercado || clave,
        cuota: Number(j.cuotaMercado),
        prob: Number(j.prob) || null,
        ev: Number(j.ev) || null,
        confianza: sel.confianzaIA || null,
        lectura: sel.lecturaIA || null,
        razon: sel.razonIA || null,
        riesgos: sel.riesgosIA || null,
        origen,
        registradoEn: new Date().toISOString()
    };

    decisiones.push(decision);
    guardarRadar({ ...data, decisiones });
    return decision;
}

module.exports = { registrarPre, registrarLive, resumenJugada, RUTA_PRE, RUTA_RADAR };
