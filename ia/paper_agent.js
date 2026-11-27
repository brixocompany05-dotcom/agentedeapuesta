'use strict';

/**
 * AGENTE DE PAPER TRADING MULTI-MERCADO
 * =====================================
 * Para cada partido de LaLiga:
 *  - analiza todos los mercados con cuota real (1X2, DC, BTTS, totales, hándicap...),
 *  - deja que MiMo elija entre los candidatos o vete (IA_PERMITIR_CAMBIOS=1),
 *  - guarda la decisión final y las cuotas para medir CLV/yield cuando termine.
 *
 * No apuesta dinero real. No toca producción. Es un simulador.
 *
 * Uso:
 *   node ia/paper_agent.js --fechas=2026-11-28,2026-11-29 --max=10
 *   node ia/paper_agent.js --dias=7 --max=20
 */

const fs = require('fs');
const path = require('path');
try { require('./validar_entorno').cargarEnvLocal(); } catch (_) {}
const { mapearEventoScoreboard } = require('./vivo/espn_cliente');
const { analizarPartidoPrevia } = require('./vivo/selector_previa');
const IA_TR = require('./vivo/ia_tiempo_real');

const RUTA = path.join(__dirname, 'paper_agent_decisiones.json');

/**
 * El modo de cambios de IA se activa SOLO durante la corrida de paper.
 * La integración con Telegram lo enciende y lo restaura al terminar.
 */
function permitirCambiosIA() {
    return String(process.env.IA_PERMITIR_CAMBIOS ?? '1') !== '0';
}

function arg(nombre, def) {
    const p = process.argv.find(a => a.startsWith(`--${nombre}=`));
    return p ? p.split('=').slice(1).join('=') : def;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function esLaliga(p) {
    const raw = `${p?.ligaId || ''} ${p?.ligaNombre || ''}`;
    if (/laliga\s*2\b|laliga-2|segunda/i.test(raw)) return false;
    return /laliga|la-liga|esp\.1/i.test(raw);
}

function ymd(fechaISO) {
    return String(fechaISO).replace(/-/g, '');
}

function isoHoy() {
    return new Date().toISOString().slice(0, 10);
}

function sumarDias(fechaISO, dias) {
    const d = new Date(`${fechaISO}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
}

async function partidosPorFecha(fechaISO) {
    const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${ymd(fechaISO)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`ESPN scoreboard ${res.status}`);
    const data = await res.json();
    return (data.events || []).map(mapearEventoScoreboard).filter(Boolean);
}

function leerDecisiones() {
    try {
        if (!fs.existsSync(RUTA)) return [];
        const j = JSON.parse(fs.readFileSync(RUTA, 'utf8'));
        return Array.isArray(j.decisiones) ? j.decisiones : [];
    } catch (_) {
        return [];
    }
}

function guardarDecisiones(decisiones) {
    fs.writeFileSync(RUTA, JSON.stringify({
        generadoEn: new Date().toISOString(),
        paper: true,
        iaPermitirCambios: permitirCambiosIA(),
        total: decisiones.length,
        decisiones
    }, null, 2), 'utf8');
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

async function main(opts = {}) {
    const max = Math.max(1, Number(opts.max ?? arg('max', 20)) || 20);
    const dias = Math.max(1, Math.min(30, Number(opts.dias ?? arg('dias', 7)) || 7));
    const fechasArg = String(opts.fechas ?? arg('fechas', '')).trim();
    const silencioso = Boolean(opts.silencioso);
    const log = silencioso ? () => {} : (...args) => console.log(...args);
    const fechas = fechasArg
        ? fechasArg.split(',').map(s => s.trim()).filter(Boolean)
        : Array.from({ length: dias }, (_, i) => sumarDias(isoHoy(), i));

    const previas = leerDecisiones();
    const antes = previas.length;
    const vistos = new Set(previas.map(d => String(d.partidoId)));

    const partidos = [];
    for (const fecha of fechas) {
        try {
            const lista = await partidosPorFecha(fecha);
            for (const p of lista) {
                if (!esLaliga(p) || p.esFinal || p.esEnVivo) continue;
                if (vistos.has(String(p.id))) continue;
                partidos.push(p);
            }
        } catch (e) {
            console.error(`[paper] ${fecha}: ${e.message}`);
        }
        await sleep(150);
    }

    partidos.sort((a, b) => (a.fecha?.getTime?.() || 0) - (b.fecha?.getTime?.() || 0));
    const lote = partidos.slice(0, max);
    log(`[paper] LaLiga pendientes: ${partidos.length} | a analizar: ${lote.length} | IA cambios: ${permitirCambiosIA()}`);

    for (const p of lote) {
        const base = {
            partidoId: String(p.id),
            fecha: p.fecha instanceof Date ? p.fecha.toISOString() : String(p.fecha || ''),
            local: p.local?.nombre || 'Local',
            visita: p.visitante?.nombre || 'Visitante',
            liga: p.ligaNombre || p.ligaId || 'LaLiga',
            estado: p.estado || null
        };

        try {
            const analisis = await analizarPartidoPrevia(p, { modoTicket: true });
            const modelo = analisis?.seleccion?.operar && analisis?.seleccion?.jugada
                ? resumenJugada(analisis.seleccion.jugada)
                : null;

            await IA_TR.evaluarPartidoIndividualIA(analisis, { esEnVivo: false });

            const sel = analisis?.seleccion || {};
            const final = sel.operar && sel.jugada ? resumenJugada(sel.jugada) : null;
            const ia = {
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
            };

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
                ...base,
                candidatos: Array.isArray(sel.candidatosTodos) ? sel.candidatosTodos.length : 0,
                candidatosTop: Array.isArray(sel.candidatosTop) ? sel.candidatosTop.length : 0,
                candidatosDetalle,
                modelo,
                ia,
                final,
                cuotas: analisis?.info?.cuotas || null,
                registradoEn: new Date().toISOString()
            };
            previas.push(decision);
            guardarDecisiones(previas);
            log(`[paper] ${base.local} vs ${base.visita} -> ${final ? `${final.clave} @ ${final.cuota}` : 'SIN JUGADA'} (modelo: ${modelo ? modelo.clave : 'sin jugada'}, IA: ${ia.aplicada ? 'aplicada' : 'no'})`);
        } catch (e) {
            const decision = {
                ...base,
                error: String(e?.message || e).slice(0, 300),
                registradoEn: new Date().toISOString()
            };
            previas.push(decision);
            guardarDecisiones(previas);
            console.error(`[paper] ${base.local} vs ${base.visita}: ${decision.error}`);
        }
        await sleep(500);
    }

    log(`[paper] guardado en ${RUTA} (${previas.length} decisiones)`);
    return { nuevas: previas.slice(antes), total: previas.length, lote };
}

if (require.main === module) {
    if (process.env.IA_PERMITIR_CAMBIOS === undefined) process.env.IA_PERMITIR_CAMBIOS = '1';
    main().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { main, esLaliga, partidosPorFecha, resumenJugada };
