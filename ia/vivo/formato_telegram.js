'use strict';

/**
 * FORMATO TELEGRAM, /TICKET Y ORQUESTADOR CONVERSACIONAL
 * ======================================================
 * Renderiza análisis en HTML limpio, arma /ticket, mantiene contexto de
 * repreguntas en conversación y despacha resolverConsultaEnVivo.
 */

const U = require('../util');
const fs = require('fs');
const path = require('path');
const ARMADOR = require('./armador_tickets');
const BANCA = require('./banca_kelly');
const IA_TR = require('./ia_tiempo_real');
const FOTMOB = require('./fotmob_cliente');
const MODO_OP = require('../modo_operacion');
const RANKING = require('../ranking_jugadas');
let CONOCIMIENTO = null;
try { CONOCIMIENTO = require('../conocimiento_vivo'); } catch (e) { /* opcional */ }

/** Aviso visible: el modelo en producción no pasó el gate de validación. */
function avisoGateModelo() {
    try {
        const est = require('../parametros').estado();
        return est?.aprobado
            ? ''
            : '⚠️ <i>Modelo no aprobado por el gate de validación (sin edge demostrado). Modo experimental.</i>\n\n';
    } catch (_) {
        return '';
    }
}

const {
    norm,
    parsearMinuto,
    obtenerPartidosGlobal,
    obtenerResumenEnVivoESPN,
    buscarPartidoEnVivoGlobal,
    separarEquiposConsulta,
    esConsultaSoloMercadoOSeguimiento,
    etiquetaLigaVisible,
    esLigaUniversitaria,
    resumirIncidenciasVivas
} = require('./espn_cliente');
const {
    describirTendenciaModelo,
    evaluarRiesgoYSugerencia
} = require('./modelo_estado');

function avisoCalibracionLive() {
    try {
        const C = require('../calibracion_vivo');
        const e = C.estadoCalibracion();
        if (!e || e.veredicto !== 'MUESTRA_INSUFICIENTE_NO_CALIBRAR') return '';
        const n = Number(e.muestra1X2ConCuotaLive) || 0;
        return `⚠️ <i>Calibración live: ${n}/${e.minimoRequerido || 100} observaciones con cuota. No usar para apostar.</i>\n`;
    } catch (_) {
        return '';
    }
}
const {
    analizarPartidoEnVivo,
    escanearRadarEnVivo,
    revalidarCuotasPostThinkingVivo,
    aplicarCoherenciaTesisActiva
} = require('./selector_vivo');
const {
    analizarPartidoPrevia,
    resumenTresPreguntasPrevia,
    formatearAnalisisPrevia,
    escanearPreviaHoy
} = require('./selector_previa');
const {
    evaluarDominioVivo,
    derivarCuotasMotor3,
    enVentanaMotor3
} = require('../../scripts/motor3_dominio_vivo');

/**
 * Formato limpio para el usuario: SIN porcentajes ni @cuota, con lectura clara,
 * incidencias reales en cancha (lesiones, palos, rotación) y un solo pronóstico oficial.
 */
function formatearAnalisisEnVivo(analisis) {
    const { info, estado, formaL, formaV, seleccion } = analisis;
    const marcador = `${info.local.goles} - ${info.visitante.goles}`;
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const encabezado = `🔴 <b>MODO: EN VIVO</b>\n<b>${info.local.nombre} ${marcador} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"} | ${ligaVis})`;

    const tendencia = describirTendenciaModelo(analisis);
    const lineaTendencia = tendencia ? `\n<b>Lectura del modelo (no es apuesta):</b> ${tendencia}` : '';
    const rankingTxt = RANKING.formatearRanking(analisis);
    const lineaRanking = rankingTxt ? `\n${rankingTxt}` : '';
    const riesgo = evaluarRiesgoYSugerencia(analisis);

    const incTxt = resumirIncidenciasVivas(info);
    const lineaIncidencias = incTxt ? `\n<b>Incidencias:</b> ${incTxt}.` : '';

    const extraCanchaAF = estado ? [
        estado.usaXGReal ? `xG real ${estado.xgRealL}-${estado.xgRealV}` : null,
        (estado.shotsInsideBoxL !== null && estado.shotsInsideBoxL !== undefined && estado.shotsInsideBoxV !== null && estado.shotsInsideBoxV !== undefined)
            ? `tiros área ${estado.shotsInsideBoxL}-${estado.shotsInsideBoxV}`
            : null
    ].filter(Boolean).join(' · ') : '';
    const datosCancha = (info.telemetriaDisponible && estado)
        ? `\n<b>Datos:</b> ${info.local.nombre} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${info.visitante.nombre} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes)${extraCanchaAF ? ` · ${extraCanchaAF}` : ''}.`
        : ((formaL?.pj || formaV?.pj)
            ? `\n<b>Previo:</b> ${info.local.nombre} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC) vs ${info.visitante.nombre} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`
            : '');

    const motivoPrincipal = Array.isArray(seleccion?.motivos)
        ? seleccion.motivos
            .map(m => String(m || '').replace(/^[📌⚠️🎯⚖️\s]+/, '').replace(/1\.er/gi, '1er').trim())
            .find(m => m && !/fijada en el min|Se mantiene/i.test(m))
        : '';
    const lineaPorQue = motivoPrincipal
        ? `\n<b>Base:</b> ${motivoPrincipal}`
        : (riesgo?.resumen ? `\n<b>Base:</b> ${String(riesgo.resumen).replace(/1\.er/gi, '1er')}` : '');

    const avisoGate = avisoGateModelo();
    const avisoCalib = avisoCalibracionLive();
    if (!seleccion.operar) {
        const estado = seleccion.decision ? `\n⛔ <b>${seleccion.decision}</b>` : '';
        // No mostrar la inclinación de mercado como si fuera una jugada.
        // Si la IA vetó, solo queda la proyección del marcador y el motivo.
        const aclaracionVeto = '\n<b>Qué significa:</b> el veto es sobre apostar, no sobre quién gana.';
        const lineaHistorial = seleccion.jugadaVetada
            ? '\n<i>El pronóstico del modelo quedó guardado en el historial, sin apuesta.</i>'
            : '';
        return `${avisoGate}${avisoCalib}${encabezado}${lineaTendencia}${estado}\n<b>SIN JUGADA</b> | Riesgo: ALTO${aclaracionVeto}${lineaPorQue}${lineaHistorial}${lineaIncidencias}${datosCancha}${lineaRanking}`
            .replace(/1\.er/gi, '1er')
            .replace(/%/g, ' pct')
            .replace(/@(\d)/g, '$1');
    }

    const j = seleccion.jugada;
    const gate = MODO_OP.apuestasPermitidas();
    const cuotaTxt = (j.cuotaEsLive && j.cuotaMercado !== null && j.cuotaMercado !== undefined && Number(j.cuotaMercado) > 1.01)
        ? ` | Ref. live ${Number(j.cuotaMercado).toFixed(2)}`
        : '';
    let stakeLinea = '';
    if (gate.permitido && j.cuotaEsLive && j.cuotaMercado >= 1.45 && Number(j.ev) >= 0) {
        const cfgBanca = BANCA.obtenerBancaUsuario();
        const sk = BANCA.calcularKellyStake(j.probBruta ?? j.probModelo ?? seleccion.scoreInterno, j.cuotaMercado, {
            evMin: 0, evOverride: Number(j.ev), banca: cfgBanca.monto, moneda: cfgBanca.moneda, maxPct: cfgBanca.maxPctSimple
        });
        if (sk?.apto) stakeLinea = `\n${BANCA.formatearStakeTexto({ ...sk, cuotaTotal: j.cuotaMercado })}`;
    }
    const alt = seleccion.alternativa
        ? `\n<b>Alternativa:</b> ${seleccion.alternativa.jugadaLimpia}`
        : '';
    const etiquetaJugada = !gate.permitido
        ? 'ANÁLISIS (SIN APUESTA RECOMENDADA)'
        : (j.esJugadaBloqueada
            ? `JUGADA OFICIAL (fijada min ${j.minutoOriginal ?? '-'}'${j.marcadorOriginal ? `, ${j.marcadorOriginal}` : ''})`
            : 'PRONÓSTICO');
    const notaAlerta = seleccion.cambioTesisNota ? `\n${seleccion.cambioTesisNota}` : '';
    const notaSinIA = seleccion.iaFallo ? `\n⚠️ Respondido sin auditoría IA (${seleccion.iaFalloMotivo || 'no disponible'}).` : '';
    const notaRechazoIA = seleccion.iaRechazoCambio
        ? `\n⚠️ <b>MiMo:</b> ${seleccion.iaRechazoCambio}. Se mantiene la jugada del modelo.`
        : '';
    const analisisIA = [
        seleccion.lecturaIA ? `\n🤖 <b>MiMo:</b> ${seleccion.lecturaIA}` : '',
        seleccion.razonIA ? `\n<b>Por qué:</b> ${seleccion.razonIA}` : '',
        seleccion.riesgosIA ? `\n<b>Riesgo:</b> ${seleccion.riesgosIA}${seleccion.confianzaIA ? ` · Confianza ${seleccion.confianzaIA}` : ''}` : '',
        seleccion.origen === 'RESCATE_IA' ? `\n🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>` : '',
        seleccion.datosRevalidacion ? `\n🕐 <i>${seleccion.datosRevalidacion}</i>` : ''
    ].filter(Boolean).join('');

    return `${avisoGate}${avisoCalib}${encabezado}${lineaTendencia}\n<b>${etiquetaJugada}:</b> ${j.jugadaLimpia}${cuotaTxt} | Riesgo: ${riesgo.nivel}${stakeLinea}${alt}${lineaPorQue}${notaAlerta}${notaSinIA}${notaRechazoIA}${analisisIA}${lineaIncidencias}${datosCancha}${lineaRanking}`
        .replace(/1\.er/gi, '1er')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1');
}

function inferirProbMercadoUsuario(textoSeg, estado) {
    const n = norm(textoSeg);
    const p = estado?.probs;
    if (!p) return null;
    if (/\b(1x|local o empate)\b/.test(n)) return { etiqueta: 'Doble Oportunidad 1X', prob: p['1X'] };
    if (/\b(x2|visita o empate|visitante o empate)\b/.test(n)) return { etiqueta: 'Doble Oportunidad X2', prob: p.X2 };
    if (/\b(dnb|sin empate)\b/.test(n)) {
        const esVis = /\b(visita|visitante|2)\b/.test(n);
        return { etiqueta: esVis ? 'Visita (DNB)' : 'Local (DNB)', prob: esVis ? p.dnbV : p.dnbL };
    }
    const mOver = n.match(/\b(?:over|mas de)\s*(\d+(?:\.\d+)?)\b/);
    if (mOver) {
        const l = Number(mOver[1]);
        const gAct = Number(estado.golesActuales) || 0;
        if (Math.abs(l - (gAct + 0.5)) < 0.05) return { etiqueta: `Más de ${l} Goles`, prob: p.alMenosUnGolMas };
        if (Math.abs(l - 2.5) < 0.05) return { etiqueta: 'Más de 2.5 Goles', prob: p.over25 };
        if (Math.abs(l - 3.5) < 0.05) return { etiqueta: 'Más de 3.5 Goles', prob: p.over35 };
    }
    const mUnder = n.match(/\b(?:under|menos de)\s*(\d+(?:\.\d+)?)\b/);
    if (mUnder) {
        const l = Number(mUnder[1]);
        const gAct = Number(estado.golesActuales) || 0;
        if (Math.abs(l - (gAct + 0.5)) < 0.05) return { etiqueta: `Menos de ${l} Goles`, prob: p.sinMasGoles };
        if (Math.abs(l - 2.5) < 0.05) return { etiqueta: 'Menos de 2.5 Goles', prob: p.under25 };
        if (Math.abs(l - 3.5) < 0.05) return { etiqueta: 'Menos de 3.5 Goles', prob: p.under35 };
    }
    if (/\bempate\b/.test(n)) return { etiqueta: 'Empate (1X2)', prob: p.E };
    if (/\b(btts|ambos.*anotan|ambos.*marcan)\b/.test(n)) {
        const esNo = /\bno\b/.test(n);
        return { etiqueta: esNo ? 'Ambos Equipos Anotan (No)' : 'Ambos Equipos Anotan (Sí)', prob: esNo ? (1 - p.btts) : p.btts };
    }
    if (/\b(gana.*visita|gana\s*2|visitante gana)\b/.test(n)) return { etiqueta: 'Gana Visita', prob: p.V };
    if (/\b(gana.*local|gana\s*1|local gana)\b/.test(n)) return { etiqueta: 'Gana Local', prob: p.L };
    return null;
}

async function armarTicketEnVivo(textoUsuario = '', { radarOverride = null, responderOverride = null } = {}) {
    const gate = MODO_OP.apuestasPermitidas();
    if (!gate.permitido) {
        return {
            tipo: 'ticket',
            texto: `⚠️ <b>TICKET BLOQUEADO</b>\n${gate.motivo}\n<i>No se arman combinados hasta que el modelo pase el gate. El análisis individual sigue disponible.</i>`,
            analisis: null
        };
    }
    const t = String(textoUsuario || '').trim();
    const tieneCuotasUsuario = /(\d+\.\d{1,2})/.test(t) && /[,;\n]|\b(a|cuota)\b/i.test(t);

    if (tieneCuotasUsuario) {
        const segmentos = t.replace(/^\/?ticket[:\s-]*/i, '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
        const segmentosLim = segmentos.slice(0, 5);
        const entradas = await Promise.all(segmentosLim.map(async (seg) => {
            const mCuota = seg.match(/(?:cuota|a)?\s*(\d+\.\d{1,2})\s*$/i) || seg.match(/(\d+\.\d{1,2})/);
            if (!mCuota) return null;
            const cuota = Number(mCuota[1]);
            const equipoBusq = seg
                .replace(/(?:cuota|a)\s*\d+(?:\.\d{1,2})?/gi, ' ')
                .replace(/\b(over|under|mas\s+de|menos\s+de|btts|ambos(?:\s+equipos)?\s+(?:anotan|marcan)|dnb|sin\s+empate|doble\s+oportunidad|empate|gana|1x|x2|ha|handicap|h[aá]ndicap|si|no)\b.*$/gi, ' ')
                .replace(/\d+(?:\.\d+)?/g, ' ')
                .replace(/\s+/g, ' ')
                .trim() || seg;
            const busq = await buscarPartidoEnVivoGlobal(equipoBusq).catch(() => ({ encontrado: false }));
            if (!busq.encontrado || (!busq.esEnVivo && !(busq.esProgramado && busq.partido))) {
                return { error: { texto: seg, ok: false, motivo: 'no encontrado en ESPN hoy (ni en vivo ni programado)' } };
            }
            const esVivoPata = Boolean(busq.esEnVivo);
            const analisis = esVivoPata
                ? await analizarPartidoEnVivo(busq.partido, { guardarSnapshot: false }).catch(() => null)
                : await analizarPartidoPrevia(busq.partido, { modoTicket: true }).catch(() => null);
            return analisis ? { seg, cuota, esVivoPata, analisis } : null;
        }));

        const validosManual = entradas.filter(e => e && e.analisis);
        if (validosManual.length) {
            await IA_TR.auditarTicketManual(validosManual, { responderOverride }).catch(() => false);
        }

        const patasEvaluadas = [];
        for (const item of entradas) {
            if (!item) continue;
            if (item.error) { patasEvaluadas.push(item.error); continue; }
            const { seg, cuota, esVivoPata, analisis } = item;
            const inf = inferirProbMercadoUsuario(seg, analisis.estado);
            const claveFallback = analisis.seleccion?.jugada?.clave;
            const prob = inf ? inf.prob : (analisis.seleccion?.jugada?.prob ?? (claveFallback ? (analisis.estado.probs[claveFallback] || analisis.estado.probs.alMenosUnGolMas) : null));
            const etiqueta = inf ? inf.etiqueta : (analisis.seleccion?.jugada?.jugadaLimpia || 'Jugada sugerida');
            if (!Number.isFinite(prob) || !(cuota >= 1.45)) {
                patasEvaluadas.push({ texto: `${analisis.info.local.nombre} vs ${analisis.info.visitante.nombre}`, ok: false, motivo: 'cuota demasiado baja (<1.45) o mercado no identificado' });
                continue;
            }
            const ev = +(prob * cuota - 1).toFixed(4);
            const riesgo = evaluarRiesgoYSugerencia(analisis);
            const vetadaIA = analisis.seleccion?.operar === false && Boolean(analisis.seleccion?.iaAplicada);
            patasEvaluadas.push({
                ok: ev >= 0.02 && !vetadaIA,
                partido: `${analisis.info.local.nombre}${esVivoPata ? ` ${analisis.info.local.goles}-${analisis.info.visitante.goles}` : ' vs'} ${analisis.info.visitante.nombre} (${analisis.info.estado || (esVivoPata ? analisis.info.minuto + "'" : 'Previa')})`,
                jugada: etiqueta,
                cuota,
                ev,
                riesgo: riesgo.nivel,
                motivo: vetadaIA
                    ? (analisis.seleccion.razonIA || 'descartada por IA Xiaomi MiMo tras estudio completo')
                    : (ev >= 0.02 ? (analisis.seleccion?.razonIA || 'tiene valor matemático positivo') : 'cuota por debajo del valor real (EV negativo)')
            });
        }
        const falloManual = validosManual.find(e => e.analisis?.seleccion?.iaFallo);
        const notaManualSinIA = falloManual
            ? `\n\n⚠️ <i>Respondido sin auditoría IA MiMo (${falloManual.analisis.seleccion.iaFalloMotivo || 'no disponible'}).</i>`
            : '';
        const aprobadas = patasEvaluadas.filter(p => p.ok);
        if (!aprobadas.length) {
            const det = patasEvaluadas.map(p => `- ${p.partido || p.texto}: ${p.motivo}`).join('\n');
            return {
                tipo: 'ticket',
                texto: `<b>REVISIÓN DE TICKET</b>\nNinguna selección tiene valor positivo:\n${det || '- Partido no identificado en vivo.'}${notaManualSinIA}`,
                analisis: null
            };
        }
        const cuotaTotal = aprobadas.reduce((acc, p) => acc * p.cuota, 1);
        const stakeManual = BANCA.calcularStakeCombo(aprobadas.map(p => ({ seleccion: { jugada: { cuotaMercado: p.cuota, prob: (1 + p.ev) / p.cuota, ev: p.ev } } })));
        const analisisPata = (an) => {
            if (!an?.seleccion) return '';
            return [
                an.seleccion.lecturaIA ? `\n   🤖 <b>MiMo:</b> ${an.seleccion.lecturaIA}` : '',
                an.seleccion.razonIA ? `\n   <b>Por qué:</b> ${an.seleccion.razonIA}` : '',
                an.seleccion.riesgosIA ? `\n   <b>Riesgo:</b> ${an.seleccion.riesgosIA}${an.seleccion.confianzaIA ? ` · Confianza ${an.seleccion.confianzaIA}` : ''}` : '',
                an.seleccion.origen === 'RESCATE_IA' ? `\n   🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>` : ''
            ].filter(Boolean).join('');
        };
        const lineas = aprobadas.map((p, i) => `${i + 1}. <b>${p.partido}</b>\n   ${p.jugada} | Cuota ${p.cuota.toFixed(2)} | Riesgo ${p.riesgo}${analisisPata(p)}`);
        const desc = patasEvaluadas.filter(p => !p.ok).map(p => `- ${p.partido || p.texto} (${p.motivo})`).join('\n');
        return {
            tipo: 'ticket',
            texto: `<b>TICKET ARMADO (${aprobadas.length})</b>\n\n${lineas.join('\n')}` +
                (desc ? `\n\n<b>Descartadas:</b>\n${desc}` : '') +
                `\n\n<b>Cuota combinada:</b> ${cuotaTotal.toFixed(2)}\n${BANCA.formatearStakeTexto(stakeManual)}${notaManualSinIA}`,
            analisis: null
        };
    }

    const radar = radarOverride || await escanearRadarEnVivo(40, { tanda: 6, omitirYaMostrados: false });
    try {
        const REG = require('../paper_registro');
        for (const op of (radar.oportunidades || [])) REG.registrarLive(op, { origen: 'TICKET' });
    } catch (_) {}
    const opsVivo = radar.oportunidades || [];
    let ops = opsVivo.slice();
    let esMixto = false;

    if (!radarOverride && ops.length < 2) {
        const prev = await escanearPreviaHoy(8).catch(() => null);
        try {
            const REG = require('../paper_registro');
            for (const op of (prev?.oportunidades || [])) {
                if (op.seleccion?.iaAplicada) REG.registrarPre(op, { origen: 'TICKET' });
            }
        } catch (_) {}
        const opsPrev = (prev?.oportunidades || []).filter(op => op.seleccion?.operar && op.seleccion?.jugada);
        if (opsPrev.length) {
            const idsVivo = new Set(ops.map(op => String(op.info?.partidoId || '')));
            const extraPrev = opsPrev.filter(op => !idsVivo.has(String(op.info?.partidoId || '')));
            if (ops.length === 1 && extraPrev.length >= 1) {
                esMixto = true;
                ops = [...ops, ...extraPrev];
            } else if (!ops.length) {
                const tksPrev = ARMADOR.construirTickets(opsPrev, {
                    exigirCuotaReal: true,
                    minCuotaT1: 3.0,
                    maxCuotaT1: 7.0,
                    permitirSegundoTicket: false,
                    evitarMismaFamilia: true
                });
                if (!tksPrev.length) {
                    return {
                        tipo: 'ticket',
                        texto: `<b>TICKET EN VIVO</b>\nSin jugadas con cuota real de valor (+EV >= 2 pct y cuota >= 1.45) ahora mismo (${radar.totalEnVivo || 0} en juego).`,
                        analisis: null
                    };
                }
                const tkPrev = tksPrev[0];
                try { require('../../base_datos_quant').registrarTicketArmado(tkPrev, { origen: 'TICKET_PREVIA' }); } catch (_) {}
                const lineasPrev = tkPrev.patas.map((op, i) => {
                    const { info, formaL, formaV, seleccion } = op;
                    const j = seleccion.jugada;
                    const c = Number(j.cuotaMercado);
                    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
                    const riesgoPrev = (c > 1.01 && (formaL?.pj >= 6 && formaV?.pj >= 6)) ? 'BAJO' : 'MEDIO';
                    return `${i + 1}. <b>${info.local.nombre} vs ${info.visitante.nombre}</b> (${ligaVis} | ${info.estado || 'Hoy'})\n   ${j.jugadaLimpia} | Cuota ${c.toFixed(2)} | Riesgo ${riesgoPrev}`;
                });
                const resumenPagoPrev = tkPrev.cuotaTotal
                    ? `\n\n<b>Cuota combinada:</b> ${tkPrev.cuotaTotal.toFixed(2)}\n${BANCA.formatearStakeTexto(tkPrev.stake)}`
                    : '';
                return {
                    tipo: 'ticket',
                    texto: `<b>COMBO PRE-PARTIDO SUGERIDO (${tkPrev.patas.length})</b>\n<i>Sin partidos en vivo aptos ahora (${radar.totalEnVivo || 0} en juego); armado con las mejores previas verificadas de hoy:</i>\n\n${lineasPrev.join('\n')}${resumenPagoPrev}`
                        .replace(/%/g, ' pct')
                        .replace(/@(\d)/g, '$1'),
                    analisis: tkPrev.patas[0] || null
                };
            }
        }
    }

    if (!ops.length) {
        return {
            tipo: 'ticket',
            texto: `<b>TICKET EN VIVO</b>\nSin jugadas de valor (>= 1.45) ahora mismo (${radar.totalEnVivo || 0} en juego).`,
            analisis: null
        };
    }

    const tksVivo = ARMADOR.construirTickets(ops, {
        exigirCuotaReal: true,
        minCuotaT1: 3.0,
        maxCuotaT1: 7.0,
        permitirSegundoTicket: false,
        evitarMismaFamilia: true
    });
    if (!tksVivo.length) {
        return {
            tipo: 'ticket',
            texto: `<b>TICKET EN VIVO</b>\nNo hay suficientes jugadas con cuota real verificada >= 1.45 y EV positivo (+2 pct) para armar combinado sin adivinar.`,
            analisis: null
        };
    }
    const tkVivo = tksVivo[0];
    try { require('../../base_datos_quant').registrarTicketArmado(tkVivo, { origen: esMixto ? 'TICKET_MIXTO' : 'TICKET_VIVO' }); } catch (_) {}
    const elegidas = tkVivo.patas;
    const lineas = elegidas.map((op, i) => {
        const { info, seleccion } = op;
        const j = seleccion.jugada;
        const c = Number(j.cuotaMercado);
        const riesgo = info.esPrevia ? 'MEDIO' : evaluarRiesgoYSugerencia(op).nivel;
        const tagMomento = info.esPrevia ? (info.estado || 'Previa') : (info.estado || `${info.minuto}'`);
        const marc = info.esPrevia ? `${info.local.nombre} vs ${info.visitante.nombre}` : `${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}`;
        return `${i + 1}. <b>${marc}</b> (${tagMomento})\n   ${j.jugadaLimpia} | Cuota ${c.toFixed(2)} | Riesgo ${riesgo}${seleccion?.lecturaIA ? `\n   🤖 <b>MiMo:</b> ${seleccion.lecturaIA}` : ''}${seleccion?.razonIA ? `\n   <b>Por qué:</b> ${seleccion.razonIA}` : ''}${seleccion?.riesgosIA ? `\n   <b>Riesgo:</b> ${seleccion.riesgosIA}${seleccion.confianzaIA ? ` · Confianza ${seleccion.confianzaIA}` : ''}` : ''}${seleccion?.origen === 'RESCATE_IA' ? `\n   🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>` : ''}`;
    });

    const resumenPago = tkVivo.cuotaTotal
        ? `\n\n<b>Cuota combinada:</b> ${tkVivo.cuotaTotal.toFixed(2)}\n${BANCA.formatearStakeTexto(tkVivo.stake)}`
        : '';

    const tituloTicket = esMixto ? `COMBO MIXTO VIVO + PREVIA (${elegidas.length})` : `TICKET SUGERIDO EN VIVO (${elegidas.length})`;
    return {
        tipo: 'ticket',
        texto: `<b>${tituloTicket}</b>\n\n${lineas.join('\n')}${resumenPago}`
            .replace(/%/g, ' pct')
            .replace(/@(\d)/g, '$1'),
        analisis: elegidas[0] || null
    };
}

async function formatearListaEnVivo() {
    const vivos = await obtenerPartidosGlobal({ soloEnVivo: true });
    if (!vivos.length) {
        return 'Ahora mismo no hay ningún partido jugándose en vivo en ESPN. Apenas empiece alguno te lo analizo.';
    }
    const lineas = vivos.slice(0, 20).map(p =>
        `• <b>${p.local.nombre}</b> ${p.local.goles}-${p.visitante.goles} <b>${p.visitante.nombre}</b> (${p.estado} · ${etiquetaLigaVisible(p.ligaId, p.ligaNombre)})`
    );
    const extra = vivos.length > 20 ? `\n<i>...y ${vivos.length - 20} partidos más en juego.</i>` : '';
    return `Ahora mismo se están jugando <b>${vivos.length}</b> partido(s) en vivo:\n\n` +
        `${lineas.join('\n')}${extra}\n\n` +
        `Dime cuál quieres que mire a fondo (por ejemplo <i>"${vivos[0].local.nombre} vs ${vivos[0].visitante.nombre}"</i>) o pon <b>/radar</b> si quieres que busque dónde hay jugada clara.`;
}

function esPreguntaConversacionalSinEquipo(textoNorm) {
    if (/\bvs\b|\bcontra\b/.test(textoNorm)) return false;
    if (/^(por que|porque|pq\b|como asi|expl|razona|dime|y\s+(entonces|de esos|cual|ahora|que)|que\s+(piensas|opinas|ves|hay|pasa|tal)|como\s+(vas|ves|funciona|aprendes|esta)|hay\s+algo|cual\s+(te\s+gusta|recomiendas|ves))/.test(textoNorm)) {
        return true;
    }
    const palabras = textoNorm.split(/\s+/).filter(Boolean);
    return palabras.length >= 4;
}

const ultimoContextoVivo = {
    partidoNombre: null,
    partidoId: null,
    ultimoAnalisis: null,
    listaAnalisisRadar: [],
    historialTurnos: [],
    actualizadoMs: 0
};

function hidratarContextoConversacionDesdeDB() {
    if (ultimoContextoVivo.historialTurnos.length > 0) return;
    if (process.env.NODE_TEST_CONTEXT) return;
    try {
        const db = require('../../base_datos_quant').obtenerDB();
        const rows = db.prepare(`SELECT pregunta, partido, respuesta FROM conversaciones ORDER BY id DESC LIMIT 10`).all();
        if (!rows || !rows.length) return;
        ultimoContextoVivo.historialTurnos = rows.reverse().map(r => ({
            pregunta: String(r.pregunta || '').slice(0, 200),
            respuesta: String(r.respuesta || '').replace(/<[^>]+>/g, '').slice(0, 320),
            partido: r.partido || null,
            ts: Date.now()
        }));
        const ultimoConPartido = [...ultimoContextoVivo.historialTurnos].reverse().find(h => h.partido);
        if (ultimoConPartido && !ultimoContextoVivo.partidoNombre) {
            ultimoContextoVivo.partidoNombre = ultimoConPartido.partido;
            ultimoContextoVivo.actualizadoMs = Date.now();
        }
    } catch (e) {}
}

function registrarTurnoContexto(pregunta, respuesta, partido = null) {
    ultimoContextoVivo.historialTurnos.push({
        pregunta: String(pregunta || '').slice(0, 200),
        respuesta: String(respuesta || '').replace(/<[^>]+>/g, '').slice(0, 320),
        partido: partido || ultimoContextoVivo.partidoNombre || null,
        ts: Date.now()
    });
    if (ultimoContextoVivo.historialTurnos.length > 10) {
        ultimoContextoVivo.historialTurnos.shift();
    }
}

function formatearSeguimientoPartido(pregunta, analisisActual, analisisPrevio = null) {
    const q = norm(pregunta || '');
    const pidePorQue = /\b(por que|porque|pq|explica|explicame|razon|razona|motivo|como asi|en que te basas|argumento|fundamento|analis)\b/.test(q);
    const pideBtts = /\b(ambos\s*(marcan|anotan)|btts|marcan\s*los\s*dos|anotan\s*los\s*dos|ambos)\b/.test(q);
    const pide1T = /\b(primer\s*tiempo|primera\s*mitad|1t|descanso|antes\s*del\s*descanso|al\s*descanso)\b/.test(q);
    const pideGoles = /\b(proximo\s*gol|quien\s*(mete|anota|marca)|habra\s*otro\s*gol|otro\s*gol|mas\s*goles|over|under|goles)\b/.test(q);
    const pideRiesgo = /\b(riesgo|arriesg|vale\s*la\s*pena|le\s*entro|entro|entrar|le\s*apuesto|apuesto|apostar|seguro|segura|paso|espero|cuota)\b/.test(q);

    if (analisisActual?.esPrevia) {
        const { info, estado, formaL, formaV, seleccion } = analisisActual;
        const loc = info.local?.nombre || 'Local';
        const vis = info.visitante?.nombre || 'Visitante';
        const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
        const r3 = resumenTresPreguntasPrevia(analisisActual);
        const lamL = U.finito(estado?.lambdaBaseL ?? estado?.lambdaVivoL, 1.25);
        const lamV = U.finito(estado?.lambdaBaseV ?? estado?.lambdaVivoV, 1.05);
        const jFinal = (seleccion?.operar && seleccion?.jugada) ? seleccion.jugada : seleccion?.inclinacion;
        const riesgoPrev = !seleccion?.operar
            ? 'ALTO'
            : (seleccion.jugada?.cuotaMercado && !info.esPreviaDirecta && (formaL?.pj >= 6 && formaV?.pj >= 6) ? 'BAJO' : 'MEDIO');
        const cTxt = jFinal?.cuotaMercado ? ` | Ref. ${Number(jFinal.cuotaMercado).toFixed(2)}` : '';

        const bloques = [];
        if (pideBtts) {
            bloques.push(`<b>Sobre Ambos Marcan (BTTS):</b> ${r3.bttsTexto}. ${loc} promedia ${formaL?.gfMedio ?? '-'} GF / ${formaL?.gcMedio ?? '-'} GC (${formaL?.pj || 0} PJ) y ${vis} ${formaV?.gfMedio ?? '-'} GF / ${formaV?.gcMedio ?? '-'} GC (${formaV?.pj || 0} PJ).`);
        }
        if (pide1T) {
            bloques.push(`<b>Sobre el 1er Tiempo (1T):</b> ${r3.htTexto}. En los primeros 45 min se proyecta ${(lamL * 0.45).toFixed(2)} vs ${(lamV * 0.45).toFixed(2)} xG.`);
        }
        if (pideGoles) {
            bloques.push(`<b>Proyección de Goles:</b> Total esperado ${(lamL + lamV).toFixed(2)} xG (${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)}). Marcador final proyectado: ${r3.marFT} (${r3.quienGana}).`);
        }
        if (pidePorQue) {
            const motivosTxt = Array.isArray(seleccion?.motivos) && seleccion.motivos.length
                ? ` ${seleccion.motivos.join(' ')}`
                : '';
            const expTxt = jFinal?.explicacion ? ` ${jFinal.explicacion}` : '';
            bloques.push(`<b>Por qué:</b> El modelo pre-partido proyecta ${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)} xG (${r3.quienGana}, marcador esperado ${r3.marFT}).${motivosTxt}${expTxt}`);
        }
        if (pideRiesgo) {
            const detRiesgo = info.cuotas?.H
                ? `respaldado por cuotas de mercado (${loc} ${info.cuotas.H} / Empate ${info.cuotas.D} / ${vis} ${info.cuotas.A}) y muestra de ${formaL?.pj || 0}+${formaV?.pj || 0} partidos`
                : `basado en forma reciente (${formaL?.pj || 0} y ${formaV?.pj || 0} PJ) sin cuotas de casa confirmadas`;
            bloques.push(`<b>Riesgo y Entrada:</b> Riesgo ${riesgoPrev} (${detRiesgo}). ${riesgoPrev === 'ALTO' ? 'Si entras, hazlo con prudencia o espera a confirmar los primeros 15-20 min en vivo.' : `Entrada viable antes del pitazo en ${jFinal?.jugadaLimpia || 'la lectura principal'}.`}`);
        }
        if (!bloques.length) {
            return formatearAnalisisPrevia(analisisActual);
        }

        const veredictoPrev = jFinal
            ? `<b>Jugada:</b> ${jFinal.jugadaLimpia}${cTxt} | Riesgo: ${riesgoPrev}`
            : `<b>Estado:</b> Sin datos suficientes para pronosticar.`;

        return (`<b>${loc} vs ${vis}</b> (Pre-partido · ${ligaVis})\n` +
            `${bloques.join('\n')}\n` +
            `${veredictoPrev}`)
            .replace(/1\.er/gi, '1er')
            .replace(/%/g, ' pct')
            .replace(/@(\d)/g, '$1');
    }

    const { info, estado, formaL, formaV, seleccion } = analisisActual;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const gL = info.local?.goles ?? 0;
    const gV = info.visitante?.goles ?? 0;
    const marcador = `${gL} - ${gV}`;
    const minVis = info.estado || `${estado.minuto}'`;
    const tendencia = describirTendenciaModelo(analisisActual);
    const riesgo = evaluarRiesgoYSugerencia(analisisActual);

    let segTxt = '';
    const prevJ = analisisPrevio?.seleccion?.jugada?.jugadaLimpia;
    if (prevJ && String(analisisPrevio?.info?.partidoId) === String(info.partidoId)) {
        if (seleccion?.operar && seleccion?.jugada) {
            segTxt = prevJ === seleccion.jugada.jugadaLimpia
                ? `\nSeguimiento: misma jugada (${prevJ}) activa en el ${minVis}.`
                : `\nSeguimiento: antes ${prevJ} (min ${analisisPrevio.estado?.minuto || '-'}'), ahora ${seleccion.jugada.jugadaLimpia}.`;
        } else if (seleccion?.inclinacion) {
            segTxt = `\nSeguimiento: antes ${prevJ}, ahora lectura ${seleccion.inclinacion.jugadaLimpia} (Riesgo ALTO).`;
        }
    }

    const statsLinea = info.telemetriaDisponible
        ? `\nDatos (${minVis}): ${loc} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${vis} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes).`
        : ((formaL?.pj || formaV?.pj)
            ? `\nPrevio: ${loc} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC) vs ${vis} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`
            : '');

    const bloquesVivo = [];
    if (pidePorQue) {
        const motivosLimpios = Array.isArray(seleccion?.motivos)
            ? seleccion.motivos.map(m => String(m || '').replace(/^[📌⚠️🎯⚖️\s]+/, '').trim()).filter(Boolean).slice(0, 2).join(' ')
            : '';
        const remFrac = Math.max(0.05, (90 - (estado.minuto || 0)) / 90);
        const xgRestL = Number.isFinite(Number(estado.lambdaRemL)) ? Number(estado.lambdaRemL) : ((estado.lambdaVivoL || 1.1) * remFrac);
        const xgRestV = Number.isFinite(Number(estado.lambdaRemV)) ? Number(estado.lambdaRemV) : ((estado.lambdaVivoV || 0.9) * remFrac);
        const capaExtra = [];
        if (estado.guionMarkov && estado.guionMarkov !== 'NEUTRO') capaExtra.push(`guion ${estado.guionMarkov.toLowerCase().replace(/_/g, ' ')}`);
        if ((estado.hawkesL || 0) >= 0.45 || (estado.hawkesV || 0) >= 0.45) capaExtra.push(`ráfaga ofensiva activa (${(estado.hawkesL || 0) >= (estado.hawkesV || 0) ? loc : vis})`);
        if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) capaExtra.push('muro defensivo en área');
        const txtCapas = capaExtra.length ? ` (${capaExtra.join(', ')})` : '';
        bloquesVivo.push(`<b>Por qué:</b> En lo que resta del partido el modelo proyecta ${loc} ${xgRestL.toFixed(2)} vs ${vis} ${xgRestV.toFixed(2)} xG restante${txtCapas}. ${motivosLimpios || riesgo.resumen}`);
    }
    if (pideBtts) {
        if (gL > 0 && gV > 0) {
            bloquesVivo.push(`<b>Sobre Ambos Marcan (BTTS):</b> YA CUMPLIDO en cancha con el marcador actual (${marcador}).`);
        } else {
            const pBtts = estado.probs?.btts ?? 0;
            const faltanAmbos = gL === 0 && gV === 0;
            const eqFalta = gL === 0 ? loc : vis;
            const sotFalta = gL === 0 ? estado.sotL : estado.sotV;
            const shotsFalta = gL === 0 ? estado.shotsL : estado.shotsV;
            const lecturaBtts = pBtts >= 0.58
                ? 'Favorable para Ambos Marcan (Sí)'
                : (pBtts <= 0.38 ? 'Baja opción para Ambos Marcan (mejor No o evitar)' : 'Escenario dividido para Ambos Marcan');
            const detalleFalta = faltanAmbos
                ? `ambos siguen en 0 (${loc} ${estado.sotL} al arco / ${estado.shotsL} tiros vs ${vis} ${estado.sotV} al arco / ${estado.shotsV} tiros)`
                : `falta el gol de ${eqFalta} (lleva ${sotFalta} al arco y ${shotsFalta} tiros totales)`;
            bloquesVivo.push(`<b>Sobre Ambos Marcan (BTTS):</b> ${lecturaBtts}; ${detalleFalta}.`);
        }
    }
    if (pide1T) {
        if ((estado.minuto || 0) >= 45 || !estado.ht) {
            bloquesVivo.push(`<b>Sobre el 1er Tiempo (1T):</b> La primera mitad ya terminó (minuto actual ${minVis}, marcador ${marcador}). La lectura vigente aplica al cierre del partido.`);
        } else {
            const h = estado.ht;
            const rest1T = Math.max(1, 45 - (estado.minuto || 0));
            const op1T = h.pGolAntesDescanso >= 0.56
                ? 'alta opción de gol antes del descanso'
                : (h.pGolAntesDescanso <= 0.36 ? 'ritmo cerrado en 1T, probable mantener marcador al descanso' : 'opción moderada de gol en lo que queda del 1T');
            bloquesVivo.push(`<b>Sobre el 1er Tiempo (1T):</b> Quedan ~${rest1T} min más descuento; ${op1T} (marcador 1T proyectado ${h.marcadorHT}, tiros al arco ${estado.sotL}-${estado.sotV}).`);
        }
    }
    if (pideGoles) {
        const pMas = estado.probs?.alMenosUnGolMas ?? 0.5;
        const pGL = estado.probs?.proxGolL ?? 0.25;
        const pGV = estado.probs?.proxGolV ?? 0.25;
        const ritmoTxt = pMas >= 0.66
            ? 'Ritmo ofensivo favorable para al menos 1 gol más'
            : (pMas <= 0.44 ? 'Ritmo cerrado; baja expectativa de otro gol' : 'Ritmo intermedio de gol adicional');
        const domGol = pGL >= pGV * 1.25
            ? `mayor peligro de ${loc} para el próximo gol`
            : (pGV >= pGL * 1.25 ? `mayor peligro de ${vis} para el próximo gol` : 'llegada repartida entre ambos equipos');
        bloquesVivo.push(`<b>Sobre Goles / Próximo Gol:</b> ${ritmoTxt}, con ${domGol}.`);
    }
    if (pideRiesgo) {
        bloquesVivo.push(`<b>Riesgo y Decisión:</b> ${riesgo.resumen} ${riesgo.sugerencia}`);
    }

    const jFinal = (seleccion?.operar && seleccion?.jugada) ? seleccion.jugada : seleccion?.inclinacion;
    const cFinal = (jFinal?.cuotaEsLive && jFinal?.cuotaMercado && Number(jFinal.cuotaMercado) > 1.01)
        ? `Ref. live ${Number(jFinal.cuotaMercado).toFixed(2)}`
        : '';
    const veredicto = jFinal
        ? `<b>Jugada:</b> ${jFinal.jugadaLimpia}${cFinal ? ` | ${cFinal}` : ''} | Riesgo: ${seleccion?.operar ? riesgo.nivel : 'ALTO'}`
        : `<b>Estado:</b> ${seleccion?.decision || 'Partido cerrado'}`;

    const cuerpoExtra = bloquesVivo.length ? `\n${bloquesVivo.join('\n')}` : '';

    return (`<b>${loc} ${marcador} ${vis}</b> (${minVis})${segTxt}\n` +
        `<b>Proyección:</b> ${tendencia}${cuerpoExtra}${statsLinea}\n` +
        `${veredicto}`)
        .replace(/1\.er/gi, '1er')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1');
}

/**
 * Analiza exactamente el partido elegido desde el menú numerado.
 * No busca por nombre: evita ambigüedades y garantiza el partido correcto.
 */
/**
 * FLUJO LIMPIO SIN DIXON-COLES NI MIMO (2026-11-28):
 * /vivo y /partidos ya no calculan lambdas ni piden opinión a MiMo.
 * /vivo   -> snapshot crudo de datos en vivo (ESPN + FotMob xG + cuotas).
 * /partidos -> cuotas disponibles + bloque de shock de noticias si existe.
 */
async function analizarPartidoSeleccionado(partido, { esEnVivo = null, responderOverride = null } = {}) {
    void responderOverride;
    if (!partido) return { tipo: 'error', texto: 'Partido inválido.', analisis: null };
    const vivo = esEnVivo === null ? Boolean(partido.esEnVivo) : Boolean(esEnVivo);
    const nombre = `${partido.local?.nombre || 'Local'} vs ${partido.visitante?.nombre || 'Visita'}`;
    const id = partido.id || partido.partidoId;

    if (vivo) {
        const info = await obtenerResumenEnVivoESPN(id).catch(() => null);
        if (!info) {
            return { tipo: 'vivo', texto: `🔴 <b>MODO: EN VIVO</b>\n⚠️ No pude obtener los datos en vivo de ${nombre}.`, analisis: null };
        }
        const xg = await FOTMOB.obtenerDatosPartidoFotMob(
            info.local?.nombre || partido.local?.nombre,
            info.visitante?.nombre || partido.visitante?.nombre,
            { esEnVivo: true }
        ).catch(() => null);
        ultimoContextoVivo.partidoNombre = nombre;
        ultimoContextoVivo.partidoId = info.partidoId || id;
        ultimoContextoVivo.actualizadoMs = Date.now();
        const texto = await formatearVivoLimpio(info, xg);
        registrarTurnoContexto(nombre, texto, nombre);
        return { tipo: 'vivo', texto, analisis: null };
    }

    // PRE-PARTIDO: cuotas disponibles + shock de noticias si existe
    const previa = await obtenerResumenEnVivoESPN(id).catch(() => null);
    const shock = buscarShockDeNoticias(
        partido.local?.nombre || (previa?.local?.nombre),
        partido.visitante?.nombre || (previa?.visitante?.nombre)
    );
    ultimoContextoVivo.partidoNombre = nombre;
    ultimoContextoVivo.partidoId = (previa && previa.partidoId) || id;
    ultimoContextoVivo.actualizadoMs = Date.now();
    const texto = formatearPreviaLimpio(partido, previa, shock);
    registrarTurnoContexto(nombre, texto, nombre);
    return { tipo: 'previa', texto, analisis: null };
}

/** Normaliza nombres de equipo para cruzar shocks de 5Dollar con nombres de ESPN. */
function nombreNormalizadoShock(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/** Busca en datos/shocks_mimo.jsonl un shock para este partido (por nombres). */
function buscarShockDeNoticias(home, away) {
    try {
        const ruta = path.join(__dirname, '..', '..', 'datos', 'shocks_mimo.jsonl');
        if (!fs.existsSync(ruta)) return null;
        const hN = nombreNormalizadoShock(home);
        const aN = nombreNormalizadoShock(away);
        for (const linea of fs.readFileSync(ruta, 'utf8').split('\n')) {
            if (!linea.trim()) continue;
            let r;
            try { r = JSON.parse(linea); } catch (_) { continue; }
            if (r.shock !== true) continue;
            const rh = nombreNormalizadoShock(r.home);
            const ra = nombreNormalizadoShock(r.away);
            const match =
                (rh && aN && (hN.includes(rh) || rh.includes(hN)) && (aN.includes(ra) || ra.includes(aN))) ||
                (rh && aN && (hN.includes(ra) || ra.includes(hN)) && (aN.includes(rh) || rh.includes(aN)));
            if (match) {
                return {
                    categoria: r.categoria || 'n/d',
                    resumen: r.resumen || '',
                    titulares: Array.isArray(r.titulares) ? r.titulares.slice(0, 3) : [],
                    detectado_en: r.detectado_en || null
                };
            }
        }
    } catch (_) {}
    return null;
}

function lineaCuotasLimpias(cuotas) {
    if (!cuotas) return '';
    const partes = [];
    if (Number(cuotas.H) > 1.01 && Number(cuotas.A) > 1.01) {
        partes.push(`1X2: ${cuotas.H} / ${cuotas.D} / ${cuotas.A}`);
    }
    if (Number(cuotas.Over) > 1.01 && Number(cuotas.Under) > 1.01) {
        partes.push(`O/U ${cuotas.lineaTotales ?? cuotas.lineaOverUnder ?? ''}: ${cuotas.Over}/${cuotas.Under}`);
    }
    return partes.length ? `Cuotas: ${partes.join(' · ')}` : '';
}

function lineaDatosCanchaViva(info, xg) {
    const stL = info.statsL || {}, stV = info.statsV || {};
    const piezas = [];
    piezas.push(`Tiros ${stL.totalShots ?? 0}-${stV.totalShots ?? 0}`);
    piezas.push(`al arco ${stL.shotsOnTarget ?? 0}-${stV.shotsOnTarget ?? 0}`);
    if (stL.shotsInsideBox != null || stV.shotsInsideBox != null) {
        piezas.push(`área ${stL.shotsInsideBox ?? 0}-${stV.shotsInsideBox ?? 0}`);
    }
    piezas.push(`córners ${info.corners?.home ?? stL.wonCorners ?? 0}-${info.corners?.away ?? stV.wonCorners ?? 0}`);
    const desL = stL.effectiveClearance ?? stL.clearances ?? null;
    const desV = stV.effectiveClearance ?? stV.clearances ?? null;
    if (desL != null || desV != null) piezas.push(`despejes ${desL ?? 0}-${desV ?? 0}`);
    let out = piezas.join(' · ');
    if (xg && (xg.xgL != null || xg.xgV != null)) {
        out += ` · xG en vivo ${xg.xgL ?? 0}-${xg.xgV ?? 0}`;
    }
    return out;
}

/** Estado del partido para Motor 3: mismos campos que scripts/correr_motor3_paper.js. */
function construirEstadoMotor3(info) {
    const cv = (info && info.contextoVivo) || {};
    const shareL = Number(cv.sharePresionRec10L ?? 0.5);
    const hayPresion = Number(cv.eventosRec10Total ?? 0) >= 3 && Math.abs(shareL - 0.5) >= 0.22;
    return {
        fixture_id: String((info && (info.partidoId || info.id)) || ''),
        liga: (info && (info.ligaNombre || '')) || '',
        home: (info && info.local && info.local.nombre) || '',
        away: (info && info.visitante && info.visitante.nombre) || '',
        minuto: Number(info && info.minuto) || 0,
        goles_home: (info && info.local && info.local.goles) ?? 0,
        goles_away: (info && info.visitante && info.visitante.goles) ?? 0,
        xg_home: Number(info && info.statsL && info.statsL.expectedGoals) >= 0 ? Number(info.statsL.expectedGoals) : null,
        xg_away: Number(info && info.statsV && info.statsV.expectedGoals) >= 0 ? Number(info.statsV.expectedGoals) : null,
        tiros_area_home: (info && info.statsL && info.statsL.shotsInsideBox) ?? cv.tirosAreaL ?? null,
        tiros_area_away: (info && info.statsV && info.statsV.shotsInsideBox) ?? cv.tirosAreaV ?? null,
        ocasiones_claras_home: Number(cv.ocasionClaraL ?? 0),
        ocasiones_claras_away: Number(cv.ocasionClaraV ?? 0),
        rojas_home: Number((info && info.statsL && info.statsL.redCards) ?? 0),
        rojas_away: Number((info && info.statsV && info.statsV.redCards) ?? 0),
        presion_home: Boolean(hayPresion && shareL > 0.5),
        presion_away: Boolean(hayPresion && shareL < 0.5)
    };
}

/** bet365 puro desde caché 5Dollar (soloCache: sin request extra a la API). */
async function obtenerBet365CacheSoloCache(nombreLocal, nombreVisita) {
    try {
        const FIVE_DOLLAR = require('./five_dollar_cliente');
        const c5 = await FIVE_DOLLAR.obtenerCuotasMatch(nombreLocal, nombreVisita, {
            esEnVivo: true,
            soloCache: true
        });
        return (c5 && c5.live) || null;
    } catch (_) {
        return null;
    }
}

function motivoMotor3Corto(r, estado) {
    const motivo = String((r && r.motivo) || '');
    if (!enVentanaMotor3(estado && estado.minuto)) return `fuera de ventana 45'–74'`;
    if (/\|diff\|.*>=\s*2|\|\s*diff\s*\|/.test(motivo) || /diff.*>=\s*2/.test(motivo)) return `partido liquidado (diff >= 2)`;
    if (/xG/.test(motivo)) return `sin telemetría xG real`;
    if (/tiros al área/.test(motivo)) return `sin telemetría de área`;
    if (/minuto.*>/.test(motivo)) return `fuera de ventana 45'–74'`;
    return `dominio/cuota insuficiente`;
}

const fmt1 = v => (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))) ? '?' : Number(v).toFixed(1);

/** Evaluación solo-lectura del Motor 3 para /vivo (nunca escribe paper). */
async function formatearMotor3Vivo(info) {
    try {
        const estado = construirEstadoMotor3(info);
        const mezclado = (info && info.cuotas && info.cuotas.live) || null;
        const bet365 = await obtenerBet365CacheSoloCache(estado.home, estado.away);
        const cuotas = derivarCuotasMotor3({
            bet365,
            mezclado,
            golesHome: estado.goles_home,
            golesAway: estado.goles_away
        });
        const r = evaluarDominioVivo(estado, cuotas);
        if (!r || !r.disparo) {
            const corto = motivoMotor3Corto(r, estado);
            return `Motor 3 (PRUEBA): Sin señal — ${corto}`;
        }
        const lineaDato = (r.linea !== null && r.linea !== undefined && !String(r.seleccion || '').includes(String(r.linea)))
            ? ` línea ${r.linea}`
            : '';
        const senal = `• ${r.regla}: ${r.mercado} ${r.seleccion}${lineaDato} @ ${r.cuota} (${r.fuente_cuota || 'sin-fuente'})`;
        let lectura = `• Lectura: xG ${fmt1(estado.xg_home)}-${fmt1(estado.xg_away)} · área ${estado.tiros_area_home ?? '?'} - ${estado.tiros_area_away ?? '?'} · claras ${estado.ocasiones_claras_home ?? 0} - ${estado.ocasiones_claras_away ?? 0}`;
        const extras = [];
        if ((estado.rojas_home || 0) > 0 || (estado.rojas_away || 0) > 0) extras.push(`rojas ${estado.rojas_home || 0}-${estado.rojas_away || 0}`);
        if (estado.presion_home || estado.presion_away) extras.push(estado.presion_home ? 'presión local' : 'presión visitante');
        if (extras.length) lectura += ` · ${extras.join(' · ')}`;
        return `Motor 3 (MODO PRUEBA — NO APOSTAR)\n${senal}\n${lectura}`;
    } catch (_) {
        return `Motor 3 (PRUEBA): Sin señal — datos incompletos`;
    }
}

async function formatearVivoLimpio(info, xg) {
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const minutoTxt = info.minuto ? `${info.minuto}'` : (info.estado || '');
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const incidencias = resumirIncidenciasVivas(info);
    const rojas = [];
    if ((info.statsL?.redCards || 0) > 0) rojas.push(`${loc} ${info.statsL.redCards}`);
    if ((info.statsV?.redCards || 0) > 0) rojas.push(`${vis} ${info.statsV.redCards}`);
    if (rojas.length) rojas.push(`rojas: ${rojas.join(' · ')}`);

    let out = `🔴 <b>MODO: EN VIVO</b>\n`;
    out += `<b>${loc} ${info.local?.goles ?? 0} - ${info.visitante?.goles ?? 0} ${vis}</b> (${ligaVis} | ${minutoTxt})\n`;
    const cuotasTxt = lineaCuotasLimpias(info.cuotas);
    if (cuotasTxt) out += `${cuotasTxt}\n`;
    if (incidencias) out += `<b>Incidencias:</b> ${incidencias}.\n`;
    if (rojas.length) out += `<b>Expulsiones:</b> ${rojas.join(' · ')}.\n`;
    out += `<b>Datos de cancha:</b> ${lineaDatosCanchaViva(info, xg)}\n`;
    out += await formatearMotor3Vivo(info);
    return out;
}

function formatearPreviaLimpio(partido, previa, shock) {
    const loc = partido.local?.nombre || previa?.local?.nombre || 'Local';
    const vis = partido.visitante?.nombre || previa?.visitante?.nombre || 'Visita';
    const ligaVis = etiquetaLigaVisible(partido.ligaId, partido.ligaNombre || previa?.ligaNombre);
    const horaTxt = partido.fecha
        ? new Intl.DateTimeFormat('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(new Date(partido.fecha)) + ' UTC'
        : (previa?.estado || 'Programado');

    let out = `📅 <b>MODO: PRE-PARTIDO</b>\n`;
    out += `<b>${loc} vs ${vis}</b> (${ligaVis} | ${horaTxt})\n`;
    const cuotasTxt = lineaCuotasLimpias(previa?.cuotas);
    if (cuotasTxt) out += `${cuotasTxt}\n`;

    if (shock) {
        out += `\n📰 <b>SHOCK DE NOTICIAS (${shock.categoria})</b>\n`;
        if (shock.resumen) out += `${shock.resumen}\n`;
        for (const t of (shock.titulares || [])) {
            out += `• "${String(t.texto || '').slice(0, 120)}"${t.fuente ? ` (${t.fuente})` : ''}\n`;
        }
    } else {
        out += `Sin shock de noticias detectado.\n`;
    }
    out += `Motor de señales en validación (Gate RECHAZADO — solo datos).`;
    return out;
}

/**
 * Punto de entrada unificado para CLI y Telegram (solo partidos EN VIVO).
 */
async function resolverConsultaEnVivo(textoUsuario, opts = {}) {
    hidratarContextoConversacionDesdeDB();
    const t = String(textoUsuario || '').trim();
    const n = norm(t);

    const tieneCruceExplicito = /\bvs\b|\bcontra\b/.test(n) || separarEquiposConsulta(t).esPar;

    const pideListaEnVivo = !tieneCruceExplicito && (
        /^\/?(partidos|en vivo|partidos en vivo|lista en vivo|agenda en vivo)$/i.test(n) ||
        (/\b(partidos?|juegos?|encuentros?|ligas?)\b/.test(n) && /\b(ahora|vivo|jugando|hay|cuales|disponibles|ver|dime|muestra|lista)\b/.test(n)) ||
        /^(que hay|cuales hay|cuales estan|que estan jugando)\b/.test(n)
    );

    if (pideListaEnVivo) {
        const texto = await formatearListaEnVivo();
        registrarTurnoContexto(t, texto, null);
        return { tipo: 'lista_en_vivo', texto, analisis: null };
    }

    const busq = opts.vivosOverride
        ? { encontrado: false }
        : await buscarPartidoEnVivoGlobal(t);
    if (!busq.encontrado) {
        const esSeguimientoDecision = !tieneCruceExplicito && /\b(apuesto|apostar|entro|entrar|meto|arriesg|riesgo|otro gol|gol|empate|gana|ambos|marcan|btts|cuota|1t|2t|primer\s*tiempo|primera\s*mitad|segundo\s*tiempo|antes del descanso|seguro|segura|jugada|recomend|dices|dijiste|entonces|paso|hago|ese|esa|otro|otra|porque|por que|pq|detalle|mas)\b/.test(n);
        const pideLectura1T = !tieneCruceExplicito && /\b(primer\s*tiempo|primera\s*mitad|1t\b|antes del descanso|otro gol|arriesgar|riesgo)\b/.test(n);

        const vivos = opts.vivosOverride || await obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []);
        const tieneCtxReciente = ultimoContextoVivo.partidoId && (Date.now() - ultimoContextoVivo.actualizadoMs) < 4 * 60 * 60 * 1000;
        let matchCtx = tieneCtxReciente ? vivos.find(p => String(p.partidoId) === String(ultimoContextoVivo.partidoId)) : null;
        if (!matchCtx && ultimoContextoVivo.historialTurnos.length) {
            const turnoConPartido = [...ultimoContextoVivo.historialTurnos].reverse().find(h => h.partido);
            if (turnoConPartido) {
                const nomP = norm(turnoConPartido.partido);
                matchCtx = vivos.find(p => nomP.includes(norm(p.local?.nombre)) || nomP.includes(norm(p.visitante?.nombre))) || null;
            }
        }

        if (esSeguimientoDecision && (matchCtx || opts.analisisOverride || (tieneCtxReciente && ultimoContextoVivo.ultimoAnalisis))) {
            const analisisPrevio = ultimoContextoVivo.ultimoAnalisis;
            const analisisActual = opts.analisisOverride
                || (matchCtx ? await analizarPartidoEnVivo(matchCtx, { guardarSnapshot: false }).catch(() => null) : null)
                || analisisPrevio;
            if (analisisActual) {
                aplicarCoherenciaTesisActiva(analisisActual);
                ultimoContextoVivo.ultimoAnalisis = analisisActual;
                ultimoContextoVivo.partidoId = analisisActual.info?.partidoId || ultimoContextoVivo.partidoId;
                ultimoContextoVivo.partidoNombre = `${analisisActual.info?.local?.nombre || ''} vs ${analisisActual.info?.visitante?.nombre || ''}`.trim();
                ultimoContextoVivo.actualizadoMs = Date.now();
                const textoSeg = formatearSeguimientoPartido(t, analisisActual, analisisPrevio, ultimoContextoVivo.historialTurnos);
                registrarTurnoContexto(t, textoSeg, ultimoContextoVivo.partidoNombre);
                return { tipo: 'seguimiento', texto: textoSeg, analisis: analisisActual };
            }
        }

        if (pideLectura1T && vivos.length) {
            const en1T = vivos.filter(p => parsearMinuto(p.estado).minuto < 45 && !esLigaUniversitaria(p.ligaId, p.ligaNombre)).slice(0, 4);
            const objetivos = en1T.length ? en1T : vivos.slice(0, 4);
            if (objetivos.length) {
                const analisis1T = await Promise.race([
                    Promise.all(objetivos.map(p => analizarPartidoEnVivo(p, { guardarSnapshot: false }).catch(() => null))).then(r => r.filter(Boolean)),
                    new Promise(resolve => setTimeout(() => resolve([]), 12000))
                ]);
                if (analisis1T.length) {
                    analisis1T.forEach(a => aplicarCoherenciaTesisActiva(a));
                    if (analisis1T.length === 1) {
                        const txt1 = formatearAnalisisEnVivo(analisis1T[0]);
                        registrarTurnoContexto(t, txt1, `${analisis1T[0].info.local.nombre} vs ${analisis1T[0].info.visitante.nombre}`);
                        return { tipo: 'lectura_1t', texto: txt1, analisis: analisis1T[0] };
                    }
                    const lineas = analisis1T.map(a => {
                        const { info, estado, seleccion } = a;
                        const h = estado.ht;
                        const riesgo = evaluarRiesgoYSugerencia(a);
                        const lecturaHT = h
                            ? `${h.pGolAntesDescanso >= 0.56 ? 'alta opción de otro gol antes del descanso' : (h.pGolAntesDescanso <= 0.36 ? 'baja opción de otro gol en 1T' : 'opción moderada de gol en 1T')} · HT esperado ${h.marcadorHT}`
                            : `${estado.probs?.alMenosUnGolMas >= 0.62 ? 'alta opción de otro gol en lo que queda' : 'ritmo cerrado de gol adicional'}`;
                        const jugadaTxt = seleccion?.operar && seleccion?.jugada ? `🎯 ${seleccion.jugada.jugadaLimpia}` : `🎲 ${riesgo.sugerencia}`;
                        return `• <b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"})\n  ⏱️ ${lecturaHT} (al arco ${estado.sotL}-${estado.sotV} · tiros ${estado.shotsL}-${estado.shotsV})\n  ⚖️ Riesgo ${riesgo.nivel} · ${jugadaTxt}`;
                    });
                    const txtMulti = `⏱️ <b>Lectura de goles / 1er Tiempo y Riesgo (${analisis1T.length} en juego):</b>\n\n${lineas.join('\n\n')}\n\n👉 <i>Dime el nombre de uno para ver su estudio previo completo.</i>`;
                    registrarTurnoContexto(t, txtMulti, null);
                    return {
                        tipo: 'lectura_1t',
                        texto: txtMulti,
                        analisis: analisis1T[0]
                    };
                }
            }
        }
        if (esPreguntaConversacionalSinEquipo(n)) {
            const texto = CONOCIMIENTO
                ? await CONOCIMIENTO.responderConversacionHumana(t, {
                    vivos,
                    analisisActivo: ultimoContextoVivo.ultimoAnalisis,
                    historialTurnos: ultimoContextoVivo.historialTurnos
                })
                : await formatearListaEnVivo();
            registrarTurnoContexto(t, texto, ultimoContextoVivo.partidoNombre);
            return { tipo: 'conversacion', texto, analisis: null };
        }
        return {
            tipo: 'no_encontrado',
            texto: `No veo ningún partido en vivo ahora mismo para "${t}" en ESPN. Si quieres pregúntame qué partidos hay en vivo ahorita.`,
            analisis: null
        };
    }

    if (!busq.esEnVivo) {
        if (busq.esProgramado && busq.partido) {
            const analisisPrev = await analizarPartidoPrevia(busq.partido);
            await IA_TR.evaluarPartidoIndividualIA(analisisPrev, { esEnVivo: false, responderOverride: opts.responderOverride });
            try {
                require('../paper_registro').registrarPre(analisisPrev, { origen: 'CONSULTA' });
            } catch (_) {}
            ultimoContextoVivo.partidoNombre = `${analisisPrev.info.local.nombre} vs ${analisisPrev.info.visitante.nombre}`;
            ultimoContextoVivo.partidoId = analisisPrev.info.partidoId;
            ultimoContextoVivo.ultimoAnalisis = analisisPrev;
            ultimoContextoVivo.actualizadoMs = Date.now();
            const textoPrev = formatearAnalisisPrevia(analisisPrev);
            registrarTurnoContexto(t, textoPrev, ultimoContextoVivo.partidoNombre);
            return { tipo: 'previa', texto: textoPrev, analisis: analisisPrev };
        }
        return { tipo: 'no_en_vivo', texto: busq.motivo, analisis: null };
    }

    const analisis = await analizarPartidoEnVivo(busq.partido, { guardarSnapshot: true });
    await IA_TR.evaluarPartidoIndividualIA(analisis, { esEnVivo: true, responderOverride: opts.responderOverride });
    if (analisis.seleccion?.operar && analisis.seleccion?.jugada?.cuotaEsLive) {
        await revalidarCuotasPostThinkingVivo([analisis], opts);
    }
    aplicarCoherenciaTesisActiva(analisis);
    try {
        require('../paper_registro').registrarLive(
            { info: analisis.info, seleccion: analisis.seleccion },
            { origen: 'CONSULTA_VIVO' }
        );
    } catch (_) {}
    ultimoContextoVivo.partidoNombre = `${analisis.info.local.nombre} vs ${analisis.info.visitante.nombre}`;
    ultimoContextoVivo.partidoId = analisis.info.partidoId;
    ultimoContextoVivo.ultimoAnalisis = analisis;
    ultimoContextoVivo.actualizadoMs = Date.now();
    const textoBase = formatearAnalisisEnVivo(analisis);
    registrarTurnoContexto(t, textoBase, ultimoContextoVivo.partidoNombre);

    return {
        tipo: 'analisis',
        texto: textoBase,
        analisis
    };
}

module.exports = {
    ultimoContextoVivo,
    formatearAnalisisEnVivo,
    formatearVivoLimpio,
    formatearPreviaLimpio,
    inferirProbMercadoUsuario,
    armarTicketEnVivo,
    formatearListaEnVivo,
    esPreguntaConversacionalSinEquipo,
    hidratarContextoConversacionDesdeDB,
    registrarTurnoContexto,
    formatearSeguimientoPartido,
    analizarPartidoSeleccionado,
    resolverConsultaEnVivo
};
