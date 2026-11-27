'use strict';

/**
 * CIERRE DEL PAPER RADAR EN VIVO
 * ==============================
 * Liquida las jugadas live por resultado final. No mide CLV.
 * Uso: node ia/paper_radar_cierre.js
 */

const fs = require('fs');
const path = require('path');
const { mapearEventoScoreboard } = require('./vivo/espn_cliente');

const RUTA = path.join(__dirname, 'paper_radar_decisiones.json');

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

function lineaNumerica(s) {
    const n = Number(String(s || '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
}

function evaluarMercadoLive(clave, hg, ag) {
    const k = String(clave || '').toUpperCase();
    const L = Number(hg), V = Number(ag);
    if (!Number.isFinite(L) || !Number.isFinite(V)) return null;
    const total = L + V;

    if (k === 'L') return L > V ? 'GANADA' : 'PERDIDA';
    if (k === 'V') return V > L ? 'GANADA' : 'PERDIDA';
    if (k === 'E' || k === 'D') return L === V ? 'GANADA' : 'PERDIDA';
    if (k === '1X') return L >= V ? 'GANADA' : 'PERDIDA';
    if (k === 'X2') return V >= L ? 'GANADA' : 'PERDIDA';
    if (k === 'DNB_L') return L > V ? 'GANADA' : (L === V ? 'NULA' : 'PERDIDA');
    if (k === 'DNB_V') return V > L ? 'GANADA' : (L === V ? 'NULA' : 'PERDIDA');
    if (k === 'BTTS_SI') return L > 0 && V > 0 ? 'GANADA' : 'PERDIDA';
    if (k === 'BTTS_NO') return !(L > 0 && V > 0) ? 'GANADA' : 'PERDIDA';
    if (k === 'GOL_L_0.5') return L > 0 ? 'GANADA' : 'PERDIDA';
    if (k === 'GOL_V_0.5') return V > 0 ? 'GANADA' : 'PERDIDA';

    let m = k.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
    if (m) {
        const linea = Number(m[2]);
        if (!Number.isFinite(linea)) return null;
        // Líneas .25/.75 (asiáticas) requieren settlement parcial: no liquidar acá.
        if (Math.abs((linea * 2) - Math.round(linea * 2)) > 1e-9) return null;
        if (m[1] === 'OVER') {
            if (total > linea) return 'GANADA';
            if (total === linea) return 'NULA';
            return 'PERDIDA';
        }
        if (total < linea) return 'GANADA';
        if (total === linea) return 'NULA';
        return 'PERDIDA';
    }

    m = k.match(/^AH_([LV])_([+-]?\d+(?:\.\d+)?)$/);
    if (m) {
        const linea = Number(m[2]);
        if (!Number.isFinite(linea)) return null;
        if (Math.abs((linea * 2) - Math.round(linea * 2)) > 1e-9) return null; // cuartos: no liquidar
        const ajustado = m[1] === 'L' ? L + linea : V + linea;
        const rival = m[1] === 'L' ? V : L;
        if (ajustado > rival) return 'GANADA';
        if (ajustado === rival) return 'NULA';
        return 'PERDIDA';
    }

    // HT_* y PROX_GOL_* no se pueden liquidar solo con el resultado final.
    return null;
}

async function cerrar() {
    if (!fs.existsSync(RUTA)) throw new Error(`Falta ${RUTA}; corre primero ia/paper_radar.js`);
    const data = JSON.parse(fs.readFileSync(RUTA, 'utf8'));
    const decisiones = Array.isArray(data.decisiones) ? data.decisiones : [];

    const pendientes = decisiones.filter(d => !d.resultado);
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
            console.error(`[cierre-radar] ${fecha}: ${e.message}`);
            continue;
        }
        for (const d of lista) {
            const ev = eventos.find(e => String(e.id) === String(d.partidoId));
            if (!ev || !ev.esFinal) continue;
            const hg = Number(ev.local?.goles ?? 0);
            const ag = Number(ev.visitante?.goles ?? 0);
            const estado = evaluarMercadoLive(d.clave, hg, ag);
            if (!estado) {
                d.resultado = { estado: 'NO_LIQUIDABLE', hg, ag, cerradoEn: new Date().toISOString() };
                continue;
            }
            const cuota = Number(d.cuota);
            const profit = estado === 'GANADA' ? (cuota > 1.01 ? cuota - 1 : 0) : (estado === 'PERDIDA' ? -1 : 0);
            d.resultado = {
                estado,
                hg,
                ag,
                cuota,
                profit: +profit.toFixed(4),
                cerradoEn: new Date().toISOString()
            };
            cerradas++;
            console.log(`[cierre-radar] ${d.local} ${hg}-${ag} ${d.visita} | ${d.clave} @ ${cuota} -> ${estado} (${profit >= 0 ? '+' : ''}${profit.toFixed(2)} u)`);
            await new Promise(r => setTimeout(r, 200));
        }
    }

    fs.writeFileSync(RUTA, JSON.stringify(data, null, 2), 'utf8');

    const resueltas = decisiones.filter(d => d.resultado && d.resultado.estado !== 'NO_LIQUIDABLE');
    const noLiq = decisiones.filter(d => d.resultado?.estado === 'NO_LIQUIDABLE').length;
    const ganadas = resueltas.filter(d => d.resultado.estado === 'GANADA').length;
    const perdidas = resueltas.filter(d => d.resultado.estado === 'PERDIDA').length;
    const nulas = resueltas.filter(d => d.resultado.estado === 'NULA').length;
    const profit = resueltas.reduce((s, d) => s + Number(d.resultado.profit || 0), 0);
    const resumen = {
        generadoEn: new Date().toISOString(),
        decisiones: decisiones.length,
        resueltas: resueltas.length,
        pendientes: decisiones.filter(d => !d.resultado).length,
        noLiquidables: noLiq,
        ganadas,
        perdidas,
        nulas,
        profitUnidades: +profit.toFixed(4),
        yieldPct: resueltas.length ? +((profit / resueltas.length) * 100).toFixed(2) : null,
        clv: 'no aplica en vivo'
    };
    fs.writeFileSync(path.join(__dirname, 'paper_radar_resumen.json'), JSON.stringify(resumen, null, 2), 'utf8');
    console.log(JSON.stringify(resumen, null, 2));
    return resumen;
}

if (require.main === module) {
    cerrar().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { cerrar, evaluarMercadoLive };
