'use strict';

/**
 * EVENTOS EN VIVO
 * ===============
 * Registra goles, penales, rojas, amarillas, cambios, lesiones y VAR vistos
 * por ESPN, junto con minuto, cuota live y lambdas del modelo.
 *
 * No calibra nada. Solo deja la materia prima para medir impacto después.
 * La cuota guardada es la del snapshot en el que se detectó el evento: sirve
 * para medir deriva posterior, no para probar que el mercado reaccionó antes.
 */

const crypto = require('crypto');
const { parsearMinuto } = require('./vivo/espn_cliente');
const { asegurarTabla } = require('./esquema_eventos_vivo');

function slug(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}

function hashTexto(s) {
    return crypto.createHash('sha1').update(String(s || '')).digest('hex').slice(0, 10);
}

/**
 * Categoría estable para agrupar eventos sin depender del texto exacto de ESPN.
 * Un penal es PENAL aunque además sea gol; una roja es ROJA aunque el texto
 * mencione una amarilla previa.
 */
function categorizarEvento(tipo, texto, gol = false) {
    const s = `${tipo || ''} ${texto || ''}`;
    if (/penalty|penal|spot kick|from the spot/i.test(s)) return 'PENAL';
    if (/red card|second yellow|roja|expuls/i.test(s)) return 'ROJA';
    if (/substitution|cambio|replaces/i.test(s)) return 'CAMBIO';
    if (/injur|lesion|hurt|delay in match/i.test(s)) return 'LESION';
    if (/start delay|end delay|delay over|delay in match/i.test(s)) return 'PAUSA';
    if (/\bvar\b|video review|review/i.test(s)) return 'VAR';
    if (/yellow card|amarilla|booking/i.test(s)) return 'AMARILLA';
    if (gol || /\bgoal\b|gol\b/i.test(s)) return 'GOL';
    return 'OTRO';
}

function extraerEventos(info) {
    const lista = Array.isArray(info?.eventosClave) ? info.eventosClave : [];
    return lista
        .map(e => {
            const minTexto = String(e?.min || '').trim();
            const min = parsearMinuto(minTexto).minuto;
            const tipo = String(e?.tipo || '').trim();
            const texto = String(e?.texto || '').trim();
            if (!tipo && !texto) return null;
            const gol = Boolean(e?.gol);
            return {
                minuto: Number.isFinite(min) ? min : null,
                minutoTexto: minTexto || null,
                tipo,
                categoria: categorizarEvento(tipo, texto, gol),
                equipo: String(e?.equipo || '').trim(),
                texto,
                gol: gol ? 1 : 0
            };
        })
        .filter(Boolean);
}

function guardarDesdeInfo(info, estado = null, dbOverride = null) {
    try {
        if (!info?.partidoId) return 0;
        const eventos = extraerEventos(info);
        if (!eventos.length) return 0;
        const db = dbOverride || require('../base_datos_quant').obtenerDB();
        asegurarTabla(db);

        const c = info.cuotas?.live || info.cuotas || {};
        const minutoActual = Number(estado?.minuto ?? info.minuto) || 0;
        const fecha = info.fecha instanceof Date && !Number.isNaN(info.fecha.getTime())
            ? info.fecha.toISOString()
            : (typeof info.fecha === 'string' && info.fecha ? info.fecha : new Date().toISOString());

        const stmt = db.prepare(`
            INSERT OR IGNORE INTO eventos_vivo (
                id, partido_id, liga_id, liga_nombre, local, visita, fecha,
                minuto_evento, minuto_texto, minuto_actual, tipo, categoria,
                equipo, texto, gol,
                live_h, live_d, live_a, live_linea, live_over, live_under,
                lambda_vivo_l, lambda_vivo_v, goles_l, goles_v, registrado_el
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);

        let insertados = 0;
        for (const e of eventos) {
            const minutoEvento = e.minuto ?? minutoActual;
            const id = [
                info.partidoId,
                'e' + minutoEvento,
                slug(e.categoria),
                slug(e.equipo),
                hashTexto(e.texto)
            ].join('_');
            const r = stmt.run(
                id, String(info.partidoId), info.ligaId || null, info.ligaNombre || null,
                info.local?.nombre || null, info.visitante?.nombre || null, fecha,
                minutoEvento, e.minutoTexto, minutoActual, e.tipo || null, e.categoria || null,
                e.equipo || null, e.texto || null, e.gol,
                Number(c.H) || null, Number(c.D) || null, Number(c.A) || null,
                Number(c.lineaTotales) || null, Number(c.Over) || null, Number(c.Under) || null,
                Number(estado?.lambdaVivoL) || null, Number(estado?.lambdaVivoV) || null,
                Number(info.local?.goles) || 0, Number(info.visitante?.goles) || 0,
                new Date().toISOString()
            );
            if (r.changes) insertados++;
        }
        return insertados;
    } catch (_) {
        return 0;
    }
}

function probsMercado(row) {
    const H = Number(row?.live_h), D = Number(row?.live_d), A = Number(row?.live_a);
    if (!(H > 1.01 && D > 1.01 && A > 1.01)) return null;
    const ih = 1 / H, id = 1 / D, ia = 1 / A, s = ih + id + ia;
    return [ih / s, id / s, ia / s];
}

function filaSegura(db, sql, ...args) {
    try { return db.prepare(sql).get(...args) || null; } catch (_) { return null; }
}

function resumen(dbOverride = null) {
    const db = dbOverride || require('../base_datos_quant').obtenerDB();
    asegurarTabla(db);
    const eventos = db.prepare('SELECT * FROM eventos_vivo ORDER BY partido_id, minuto_evento').all();

    const porCategoria = {};
    const porTipo = {};
    for (const e of eventos) {
        const cat = categorizarEvento(e.tipo, e.texto, e.gol);
        porCategoria[cat] = (porCategoria[cat] || 0) + 1;
        const t = e.tipo || 'OTRO';
        porTipo[t] = (porTipo[t] || 0) + 1;
    }

    const impacto = {};
    for (const e of eventos) {
        const cat = categorizarEvento(e.tipo, e.texto, e.gol);
        const min = Number(e.minuto_evento);
        const filtroCuota = 'live_h>1.01 AND live_d>1.01 AND live_a>1.01';
        const prev = Number.isFinite(min)
            ? filaSegura(db, `SELECT * FROM observaciones_vivo WHERE partido_id=? AND minuto<? AND ${filtroCuota} ORDER BY minuto DESC LIMIT 1`, e.partido_id, min)
            : null;
        const next = Number.isFinite(min)
            ? filaSegura(db, `SELECT * FROM observaciones_vivo WHERE partido_id=? AND minuto>=? AND ${filtroCuota} ORDER BY minuto ASC LIMIT 1`, e.partido_id, min)
            : null;
        // Cuota del propio evento: sirve para medir deriva posterior, no para
        // afirmar que hubo reacción antes/después.
        const pEvento = probsMercado(e);
        const pPrev = prev ? probsMercado(prev) : null;
        const pNext = next ? probsMercado(next) : null;
        const nextGoal = Number.isFinite(min)
            ? filaSegura(db, 'SELECT minuto_evento FROM eventos_vivo WHERE partido_id=? AND gol=1 AND minuto_evento>? ORDER BY minuto_evento ASC LIMIT 1', e.partido_id, min)
            : null;

        if (!impacto[cat]) impacto[cat] = {
            n: 0,
            conCuotaAntesDespues: 0,
            deltaLocal: [],
            conCuotaEventoDespues: 0,
            deltaEvento: [],
            conGolDespues: 0,
            conGol10Min: 0,
            minutosHastaGol: []
        };
        const x = impacto[cat];
        x.n++;
        if (pPrev && pNext) {
            x.conCuotaAntesDespues++;
            x.deltaLocal.push(pNext[0] - pPrev[0]);
        }
        if (pEvento && pNext) {
            x.conCuotaEventoDespues++;
            x.deltaEvento.push(pNext[0] - pEvento[0]);
        }
        if (nextGoal && Number.isFinite(Number(nextGoal.minuto_evento))) {
            const deltaMin = Number(nextGoal.minuto_evento) - min;
            x.conGolDespues++;
            if (deltaMin >= 0 && deltaMin <= 10) x.conGol10Min++;
            x.minutosHastaGol.push(deltaMin);
        }
    }

    for (const t of Object.keys(impacto)) {
        const x = impacto[t];
        x.deltaLocalMedio = x.deltaLocal.length ? +(x.deltaLocal.reduce((a, b) => a + b, 0) / x.deltaLocal.length).toFixed(4) : null;
        x.deltaEventoMedio = x.deltaEvento.length ? +(x.deltaEvento.reduce((a, b) => a + b, 0) / x.deltaEvento.length).toFixed(4) : null;
        x.pctGolDespues = x.n ? +((x.conGolDespues / x.n) * 100).toFixed(1) : null;
        x.pctGol10Min = x.n ? +((x.conGol10Min / x.n) * 100).toFixed(1) : null;
        x.minutosHastaGolMedio = x.minutosHastaGol.length ? +(x.minutosHastaGol.reduce((a, b) => a + b, 0) / x.minutosHastaGol.length).toFixed(1) : null;
        delete x.deltaLocal;
        delete x.deltaEvento;
        delete x.minutosHastaGol;
    }

    return {
        generadoEn: new Date().toISOString(),
        totalEventos: eventos.length,
        porCategoria,
        porTipo,
        impacto,
        nota: 'Impacto preliminar: movimiento de cuota local entre snapshot previo y posterior, y si hubo gol después. No es calibración ni prueba de edge.'
    };
}

if (require.main === module) {
    try {
        const r = resumen();
        console.log(JSON.stringify(r, null, 2));
    } catch (e) {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    }
}

module.exports = {
    asegurarTabla,
    categorizarEvento,
    extraerEventos,
    guardarDesdeInfo,
    resumen,
    probsMercado
};
