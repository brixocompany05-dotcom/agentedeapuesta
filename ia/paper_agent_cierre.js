'use strict';

/**
 * CIERRE DEL PAPER AGENT
 * ======================
 * Lee las decisiones guardadas por `ia/paper_agent.js`, busca el resultado
 * final, evalúa el mercado elegido y calcula profit y CLV contra la cuota
 * de cierre. No apuesta dinero real.
 *
 * Uso: node ia/paper_agent_cierre.js
 */

const fs = require('fs');
const path = require('path');
try { require('./validar_entorno').cargarEnvLocal(); } catch (_) {}
const { mapearEventoScoreboard } = require('./vivo/espn_cliente');
const ODDS = require('./odds_feed');

const RUTA = path.join(__dirname, 'paper_agent_decisiones.json');

function ymd(fechaISO) {
    return String(fechaISO).slice(0, 10).replace(/-/g, '');
}

async function scoreboard(fechaISO) {
    const res = await fetch(
        `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard?dates=${ymd(fechaISO)}`,
        { signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) throw new Error(`ESPN scoreboard ${res.status}`);
    const data = await res.json();
    return (data.events || []).map(mapearEventoScoreboard).filter(Boolean);
}

async function resumen(eventId) {
    const res = await fetch(
        `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${encodeURIComponent(eventId)}`,
        { signal: AbortSignal.timeout(15000) }
    );
    if (!res.ok) return null;
    return res.json().catch(() => null);
}

function evaluarMercado(clave, hg, ag) {
    const k = String(clave || '').toUpperCase();
    const total = Number(hg) + Number(ag);
    if (k === 'OVER_2.5') return total > 2.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'UNDER_2.5') return total < 2.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'OVER_1.5') return total > 1.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'UNDER_1.5') return total < 1.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'OVER_3.5') return total > 3.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'UNDER_3.5') return total < 3.5 ? 'GANADA' : 'PERDIDA';
    if (k === 'BTTS_SI') return hg > 0 && ag > 0 ? 'GANADA' : 'PERDIDA';
    if (k === 'BTTS_NO') return !(hg > 0 && ag > 0) ? 'GANADA' : 'PERDIDA';
    if (k === 'L') return hg > ag ? 'GANADA' : 'PERDIDA';
    if (k === 'D') return hg === ag ? 'GANADA' : 'PERDIDA';
    if (k === 'V') return hg < ag ? 'GANADA' : 'PERDIDA';
    if (k === 'DNB_L') return hg > ag ? 'GANADA' : (hg === ag ? 'NULA' : 'PERDIDA');
    if (k === 'DNB_V') return ag > hg ? 'GANADA' : (hg === ag ? 'NULA' : 'PERDIDA');
    if (k === '1X') return hg >= ag ? 'GANADA' : 'PERDIDA';
    if (k === 'X2') return ag >= hg ? 'GANADA' : 'PERDIDA';
    if (k === 'GOL_L_0.5') return hg > 0 ? 'GANADA' : 'PERDIDA';
    if (k === 'GOL_V_0.5') return ag > 0 ? 'GANADA' : 'PERDIDA';
    return null;
}

function cuotaCierre(clave, cuotas) {
    if (!cuotas) return null;
    const k = String(clave || '').toUpperCase();
    if (k === 'L') return Number(cuotas.H) > 1.01 ? Number(cuotas.H) : null;
    if (k === 'D') return Number(cuotas.D) > 1.01 ? Number(cuotas.D) : null;
    if (k === 'V') return Number(cuotas.A) > 1.01 ? Number(cuotas.A) : null;
    if (k === 'OVER_2.5') return Number(cuotas.Over25) > 1.01 ? Number(cuotas.Over25) : null;
    if (k === 'UNDER_2.5') return Number(cuotas.Under25) > 1.01 ? Number(cuotas.Under25) : null;
    if (k === 'OVER_3.5') return Number(cuotas.Over35) > 1.01 ? Number(cuotas.Over35) : null;
    if (k === 'UNDER_3.5') return Number(cuotas.Under35) > 1.01 ? Number(cuotas.Under35) : null;
    if (k === 'BTTS_SI') return Number(cuotas.bttsSi) > 1.01 ? Number(cuotas.bttsSi) : null;
    if (k === 'BTTS_NO') return Number(cuotas.bttsNo) > 1.01 ? Number(cuotas.bttsNo) : null;
    if (k === 'DNB_L') return Number(cuotas.dnbL) > 1.01 ? Number(cuotas.dnbL) : null;
    if (k === 'DNB_V') return Number(cuotas.dnbV) > 1.01 ? Number(cuotas.dnbV) : null;
    return null;
}

async function cerrar() {
    if (!fs.existsSync(RUTA)) throw new Error(`Falta ${RUTA}; corre primero ia/paper_agent.js`);
    const data = JSON.parse(fs.readFileSync(RUTA, 'utf8'));
    const decisiones = Array.isArray(data.decisiones) ? data.decisiones : [];

    const pendientes = decisiones.filter(d => d.final && !d.resultado);
    const porFecha = new Map();
    for (const d of pendientes) {
        const fecha = String(d.fecha || '').slice(0, 10);
        if (!fecha) continue;
        if (!porFecha.has(fecha)) porFecha.set(fecha, []);
        porFecha.get(fecha).push(d);
    }

    let cerradas = 0;
    for (const [fecha, lista] of porFecha) {
        let eventos = [];
        try {
            eventos = await scoreboard(fecha);
        } catch (e) {
            console.error(`[cierre] ${fecha}: ${e.message}`);
            continue;
        }
        for (const d of lista) {
            const ev = eventos.find(e => String(e.id) === String(d.partidoId));
            if (!ev || !ev.esFinal) continue;
            const hg = Number(ev.local?.goles ?? 0);
            const ag = Number(ev.visitante?.goles ?? 0);
            const estado = evaluarMercado(d.final?.clave, hg, ag);
            if (!estado) continue;

            const cuota = Number(d.final?.cuota);
            const profit = estado === 'GANADA' ? (cuota > 1.01 ? cuota - 1 : 0) : (estado === 'PERDIDA' ? -1 : 0);
            let cierre = null;
            try {
                const sum = await resumen(d.partidoId);
                if (sum) {
                    const cuotas = ODDS.extraerCuotas(sum, { eventId: d.partidoId });
                    cierre = cuotaCierre(d.final.clave, cuotas);
                }
            } catch (_) {}
            const clvPct = cierre > 1.01 && cuota > 1.01 ? +(((cuota / cierre) - 1) * 100).toFixed(2) : null;

            d.resultado = {
                estado,
                hg,
                ag,
                cuota,
                profit: +profit.toFixed(4),
                cuotaCierre: cierre,
                clvPct,
                cerradoEn: new Date().toISOString()
            };
            cerradas++;
            console.log(`[cierre] ${d.local} ${hg}-${ag} ${d.visita} | ${d.final.clave} @ ${cuota} -> ${estado} (${profit >= 0 ? '+' : ''}${profit.toFixed(2)} u, CLV ${clvPct ?? 'n/d'} pct)`);
            await new Promise(r => setTimeout(r, 200));
        }
    }

    fs.writeFileSync(RUTA, JSON.stringify(data, null, 2), 'utf8');

    const resueltas = decisiones.filter(d => d.resultado);
    const conJugada = decisiones.filter(d => d.final);
    const ganadas = resueltas.filter(d => d.resultado.estado === 'GANADA').length;
    const perdidas = resueltas.filter(d => d.resultado.estado === 'PERDIDA').length;
    const nulas = resueltas.filter(d => d.resultado.estado === 'NULA').length;
    const profit = resueltas.reduce((s, d) => s + Number(d.resultado.profit || 0), 0);
    const clvs = resueltas.map(d => d.resultado.clvPct).filter(v => Number.isFinite(v));
    const clv = clvs.length ? clvs.reduce((a, b) => a + b, 0) / clvs.length : null;
    const resumenFinal = {
        generadoEn: new Date().toISOString(),
        decisiones: decisiones.length,
        conJugada: conJugada.length,
        resueltas: resueltas.length,
        pendientes: conJugada.length - resueltas.length,
        ganadas,
        perdidas,
        nulas,
        profitUnidades: +profit.toFixed(4),
        yieldPct: resueltas.length ? +((profit / resueltas.length) * 100).toFixed(2) : null,
        clvMedioPct: clv !== null ? +clv.toFixed(2) : null
    };
    fs.writeFileSync(path.join(__dirname, 'paper_agent_resumen.json'), JSON.stringify(resumenFinal, null, 2), 'utf8');
    console.log(JSON.stringify(resumenFinal, null, 2));
    return resumenFinal;
}

if (require.main === module) {
    cerrar().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { cerrar, evaluarMercado, cuotaCierre };
