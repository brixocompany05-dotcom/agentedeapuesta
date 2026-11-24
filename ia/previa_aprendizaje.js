'use strict';

/**
 * AUDITORÍA Y AUTO-CALIBRACIÓN PRE-PARTIDO (/hoy)
 * ================================================
 * Registra los pronósticos emitidos antes del pitazo (jugada principal, FT, BTTS y 1T),
 * los cierra contra el marcador real al finalizar el partido (SQLite + Turso) y calcula
 * ajustes por mercado según la tasa de acierto real medida.
 */

let DB_MOD = null;
let TURSO_MOD = null;
let CON_MOD = null;

function obtenerDB(dbOverride = null) {
    if (dbOverride) return dbOverride;
    if (!DB_MOD) DB_MOD = require('../base_datos_quant');
    return DB_MOD.obtenerDB();
}

function tursoSync() {
    if (process.env.NODE_TEST_CONTEXT) return null;
    if (!TURSO_MOD) { try { TURSO_MOD = require('./turso_sync'); } catch (e) {} }
    return TURSO_MOD;
}

function conocimiento() {
    if (!CON_MOD) { try { CON_MOD = require('./conocimiento_vivo'); } catch (e) {} }
    return CON_MOD;
}

function asegurarTablaPrevia(dbOverride = null) {
    const db = obtenerDB(dbOverride);
    db.exec(`
        CREATE TABLE IF NOT EXISTS predicciones_previa (
            partido_id TEXT PRIMARY KEY,
            liga_id TEXT,
            liga_nombre TEXT,
            local TEXT,
            visitante TEXT,
            fecha TEXT,
            clave_jugada TEXT,
            mercado TEXT,
            cuota REAL,
            prob_modelo REAL,
            pred_ft TEXT,
            pred_btts INTEGER,
            pred_ht TEXT,
            cerrado INTEGER DEFAULT 0,
            goles_l INTEGER,
            goles_v INTEGER,
            goles_l_ht INTEGER,
            goles_v_ht INTEGER,
            acierto_jugada INTEGER,
            acierto_ft INTEGER,
            acierto_btts INTEGER,
            acierto_ht INTEGER,
            creado_el TEXT,
            cerrado_el TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_previa_cerrado ON predicciones_previa(cerrado, creado_el);
    `);
    return db;
}

function bucketMercadoPrevia(clave) {
    const c = String(clave || '').toUpperCase();
    if (!c) return null;
    if (c === 'GOL_L_0.5' || c === 'GOL_V_0.5') return 'GOL_EQUIPO';
    if (c === 'BTTS_SI' || c === 'BTTS_NO') return c;
    if (c.startsWith('HT_')) return c.startsWith('HT_OVER') ? 'HT_OVER' : (c === 'HT_E' ? 'HT_E' : 'HT_1X2');
    if (c.startsWith('OVER_')) return 'OVER';
    if (c.startsWith('UNDER_')) return 'UNDER';
    if (c === '1X' || c === 'X2') return 'DOBLE_OP';
    if (c.startsWith('DNB_')) return 'DNB';
    if (c === 'L' || c === 'V' || c === 'E') return '1X2';
    return c;
}

function obtenerPronosticoPreviaOficial(partidoId, dbOverride = null) {
    if (!partidoId) return null;
    try {
        const db = asegurarTablaPrevia(dbOverride);
        const row = db.prepare(`
            SELECT * FROM predicciones_previa
            WHERE partido_id = ? AND clave_jugada IS NOT NULL AND mercado IS NOT NULL
            LIMIT 1
        `).get(String(partidoId));
        return row || null;
    } catch (e) {
        return null;
    }
}

function registrarPronosticoPrevia(analisis, dbOverride = null) {
    if (!analisis?.info?.partidoId || analisis.info.esPreviaDirecta) return null;
    const { info, estado, seleccion } = analisis;
    const j = (seleccion?.operar && seleccion?.jugada) ? seleccion.jugada : null;
    // Regla estricta: solo guardar en predicciones_previa cuando hay un pronóstico oficial aprobado (nunca filas vacías NULL que bloqueen el partido)
    if (!j || !j.clave) return null;

    const p = estado?.probs || {};
    const h = estado?.ht || null;

    let predFT = 'E';
    if (p.L >= p.V && p.L >= p.E) predFT = 'L';
    else if (p.V >= p.L && p.V >= p.E) predFT = 'V';

    let predBTTS = null;
    if (Number.isFinite(p.btts)) {
        if (p.btts >= 0.56) predBTTS = 1;
        else if (p.btts <= 0.44) predBTTS = 0;
    }

    let predHT = 'E';
    if (h) {
        const pGolHT = Number.isFinite(h.pGolAntesDescanso) ? h.pGolAntesDescanso : (1 - (h.pE || 0) + 0.05);
        if ((h.pL - h.pV) >= 0.12 && pGolHT >= 0.68) predHT = 'L';
        else if ((h.pV - h.pL) >= 0.12 && pGolHT >= 0.68) predHT = 'V';
    }

    try {
        const db = asegurarTablaPrevia(dbOverride);
        const pid = String(info.partidoId);
        const existente = db.prepare(`SELECT * FROM predicciones_previa WHERE partido_id = ?`).get(pid);
        if (existente && existente.clave_jugada && existente.mercado) {
            return existente;
        }

        const fila = {
            partido_id: pid,
            liga_id: String(info.ligaId || 'soccer'),
            liga_nombre: String(info.ligaNombre || 'Fútbol'),
            local: String(info.local?.nombre || 'Local'),
            visitante: String(info.visitante?.nombre || 'Visita'),
            fecha: info.fecha instanceof Date ? info.fecha.toISOString() : String(info.fecha || new Date().toISOString()),
            clave_jugada: j.clave,
            mercado: j.mercado || j.jugadaLimpia,
            cuota: Number.isFinite(Number(j.cuotaMercado)) ? Number(j.cuotaMercado) : null,
            prob_modelo: Number.isFinite(Number(j.prob)) ? Number(j.prob) : null,
            pred_ft: predFT,
            pred_btts: predBTTS,
            pred_ht: predHT,
            cerrado: 0,
            goles_l: null,
            goles_v: null,
            goles_l_ht: null,
            goles_v_ht: null,
            acierto_jugada: null,
            acierto_ft: null,
            acierto_btts: null,
            acierto_ht: null,
            creado_el: new Date().toISOString(),
            cerrado_el: null
        };

        let cambios = 0;
        if (existente && !existente.clave_jugada && existente.cerrado === 0) {
            const up = db.prepare(`
                UPDATE predicciones_previa
                SET clave_jugada = ?, mercado = ?, cuota = ?, prob_modelo = ?, pred_ft = ?, pred_btts = ?, pred_ht = ?, creado_el = ?
                WHERE partido_id = ? AND cerrado = 0
            `).run(fila.clave_jugada, fila.mercado, fila.cuota, fila.prob_modelo, fila.pred_ft, fila.pred_btts, fila.pred_ht, fila.creado_el, pid);
            cambios = up.changes;
        } else {
            const infoSql = db.prepare(`
                INSERT OR IGNORE INTO predicciones_previa (
                    partido_id, liga_id, liga_nombre, local, visitante, fecha,
                    clave_jugada, mercado, cuota, prob_modelo, pred_ft, pred_btts, pred_ht,
                    cerrado, creado_el
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            `).run(
                fila.partido_id, fila.liga_id, fila.liga_nombre, fila.local, fila.visitante, fila.fecha,
                fila.clave_jugada, fila.mercado, fila.cuota, fila.prob_modelo, fila.pred_ft, fila.pred_btts, fila.pred_ht,
                fila.creado_el
            );
            cambios = infoSql.changes;
        }

        const esDbPrincipal = !dbOverride || dbOverride === obtenerDB();
        if (cambios > 0 && esDbPrincipal) {
            tursoSync()?.upsertFilas('predicciones_previa', [fila], db).catch(() => {});
        }
        return fila;
    } catch (e) {
        return null;
    }
}

function cerrarPronosticoPrevia(partidoId, { gL, gV, gL_HT = null, gV_HT = null }, dbOverride = null) {
    if (!partidoId || !Number.isFinite(Number(gL)) || !Number.isFinite(Number(gV))) return null;
    try {
        const db = asegurarTablaPrevia(dbOverride);
        const row = db.prepare(`SELECT * FROM predicciones_previa WHERE partido_id = ? AND cerrado = 0`).get(String(partidoId));
        if (!row) return null;

        const gl = Number(gL);
        const gv = Number(gV);
        const realFT = gl > gv ? 'L' : (gv > gl ? 'V' : 'E');
        const realBTTS = (gl > 0 && gv > 0) ? 1 : 0;
        const aciertoFT = row.pred_ft ? (row.pred_ft === realFT ? 1 : 0) : null;
        const aciertoBTTS = (row.pred_btts === 0 || row.pred_btts === 1) ? (row.pred_btts === realBTTS ? 1 : 0) : null;

        let aciertoHT = null;
        const tieneHT = Number.isFinite(Number(gL_HT)) && Number.isFinite(Number(gV_HT));
        if (tieneHT && row.pred_ht) {
            const realHT = Number(gL_HT) > Number(gV_HT) ? 'L' : (Number(gV_HT) > Number(gL_HT) ? 'V' : 'E');
            aciertoHT = row.pred_ht === realHT ? 1 : 0;
        }

        let aciertoJugada = null;
        if (row.clave_jugada) {
            const con = conocimiento();
            if (con && typeof con.evaluarJugadaReal === 'function') {
                const ev = con.evaluarJugadaReal({
                    clave: row.clave_jugada,
                    mercado: row.mercado,
                    gL: gl,
                    gV: gv,
                    gL_HT: tieneHT ? Number(gL_HT) : null,
                    gV_HT: tieneHT ? Number(gV_HT) : null
                });
                if (ev === 'GANADA') aciertoJugada = 1;
                else if (ev === 'PERDIDA') aciertoJugada = 0;
            }
        }

        const cerradoEl = new Date().toISOString();
        db.prepare(`
            UPDATE predicciones_previa
            SET cerrado = 1, goles_l = ?, goles_v = ?, goles_l_ht = ?, goles_v_ht = ?,
                acierto_jugada = ?, acierto_ft = ?, acierto_btts = ?, acierto_ht = ?, cerrado_el = ?
            WHERE partido_id = ?
        `).run(
            gl, gv, tieneHT ? Number(gL_HT) : null, tieneHT ? Number(gV_HT) : null,
            aciertoJugada, aciertoFT, aciertoBTTS, aciertoHT, cerradoEl, String(partidoId)
        );

        const actualizada = db.prepare(`SELECT * FROM predicciones_previa WHERE partido_id = ?`).get(String(partidoId));
        const esDbPrincipal = !dbOverride || dbOverride === obtenerDB();
        if (actualizada && esDbPrincipal) {
            tursoSync()?.upsertFilas('predicciones_previa', [actualizada], db).catch(() => {});
        }
        return actualizada;
    } catch (e) {
        return null;
    }
}

function obtenerBonosMercadoPrevia(dbOverride = null) {
    try {
        const db = asegurarTablaPrevia(dbOverride);
        const rows = db.prepare(`
            SELECT clave_jugada, acierto_jugada
            FROM predicciones_previa
            WHERE cerrado = 1 AND clave_jugada IS NOT NULL AND acierto_jugada IN (0, 1)
        `).all();
        const agg = {};
        for (const r of rows) {
            const b = bucketMercadoPrevia(r.clave_jugada);
            if (!b) continue;
            if (!agg[b]) agg[b] = { g: 0, n: 0 };
            agg[b].n += 1;
            agg[b].g += r.acierto_jugada === 1 ? 1 : 0;
        }
        const bonos = {};
        for (const [b, st] of Object.entries(agg)) {
            if (st.n >= 8) {
                const tasa = st.g / st.n;
                const raw = (tasa - 0.58) * 0.25;
                bonos[b] = +Math.max(-0.08, Math.min(0.06, raw)).toFixed(4);
            }
        }
        return bonos;
    } catch (e) {
        return {};
    }
}

function resumenPreviaAuditoria(limite = 8, dbOverride = null, opts = {}) {
    try {
        const db = asegurarTablaPrevia(dbOverride);
        let desdeFecha = opts?.desde;
        if (desdeFecha === undefined) {
            if (dbOverride) {
                desdeFecha = null;
            } else {
                try { desdeFecha = require('./backtest_roi').FECHA_REINICIO_HISTORIAL || null; } catch (_) { desdeFecha = null; }
            }
        }
        const filtroCerr = desdeFecha ? ` AND COALESCE(creado_el, fecha) >= ?` : '';
        const filtroPend = desdeFecha ? ` AND COALESCE(creado_el, fecha) >= ?` : '';
        const pFecha = desdeFecha ? [desdeFecha] : [];

        const tot = db.prepare(`
            SELECT COUNT(*) AS n,
                   SUM(CASE WHEN acierto_jugada = 1 THEN 1 ELSE 0 END) AS g,
                   SUM(CASE WHEN acierto_jugada = 0 THEN 1 ELSE 0 END) AS p,
                   SUM(CASE WHEN acierto_btts = 1 THEN 1 ELSE 0 END) AS bg,
                   SUM(CASE WHEN acierto_btts = 0 THEN 1 ELSE 0 END) AS bp,
                   SUM(CASE WHEN acierto_ht = 1 THEN 1 ELSE 0 END) AS hg,
                   SUM(CASE WHEN acierto_ht = 0 THEN 1 ELSE 0 END) AS hp
            FROM predicciones_previa
            WHERE cerrado = 1${filtroCerr}
        `).get(...pFecha);
        const ult = db.prepare(`
            SELECT local, visitante, mercado, clave_jugada, cuota, goles_l, goles_v, acierto_jugada, fecha
            FROM predicciones_previa
            WHERE cerrado = 1 AND mercado IS NOT NULL AND acierto_jugada IN (0, 1)${filtroCerr}
            ORDER BY fecha DESC, cerrado_el DESC
            LIMIT ?
        `).all(...pFecha, limite);
        const pend = db.prepare(`
            SELECT local, visitante, mercado, clave_jugada, cuota, fecha
            FROM predicciones_previa
            WHERE cerrado = 0 AND clave_jugada IS NOT NULL AND mercado IS NOT NULL${filtroPend}
            ORDER BY fecha ASC
            LIMIT 6
        `).all(...pFecha);
        return {
            cerrados: tot?.n || 0,
            jugadaG: tot?.g || 0,
            jugadaP: tot?.p || 0,
            bttsG: tot?.bg || 0,
            bttsP: tot?.bp || 0,
            htG: tot?.hg || 0,
            htP: tot?.hp || 0,
            ultimos: ult || [],
            pendientes: pend || []
        };
    } catch (e) {
        return { cerrados: 0, jugadaG: 0, jugadaP: 0, bttsG: 0, bttsP: 0, htG: 0, htP: 0, ultimos: [], pendientes: [] };
    }
}

/**
 * Auto-gating Beta-Binomial por liga en /hoy:
 * Si una liga acumula >= 10 partidos cerrados post-corte y su media posterior
 * Beta(g+3, p+1) cae por debajo de 0.60, se bloquea automáticamente de los tickets
 * de /hoy para no repetir ligas trampa.
 */
function obtenerAutoGatingLigasPrevia(dbOverride = null, opts = {}) {
    const vacio = { disponible: false, ligasBloqueadas: new Set(), detalle: {} };
    try {
        const db = asegurarTablaPrevia(dbOverride);
        let desdeFecha = opts?.desde;
        if (desdeFecha === undefined) {
            if (dbOverride) {
                desdeFecha = null;
            } else {
                try { desdeFecha = require('./backtest_roi').FECHA_REINICIO_HISTORIAL || null; } catch (_) { desdeFecha = null; }
            }
        }
        const filtro = desdeFecha ? ` AND COALESCE(creado_el, fecha) >= ?` : '';
        const params = desdeFecha ? [desdeFecha] : [];
        const rows = db.prepare(`
            SELECT LOWER(TRIM(liga_id)) AS liga,
                   COUNT(*) AS n,
                   SUM(CASE WHEN acierto_jugada = 1 THEN 1 ELSE 0 END) AS g
            FROM predicciones_previa
            WHERE cerrado = 1 AND liga_id IS NOT NULL AND acierto_jugada IN (0, 1)${filtro}
            GROUP BY LOWER(TRIM(liga_id))
        `).all(...params);

        const minMuestra = Math.max(5, Number(opts.minMuestra) || 10);
        const umbralPosterior = Number.isFinite(Number(opts.umbralPosterior)) ? Number(opts.umbralPosterior) : 0.60;
        const ligasBloqueadas = new Set();
        const detalle = {};

        for (const r of rows) {
            const liga = String(r.liga || '').trim();
            if (!liga) continue;
            const n = Number(r.n) || 0;
            const g = Number(r.g) || 0;
            const pPost = +((g + 3.0) / (n + 4.0)).toFixed(4);
            const bloqueada = n >= minMuestra && pPost < umbralPosterior;
            if (bloqueada) ligasBloqueadas.add(liga);
            detalle[liga] = { n, g, tasa: n ? +(g / n).toFixed(4) : 0, pPost, bloqueada };
        }
        return { disponible: rows.length > 0, ligasBloqueadas, detalle };
    } catch (e) {
        return vacio;
    }
}

/**
 * Devuelve pronósticos pendientes de `/hoy` cuyo inicio está entre `minMinutos` y `maxMinutos`
 * desde `ahoraMs` (ventana ideal de 30–65 min antes del pitazo, cuando salen los XI titulares).
 */
function obtenerPendientesPreviaProximos(minMinutos = 25, maxMinutos = 70, dbOverride = null, ahoraMs = Date.now()) {
    try {
        const db = asegurarTablaPrevia(dbOverride);
        const rows = db.prepare(`
            SELECT partido_id, liga_id, liga_nombre, local, visitante, fecha, clave_jugada, mercado, prob_modelo
            FROM predicciones_previa
            WHERE cerrado = 0 AND clave_jugada IS NOT NULL AND mercado IS NOT NULL AND fecha IS NOT NULL
            ORDER BY fecha ASC
            LIMIT 40
        `).all();
        const out = [];
        for (const r of rows) {
            const ts = Date.parse(r.fecha);
            if (!Number.isFinite(ts)) continue;
            const minsParaInicio = Math.round((ts - ahoraMs) / 60000);
            if (minsParaInicio >= minMinutos && minsParaInicio <= maxMinutos) {
                out.push({ ...r, minsParaInicio });
            }
        }
        return out;
    } catch (e) {
        return [];
    }
}

module.exports = {
    asegurarTablaPrevia,
    bucketMercadoPrevia,
    obtenerPronosticoPreviaOficial,
    registrarPronosticoPrevia,
    cerrarPronosticoPrevia,
    obtenerBonosMercadoPrevia,
    obtenerAutoGatingLigasPrevia,
    obtenerPendientesPreviaProximos,
    resumenPreviaAuditoria
};
