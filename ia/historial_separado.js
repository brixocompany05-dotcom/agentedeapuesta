'use strict';

/**
 * HISTORIAL ESTRICTAMENTE SEPARADO — ia/historial_separado.js
 * ===========================================================
 * Fuente única de verdad: `candidatos_jugadas` (fase 'VIVO' vs 'PREVIA').
 * Jamás mezcla estadísticas live con pre-partido en un mismo total.
 *
 * Uso: historialSeparado({ sub: 'ambos' | 'vivo' | 'pre', dbOverride })
 */

const PATH = require('path');

function obtenerDB(dbOverride) {
    if (dbOverride) return dbOverride;
    return require('../base_datos_quant').obtenerDB();
}

function bloqueFase(db, fase, emoji, titulo) {
    const tot = db.prepare(`SELECT COUNT(*) AS n FROM candidatos_jugadas WHERE fase = ?`).get(fase).n;
    const cerr = db.prepare(`
        SELECT COUNT(*) AS n,
               SUM(CASE WHEN acierto = 1 THEN 1 ELSE 0 END) AS g,
               SUM(CASE WHEN acierto = 0 THEN 1 ELSE 0 END) AS p,
               AVG(CASE WHEN roi IS NOT NULL THEN roi END) AS roi_medio
        FROM candidatos_jugadas WHERE fase = ? AND cerrado = 1`).get(fase);
    const pendientes = Math.max(0, tot - (cerr.n || 0));
    const ultimos = db.prepare(`
        SELECT fecha, local, visita, mercado, cuota, outcome
        FROM candidatos_jugadas WHERE fase = ?
        ORDER BY fecha DESC LIMIT 5`).all(fase);

    const yieldTxt = (cerr.g !== null && cerr.g !== undefined && (cerr.g + cerr.p) > 0 && cerr.roi_medio !== null)
        ? `${(cerr.roi_medio * 100 >= 0 ? '+' : '')}${(cerr.roi_medio * 100).toFixed(1)}%`
        : 'n/d';

    let out = `${emoji} <b>${titulo}</b>\n`;
    out += `Jugadas totales: <b>${tot}</b> · Ganadas: <b>${cerr.g || 0}</b> · Perdidas: <b>${cerr.p || 0}</b> · Pendientes: <b>${pendientes}</b>\n`;
    if ((cerr.g || 0) + (cerr.p || 0) > 0) {
        out += `Yield (ROI medio por jugada cerrada): <b>${yieldTxt}</b>\n`;
    }
    if (ultimos.length) {
        out += `Últimos registros:\n`;
        for (const u of ultimos) {
            const fecha = u.fecha ? String(u.fecha).slice(0, 16).replace('T', ' ') : '?';
            out += `• ${fecha} ${u.local} vs ${u.visita} — ${u.mercado}${u.cuota ? ` @${u.cuota}` : ''}${u.outcome ? ` → ${u.outcome}` : ''}\n`;
        }
    } else {
        out += `Sin registros todavía.\n`;
    }
    return out;
}

async function historialSeparado({ sub = 'ambos', dbOverride = null } = {}) {
    let db;
    try {
        db = obtenerDB(dbOverride);
    } catch (e) {
        return `⚠️ Base de datos no disponible: ${e.message}`;
    }

    const bloques = [];
    if (sub === 'ambos' || sub === 'vivo') {
        bloques.push(bloqueFase(db, 'VIVO', '🔴', 'HISTORIAL EN VIVO'));
    }
    if (sub === 'ambos' || sub === 'pre') {
        bloques.push(bloqueFase(db, 'PREVIA', '📅', 'HISTORIAL PRE-PARTIDO'));
    }
    let out = bloques.join(`\n${'─'.repeat(28)}\n`);
    if (sub === 'ambos') {
        out += `\n<i>Usá /historial vivo o /historial pre para ver solo un bloque en detalle.</i>`;
    }
    return out.replace(/%/g, ' pct');
}

module.exports = { historialSeparado, bloqueFase };
