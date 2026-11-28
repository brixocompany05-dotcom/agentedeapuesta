'use strict';

/**
 * COMANDOS DE PAPER TRADING PARA TELEGRAM
 * =======================================
 * - /paper           -> estado y resumen
 * - /paper lista     -> últimas decisiones
 * - /paper run       -> analiza 1 partido nuevo de LaLiga (paper)
 * - /paper cierre    -> liquida el pre-partido
 * - /paper calibracion -> calibración live vs mercado
 * - /paper eventos   -> eventos live y su impacto preliminar
 * - /paper vetadas   -> historial de vetos IA y acierto del modelo
 * - /paper mercados  -> acierto y ROI por mercado (todos los candidatos)
 * - /paper stats     -> resumen de los últimos 7 días del motor
 * - /paper radar     -> corre el radar live en paper
 * - /paper radar cierre -> liquida el live
 *
 * La IA en modo cambios se activa solo durante la corrida y se restaura.
 * No apuesta dinero real.
 */

const fs = require('fs');
const path = require('path');

const RUTA_PRE = path.join(__dirname, 'paper_agent_decisiones.json');
const RUTA_PRE_RES = path.join(__dirname, 'paper_agent_resumen.json');
const RUTA_RADAR = path.join(__dirname, 'paper_radar_decisiones.json');
const RUTA_RADAR_RES = path.join(__dirname, 'paper_radar_resumen.json');

let enCurso = false;

function leerJSON(ruta, def) {
    try {
        if (!fs.existsSync(ruta)) return def;
        return JSON.parse(fs.readFileSync(ruta, 'utf8'));
    } catch (_) {
        return def;
    }
}

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function short(s, n = 140) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n)}…` : t;
}

function formatearEstado(preResumen = null, radarResumen = null) {
    const preDec = preResumen ? null : (leerJSON(RUTA_PRE, {})?.decisiones || []);
    const liveDec = radarResumen ? null : (leerJSON(RUTA_RADAR, {})?.decisiones || []);
    const p = preResumen || (preDec?.length ? {
        decisiones: preDec.length,
        conJugada: preDec.filter(d => d.final).length,
        pendientes: preDec.filter(d => d.final && !d.resultado).length,
        resueltas: preDec.filter(d => d.resultado).length
    } : leerJSON(RUTA_PRE_RES, {}));
    const r = radarResumen || (liveDec?.length ? {
        decisiones: liveDec.length,
        resueltas: liveDec.filter(d => d.resultado).length
    } : leerJSON(RUTA_RADAR_RES, {}));
    return [
        '📊 <b>PAPER TRADING</b>',
        `<b>Pre-partido:</b> ${p.decisiones || 0} decisiones · ${p.conJugada || 0} jugadas · ${p.pendientes || 0} pendientes · ${p.resueltas || 0} resueltas`,
        `<b>Live:</b> ${r.decisiones || 0} jugadas · ${r.resueltas || 0} resueltas`,
        '<i>Sin dinero real · Gate cerrado</i>',
        '',
        'Comandos: /paper lista · /paper run · /paper cierre · /paper calibracion · /paper eventos · /paper vetadas · /paper mercados · /paper stats · /paper radar · /paper radar cierre'
    ].join('\n');
}

function estadoJugada(d) {
    if (d.resultado?.estado) {
        const prof = Number(d.resultado.profit);
        const signo = Number.isFinite(prof) && prof > 0 ? '+' : '';
        return `${d.resultado.estado}${Number.isFinite(prof) ? ` ${signo}${prof.toFixed(2)}u` : ''}`;
    }
    return 'pendiente';
}

function formatearLista(preDecisiones = null, radarDecisiones = null) {
    const pre = preDecisiones || leerJSON(RUTA_PRE, {})?.decisiones || [];
    const radar = radarDecisiones || leerJSON(RUTA_RADAR, {})?.decisiones || [];
    const lineas = [];

    const conJugada = pre.filter(d => d.final).slice(-8);
    if (conJugada.length) {
        lineas.push('<b>Pre-partido</b>');
        for (const d of conJugada) {
            const f = d.final;
            const ia = d.ia?.fallo ? ' · IA falló' : (d.ia?.origen === 'RESCATE_IA' ? ' · rescate IA' : '');
            lineas.push(`• ${esc(d.local)} vs ${esc(d.visita)} — <b>${esc(f.jugada || f.clave)}</b> @ ${f.cuota} · ${estadoJugada(d)}${ia}`);
        }
    }

    const vetos = pre.filter(d => !d.final && !d.error).slice(-3);
    if (vetos.length) {
        if (lineas.length) lineas.push('');
        lineas.push('<b>Vetos recientes</b>');
        for (const d of vetos) {
            const razon = d.ia?.razon ? ` · ${esc(short(d.ia.razon, 90))}` : '';
            lineas.push(`• ${esc(d.local)} vs ${esc(d.visita)} — SIN JUGADA${razon}`);
        }
    }

    const radarCon = radar.filter(d => d.clave).slice(-6);
    if (radarCon.length) {
        if (lineas.length) lineas.push('');
        lineas.push('<b>Live</b>');
        for (const d of radarCon) {
            lineas.push(`• ${esc(d.local)} ${d.golesL ?? '-'}-${d.golesV ?? '-'} ${esc(d.visita)} — <b>${esc(d.jugada || d.clave)}</b> @ ${d.cuota} · ${estadoJugada(d)}`);
        }
    }

    if (!lineas.length) {
        return '📭 <b>PAPER</b>\nTodavía no hay decisiones guardadas. Usá <b>/paper run</b> o <b>/paper radar</b>.';
    }
    return `📋 <b>PAPER · DECISIONES</b>\n\n${lineas.join('\n')}`;
}

function formatearNuevas(nuevas) {
    if (!nuevas?.length) {
        return 'No había partidos nuevos de LaLiga para analizar (ya estaban vistos o no hay fixtures).';
    }
    const lineas = nuevas.map(d => {
        if (d.error) return `• ${esc(d.local)} vs ${esc(d.visita)} — error: ${esc(short(d.error, 100))}`;
        if (!d.final) {
            const razon = d.ia?.razon ? ` · IA: ${esc(short(d.ia.razon, 100))}` : '';
            return `• ${esc(d.local)} vs ${esc(d.visita)} — <b>SIN JUGADA</b>${razon}`;
        }
        const ia = d.ia?.fallo ? ' · IA falló, quedó modelo' : (d.ia?.origen === 'RESCATE_IA' ? ' · rescate IA' : ' · IA aprobada');
        return `• ${esc(d.local)} vs ${esc(d.visita)} — <b>${esc(d.final.jugada || d.final.clave)}</b> @ ${d.final.cuota}${ia}`;
    });
    return `${lineas.join('\n')}\n\n<i>Guardado en paper. Sin dinero real.</i>`;
}

function formatearCalibracion(resumen = null) {
    let e = resumen;
    if (!e) {
        try { e = require('./calibracion_vivo').estadoCalibracion(); } catch (_) { e = null; }
    }
    if (!e) {
        return '📐 <b>CALIBRACIÓN LIVE</b>\nTodavía no hay reporte. Corré <b>npm run calibracion:vivo</b>.';
    }
    const u = e.unoX2;
    const sg = e.siguienteGol;
    const lineas = [
        '📐 <b>CALIBRACIÓN LIVE</b>',
        `Muestra cerrada: ${e.muestraTotalCerrada || 0} · con cuota live: ${e.muestra1X2ConCuotaLive || 0}/${e.minimoRequerido || 100}`,
        u
            ? `1X2 modelo: log-loss ${u.modelo?.logLoss ?? 'n/d'} · mercado: ${u.mercado?.logLoss ?? 'n/d'} · Δ ${u.deltaLogLossModeloMenosMercado ?? 'n/d'}`
            : '1X2: sin muestra con cuota live',
        sg
            ? `Siguiente gol: Brier ${sg.brier ?? 'n/d'} (n=${sg.n ?? 0})`
            : 'Siguiente gol: sin muestra',
        `<b>Veredicto:</b> ${e.veredicto || 'n/d'}`,
        `<i>${e.nota || 'No se ajusta nada con muestra insuficiente.'}</i>`
    ];
    return lineas.join('\n');
}

function formatearEventos(resumen = null) {
    let r = resumen;
    if (!r) {
        try { r = require('./eventos_vivo').resumen(); } catch (_) { r = null; }
    }
    if (!r || !r.totalEventos) {
        return '📋 <b>EVENTOS LIVE</b>\nTodavía no hay eventos registrados. Se guardan automáticamente al analizar partidos en vivo.';
    }
    const impacto = Object.entries(r.impacto || {})
        .sort((a, b) => (b[1]?.n || 0) - (a[1]?.n || 0))
        .slice(0, 6);
    const lineas = [
        '📋 <b>EVENTOS LIVE</b>',
        `Total: ${r.totalEventos} · ${Object.entries(r.porCategoria || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 6)
            .map(([k, v]) => `${esc(k)} ${v}`)
            .join(' · ')}`,
        '<b>Impacto preliminar</b> (no es calibración):'
    ];
    for (const [cat, x] of impacto) {
        const partes = [`n=${x.n}`];
        if (x.conCuotaAntesDespues) {
            const d = Number(x.deltaLocalMedio);
            partes.push(`cuota antes/después=${x.conCuotaAntesDespues}`, `Δ local ${d >= 0 ? '+' : ''}${d.toFixed(3)}`);
        } else if (x.conCuotaEventoDespues) {
            const d = Number(x.deltaEventoMedio);
            partes.push(`deriva post-evento=${x.conCuotaEventoDespues}`, `Δ local ${d >= 0 ? '+' : ''}${d.toFixed(3)}`);
        }
        if (x.pctGol10Min !== null && x.pctGol10Min !== undefined) partes.push(`gol en 10' ${x.pctGol10Min} pct`);
        lineas.push(`• <b>${esc(cat)}</b>: ${partes.join(' · ')}`);
    }
    lineas.push('<i>Con pocos eventos por tipo no se concluye nada. Solo se registra para medir después.</i>');
    return lineas.join('\n');
}

function formatearVetadas(resumen = null) {
    let r = resumen;
    if (!r) {
        try { r = require('./auditoria_ia').resumenVetosIA({ limite: 8 }); } catch (_) { r = null; }
    }
    if (!r || !r.total) {
        return '📚 <b>HISTORIAL DE VETOS IA</b>\nTodavía no hay vetos guardados. Se registran cuando la IA dice SIN JUGADA y el modelo tenía una jugada.';
    }
    const tasa = (r.tasaAciertoPct === null || r.tasaAciertoPct === undefined) ? 'n/d' : `${r.tasaAciertoPct} pct`;
    const tasaVeto = (r.tasaVetoPct === null || r.tasaVetoPct === undefined) ? 'n/d' : `${r.tasaVetoPct} pct`;
    const fases = r.porFase
        ? ` · VIVO ${r.porFase.VIVO || 0} / PREVIA ${r.porFase.PREVIA || 0}`
        : '';
    const lineas = [
        '📚 <b>HISTORIAL DE VETOS IA</b>',
        `Modelo: ${r.total} pronósticos${fases} · Resueltos: ${r.resueltos} · Acertó: ${r.aciertos} (${tasa}) · Falló: ${r.fallos || 0} · Pendientes: ${r.pendientes}`,
        `Veto IA: correcto en ${r.vetosAcertados || 0} de ${r.vetosEvaluados || 0} (${tasaVeto})`,
        ...(r.roiMuestra ? [`ROI hipotético del modelo: ${Number(r.roiOriginalMedio) >= 0 ? '+' : ''}${r.roiOriginalMedio} u por pronóstico (n=${r.roiMuestra})`] : []),
        '<i>No son apuestas. Se mide si el modelo tenía razón y si el veto de la IA fue correcto.</i>'
    ];
    for (const x of (r.ultimas || [])) {
        const min = Number.isFinite(Number(x.minuto)) ? `${Number(x.minuto)}'` : '-';
        const final = x.marcadorFinal ? ` · final ${esc(x.marcadorFinal)}` : '';
        const res = x.resultado === 'ACERTÓ'
            ? '✅ MODELO ACERTÓ'
            : (x.resultado === 'FALLÓ'
                ? '❌ MODELO FALLÓ'
                : (x.resultado === 'NULA' ? '➖ NULA' : (x.resultado === 'SIN DATO' ? '❔ SIN DATO' : '⏳ PENDIENTE')));
        const veto = x.vetoAcertado === true
            ? ' · VETO CORRECTO'
            : (x.vetoAcertado === false ? ' · VETO FALLÓ' : '');
        lineas.push(`• ${esc(x.local)} vs ${esc(x.visita)} (${min}) — ${esc(x.mercado)}${final} · ${res}${veto}`);
    }
    return lineas.join('\n');
}

function formatearMercados(resumen = null) {
    let r = resumen;
    if (!r) {
        try { r = require('./ranking_jugadas').resumenMercados({ limite: 8 }); } catch (_) { r = null; }
    }
    if (!r || !r.total) {
        return '📊 <b>MERCADOS — HISTORIAL</b>\nTodavía no hay candidatos guardados. Se registran en cada análisis pre-partido y en vivo.';
    }
    const tasa = (r.tasaAciertoPct === null || r.tasaAciertoPct === undefined) ? 'n/d' : `${r.tasaAciertoPct} pct`;
    const lineas = [
        '📊 <b>MERCADOS — HISTORIAL</b>',
        `Candidatos: ${r.total} · Cerrados: ${r.cerrados} · Aciertos: ${r.aciertos}/${r.aciertos + r.fallos} (${tasa})`,
        '<i>Todos los mercados evaluados, no solo la jugada elegida.</i>'
    ];
    for (const m of (r.porMercado || [])) {
        const t = (m.tasaAciertoPct === null || m.tasaAciertoPct === undefined) ? 'n/d' : `${m.tasaAciertoPct} pct`;
        const roi = (m.roiMedio === null || m.roiMedio === undefined)
            ? 'ROI n/d'
            : `ROI ${m.roiMedio >= 0 ? '+' : ''}${(m.roiMedio * 100).toFixed(1)} pct`;
        lineas.push(`• <b>${esc(m.mercado)}</b>: n=${m.n} · ${t} · ${roi}`);
    }
    lineas.push('<i>Con n<30 no se concluye nada. No es una recomendación de apuesta.</i>');
    return lineas.join('\n');
}

function formatearStats(resumen = null) {
    let r = resumen;
    if (!r) {
        try { r = require('./ranking_jugadas').resumenMotor({ dias: 7 }); } catch (_) { r = null; }
    }
    if (!r) return '📈 <b>ESTADÍSTICAS DEL MOTOR</b>\nNo se pudieron leer las estadísticas.';
    const pct = (v) => (v === null || v === undefined) ? 'n/d' : `${v} pct`;
    const roi = (v) => (v === null || v === undefined) ? 'n/d' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pct`;
    const fases = (r.porFase || []).map(f => `${esc(f.fase)}: ${f.partidos} partidos / ${f.candidatos} candidatos`).join(' · ') || 'sin datos';
    const lineas = [
        `📈 <b>ESTADÍSTICAS DEL MOTOR — últimos ${r.dias || 7} días</b>`,
        `Partidos analizados: <b>${r.partidos || 0}</b> · ${fases}`,
        `Candidatos: <b>${r.candidatos || 0}</b> · Cerrados: <b>${r.cerrados || 0}</b> · Pendientes: <b>${r.pendientes || 0}</b>`,
        `Aciertos: <b>${r.aciertos || 0}/${(r.aciertos || 0) + (r.fallos || 0)}</b> (${pct(r.tasaAciertoPct)}) · ROI medio: <b>${roi(r.roiMedio)}</b>`,
        `Vetos IA: ${r.vetos?.total || 0} · evaluados: ${r.vetos?.evaluados || 0} · correctos: ${r.vetos?.acertados || 0}`,
        `Eventos live: ${r.eventos || 0}`
    ];
    if (Array.isArray(r.topMercados) && r.topMercados.length) {
        lineas.push('<b>Mejores mercados por ROI:</b>');
        for (const m of r.topMercados) {
            lineas.push(`• ${esc(m.mercado)}: n=${m.n} · ${pct(m.tasaAciertoPct)} · ROI ${roi(m.roiMedio)}`);
        }
    }
    lineas.push(`<i>${r.nota || 'Muestra pequeña = no concluyente.'}</i>`);
    return lineas.join('\n');
}

function formatearCierre(nombre, r) {
    if (!r) return `No se pudo cerrar ${nombre}.`;
    const clv = r.clvMedioPct !== undefined && r.clvMedioPct !== null
        ? `${r.clvMedioPct}%`
        : (r.clv || 'n/d');
    return [
        `✅ <b>CIERRE PAPER · ${esc(nombre)}</b>`,
        `Resueltas: ${r.resueltas || 0} · Ganadas: ${r.ganadas || 0} · Perdidas: ${r.perdidas || 0} · Nulas: ${r.nulas || 0}`,
        `Profit: ${Number(r.profitUnidades || 0) >= 0 ? '+' : ''}${Number(r.profitUnidades || 0).toFixed(2)} u · Yield: ${r.yieldPct ?? 'n/d'}%`,
        `CLV: ${clv}`,
        `Pendientes: ${r.pendientes ?? 0}`
    ].join('\n');
}

function conCambiosIA(fn) {
    const previo = process.env.IA_PERMITIR_CAMBIOS;
    process.env.IA_PERMITIR_CAMBIOS = '1';
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            if (previo === undefined) delete process.env.IA_PERMITIR_CAMBIOS;
            else process.env.IA_PERMITIR_CAMBIOS = previo;
        });
}

async function ejecutarPre({ max = 1 } = {}) {
    if (enCurso) return { texto: '⏳ Ya hay un paper corriendo. Esperá a que termine.' };
    enCurso = true;
    try {
        const P = require('./paper_agent');
        const r = await conCambiosIA(() => P.main({ max, silencioso: true }));
        return {
            texto: `📊 <b>PAPER PRE-PARTIDO</b>\nAnalizados: ${r.nuevas.length} nuevos · total: ${r.total}\n\n${formatearNuevas(r.nuevas)}`
        };
    } catch (e) {
        return { texto: `⚠️ Error en paper pre-partido: ${esc(short(e?.message || e, 160))}` };
    } finally {
        enCurso = false;
    }
}

async function ejecutarRadar({ tanda = 3 } = {}) {
    if (enCurso) return { texto: '⏳ Ya hay un paper corriendo. Esperá a que termine.' };
    enCurso = true;
    try {
        const R = require('./paper_radar');
        const r = await conCambiosIA(() => R.main({ tanda, silencioso: true }));
        const extra = r.nuevas?.length
            ? `\n\n<b>Nuevas en paper:</b>\n${r.nuevas.map(d => `• ${esc(d.local)} ${d.golesL ?? '-'}-${d.golesV ?? '-'} ${esc(d.visita)} — ${esc(d.jugada || d.clave)} @ ${d.cuota}`).join('\n')}`
            : '\n\n<i>Sin jugadas nuevas para paper.</i>';
        return { texto: `${r.radar?.texto || 'Radar sin texto.'}${extra}` };
    } catch (e) {
        return { texto: `⚠️ Error en paper radar: ${esc(short(e?.message || e, 160))}` };
    } finally {
        enCurso = false;
    }
}

async function cerrarPre() {
    try {
        const C = require('./paper_agent_cierre');
        const r = await C.cerrar();
        return { texto: formatearCierre('Pre-partido', r) };
    } catch (e) {
        return { texto: `⚠️ No pude cerrar el paper pre-partido: ${esc(short(e?.message || e, 160))}` };
    }
}

async function cerrarRadar() {
    try {
        const C = require('./paper_radar_cierre');
        const r = await C.cerrar();
        return { texto: formatearCierre('Live', r) };
    } catch (e) {
        return { texto: `⚠️ No pude cerrar el paper live: ${esc(short(e?.message || e, 160))}` };
    }
}

module.exports = {
    formatearEstado,
    formatearLista,
    formatearNuevas,
    formatearCalibracion,
    formatearEventos,
    formatearVetadas,
    formatearMercados,
    formatearStats,
    formatearCierre,
    ejecutarPre,
    ejecutarRadar,
    cerrarPre,
    cerrarRadar
};
