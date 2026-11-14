'use strict';

/**
 * MEMORIA DE CASOS EN VIVO + DELTAS DE RITMO + ENTRENADOR WALK-FORWARD
 * =====================================================================
 * Almacena observaciones minuto a minuto en `observaciones_vivo` (SQLite),
 * calcula presión reciente (últimos 8-20 min), recupera casos históricos
 * similares para enriquecer análisis y vocabulario (RAG táctico local), y
 * entrena pesos por validación temporal estricta (walk-forward) conforme
 * crece el historial real.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');
const GBM = require('./ml_gbm');

const RUTA_MODELO_VIVO = path.join(__dirname, 'modelo_vivo_aprendido.json');

let DB_REF = null, FB_REF = null;
function obtenerDBPorDefecto() {
    if (!DB_REF) DB_REF = require('../base_datos_quant').obtenerDB();
    return DB_REF;
}
function fbSync() {
    if (!FB_REF) { try { FB_REF = require('./firebase_sync'); } catch (e) {} }
    return FB_REF;
}

function asegurarTablaObservaciones(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS observaciones_vivo (
            id TEXT PRIMARY KEY,
            partido_id TEXT NOT NULL,
            liga_id TEXT,
            liga_nombre TEXT,
            local TEXT,
            visita TEXT,
            fecha TEXT,
            minuto INTEGER,
            goles_l INTEGER,
            goles_v INTEGER,
            sot_l INTEGER DEFAULT 0,
            sot_v INTEGER DEFAULT 0,
            shots_l INTEGER DEFAULT 0,
            shots_v INTEGER DEFAULT 0,
            cor_l INTEGER DEFAULT 0,
            cor_v INTEGER DEFAULT 0,
            pos_l REAL DEFAULT 50,
            pos_v REAL DEFAULT 50,
            saves_l INTEGER DEFAULT 0,
            saves_v INTEGER DEFAULT 0,
            rojas_l INTEGER DEFAULT 0,
            rojas_v INTEGER DEFAULT 0,
            delta_min INTEGER DEFAULT 0,
            delta_sot_l INTEGER DEFAULT 0,
            delta_sot_v INTEGER DEFAULT 0,
            delta_shots_l INTEGER DEFAULT 0,
            delta_shots_v INTEGER DEFAULT 0,
            delta_cor_l INTEGER DEFAULT 0,
            delta_cor_v INTEGER DEFAULT 0,
            lambda_base_l REAL,
            lambda_base_v REAL,
            lambda_vivo_l REAL,
            lambda_vivo_v REAL,
            jugada_clave TEXT,
            jugada_mercado TEXT,
            cerrado INTEGER DEFAULT 0,
            final_l INTEGER,
            final_v INTEGER,
            goles_restantes_l INTEGER,
            goles_restantes_v INTEGER,
            primer_gol_despues TEXT,
            acierto_jugada INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_obs_partido ON observaciones_vivo(partido_id, minuto);
        CREATE INDEX IF NOT EXISTS idx_obs_cerrado ON observaciones_vivo(cerrado, minuto);
    `);
    for (const col of [
        'clr_l INTEGER DEFAULT 0',
        'clr_v INTEGER DEFAULT 0',
        'blk_l INTEGER DEFAULT 0',
        'blk_v INTEGER DEFAULT 0',
        'live_h REAL',
        'live_d REAL',
        'live_a REAL',
        'live_linea REAL',
        'live_over REAL',
        'live_under REAL',
        'pre_h REAL',
        'pre_d REAL',
        'pre_a REAL',
        'rank_diff REAL DEFAULT 0',
        'pts_diff REAL DEFAULT 0',
        'form_gf_diff REAL DEFAULT 0'
    ]) {
        try { db.exec(`ALTER TABLE observaciones_vivo ADD COLUMN ${col}`); } catch (e) {}
    }
}

function necesitaCaptura(partidoId, minutoActual, intervaloMin = 8, dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const row = db.prepare(`
            SELECT MAX(minuto) AS ultMin FROM observaciones_vivo WHERE partido_id = ?
        `).get(String(partidoId || ''));
        if (!row || row.ultMin === null || row.ultMin === undefined) return true;
        return (Number(minutoActual) - Number(row.ultMin)) >= intervaloMin;
    } catch (e) {
        return true;
    }
}

/**
 * Calcula cuánta presión real hubo en los últimos 8–20 minutos respecto al
 * snapshot previo del mismo partido. Evita quedarse con estadísticas viejas
 * del primer tiempo.
 */
function calcularDeltaReciente(partidoId, minutoActual, statsL, statsV, dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const minNow = Number(minutoActual) || 0;
        const filas = db.prepare(`
            SELECT minuto, sot_l, sot_v, shots_l, shots_v, cor_l, cor_v
            FROM observaciones_vivo
            WHERE partido_id = ? AND minuto < ?
            ORDER BY minuto DESC
            LIMIT 6
        `).all(String(partidoId || ''), minNow);

        if (!filas.length) return { disponible: false, deltaMin: 0, deltaSotL: 0, deltaSotV: 0, deltaShotsL: 0, deltaShotsV: 0, deltaCorL: 0, deltaCorV: 0 };

        // Preferir snapshot entre 6 y 20 min atrás; si no, el más cercano disponible
        const elegido = filas.find(f => (minNow - f.minuto) >= 6 && (minNow - f.minuto) <= 22) || filas[0];
        const deltaMin = Math.max(minNow - Number(elegido.minuto || 0), 1);

        const sL = statsL || {};
        const sV = statsV || {};
        return {
            disponible: true,
            deltaMin,
            deltaSotL: Math.max((Number(sL.shotsOnTarget) || 0) - (Number(elegido.sot_l) || 0), 0),
            deltaSotV: Math.max((Number(sV.shotsOnTarget) || 0) - (Number(elegido.sot_v) || 0), 0),
            deltaShotsL: Math.max((Number(sL.totalShots) || 0) - (Number(elegido.shots_l) || 0), 0),
            deltaShotsV: Math.max((Number(sV.totalShots) || 0) - (Number(elegido.shots_v) || 0), 0),
            deltaCorL: Math.max((Number(sL.wonCorners ?? sL.corners) || 0) - (Number(elegido.cor_l) || 0), 0),
            deltaCorV: Math.max((Number(sV.wonCorners ?? sV.corners) || 0) - (Number(elegido.cor_v) || 0), 0)
        };
    } catch (e) {
        return { disponible: false, deltaMin: 0, deltaSotL: 0, deltaSotV: 0, deltaShotsL: 0, deltaShotsV: 0, deltaCorL: 0, deltaCorV: 0 };
    }
}

function guardarObservacionVivo(obs, dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const min = Math.max(0, Math.round(Number(obs.minuto) || 0));
        const pid = String(obs.partidoId || '');
        if (!pid) return null;
        const id = `${pid}_m${min}`;
        const d = obs.delta || {};
        const sL = obs.statsL || {};
        const sV = obs.statsV || {};
        const cLive = obs.cuotas?.live || null;
        const cPre = obs.cuotas || null;
        const rL = Number(obs.tabla?.local?.rank), rV = Number(obs.tabla?.visita?.rank);
        const rankDiff = (Number.isFinite(rL) && Number.isFinite(rV) && rL > 0 && rV > 0) ? (rV - rL) : (Number(obs.rankDiff) || 0);
        const pL = Number(obs.tabla?.local?.points), pV = Number(obs.tabla?.visita?.points);
        const ptsDiff = (Number.isFinite(pL) && Number.isFinite(pV)) ? (pL - pV) : (Number(obs.ptsDiff) || 0);
        const gfL = Number(obs.formaL?.gfMedio), gfV = Number(obs.formaV?.gfMedio);
        const formGfDiff = (Number.isFinite(gfL) && Number.isFinite(gfV)) ? +(gfL - gfV).toFixed(4) : (Number(obs.formGfDiff) || 0);

        db.prepare(`
            INSERT INTO observaciones_vivo (
                id, partido_id, liga_id, liga_nombre, local, visita, fecha,
                minuto, goles_l, goles_v,
                sot_l, sot_v, shots_l, shots_v, cor_l, cor_v, pos_l, pos_v, saves_l, saves_v, rojas_l, rojas_v,
                clr_l, clr_v, blk_l, blk_v,
                live_h, live_d, live_a, live_linea, live_over, live_under,
                pre_h, pre_d, pre_a, rank_diff, pts_diff, form_gf_diff,
                delta_min, delta_sot_l, delta_sot_v, delta_shots_l, delta_shots_v, delta_cor_l, delta_cor_v,
                lambda_base_l, lambda_base_v, lambda_vivo_l, lambda_vivo_v,
                jugada_clave, jugada_mercado
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET
                goles_l=excluded.goles_l, goles_v=excluded.goles_v,
                sot_l=excluded.sot_l, sot_v=excluded.sot_v,
                shots_l=excluded.shots_l, shots_v=excluded.shots_v,
                cor_l=excluded.cor_l, cor_v=excluded.cor_v,
                pos_l=excluded.pos_l, pos_v=excluded.pos_v,
                saves_l=excluded.saves_l, saves_v=excluded.saves_v,
                rojas_l=excluded.rojas_l, rojas_v=excluded.rojas_v,
                clr_l=excluded.clr_l, clr_v=excluded.clr_v,
                blk_l=excluded.blk_l, blk_v=excluded.blk_v,
                live_h=COALESCE(excluded.live_h, observaciones_vivo.live_h),
                live_d=COALESCE(excluded.live_d, observaciones_vivo.live_d),
                live_a=COALESCE(excluded.live_a, observaciones_vivo.live_a),
                live_linea=COALESCE(excluded.live_linea, observaciones_vivo.live_linea),
                live_over=COALESCE(excluded.live_over, observaciones_vivo.live_over),
                live_under=COALESCE(excluded.live_under, observaciones_vivo.live_under),
                pre_h=COALESCE(excluded.pre_h, observaciones_vivo.pre_h),
                pre_d=COALESCE(excluded.pre_d, observaciones_vivo.pre_d),
                pre_a=COALESCE(excluded.pre_a, observaciones_vivo.pre_a),
                rank_diff=CASE WHEN excluded.rank_diff != 0 THEN excluded.rank_diff ELSE observaciones_vivo.rank_diff END,
                pts_diff=CASE WHEN excluded.pts_diff != 0 THEN excluded.pts_diff ELSE observaciones_vivo.pts_diff END,
                form_gf_diff=CASE WHEN excluded.form_gf_diff != 0 THEN excluded.form_gf_diff ELSE observaciones_vivo.form_gf_diff END,
                delta_min=excluded.delta_min, delta_sot_l=excluded.delta_sot_l, delta_sot_v=excluded.delta_sot_v,
                delta_shots_l=excluded.delta_shots_l, delta_shots_v=excluded.delta_shots_v,
                delta_cor_l=excluded.delta_cor_l, delta_cor_v=excluded.delta_cor_v,
                lambda_vivo_l=excluded.lambda_vivo_l, lambda_vivo_v=excluded.lambda_vivo_v,
                jugada_clave=excluded.jugada_clave, jugada_mercado=excluded.jugada_mercado
        `).run(
            id, pid, String(obs.ligaId || ''), String(obs.ligaNombre || ''),
            String(obs.local || ''), String(obs.visita || ''),
            obs.fecha || new Date().toISOString(),
            min, Number(obs.golesL) || 0, Number(obs.golesV) || 0,
            Number(sL.shotsOnTarget) || 0, Number(sV.shotsOnTarget) || 0,
            Number(sL.totalShots) || 0, Number(sV.totalShots) || 0,
            Number(sL.wonCorners ?? sL.corners) || 0, Number(sV.wonCorners ?? sV.corners) || 0,
            Number(sL.possessionPct) || 50, Number(sV.possessionPct) || 50,
            Number(sL.saves) || 0, Number(sV.saves) || 0,
            Number(obs.rojasL ?? sL.redCards) || 0, Number(obs.rojasV ?? sV.redCards) || 0,
            Number(sL.effectiveClearance) || 0, Number(sV.effectiveClearance) || 0,
            Number(sL.blockedShots) || 0, Number(sV.blockedShots) || 0,
            U.num(cLive?.H), U.num(cLive?.D), U.num(cLive?.A),
            U.num(cLive?.lineaTotales), U.num(cLive?.Over), U.num(cLive?.Under),
            U.num(cPre?.H), U.num(cPre?.D), U.num(cPre?.A),
            rankDiff, ptsDiff, formGfDiff,
            Number(d.deltaMin) || 0,
            Number(d.deltaSotL) || 0, Number(d.deltaSotV) || 0,
            Number(d.deltaShotsL) || 0, Number(d.deltaShotsV) || 0,
            Number(d.deltaCorL) || 0, Number(d.deltaCorV) || 0,
            U.num(obs.lambdaBaseL), U.num(obs.lambdaBaseV),
            U.num(obs.lambdaVivoL), U.num(obs.lambdaVivoV),
            obs.jugadaClave || null, obs.jugadaMercado || null
        );
        if (!dbOverride) {
            const fila = db.prepare(`SELECT * FROM observaciones_vivo WHERE id = ?`).get(id);
            if (fila) fbSync()?.syncObservacionVivoRow(fila);
        }
        return id;
    } catch (e) {
        return null;
    }
}

function cerrarObservacionesPartido({ partidoId, local, visita, gL, gV, proximoGolScorer = null, dbOverride = null }) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const pid = String(partidoId || '');
        const finalL = Number(gL), finalV = Number(gV);
        if (!pid || !Number.isFinite(finalL) || !Number.isFinite(finalV)) return { ok: false, cerradas: 0 };

        const abiertas = db.prepare(`
            SELECT id, goles_l, goles_v, jugada_clave, jugada_mercado
            FROM observaciones_vivo
            WHERE partido_id = ? AND cerrado = 0
        `).all(pid);
        if (!abiertas.length) return { ok: true, cerradas: 0 };

        let CON = null;
        try { CON = require('./conocimiento_vivo'); } catch (e) {}

        const upd = db.prepare(`
            UPDATE observaciones_vivo
            SET cerrado = 1, final_l = ?, final_v = ?,
                goles_restantes_l = ?, goles_restantes_v = ?,
                primer_gol_despues = ?, acierto_jugada = ?
            WHERE id = ?
        `);

        for (const r of abiertas) {
            const remL = Math.max(0, finalL - (Number(r.goles_l) || 0));
            const remV = Math.max(0, finalV - (Number(r.goles_v) || 0));
            let primer = 'ninguno';
            if (remL > 0 && remV === 0) primer = 'local';
            else if (remV > 0 && remL === 0) primer = 'visitante';
            else if (remL > 0 && remV > 0 && proximoGolScorer) primer = proximoGolScorer;

            let acierto = null;
            if (CON && r.jugada_mercado) {
                const ev = CON.evaluarJugadaReal({
                    clave: r.jugada_clave,
                    mercado: r.jugada_mercado,
                    local,
                    visita,
                    gL: finalL,
                    gV: finalV,
                    golesAlMomento: { local: r.goles_l, visita: r.goles_v },
                    proximoGolScorer: primer === 'local' || primer === 'visitante' ? primer : null
                });
                if (ev === 'GANADA') acierto = 1;
                else if (ev === 'PERDIDA') acierto = 0;
            }
            upd.run(finalL, finalV, remL, remV, primer, acierto, r.id);
        }
        if (!dbOverride) fbSync()?.syncCierrePartidoObservaciones(pid, db);
        return { ok: true, cerradas: abiertas.length };
    } catch (e) {
        return { ok: false, error: e.message, cerradas: 0 };
    }
}

/**
 * RAG Táctico Local: busca observaciones cerradas parecidas en minuto,
 * diferencia de goles, desequilibrio de remates y rojas.
 */
function buscarCasosSimilares(actual, k = 10, dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const min = Number(actual.minuto) || 0;
        const candidatos = db.prepare(`
            SELECT partido_id, local, visita, minuto, goles_l, goles_v,
                   sot_l, sot_v, cor_l, cor_v, rojas_l, rojas_v,
                   delta_sot_l, delta_sot_v, final_l, final_v,
                   goles_restantes_l, goles_restantes_v
            FROM observaciones_vivo
            WHERE cerrado = 1 AND ABS(minuto - ?) <= 15
            ORDER BY fecha DESC
            LIMIT 400
        `).all(min);

        if (!candidatos.length) return { totalSimilares: 0, ejemplos: [], resumenTexto: null };

        const gDiffNow = (Number(actual.gL) || 0) - (Number(actual.gV) || 0);
        const sotDiffNow = U.clamp((Number(actual.sotL) || 0) - (Number(actual.sotV) || 0), -8, 8);
        const corDiffNow = U.clamp((Number(actual.corL) || 0) - (Number(actual.corV) || 0), -8, 8);
        const rojasDiffNow = (Number(actual.rojasL) || 0) - (Number(actual.rojasV) || 0);
        const dSotNow = U.clamp((Number(actual.deltaSotL) || 0) - (Number(actual.deltaSotV) || 0), -4, 4);

        const scored = [];
        const partidosVistos = new Set();
        for (const c of candidatos) {
            if (partidosVistos.has(c.partido_id)) continue;
            const gDiff = (Number(c.goles_l) || 0) - (Number(c.goles_v) || 0);
            if (Math.abs(gDiff - gDiffNow) > 1) continue;

            const sotDiff = U.clamp((Number(c.sot_l) || 0) - (Number(c.sot_v) || 0), -8, 8);
            const corDiff = U.clamp((Number(c.cor_l) || 0) - (Number(c.cor_v) || 0), -8, 8);
            const rDiff = (Number(c.rojas_l) || 0) - (Number(c.rojas_v) || 0);
            const dSot = U.clamp((Number(c.delta_sot_l) || 0) - (Number(c.delta_sot_v) || 0), -4, 4);

            const dist = Math.hypot(
                (Number(c.minuto) - min) / 18,
                (gDiff - gDiffNow) * 1.4,
                (sotDiff - sotDiffNow) / 3.5,
                (corDiff - corDiffNow) / 4.5,
                (rDiff - rojasDiffNow) * 1.8,
                (dSot - dSotNow) / 3.0
            );
            if (dist <= 2.3) {
                partidosVistos.add(c.partido_id);
                scored.push({ dist, row: c });
            }
        }

        scored.sort((a, b) => a.dist - b.dist);
        const top = scored.slice(0, k).map(x => x.row);
        if (top.length < 5) {
            return { totalSimilares: top.length, ejemplos: top, resumenTexto: null };
        }

        const n = top.length;
        const conGolMas = top.filter(r => ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0).length;
        const ganoLoc = top.filter(r => Number(r.final_l) > Number(r.final_v)).length;
        const empato = top.filter(r => Number(r.final_l) === Number(r.final_v)).length;
        const ganoVis = top.filter(r => Number(r.final_v) > Number(r.final_l)).length;

        const resumenTexto = `Experiencia previa en ${n} partidos cerrados con guion similar: ` +
            `${conGolMas} tuvieron al menos un gol más (${ganoLoc} victorias locales, ${empato} empates, ${ganoVis} visitas).`;

        return {
            totalSimilares: n,
            conGolMas,
            ganoLocal: ganoLoc,
            empate: empato,
            ganoVisita: ganoVis,
            ejemplos: top.slice(0, 3),
            resumenTexto
        };
    } catch (e) {
        return { totalSimilares: 0, ejemplos: [], resumenTexto: null };
    }
}

function extraerVectorML(r) {
    const gL = Number(r.goles_l) || 0, gV = Number(r.goles_v) || 0;
    const minFrac = U.clamp((Number(r.minuto) || 0) / 90, 0, 1);
    const gDiff = U.clamp((gL - gV) / 3, -1, 1);
    const sotDiff = U.clamp(((Number(r.sot_l) || 0) - (Number(r.sot_v) || 0)) / 6, -1.5, 1.5);
    const sotSum = U.clamp(((Number(r.sot_l) || 0) + (Number(r.sot_v) || 0)) / 10, 0, 2);
    const corSum = U.clamp(((Number(r.cor_l) || 0) + (Number(r.cor_v) || 0)) / 12, 0, 2);
    const dSotSum = U.clamp(((Number(r.delta_sot_l) || 0) + (Number(r.delta_sot_v) || 0)) / 4, 0, 2);
    const rojasAbs = U.clamp((Number(r.rojas_l) || 0) + (Number(r.rojas_v) || 0), 0, 3) / 3;
    const lamL = Number(r.lambda_vivo_l) || 1.2, lamV = Number(r.lambda_vivo_v) || 1.1;
    const lamSum = U.clamp((lamL + lamV) / 3, 0.2, 2);
    const shotsSum = U.clamp(((Number(r.shots_l) || 0) + (Number(r.shots_v) || 0)) / 25, 0, 2);
    const posDiff = U.clamp(((Number(r.pos_l) ?? 50) - (Number(r.pos_v) ?? 50)) / 50, -1, 1);
    const clrSum = U.clamp(((Number(r.clr_l) || 0) + (Number(r.clr_v) || 0)) / 35, 0, 1.5);
    const blkSum = U.clamp(((Number(r.blk_l) || 0) + (Number(r.blk_v) || 0)) / 10, 0, 1.5);
    const lamDiff = U.clamp((lamL - lamV) / 2, -1.5, 1.5);
    const absGDiff = U.clamp(Math.abs(gL - gV) / 3, 0, 1);

    // Contexto pre-partido (cuota inicial 1X2, diferencia en tabla y racha reciente de goles)
    const ph = Number(r.pre_h), pd = Number(r.pre_d), pa = Number(r.pre_a);
    let preDiff = 0;
    if (ph > 1.01 && pa > 1.01) {
        const invH = 1 / ph, invD = pd > 1.01 ? 1 / pd : 0.28, invA = 1 / pa;
        const tot = invH + invD + invA;
        if (tot > 0) preDiff = U.clamp((invH - invA) / tot, -0.8, 0.8);
    }
    const rankDiffNorm = U.clamp((Number(r.rank_diff) || 0) / 15, -1, 1);
    const formGfDiffNorm = U.clamp((Number(r.form_gf_diff) || 0) / 2, -1, 1);

    return [1, minFrac, gDiff, sotDiff, sotSum, corSum, dSotSum, rojasAbs, lamSum, shotsSum, posDiff, clrSum, blkSum, lamDiff, absGDiff, preDiff, rankDiffNorm, formGfDiffNorm];
}

function backfillPreCuotasDesdePredicciones(db) {
    try {
        const faltantes = db.prepare(`SELECT DISTINCT partido_id FROM observaciones_vivo WHERE pre_h IS NULL`).all();
        if (!faltantes.length) return 0;
        const qPred = db.prepare(`
            SELECT cuotas_json FROM predicciones_ia
            WHERE partido_id = ? AND cuotas_json IS NOT NULL
            ORDER BY COALESCE(minuto, 0) ASC LIMIT 1
        `);
        const upd = db.prepare(`UPDATE observaciones_vivo SET pre_h = ?, pre_d = ?, pre_a = ? WHERE partido_id = ? AND pre_h IS NULL`);
        let n = 0;
        for (const f of faltantes) {
            const p = qPred.get(f.partido_id);
            if (!p?.cuotas_json) continue;
            try {
                const c = JSON.parse(p.cuotas_json);
                if (c && c.H > 1.01 && c.A > 1.01) {
                    const info = upd.run(U.num(c.H), U.num(c.D), U.num(c.A), f.partido_id);
                    n += info?.changes || 0;
                }
            } catch (e) {}
        }
        return n;
    } catch (e) {
        return 0;
    }
}

const sigmoid = z => 1 / (1 + Math.exp(-U.clamp(z, -20, 20)));
const dot = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);

/**
 * Entrenamiento real walk-forward sobre `observaciones_vivo`:
 * Entrena Regresión Logística L2 Y Gradient Boosted Decision Trees (GBDT)
 * sobre el 70% más antiguo de partidos y compite fuera de muestra sobre el
 * 30% más reciente (split estricto por partido, cero fuga de datos).
 * Solo promueve el ganador si supera al promedio base en log-loss.
 */
function entrenarWalkForward(dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        backfillPreCuotasDesdePredicciones(db);
        const filas = db.prepare(`
            SELECT * FROM observaciones_vivo
            WHERE cerrado = 1 AND minuto BETWEEN 10 AND 83
            ORDER BY fecha ASC, minuto ASC
        `).all();

        const partidosUnicos = new Set(filas.map(f => f.partido_id));
        if (filas.length < 60 || partidosUnicos.size < 25) {
            return {
                entrenado: false,
                validadoWalkForward: false,
                motivo: `Muestra insuficiente (${filas.length} obs / ${partidosUnicos.size} partidos; mínimo 60 obs y 25 partidos)`
            };
        }

        const ordenPartidos = Array.from(partidosUnicos);
        const corte = Math.floor(ordenPartidos.length * 0.70);
        const setTrain = new Set(ordenPartidos.slice(0, corte));
        const train = filas.filter(f => setTrain.has(f.partido_id));
        const test = filas.filter(f => !setTrain.has(f.partido_id));
        if (train.length < 40 || test.length < 15) {
            return { entrenado: false, validadoWalkForward: false, motivo: 'Split train/test insuficiente' };
        }

        const yBin = r => ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0;
        const xTrainFull = train.map(extraerVectorML);
        const xTestFull = test.map(extraerVectorML);
        const xTrainTree = xTrainFull.map(x => x.slice(1));
        const xTestTree = xTestFull.map(x => x.slice(1));
        const yTrain = train.map(yBin);
        const yTest = test.map(yBin);

        // 1) Regresión Logística L2 (baseline lineal)
        const w = new Array(xTrainFull[0].length).fill(0);
        const lr = 0.08, l2 = 0.02;
        for (let ep = 0; ep < 180; ep++) {
            const grad = new Array(w.length).fill(0);
            for (let i = 0; i < train.length; i++) {
                const p = sigmoid(dot(w, xTrainFull[i]));
                const err = p - yTrain[i];
                for (let j = 0; j < w.length; j++) grad[j] += err * xTrainFull[i][j];
            }
            for (let j = 0; j < w.length; j++) {
                w[j] -= lr * (grad[j] / train.length + (j === 0 ? 0 : l2 * w[j]));
            }
        }

        // 2) Gradient Boosted Decision Trees (no lineal, interacciones de cancha)
        const gbmGol = GBM.entrenarBinario({
            X: xTrainTree, y: yTrain,
            nArboles: 24, maxDepth: 3, lr: 0.08, minHojas: 8, l2: 2.5
        });

        const yBase = U.clamp(yTrain.reduce((s, v) => s + v, 0) / train.length, 0.05, 0.95);
        const llDe = preds => +(preds.reduce((s, p, i) => {
            const pm = U.clamp(p, 1e-6, 1 - 1e-6);
            return s - (yTest[i] * Math.log(pm) + (1 - yTest[i]) * Math.log(1 - pm));
        }, 0) / test.length).toFixed(5);

        const predsLR = xTestFull.map(x => sigmoid(dot(w, x)));
        const predsGBDT = gbmGol ? xTestTree.map(x => GBM.predecirBinario(gbmGol, x)) : predsLR;
        const predsEns = predsLR.map((p, i) => 0.4 * p + 0.6 * predsGBDT[i]);

        // Calibración Platt Out-of-Fold (3-fold por partido dentro de TRAIN, cero fuga de test)
        let plattGol = null;
        if (gbmGol && train.length >= 60) {
            const trainPartidos = Array.from(new Set(train.map(r => r.partido_id)));
            if (trainPartidos.length >= 9) {
                const foldDe = new Map();
                trainPartidos.forEach((pid, idx) => foldDe.set(pid, idx % 3));
                const oofProbs = [], oofY = [];
                for (let f = 0; f < 3; f++) {
                    const subX = [], subY = [], valX = [], valY = [];
                    for (let i = 0; i < train.length; i++) {
                        if (foldDe.get(train[i].partido_id) === f) {
                            valX.push(xTrainTree[i]);
                            valY.push(yTrain[i]);
                        } else {
                            subX.push(xTrainTree[i]);
                            subY.push(yTrain[i]);
                        }
                    }
                    if (subX.length >= 30 && valX.length >= 10) {
                        const modFold = GBM.entrenarBinario({ X: subX, y: subY, nArboles: 24, maxDepth: 3, lr: 0.08, minHojas: 8, l2: 2.5 });
                        if (modFold) {
                            for (let k = 0; k < valX.length; k++) {
                                oofProbs.push(GBM.predecirBinario(modFold, valX[k]));
                                oofY.push(valY[k]);
                            }
                        }
                    }
                }
                const candPlatt = GBM.ajustarPlatt(oofProbs, oofY);
                if (candPlatt) {
                    const predsCal = predsGBDT.map(p => GBM.aplicarPlatt(p, candPlatt));
                    if (llDe(predsCal) < llDe(predsGBDT) - 0.001) {
                        plattGol = candPlatt;
                    }
                }
            }
        }

        const predsGBDTFinal = plattGol ? predsGBDT.map(p => GBM.aplicarPlatt(p, plattGol)) : predsGBDT;
        const predsEnsFinal = predsLR.map((p, i) => 0.4 * p + 0.6 * predsGBDTFinal[i]);

        const llBase = llDe(yTest.map(() => yBase));
        const llLR = llDe(predsLR);
        const llGBDT = llDe(predsGBDTFinal);
        const llEns = llDe(predsEnsFinal);

        const opciones = [
            { tipo: 'GBDT', ll: llGBDT },
            { tipo: 'ENSEMBLE', ll: llEns },
            { tipo: 'LOGREG', ll: llLR }
        ].sort((a, b) => a.ll - b.ll);
        const mejor = opciones[0];
        const validado = mejor.ll < (llBase - 0.003);

        // 3) Modelo multiclase 1X2 (L / E / V en vivo) con GBDT
        const yRes = r => Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
        const yTrain3 = train.map(yRes);
        const yTest3 = test.map(yRes);
        const gbm1X2 = GBM.entrenarMulticlase({
            X: xTrainTree, y: yTrain3,
            nArboles: 18, maxDepth: 2, lr: 0.08, minHojas: 10, l2: 3.5
        });
        const cnt3 = [1, 1, 1];
        for (const k of yTrain3) cnt3[k]++;
        const tot3 = cnt3[0] + cnt3[1] + cnt3[2];
        const pBase3 = cnt3.map(c => c / tot3);

        let ll1X2 = Infinity, ll1X2Base = Infinity;
        if (gbm1X2) {
            let sG = 0, sB = 0;
            for (let i = 0; i < test.length; i++) {
                const p3 = GBM.predecirMulticlase(gbm1X2, xTestTree[i]) || pBase3;
                const y = yTest3[i];
                sG += -Math.log(Math.max(p3[y], 1e-6));
                sB += -Math.log(Math.max(pBase3[y], 1e-6));
            }
            ll1X2 = +(sG / test.length).toFixed(5);
            ll1X2Base = +(sB / test.length).toFixed(5);
        }
        const validado1X2 = Number.isFinite(ll1X2) && ll1X2 < (ll1X2Base - 0.01);

        const payload = {
            actualizadoEn: new Date().toISOString(),
            tipoGolGanador: validado ? mejor.tipo : null,
            observacionesTrain: train.length,
            observacionesTest: test.length,
            partidosDistintos: ordenPartidos.length,
            numFeatures: xTrainFull[0].length,
            logLossOutOfSample: mejor.ll,
            logLossBaseline: llBase,
            logLossLogReg: llLR,
            logLossGBDT: llGBDT,
            logLossEnsemble: llEns,
            validadoWalkForward: validado,
            pesosGolAdicional: validado ? w.map(v => +v.toFixed(6)) : null,
            gbmGol: (validado && (mejor.tipo === 'GBDT' || mejor.tipo === 'ENSEMBLE')) ? gbmGol : null,
            plattGol: (validado && (mejor.tipo === 'GBDT' || mejor.tipo === 'ENSEMBLE')) ? plattGol : null,
            validado1X2,
            logLoss1X2OutOfSample: ll1X2,
            logLoss1X2Baseline: ll1X2Base,
            gbm1X2: validado1X2 ? gbm1X2 : null
        };
        if (validado) {
            fs.writeFileSync(RUTA_MODELO_VIVO, JSON.stringify(payload, null, 2), 'utf8');
            if (!dbOverride) fbSync()?.syncSistema('modelo_vivo_aprendido', payload);
        }
        return { entrenado: true, ...payload };
    } catch (e) {
        return { entrenado: false, validadoWalkForward: false, motivo: e.message };
    }
}

function leerModeloAprendido() {
    try {
        if (!fs.existsSync(RUTA_MODELO_VIVO)) return null;
        const m = JSON.parse(fs.readFileSync(RUTA_MODELO_VIVO, 'utf8').replace(/^\uFEFF/, ''));
        return m && m.validadoWalkForward ? m : null;
    } catch (e) {
        return null;
    }
}

function predecirProbGolAdicionalML(obs) {
    const m = leerModeloAprendido();
    if (!m) return null;
    const xFull = extraerVectorML(obs);
    const xTree = xFull.slice(1);
    const pLR = (Array.isArray(m.pesosGolAdicional) && xFull.length === m.pesosGolAdicional.length)
        ? sigmoid(dot(m.pesosGolAdicional, xFull))
        : null;
    const pGBRaw = m.gbmGol ? GBM.predecirBinario(m.gbmGol, xTree) : null;
    const pGB = (Number.isFinite(pGBRaw) && m.plattGol) ? GBM.aplicarPlatt(pGBRaw, m.plattGol) : pGBRaw;

    let p = null;
    if (m.tipoGolGanador === 'GBDT' && Number.isFinite(pGB)) p = pGB;
    else if (m.tipoGolGanador === 'ENSEMBLE' && Number.isFinite(pGB) && Number.isFinite(pLR)) p = 0.4 * pLR + 0.6 * pGB;
    else if (Number.isFinite(pGB)) p = pGB;
    else if (Number.isFinite(pLR)) p = pLR;

    return Number.isFinite(p) ? +U.clamp(p, 0.05, 0.95).toFixed(4) : null;
}

function predecir1X2ML(obs) {
    const m = leerModeloAprendido();
    if (!m || !m.validado1X2 || !m.gbm1X2) return null;
    const xTree = extraerVectorML(obs).slice(1);
    return GBM.predecirMulticlase(m.gbm1X2, xTree);
}

function resumenObservaciones(dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        const s = db.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN cerrado = 1 THEN 1 ELSE 0 END) AS cerradas,
                   COUNT(DISTINCT partido_id) AS partidosUnicos,
                   COUNT(DISTINCT CASE WHEN cerrado = 1 THEN partido_id END) AS partidosCerrados
            FROM observaciones_vivo
        `).get();
        return {
            totalObservaciones: s?.total || 0,
            cerradas: s?.cerradas || 0,
            partidosUnicos: s?.partidosUnicos || 0,
            partidosCerrados: s?.partidosCerrados || 0,
            modeloWalkForward: leerModeloAprendido()
        };
    } catch (e) {
        return { totalObservaciones: 0, cerradas: 0, partidosUnicos: 0, partidosCerrados: 0, modeloWalkForward: null };
    }
}

module.exports = {
    RUTA_MODELO_VIVO,
    asegurarTablaObservaciones,
    extraerVectorML,
    backfillPreCuotasDesdePredicciones,
    necesitaCaptura,
    calcularDeltaReciente,
    guardarObservacionVivo,
    cerrarObservacionesPartido,
    buscarCasosSimilares,
    entrenarWalkForward,
    leerModeloAprendido,
    predecirProbGolAdicionalML,
    predecir1X2ML,
    resumenObservaciones
};
