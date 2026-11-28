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
        'form_gf_diff REAL DEFAULT 0',
        'cambios_of_l INTEGER DEFAULT 0',
        'cambios_of_v INTEGER DEFAULT 0',
        'presion_rec10_l REAL DEFAULT 0',
        'presion_rec10_v REAL DEFAULT 0',
        'xg_l REAL',
        'xg_v REAL',
        'inside_box_l INTEGER DEFAULT 0',
        'inside_box_v INTEGER DEFAULT 0',
        'es_xg_real INTEGER DEFAULT 0',
        'xgot_l REAL',
        'xgot_v REAL',
        'shots_in_box_l INTEGER',
        'shots_in_box_v INTEGER',
        'big_chances_l INTEGER',
        'big_chances_v INTEGER',
        'big_chances_missed_l INTEGER',
        'big_chances_missed_v INTEGER',
        'opp_half_passes_l INTEGER',
        'opp_half_passes_v INTEGER',
        'fuente_cuota_live TEXT',
        'touches_box_l INTEGER',
        'touches_box_v INTEGER',
        'ml_p_l REAL',
        'ml_p_d REAL',
        'ml_p_v REAL',
        'ml_ev_max REAL',
        'ml_mercado_top TEXT'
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
            SELECT minuto, sot_l, sot_v, shots_l, shots_v, cor_l, cor_v, clr_l, clr_v
            FROM observaciones_vivo
            WHERE partido_id = ? AND minuto < ?
            ORDER BY minuto DESC
            LIMIT 6
        `).all(String(partidoId || ''), minNow);

        if (!filas.length) return { disponible: false, deltaMin: 0, deltaSotL: 0, deltaSotV: 0, deltaShotsL: 0, deltaShotsV: 0, deltaCorL: 0, deltaCorV: 0, deltaClrL: 0, deltaClrV: 0 };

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
            deltaCorV: Math.max((Number(sV.wonCorners ?? sV.corners) || 0) - (Number(elegido.cor_v) || 0), 0),
            deltaClrL: Math.max((Number(sL.effectiveClearance) || 0) - (Number(elegido.clr_l) || 0), 0),
            deltaClrV: Math.max((Number(sV.effectiveClearance) || 0) - (Number(elegido.clr_v) || 0), 0)
        };
    } catch (e) {
        return { disponible: false, deltaMin: 0, deltaSotL: 0, deltaSotV: 0, deltaShotsL: 0, deltaShotsV: 0, deltaCorL: 0, deltaCorV: 0, deltaClrL: 0, deltaClrV: 0 };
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

        const numReal = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
        const xgRealLNum = numReal(obs.xgRealL);
        const xgRealVNum = numReal(obs.xgRealV);
        const sExpL = numReal(sL.expectedGoals);
        const sExpV = numReal(sV.expectedGoals);
        const xgLVal = xgRealLNum ?? numReal(obs.xgL) ?? sExpL;
        const xgVVal = xgRealVNum ?? numReal(obs.xgV) ?? sExpV;
        const esXgReal = ((xgRealLNum !== null && xgRealVNum !== null) ||
            (sExpL !== null && sExpV !== null) ||
            obs.esXgReal === true) ? 1 : 0;
        const inBoxL = numReal(obs.insideBoxL) ?? numReal(sL.shotsInsideBox) ?? 0;
        const inBoxV = numReal(obs.insideBoxV) ?? numReal(sV.shotsInsideBox) ?? 0;
        const xgotL = numReal(obs.xgotL), xgotV = numReal(obs.xgotV);
        const shotsInBoxL = numReal(obs.shotsInBoxL), shotsInBoxV = numReal(obs.shotsInBoxV);
        const bigChL = numReal(obs.bigChancesL), bigChV = numReal(obs.bigChancesV);
        const bigMissedL = numReal(obs.bigChancesMissedL), bigMissedV = numReal(obs.bigChancesMissedV);
        const oppHalfL = numReal(obs.oppHalfPassesL), oppHalfV = numReal(obs.oppHalfPassesV);
        const touchBoxL = numReal(obs.touchesBoxL), touchBoxV = numReal(obs.touchesBoxV);
        const fuenteLive = (typeof obs.fuenteCuotaLive === 'string' && obs.fuenteCuotaLive) ? String(obs.fuenteCuotaLive) : ((obs.cuotas && obs.cuotas.fuenteLive) ? String(obs.cuotas.fuenteLive) : null);
        const toIntOrNull = v => (v === null || v === undefined) ? null : Math.max(0, Math.round(v));

        db.prepare(`
            INSERT INTO observaciones_vivo (
                id, partido_id, liga_id, liga_nombre, local, visita, fecha,
                minuto, goles_l, goles_v,
                sot_l, sot_v, shots_l, shots_v, cor_l, cor_v, pos_l, pos_v, saves_l, saves_v, rojas_l, rojas_v,
                clr_l, clr_v, blk_l, blk_v,
                live_h, live_d, live_a, live_linea, live_over, live_under,
                pre_h, pre_d, pre_a, rank_diff, pts_diff, form_gf_diff,
                delta_min, delta_sot_l, delta_sot_v, delta_shots_l, delta_shots_v, delta_cor_l, delta_cor_v,
                cambios_of_l, cambios_of_v, presion_rec10_l, presion_rec10_v,
                xg_l, xg_v, inside_box_l, inside_box_v, es_xg_real,
                xgot_l, xgot_v, shots_in_box_l, shots_in_box_v, big_chances_l, big_chances_v, big_chances_missed_l, big_chances_missed_v, opp_half_passes_l, opp_half_passes_v, fuente_cuota_live, touches_box_l, touches_box_v, ml_p_l, ml_p_d, ml_p_v, ml_ev_max, ml_mercado_top,
                lambda_base_l, lambda_base_v, lambda_vivo_l, lambda_vivo_v,
                jugada_clave, jugada_mercado
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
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
                cambios_of_l=excluded.cambios_of_l, cambios_of_v=excluded.cambios_of_v,
                presion_rec10_l=excluded.presion_rec10_l, presion_rec10_v=excluded.presion_rec10_v,
                xg_l=CASE WHEN excluded.es_xg_real = 1 OR observaciones_vivo.es_xg_real = 0 THEN COALESCE(excluded.xg_l, observaciones_vivo.xg_l) ELSE observaciones_vivo.xg_l END,
                xg_v=CASE WHEN excluded.es_xg_real = 1 OR observaciones_vivo.es_xg_real = 0 THEN COALESCE(excluded.xg_v, observaciones_vivo.xg_v) ELSE observaciones_vivo.xg_v END,
                inside_box_l=CASE WHEN excluded.inside_box_l > 0 THEN excluded.inside_box_l ELSE observaciones_vivo.inside_box_l END,
                inside_box_v=CASE WHEN excluded.inside_box_v > 0 THEN excluded.inside_box_v ELSE observaciones_vivo.inside_box_v END,
                es_xg_real=MAX(excluded.es_xg_real, COALESCE(observaciones_vivo.es_xg_real, 0)),
                xgot_l=COALESCE(excluded.xgot_l, observaciones_vivo.xgot_l),
                xgot_v=COALESCE(excluded.xgot_v, observaciones_vivo.xgot_v),
                shots_in_box_l=COALESCE(excluded.shots_in_box_l, observaciones_vivo.shots_in_box_l),
                shots_in_box_v=COALESCE(excluded.shots_in_box_v, observaciones_vivo.shots_in_box_v),
                big_chances_l=COALESCE(excluded.big_chances_l, observaciones_vivo.big_chances_l),
                big_chances_v=COALESCE(excluded.big_chances_v, observaciones_vivo.big_chances_v),
                big_chances_missed_l=COALESCE(excluded.big_chances_missed_l, observaciones_vivo.big_chances_missed_l),
                big_chances_missed_v=COALESCE(excluded.big_chances_missed_v, observaciones_vivo.big_chances_missed_v),
                opp_half_passes_l=COALESCE(excluded.opp_half_passes_l, observaciones_vivo.opp_half_passes_l),
                opp_half_passes_v=COALESCE(excluded.opp_half_passes_v, observaciones_vivo.opp_half_passes_v),
                fuente_cuota_live=COALESCE(excluded.fuente_cuota_live, observaciones_vivo.fuente_cuota_live),
                touches_box_l=COALESCE(excluded.touches_box_l, observaciones_vivo.touches_box_l),
                touches_box_v=COALESCE(excluded.touches_box_v, observaciones_vivo.touches_box_v),
                ml_p_l=COALESCE(excluded.ml_p_l, observaciones_vivo.ml_p_l),
                ml_p_d=COALESCE(excluded.ml_p_d, observaciones_vivo.ml_p_d),
                ml_p_v=COALESCE(excluded.ml_p_v, observaciones_vivo.ml_p_v),
                ml_ev_max=COALESCE(excluded.ml_ev_max, observaciones_vivo.ml_ev_max),
                ml_mercado_top=COALESCE(excluded.ml_mercado_top, observaciones_vivo.ml_mercado_top),
                lambda_vivo_l=excluded.lambda_vivo_l, lambda_vivo_v=excluded.lambda_vivo_v,
                jugada_clave=COALESCE(excluded.jugada_clave, observaciones_vivo.jugada_clave),
                jugada_mercado=COALESCE(excluded.jugada_mercado, observaciones_vivo.jugada_mercado)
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
            Number(obs.cambiosOfL) || 0, Number(obs.cambiosOfV) || 0,
            Number(obs.presionRec10L) || 0, Number(obs.presionRec10V) || 0,
            U.num(xgLVal), U.num(xgVVal),
            Math.max(0, Math.round(inBoxL)), Math.max(0, Math.round(inBoxV)),
            esXgReal,
            U.num(xgotL), U.num(xgotV),
            toIntOrNull(shotsInBoxL), toIntOrNull(shotsInBoxV),
            toIntOrNull(bigChL), toIntOrNull(bigChV),
            toIntOrNull(bigMissedL), toIntOrNull(bigMissedV),
            toIntOrNull(oppHalfL), toIntOrNull(oppHalfV),
            fuenteLive, toIntOrNull(touchBoxL), toIntOrNull(touchBoxV),
            U.num(obs.mlPL), U.num(obs.mlPD), U.num(obs.mlPV), U.num(obs.mlEvMax), (obs.mlMercadoTop ? String(obs.mlMercadoTop) : null),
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

function cerrarObservacionesPartido({ partidoId, local, visita, gL, gV, gL_HT = null, gV_HT = null, proximoGolScorer = null, dbOverride = null }) {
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

        let htL = U.num(gL_HT), htV = U.num(gV_HT);
        if ((htL === null || htV === null) && CON?.inferirMarcadorHTDeSnapshots) {
            const htInf = CON.inferirMarcadorHTDeSnapshots(db, pid, finalL, finalV);
            if (htInf) { htL = htInf.gL_HT; htV = htInf.gV_HT; }
        }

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
            const golesMom = { local: r.goles_l, visita: r.goles_v };
            let primer = 'ninguno';
            if (remL > 0 && remV === 0) primer = 'local';
            else if (remV > 0 && remL === 0) primer = 'visitante';
            else if (remL > 0 && remV > 0) {
                const infScorer = proximoGolScorer || (CON?.inferirProximoGolDeSnapshots ? CON.inferirProximoGolDeSnapshots(db, pid, golesMom) : null);
                if (infScorer === 'local' || infScorer === 'visitante') primer = infScorer;
            }

            let acierto = null;
            if (CON && r.jugada_mercado) {
                const ev = CON.evaluarJugadaReal({
                    clave: r.jugada_clave,
                    mercado: r.jugada_mercado,
                    local,
                    visita,
                    gL: finalL,
                    gV: finalV,
                    gL_HT: htL,
                    gV_HT: htV,
                    golesAlMomento: golesMom,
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

    // Señales tácticas en vivo: dirección de cambios (ofensivos vs defensivos) y presión de los últimos 10 min
    const cOfL = Number(r.cambios_of_l) || 0;
    const cOfV = Number(r.cambios_of_v) || 0;
    const cambiosOfDiff = U.clamp((cOfL - cOfV) / 3, -1, 1);
    const cambiosOfSum = U.clamp((cOfL + cOfV) / 4, -1, 1);
    const pRecL = Number(r.presion_rec10_l) || 0;
    const pRecV = Number(r.presion_rec10_v) || 0;
    const presionRec10Diff = U.clamp((pRecL - pRecV) / 8, -1.5, 1.5);
    const presionRec10Sum = U.clamp((pRecL + pRecV) / 10, 0, 2);

    // Calidad real de peligro: xG (explícito o ESPN por zona de tiro, con proxy continuo en filas viejas) + tiros dentro del área
    const sotLNum = Number(r.sot_l) || 0, sotVNum = Number(r.sot_v) || 0;
    const shLNum = Number(r.shots_l) || 0, shVNum = Number(r.shots_v) || 0;
    const corLNum = Number(r.cor_l) || 0, corVNum = Number(r.cor_v) || 0;
    const xgL = (r.xg_l !== null && r.xg_l !== undefined && Number.isFinite(Number(r.xg_l)))
        ? Number(r.xg_l)
        : (0.19 * sotLNum + 0.045 * Math.max(shLNum - sotLNum, 0) + 0.03 * corLNum);
    const xgV = (r.xg_v !== null && r.xg_v !== undefined && Number.isFinite(Number(r.xg_v)))
        ? Number(r.xg_v)
        : (0.19 * sotVNum + 0.045 * Math.max(shVNum - sotVNum, 0) + 0.03 * corVNum);
    const xgSum = U.clamp((xgL + xgV) / 3.5, 0, 2);
    const xgDiff = U.clamp((xgL - xgV) / 2.5, -1.5, 1.5);
    const inL = Number(r.inside_box_l) || 0;
    const inV = Number(r.inside_box_v) || 0;
    const insideBoxSum = U.clamp((inL + inV) / 14, 0, 2);
    const insideBoxDiff = U.clamp((inL - inV) / 10, -1.5, 1.5);

    return [
        1, minFrac, gDiff, sotDiff, sotSum, corSum, dSotSum, rojasAbs, lamSum,
        shotsSum, posDiff, clrSum, blkSum, lamDiff, absGDiff,
        preDiff, rankDiffNorm, formGfDiffNorm,
        cambiosOfDiff, cambiosOfSum, presionRec10Diff, presionRec10Sum,
        xgSum, xgDiff, insideBoxSum, insideBoxDiff
    ];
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
const fact = k => { let f = 1; for (let i = 2; i <= k; i++) f *= i; return f; };
const pois = (k, m) => Math.exp(-m) * (m ** k) / fact(k);
const fracRestante = r => Math.max(1, 95 - (Number(r.minuto) || 0)) / 90;

function ajustarLogRegL2(X, y, lr = 0.22, l2 = 0.015, epocas = 240) {
    const w = new Array(X[0].length).fill(0);
    const p0 = U.clamp(y.reduce((a, b) => a + b, 0) / Math.max(y.length, 1), 0.05, 0.95);
    w[0] = Math.log(p0 / (1 - p0));
    for (let ep = 0; ep < epocas; ep++) {
        const grad = new Array(w.length).fill(0);
        for (let i = 0; i < X.length; i++) {
            const p = sigmoid(dot(w, X[i]));
            const err = p - y[i];
            for (let j = 0; j < w.length; j++) grad[j] += err * X[i][j];
        }
        for (let j = 0; j < w.length; j++) {
            w[j] -= lr * (grad[j] / X.length + (j === 0 ? 0 : l2 * w[j]));
        }
    }
    return w;
}

/**
 * Construye los baselines justos de Poisson en vivo estimados únicamente sobre `train`:
 * - `pBaseGol(r)`: probabilidad de >=1 gol restante según minuto (Poisson temporal).
 * - `pBase1X2(r)`: distribución 1X2 según marcador actual, tiempo restante y cuota pre-partido (si existe).
 */
function calcularPrior1X2Offset(r, lamL90 = 1.45, lamV90 = 1.20, usarLiveOdds = true) {
    const left = fracRestante(r);
    let mL = lamL90 * left;
    let mV = lamV90 * left;
    const ph = Number(r.pre_h), pa = Number(r.pre_a);
    if (ph > 1.01 && pa > 1.01) {
        const iH = 1 / ph, iA = 1 / pa;
        const sh = iH / (iH + iA);
        const tot = (lamL90 + lamV90) * left;
        mL = tot * (0.25 + 0.50 * sh);
        mV = tot - mL;
    }
    const gl = Number(r.goles_l) || 0, gv = Number(r.goles_v) || 0;
    const pB = [0, 0, 0];
    for (let a = 0; a <= 8; a++) {
        const pa2 = pois(a, mL);
        for (let b = 0; b <= 8; b++) {
            const pr = pa2 * pois(b, mV);
            const fl = gl + a, fv = gv + b;
            pB[fl > fv ? 0 : (fl === fv ? 1 : 2)] += pr;
        }
    }
    const sb = pB[0] + pB[1] + pB[2] || 1;
    const base3 = [U.clamp(pB[0] / sb, 0.01, 0.98), U.clamp(pB[1] / sb, 0.01, 0.98), U.clamp(pB[2] / sb, 0.01, 0.98)];

    const lVivoL = Number(r.lambda_vivo_l);
    const lVivoV = Number(r.lambda_vivo_v);
    let pMix = base3;
    if (Number.isFinite(lVivoL) && Number.isFinite(lVivoV) && lVivoL > 0.05 && lVivoV > 0.05) {
        const vL = lVivoL * left, vV = lVivoV * left;
        const pV = [0, 0, 0];
        for (let a = 0; a <= 7; a++) {
            const pa2 = pois(a, vL);
            for (let b = 0; b <= 7; b++) {
                const pr = pa2 * pois(b, vV);
                const fl = gl + a, fv = gv + b;
                pV[fl > fv ? 0 : (fl === fv ? 1 : 2)] += pr;
            }
        }
        const sv = pV[0] + pV[1] + pV[2] || 1;
        const wBase = (ph > 1.01 && pa > 1.01) ? 0.40 : 0.12;
        pMix = [0, 1, 2].map(k => U.clamp(wBase * base3[k] + (1 - wBase) * (pV[k] / sv), 0.01, 0.98));
    }

    if (usarLiveOdds) {
        const lh = Number(r.live_h), ld = Number(r.live_d), la = Number(r.live_a);
        if (lh > 1.01 && ld > 1.01 && la > 1.01) {
            const inv = [1 / lh, 1 / ld, 1 / la];
            const tot = inv[0] + inv[1] + inv[2] || 1;
            pMix = [0, 1, 2].map(k => U.clamp(0.25 * pMix[k] + 0.75 * (inv[k] / tot), 0.01, 0.98));
        }
    }
    const sm = pMix[0] + pMix[1] + pMix[2] || 1;
    return pMix.map(v => U.clamp(v / sm, 0.01, 0.98));
}

function calcularPesosPorPartido(filas) {
    const conteo = new Map();
    for (const r of filas) {
        const pid = String(r.partido_id || '');
        conteo.set(pid, (conteo.get(pid) || 0) + 1);
    }
    const raw = filas.map(r => 1 / Math.max(conteo.get(String(r.partido_id || '')) || 1, 1));
    const media = raw.reduce((a, b) => a + b, 0) / Math.max(raw.length, 1);
    return raw.map(w => +(w / Math.max(media, 1e-6)).toFixed(4));
}

function calcularBaselinesJustos(train) {
    const sumLeft = train.reduce((s, r) => s + fracRestante(r), 0);
    const sumRemL = train.reduce((s, r) => s + (Number(r.goles_restantes_l) || 0), 0);
    const sumRemV = train.reduce((s, r) => s + (Number(r.goles_restantes_v) || 0), 0);
    const lamTot90 = U.clamp((sumRemL + sumRemV) / Math.max(sumLeft, 1e-6), 0.3, 6.0);
    const lamL90 = U.clamp(sumRemL / Math.max(sumLeft, 1e-6), 0.15, 3.5);
    const lamV90 = U.clamp(sumRemV / Math.max(sumLeft, 1e-6), 0.15, 3.5);

    const pBaseGol = r => U.clamp(1 - Math.exp(-lamTot90 * fracRestante(r)), 0.05, 0.95);
    const pBase1X2 = r => {
        const left = fracRestante(r);
        let mL = lamL90 * left;
        let mV = lamV90 * left;
        const ph = Number(r.pre_h), pa = Number(r.pre_a);
        if (ph > 1.01 && pa > 1.01) {
            const iH = 1 / ph, iA = 1 / pa;
            const sh = iH / (iH + iA);
            const tot = (lamL90 + lamV90) * left;
            mL = tot * (0.25 + 0.50 * sh);
            mV = tot - mL;
        }
        const gl = Number(r.goles_l) || 0, gv = Number(r.goles_v) || 0;
        const p = [0, 0, 0];
        for (let a = 0; a <= 8; a++) {
            const pa2 = pois(a, mL);
            for (let b = 0; b <= 8; b++) {
                const pr = pa2 * pois(b, mV);
                const fl = gl + a, fv = gv + b;
                p[fl > fv ? 0 : (fl === fv ? 1 : 2)] += pr;
            }
        }
        const s = p[0] + p[1] + p[2] || 1;
        return [U.clamp(p[0] / s, 0.01, 0.98), U.clamp(p[1] / s, 0.01, 0.98), U.clamp(p[2] / s, 0.01, 0.98)];
    };
    const setLiveHTrain = new Set(train.map(r => Number(r.live_h)).filter(v => Number.isFinite(v) && v > 1.01));
    const usarLiveOddsPrior = setLiveHTrain.size >= 5;
    const pPrior1X2 = r => calcularPrior1X2Offset(r, lamL90, lamV90, usarLiveOddsPrior);

    return { lamTot90, lamL90, lamV90, usarLiveOddsPrior, pBaseGol, pBase1X2, pPrior1X2 };
}

/**
 * Entrenamiento real walk-forward sobre `observaciones_vivo`:
 * - Selecciona arquitectura (GBDT vs ENSEMBLE vs LOGREG) y calibración Platt
 *   exclusivamente por validación Out-of-Fold (3-fold por partido) DENTRO de `train`
 *   (cero fuga del conjunto de prueba).
 * - Evalúa fuera de muestra sobre el 30% más reciente de partidos frente a
 *   baselines justos de Poisson (minuto + marcador actual) y frente a la
 *   probabilidad implícita de las cuotas en vivo cuando están disponibles.
 */
function entrenarWalkForward(dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
        backfillPreCuotasDesdePredicciones(db);
        const filasCrudas = db.prepare(`
            SELECT * FROM observaciones_vivo
            WHERE cerrado = 1 AND minuto BETWEEN 10 AND 83
            ORDER BY fecha ASC, minuto ASC
        `).all();

        let filas = filasCrudas;
        if (filasCrudas.length > 1400) {
            const porPid = new Map();
            for (const f of filasCrudas) {
                const pid = String(f.partido_id);
                if (!porPid.has(pid)) porPid.set(pid, []);
                porPid.get(pid).push(f);
            }
            filas = [];
            for (const arr of porPid.values()) {
                if (arr.length <= 3) filas.push(...arr);
                else filas.push(arr[0], arr[Math.floor(arr.length / 2)], arr[arr.length - 1]);
            }
        }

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

        const llArr = (preds, yArr) => +(preds.reduce((s, p, i) => {
            const pm = U.clamp(p, 1e-6, 1 - 1e-6);
            return s - (yArr[i] * Math.log(pm) + (1 - yArr[i]) * Math.log(1 - pm));
        }, 0) / yArr.length).toFixed(5);

        const bases = calcularBaselinesJustos(train);

        // 1) Regresión Logística L2 y 2) GBDT sobre train completo
        const w = ajustarLogRegL2(xTrainFull, yTrain);
        const gbmGol = GBM.entrenarBinario({
            X: xTrainTree, y: yTrain,
            nArboles: 24, maxDepth: 3, lr: 0.08, minHojas: 8, l2: 2.5
        });

        // Selección de modelo y calibración Platt por 3-fold OOF agrupado por partido DENTRO de train (cero fuga de test)
        let plattGol = null;
        let tipoElegido = 'LOGREG';
        const trainPartidos = Array.from(new Set(train.map(r => r.partido_id)));
        if (trainPartidos.length >= 9 && train.length >= 40) {
            const foldDe = new Map();
            trainPartidos.forEach((pid, idx) => foldDe.set(pid, idx % 3));
            const oofLR = [], oofGB = [], oofBase = [], oofY = [];
            for (let f = 0; f < 3; f++) {
                const subTrainRows = [], subXFull = [], subXTree = [], subY = [], valRows = [], valXFull = [], valXTree = [], valY = [];
                for (let i = 0; i < train.length; i++) {
                    if (foldDe.get(train[i].partido_id) === f) {
                        valRows.push(train[i]);
                        valXFull.push(xTrainFull[i]);
                        valXTree.push(xTrainTree[i]);
                        valY.push(yTrain[i]);
                    } else {
                        subTrainRows.push(train[i]);
                        subXFull.push(xTrainFull[i]);
                        subXTree.push(xTrainTree[i]);
                        subY.push(yTrain[i]);
                    }
                }
                if (subXFull.length >= 20 && valXFull.length >= 8) {
                    const basesFold = calcularBaselinesJustos(subTrainRows);
                    const wFold = ajustarLogRegL2(subXFull, subY);
                    const modFold = GBM.entrenarBinario({ X: subXTree, y: subY, nArboles: 24, maxDepth: 3, lr: 0.08, minHojas: 8, l2: 2.5 });
                    for (let k = 0; k < valXFull.length; k++) {
                        const pL = sigmoid(dot(wFold, valXFull[k]));
                        const pG = modFold ? GBM.predecirBinario(modFold, valXTree[k]) : pL;
                        oofLR.push(pL);
                        oofGB.push(pG);
                        oofBase.push(basesFold.pBaseGol(valRows[k]));
                        oofY.push(valY[k]);
                    }
                }
            }
            if (oofY.length >= 24) {
                const candPlatt = GBM.ajustarPlatt(oofGB, oofY);
                let oofGBFinal = oofGB;
                if (candPlatt) {
                    const oofCal = oofGB.map(p => GBM.aplicarPlatt(p, candPlatt));
                    if (llArr(oofCal, oofY) < llArr(oofGB, oofY) - 0.001) {
                        plattGol = candPlatt;
                        oofGBFinal = oofCal;
                    }
                }
                const oofEns = oofGBFinal.map((p, i) => 0.55 * p + 0.45 * oofBase[i]);
                const opcionesOOF = [
                    { tipo: 'GBDT', ll: llArr(oofGBFinal, oofY) },
                    { tipo: 'ENSEMBLE', ll: llArr(oofEns, oofY) },
                    { tipo: 'LOGREG', ll: llArr(oofLR, oofY) }
                ].sort((a, b) => a.ll - b.ll);
                tipoElegido = opcionesOOF[0].tipo;
            }
        }

        const pBaseTestArr = test.map(bases.pBaseGol);
        const predsLR = xTestFull.map(x => sigmoid(dot(w, x)));
        const predsGBDT = gbmGol ? xTestTree.map(x => GBM.predecirBinario(gbmGol, x)) : predsLR;
        const predsGBDTFinal = plattGol ? predsGBDT.map(p => GBM.aplicarPlatt(p, plattGol)) : predsGBDT;
        const predsEnsFinal = predsGBDTFinal.map((p, i) => 0.55 * p + 0.45 * pBaseTestArr[i]);

        const llBase = llArr(pBaseTestArr, yTest);
        const llLR = llArr(predsLR, yTest);
        const llGBDT = llArr(predsGBDTFinal, yTest);
        const llEns = llArr(predsEnsFinal, yTest);

        const mapaPreds = { GBDT: predsGBDTFinal, ENSEMBLE: predsEnsFinal, LOGREG: predsLR };
        const mapaLL = { GBDT: llGBDT, ENSEMBLE: llEns, LOGREG: llLR };
        const predsElegidas = mapaPreds[tipoElegido] || predsLR;
        const llOutOfSample = mapaLL[tipoElegido] ?? llLR;

        // Comparación contra cuota live Over/Under de la línea inmediata (goles_actuales + 0.5) cuando exista
        let sGolMkt = 0, sGolModMkt = 0, nGolMkt = 0;
        const setOverLive = new Set();
        for (let i = 0; i < test.length; i++) {
            const r = test[i];
            const lineaInm = (Number(r.goles_l) || 0) + (Number(r.goles_v) || 0) + 0.5;
            const lo = Number(r.live_over), lu = Number(r.live_under), ll = Number(r.live_linea);
            if (Number.isFinite(ll) && Math.abs(ll - lineaInm) < 0.05 && lo > 1.01 && lu > 1.01) {
                const pMkt = (1 / lo) / ((1 / lo) + (1 / lu));
                const pm = U.clamp(pMkt, 1e-6, 1 - 1e-6);
                const pMod = U.clamp(predsElegidas[i], 1e-6, 1 - 1e-6);
                const y = yTest[i];
                sGolMkt += -(y * Math.log(pm) + (1 - y) * Math.log(1 - pm));
                sGolModMkt += -(y * Math.log(pMod) + (1 - y) * Math.log(1 - pMod));
                setOverLive.add(lo);
                nGolMkt++;
            }
        }
        const llGolMercadoLive = nGolMkt ? +(sGolMkt / nGolMkt).toFixed(5) : null;
        const llGolModeloEnMuestraLive = nGolMkt ? +(sGolModMkt / nGolMkt).toFixed(5) : null;
        const superaMercadoGol = (nGolMkt >= 30 && setOverLive.size >= 5)
            ? (llGolModeloEnMuestraLive < llGolMercadoLive)
            : true;
        const validado = llOutOfSample < (llBase - 0.003) && superaMercadoGol;

        // 3) Modelo multiclase 1X2 (L / E / V en vivo) con Residual Offset Boosting desde Poisson/Dixon-Coles + Cluster Weighting por partido (1/N_p)
        const yRes = r => Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
        const yTrain3 = train.map(yRes);
        const yTest3 = test.map(yRes);
        const pesosTrain = calcularPesosPorPartido(train);
        const initLogitsTrain = train.map(r => bases.pPrior1X2(r).map(p => Math.log(Math.max(p, 0.01))));
        const gbm1X2 = GBM.entrenarMulticlase({
            X: xTrainTree,
            y: yTrain3,
            pesos: pesosTrain,
            initLogits: initLogitsTrain,
            nArboles: 12,
            maxDepth: 2,
            lr: 0.015,
            minHojas: 12,
            l2: 12.0
        });

        let ll1X2 = Infinity, ll1X2Base = Infinity, ll1X2Prior = Infinity;
        let s1X2Mkt = 0, s1X2ModMkt = 0, n1X2Mkt = 0;
        const setHLive = new Set();
        if (gbm1X2) {
            let sG = 0, sB = 0, sP = 0;
            for (let i = 0; i < test.length; i++) {
                const pBase3 = bases.pBase1X2(test[i]);
                const pPrior3 = bases.pPrior1X2(test[i]);
                const p3 = GBM.predecirMulticlase(gbm1X2, xTestTree[i], pPrior3) || pPrior3;
                const y = yTest3[i];
                sG += -Math.log(Math.max(p3[y], 1e-6));
                sB += -Math.log(Math.max(pBase3[y], 1e-6));
                sP += -Math.log(Math.max(pPrior3[y], 1e-6));

                const lh = Number(test[i].live_h), ld = Number(test[i].live_d), la = Number(test[i].live_a);
                if (lh > 1.01 && ld > 1.01 && la > 1.01) {
                    const inv = [1 / lh, 1 / ld, 1 / la];
                    const tot = inv[0] + inv[1] + inv[2];
                    const pM = inv.map(v => v / tot);
                    s1X2Mkt += -Math.log(Math.max(pM[y], 1e-6));
                    s1X2ModMkt += -Math.log(Math.max(p3[y], 1e-6));
                    setHLive.add(lh);
                    n1X2Mkt++;
                }
            }
            ll1X2 = +(sG / test.length).toFixed(5);
            ll1X2Base = +(sB / test.length).toFixed(5);
            ll1X2Prior = +(sP / test.length).toFixed(5);
        }
        const ll1X2MercadoLive = n1X2Mkt ? +(s1X2Mkt / n1X2Mkt).toFixed(5) : null;
        const ll1X2ModeloEnMuestraLive = n1X2Mkt ? +(s1X2ModMkt / n1X2Mkt).toFixed(5) : null;
        const superaMercado1X2 = (n1X2Mkt >= 30 && setHLive.size >= 5)
            ? (ll1X2ModeloEnMuestraLive < ll1X2MercadoLive)
            : true;
        const validado1X2 = Number.isFinite(ll1X2) &&
            ll1X2 < (ll1X2Base - 0.01) &&
            ll1X2 < (ll1X2Prior - 0.002) &&
            superaMercado1X2;

        const payload = {
            actualizadoEn: new Date().toISOString(),
            tipoGolGanador: validado ? tipoElegido : null,
            tipoGolCandidatoOOF: tipoElegido,
            observacionesTrain: train.length,
            observacionesTest: test.length,
            partidosDistintos: ordenPartidos.length,
            numFeatures: xTrainFull[0].length,
            logLossOutOfSample: llOutOfSample,
            logLossBaseline: llBase,
            logLossLogReg: llLR,
            logLossGBDT: llGBDT,
            logLossEnsemble: llEns,
            muestraLiveGolTest: nGolMkt,
            logLossGolMercadoLive: llGolMercadoLive,
            logLossGolModeloEnMuestraLive: llGolModeloEnMuestraLive,
            validadoWalkForward: validado,
            lamTot90: +bases.lamTot90.toFixed(4),
            lamL90: +bases.lamL90.toFixed(4),
            lamV90: +bases.lamV90.toFixed(4),
            pesosGolAdicional: validado ? w.map(v => +v.toFixed(6)) : null,
            gbmGol: (validado && (tipoElegido === 'GBDT' || tipoElegido === 'ENSEMBLE')) ? gbmGol : null,
            plattGol: (validado && (tipoElegido === 'GBDT' || tipoElegido === 'ENSEMBLE')) ? plattGol : null,
            validado1X2,
            logLoss1X2OutOfSample: ll1X2,
            logLoss1X2Baseline: ll1X2Base,
            logLoss1X2Prior: ll1X2Prior,
            muestraLive1X2Test: n1X2Mkt,
            logLoss1X2MercadoLive: ll1X2MercadoLive,
            logLoss1X2ModeloEnMuestraLive: ll1X2ModeloEnMuestraLive,
            gbm1X2: validado1X2 ? gbm1X2 : null
        };
        const modeloPrevio = leerModeloAprendido();
        const debeGuardar = validado || (!dbOverride && (!modeloPrevio || modeloPrevio.numFeatures !== xTrainFull[0].length));
        if (debeGuardar) {
            fs.writeFileSync(RUTA_MODELO_VIVO, JSON.stringify(payload, null, 2), 'utf8');
            if (!dbOverride) fbSync()?.syncSistema('modelo_vivo_aprendido', payload);
        }
        return { entrenado: true, ...payload };
    } catch (e) {
        return { entrenado: false, validadoWalkForward: false, motivo: e.message };
    }
}

function leerReporteWalkForward() {
    try {
        if (!fs.existsSync(RUTA_MODELO_VIVO)) return null;
        return JSON.parse(fs.readFileSync(RUTA_MODELO_VIVO, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
        return null;
    }
}

function leerModeloAprendido() {
    const m = leerReporteWalkForward();
    return m && m.validadoWalkForward ? m : null;
}

function predecirProbGolAdicionalML(obs) {
    const m = leerModeloAprendido();
    if (!m) return null;
    const xFull = extraerVectorML(obs);
    if (m.numFeatures && m.numFeatures !== xFull.length) return null;
    const xTree = xFull.slice(1);
    const pLR = (Array.isArray(m.pesosGolAdicional) && xFull.length === m.pesosGolAdicional.length)
        ? sigmoid(dot(m.pesosGolAdicional, xFull))
        : null;
    const pGBRaw = m.gbmGol ? GBM.predecirBinario(m.gbmGol, xTree) : null;
    const pGB = (Number.isFinite(pGBRaw) && m.plattGol) ? GBM.aplicarPlatt(pGBRaw, m.plattGol) : pGBRaw;
    const lam90 = Number(m.lamTot90) > 0.3 ? Number(m.lamTot90) : 2.85;
    const pBase = U.clamp(1 - Math.exp(-lam90 * fracRestante(obs)), 0.05, 0.95);

    let p = null;
    if (m.tipoGolGanador === 'GBDT' && Number.isFinite(pGB)) p = pGB;
    else if (m.tipoGolGanador === 'ENSEMBLE' && Number.isFinite(pGB)) p = 0.55 * pGB + 0.45 * pBase;
    else if (m.tipoGolGanador === 'ENSEMBLE' && Number.isFinite(pLR)) p = 0.4 * pLR + 0.6 * pBase;
    else if (Number.isFinite(pGB)) p = pGB;
    else if (Number.isFinite(pLR)) p = pLR;

    return Number.isFinite(p) ? +U.clamp(p, 0.05, 0.95).toFixed(4) : null;
}

function predecir1X2ML(obs) {
    const m = leerModeloAprendido();
    if (!m || !m.validado1X2 || !m.gbm1X2) return null;
    const xFull = extraerVectorML(obs);
    if (m.numFeatures && m.numFeatures !== xFull.length) return null;
    const xTree = xFull.slice(1);
    const prior3 = m.gbm1X2.usaOffset
        ? calcularPrior1X2Offset(obs, Number(m.lamL90) || 1.45, Number(m.lamV90) || 1.20)
        : null;
    return GBM.predecirMulticlase(m.gbm1X2, xTree, prior3);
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
            modeloWalkForward: leerModeloAprendido(),
            reporteWalkForward: leerReporteWalkForward()
        };
    } catch (e) {
        return { totalObservaciones: 0, cerradas: 0, partidosUnicos: 0, partidosCerrados: 0, modeloWalkForward: null, reporteWalkForward: null };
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
    calcularBaselinesJustos,
    entrenarWalkForward,
    leerReporteWalkForward,
    leerModeloAprendido,
    predecirProbGolAdicionalML,
    predecir1X2ML,
    resumenObservaciones
};
