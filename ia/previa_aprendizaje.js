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
    for (const col of [
        'causa_fallo TEXT',
        'peso_aprendizaje REAL DEFAULT 1.0',
        'cuota_cierre REAL',
        'clv_pct REAL'
    ]) {
        try { db.exec(`ALTER TABLE predicciones_previa ADD COLUMN ${col}`); } catch (_) {}
    }
    return db;
}

/**
 * Clasifica la causa raíz de un fallo en /hoy para separar RUIDO / MALA SUERTE
 * de un ERROR REAL DE LECTURA del modelo (evita que el bot aprenda al revés).
 */
function clasificarCausaFallo({
    clave,
    acierto,
    gL = 0,
    gV = 0,
    statsL = null,
    statsV = null,
    rojasL = 0,
    rojasV = 0,
    xgL = null,
    xgV = null
} = {}) {
    if (acierto !== 0) {
        return { tipo: 'ACIERTO', pesoAprendizaje: 1.0, motivo: null };
    }
    const cl = String(clave || '').toUpperCase();
    const sL = statsL || {};
    const sV = statsV || {};
    const rL = Number(rojasL ?? sL.redCards) || 0;
    const rV = Number(rojasV ?? sV.redCards) || 0;

    // 1. Tarjeta roja distorsiona radicalmente el guion pre-partido (ruido inevitable)
    if ((rL + rV) >= 1) {
        return { tipo: 'RUIDO_ROJA', pesoAprendizaje: 0.25, motivo: 'Tarjeta roja alteró el partido' };
    }

    const sotL = Number(sL.shotsOnTarget);
    const sotV = Number(sV.shotsOnTarget);
    const shL = Number(sL.totalShots);
    const shV = Number(sV.totalShots);
    const tieneStats = Number.isFinite(sotL) && Number.isFinite(sotV);

    const esNumValido = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    const xL = esNumValido(xgL) ? Number(xgL)
        : (tieneStats ? +(0.24 * sotL + 0.045 * Math.max((Number.isFinite(shL) ? shL : sotL) - sotL, 0)).toFixed(2) : null);
    const xV = esNumValido(xgV) ? Number(xgV)
        : (tieneStats ? +(0.24 * sotV + 0.045 * Math.max((Number.isFinite(shV) ? shV : sotV) - sotV, 0)).toFixed(2) : null);
    const xgTot = (xL !== null && xV !== null) ? +(xL + xV).toFixed(2) : null;
    const sotTot = tieneStats ? (sotL + sotV) : null;
    const shTot = (Number.isFinite(shL) && Number.isFinite(shV)) ? (shL + shV) : null;

    if (!tieneStats && xgTot === null) {
        return { tipo: 'SIN_TELEMETRIA', pesoAprendizaje: 0.80, motivo: 'Sin boxscore final para diagnosticar' };
    }

    const esGolTotal = cl.startsWith('OVER_') || cl === 'BTTS_SI';
    const esGolLocal = cl === 'GOL_L_0.5';
    const esGolVisita = cl === 'GOL_V_0.5';
    const respaldaLocal = ['L', '1X', 'DNB_L', 'HT_L'].includes(cl) || cl.startsWith('AH_L_');
    const respaldaVisita = ['V', 'X2', 'DNB_V', 'HT_V'].includes(cl) || cl.startsWith('AH_V_');

    if (esGolTotal) {
        if ((xgTot !== null && xgTot >= 2.20) || (sotTot !== null && sotTot >= 10) || (shTot !== null && shTot >= 22)) {
            return { tipo: 'MALA_SUERTE_XG', pesoAprendizaje: 0.35, motivo: `Muchas ocasiones sin gol (xG ${xgTot ?? '-'}, SOT ${sotTot ?? '-'})` };
        }
        if ((xgTot !== null && xgTot <= 0.95) || (sotTot !== null && sotTot <= 4)) {
            return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 1.0, motivo: `Partido apagado (xG ${xgTot ?? '-'}, SOT ${sotTot ?? '-'})` };
        }
    } else if (esGolLocal) {
        if ((xL !== null && xL >= 1.55) || (tieneStats && sotL >= 6)) {
            return { tipo: 'MALA_SUERTE_XG', pesoAprendizaje: 0.35, motivo: `Local generó mucho sin anotar (xG ${xL ?? '-'}, SOT ${sotL})` };
        }
        if ((xL !== null && xL <= 0.55) || (tieneStats && sotL <= 2)) {
            return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 1.0, motivo: `Local sin peligro real (xG ${xL ?? '-'}, SOT ${sotL})` };
        }
    } else if (esGolVisita) {
        if ((xV !== null && xV >= 1.55) || (tieneStats && sotV >= 6)) {
            return { tipo: 'MALA_SUERTE_XG', pesoAprendizaje: 0.35, motivo: `Visita generó mucho sin anotar (xG ${xV ?? '-'}, SOT ${sotV})` };
        }
        if ((xV !== null && xV <= 0.55) || (tieneStats && sotV <= 2)) {
            return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 1.0, motivo: `Visita sin peligro real (xG ${xV ?? '-'}, SOT ${sotV})` };
        }
    } else if (respaldaLocal) {
        if ((xL !== null && xV !== null && (xL - xV) >= 0.90) || (tieneStats && (sotL - sotV) >= 4)) {
            return { tipo: 'MALA_SUERTE_XG', pesoAprendizaje: 0.35, motivo: `Local dominó pero perdió (xG ${xL}-${xV})` };
        }
        if ((xL !== null && xV !== null && (xV - xL) >= 0.55) || (tieneStats && (sotV - sotL) >= 3)) {
            return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 1.0, motivo: `Local fue superado (xG ${xL}-${xV})` };
        }
    } else if (respaldaVisita) {
        if ((xL !== null && xV !== null && (xV - xL) >= 0.90) || (tieneStats && (sotV - sotL) >= 4)) {
            return { tipo: 'MALA_SUERTE_XG', pesoAprendizaje: 0.35, motivo: `Visita dominó pero perdió (xG ${xL}-${xV})` };
        }
        if ((xL !== null && xV !== null && (xL - xV) >= 0.55) || (tieneStats && (sotL - sotV) >= 3)) {
            return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 1.0, motivo: `Visita fue superada (xG ${xL}-${xV})` };
        }
    }

    return { tipo: 'ERROR_REAL_LECTURA', pesoAprendizaje: 0.85, motivo: 'Fallo estándar de mercado' };
}

function bucketMercadoPrevia(clave) {
    const c = String(clave || '').toUpperCase();
    if (!c) return null;
    if (c === 'GOL_L_0.5' || c === 'GOL_V_0.5') return 'GOL_EQUIPO';
    if (c === 'BTTS_SI' || c === 'BTTS_NO') return c;
    if (c.startsWith('HT_')) return c.startsWith('HT_OVER') ? 'HT_OVER' : (c === 'HT_E' ? 'HT_E' : 'HT_1X2');
    if (c.startsWith('AH_')) return 'AH';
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
            cuota: (j.cuotaMercado !== null && j.cuotaMercado !== undefined && j.cuotaMercado !== '' && Number.isFinite(Number(j.cuotaMercado))) ? Number(j.cuotaMercado) : null,
            prob_modelo: (j.prob !== null && j.prob !== undefined && j.prob !== '' && Number.isFinite(Number(j.prob))) ? Number(j.prob) : null,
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

function resolverCuotaCierreParaClave(clave, cuotas) {
    if (!clave || !cuotas) return null;
    const c = cuotas.cierre || cuotas;
    const cl = String(clave).toUpperCase();
    const num = (v) => (Number(v) > 1.01 ? +Number(v).toFixed(3) : null);
    if (cl === 'L') return num(c.H ?? cuotas.H);
    if (cl === 'E') return num(c.D ?? cuotas.D);
    if (cl === 'V') return num(c.A ?? cuotas.A);
    if (cl === 'BTTS_SI') return num(c.bttsSi ?? cuotas.bttsSi);
    if (cl === 'BTTS_NO') return num(c.bttsNo ?? cuotas.bttsNo);
    const mAh = cl.match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
    if (mAh) {
        const lin = Number(mAh[2]);
        const cLin = c.spreadLinea ?? cuotas.spreadLinea;
        const obj = mAh[1] === 'L' ? lin : -lin;
        if (Number.isFinite(Number(cLin)) && Math.abs(Number(cLin) - obj) < 0.05) {
            return mAh[1] === 'L' ? num(c.spreadLocal ?? cuotas.spreadLocal) : num(c.spreadVisita ?? cuotas.spreadVisita);
        }
    }
    const mTot = cl.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
    if (mTot) {
        const lin = Number(mTot[2]);
        const par = cuotas.totalesPorLinea?.[String(lin)];
        if (par) return mTot[1] === 'OVER' ? num(par.Over) : num(par.Under);
        if (Number.isFinite(Number(cuotas.lineaTotales)) && Math.abs(Number(cuotas.lineaTotales) - lin) < 0.05) {
            return mTot[1] === 'OVER' ? num(c.Over ?? cuotas.Over) : num(c.Under ?? cuotas.Under);
        }
    }
    return null;
}

function cerrarPronosticoPrevia(partidoId, {
    gL, gV, gL_HT = null, gV_HT = null,
    statsL = null, statsV = null, rojasL = 0, rojasV = 0, xgL = null, xgV = null,
    cuotasCierre = null
}, dbOverride = null) {
    const esNumVal = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    if (!partidoId || !esNumVal(gL) || !esNumVal(gV)) return null;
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
        const tieneHT = esNumVal(gL_HT) && esNumVal(gV_HT);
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
                    local: row.local,
                    visita: row.visitante,
                    gL: gl,
                    gV: gv,
                    gL_HT: tieneHT ? Number(gL_HT) : null,
                    gV_HT: tieneHT ? Number(gV_HT) : null
                });
                if (ev === 'GANADA' || ev === 'MEDIA_GANADA') aciertoJugada = 1;
                else if (ev === 'PERDIDA' || ev === 'MEDIA_PERDIDA') aciertoJugada = 0;
            }
        }

        const causa = clasificarCausaFallo({
            clave: row.clave_jugada,
            acierto: aciertoJugada,
            gL: gl, gV: gv,
            statsL, statsV, rojasL, rojasV, xgL, xgV
        });

        const cuotaCierre = resolverCuotaCierreParaClave(row.clave_jugada, cuotasCierre);
        const cuotaTomada = Number(row.cuota);
        const clvPct = (cuotaTomada > 1.01 && cuotaCierre > 1.01)
            ? +(((cuotaTomada / cuotaCierre) - 1) * 100).toFixed(2)
            : null;

        const cerradoEl = new Date().toISOString();
        db.prepare(`
            UPDATE predicciones_previa
            SET cerrado = 1, goles_l = ?, goles_v = ?, goles_l_ht = ?, goles_v_ht = ?,
                acierto_jugada = ?, acierto_ft = ?, acierto_btts = ?, acierto_ht = ?,
                causa_fallo = ?, peso_aprendizaje = ?, cuota_cierre = ?, clv_pct = ?, cerrado_el = ?
            WHERE partido_id = ?
        `).run(
            gl, gv, tieneHT ? Number(gL_HT) : null, tieneHT ? Number(gV_HT) : null,
            aciertoJugada, aciertoFT, aciertoBTTS, aciertoHT,
            causa.tipo, causa.pesoAprendizaje, cuotaCierre, clvPct, cerradoEl, String(partidoId)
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
            SELECT clave_jugada, acierto_jugada, COALESCE(peso_aprendizaje, 1.0) AS peso
            FROM predicciones_previa
            WHERE cerrado = 1 AND clave_jugada IS NOT NULL AND acierto_jugada IN (0, 1)
        `).all();
        const agg = {};
        for (const r of rows) {
            const b = bucketMercadoPrevia(r.clave_jugada);
            if (!b) continue;
            const w = Math.max(0.1, Math.min(1.0, Number(r.peso) || 1.0));
            if (!agg[b]) agg[b] = { gW: 0, nW: 0, nRaw: 0 };
            agg[b].nRaw += 1;
            agg[b].nW += w;
            agg[b].gW += r.acierto_jugada === 1 ? w : 0;
        }
        const bonos = {};
        for (const [b, st] of Object.entries(agg)) {
            if (st.nRaw >= 8 && st.nW > 0) {
                const tasa = st.gW / st.nW;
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
                   SUM(CASE WHEN acierto_ht = 0 THEN 1 ELSE 0 END) AS hp,
                   COUNT(clv_pct) AS clv_n,
                   AVG(clv_pct) AS clv_avg
            FROM predicciones_previa
            WHERE cerrado = 1${filtroCerr}
        `).get(...pFecha);
        const ult = db.prepare(`
            SELECT local, visitante, mercado, clave_jugada, cuota, goles_l, goles_v, acierto_jugada, clv_pct, fecha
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
            clvN: Number(tot?.clv_n) || 0,
            clvMedioPct: (tot?.clv_avg !== null && tot?.clv_avg !== undefined && Number.isFinite(Number(tot.clv_avg))) ? +Number(tot.clv_avg).toFixed(2) : null,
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
                   SUM(CASE WHEN acierto_jugada = 1 THEN COALESCE(peso_aprendizaje, 1.0) ELSE 0 END) AS gW,
                   SUM(COALESCE(peso_aprendizaje, 1.0)) AS nW,
                   SUM(CASE WHEN acierto_jugada = 1 THEN 1 ELSE 0 END) AS g
            FROM predicciones_previa
            WHERE cerrado = 1 AND liga_id IS NOT NULL AND acierto_jugada IN (0, 1)${filtro}
            GROUP BY LOWER(TRIM(liga_id))
        `).all(...params);

        const minMuestra = Math.max(5, Number(opts.minMuestra) || 10);
        const umbralPosterior = Number.isFinite(Number(opts.umbralPosterior)) ? Number(opts.umbralPosterior) : 0.48;
        const ligasBloqueadas = new Set();
        const detalle = {};

        for (const r of rows) {
            const liga = String(r.liga || '').trim();
            if (!liga) continue;
            const n = Number(r.n) || 0;
            const g = Number(r.g) || 0;
            const gW = Number(r.gW) || 0;
            const nW = Number(r.nW) || 0;
            // Posterior Beta(2,2) ponderada por peso_aprendizaje, adaptada a cuotas de valor (>= 1.45)
            const pPost = +((gW + 2.0) / (nW + 4.0)).toFixed(4);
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

const _sigm = z => 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
const _logit = p => {
    const q = Math.max(0.02, Math.min(0.98, Number(p) || 0.5));
    return Math.log(q / (1 - q));
};

function aplicarPlattPrevia(prob, platt) {
    if (!platt || !Number.isFinite(platt.a) || !Number.isFinite(platt.b)) return prob;
    const z = platt.a * _logit(prob) + platt.b;
    return +Math.max(0.05, Math.min(0.94, _sigm(z))).toFixed(4);
}

let cacheCalPrevia = { ts: 0, data: null };
const TTL_CAL_PREVIA_MS = 10 * 60 * 1000;

/**
 * Calibración walk-forward (70/30 cronológico) para `/hoy`:
 * Ajusta una curva logística Platt `sigmoid(a * logit(p) + b)` ponderada por `peso_aprendizaje`
 * sobre el 70% histórico y SOLO se activa si mejora el Brier Score out-of-sample en >= 0.003.
 */
function calibrarPreviaWalkForward(dbOverride = null, opts = {}) {
    const minMuestra = Math.max(20, Number(opts.minMuestra) || 80);
    const vacio = { validado: false, nTotal: 0, nTrain: 0, nTest: 0, platt: null, brierBruto: null, brierCalibrado: null };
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
            SELECT prob_modelo, acierto_jugada, COALESCE(peso_aprendizaje, 1.0) AS peso
            FROM predicciones_previa
            WHERE cerrado = 1 AND prob_modelo IS NOT NULL AND prob_modelo > 0.05 AND prob_modelo < 0.99
              AND acierto_jugada IN (0, 1)${filtro}
            ORDER BY COALESCE(creado_el, fecha) ASC
        `).all(...params);

        if (rows.length < minMuestra) {
            return { ...vacio, nTotal: rows.length };
        }
        const corte = Math.floor(rows.length * 0.70);
        const train = rows.slice(0, corte);
        const test = rows.slice(corte);
        if (train.length < 14 || test.length < 6) {
            return { ...vacio, nTotal: rows.length, nTrain: train.length, nTest: test.length };
        }

        // Descenso de gradiente regularizado L2 sobre train ponderado por peso_aprendizaje
        let a = 1.0, b = 0.0;
        const lr = 0.12;
        const l2 = 0.02;
        for (let ep = 0; ep < 280; ep++) {
            let gA = 0, gB = 0, sumW = 0;
            for (const r of train) {
                const x = _logit(r.prob_modelo);
                const y = Number(r.acierto_jugada);
                const w = Math.max(0.1, Math.min(1.0, Number(r.peso) || 1.0));
                const pred = _sigm(a * x + b);
                const err = (pred - y) * w;
                gA += err * x;
                gB += err;
                sumW += w;
            }
            const inv = 1 / Math.max(sumW, 1e-6);
            a -= lr * (gA * inv + l2 * (a - 1.0));
            b -= lr * (gB * inv + l2 * b);
            a = Math.max(0.35, Math.min(1.40, a));
            b = Math.max(-1.20, Math.min(0.80, b));
        }

        const platt = { a: +a.toFixed(4), b: +b.toFixed(4) };
        const calcBrier = (arr, fn) => {
            let s = 0;
            for (const r of arr) {
                const d = fn(Number(r.prob_modelo)) - Number(r.acierto_jugada);
                s += d * d;
            }
            return +(s / arr.length).toFixed(5);
        };
        const brierBruto = calcBrier(test, p => p);
        const brierCalibrado = calcBrier(test, p => aplicarPlattPrevia(p, platt));
        const validado = (brierCalibrado < brierBruto - 0.003);

        return {
            validado,
            nTotal: rows.length,
            nTrain: train.length,
            nTest: test.length,
            platt: validado ? platt : null,
            plattCandidato: platt,
            brierBruto,
            brierCalibrado
        };
    } catch (e) {
        return vacio;
    }
}

function obtenerCalibracionPreviaActiva(dbOverride = null) {
    if (dbOverride) return calibrarPreviaWalkForward(dbOverride);
    if (process.env.NODE_TEST_CONTEXT) return null;
    if (cacheCalPrevia.data && (Date.now() - cacheCalPrevia.ts) < TTL_CAL_PREVIA_MS) {
        return cacheCalPrevia.data;
    }
    const res = calibrarPreviaWalkForward(null);
    cacheCalPrevia = { ts: Date.now(), data: res };
    return res;
}

module.exports = {
    asegurarTablaPrevia,
    bucketMercadoPrevia,
    resolverCuotaCierreParaClave,
    clasificarCausaFallo,
    obtenerPronosticoPreviaOficial,
    registrarPronosticoPrevia,
    cerrarPronosticoPrevia,
    obtenerBonosMercadoPrevia,
    obtenerAutoGatingLigasPrevia,
    obtenerPendientesPreviaProximos,
    calibrarPreviaWalkForward,
    aplicarPlattPrevia,
    obtenerCalibracionPreviaActiva,
    resumenPreviaAuditoria
};
