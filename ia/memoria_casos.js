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
        'blk_v INTEGER DEFAULT 0'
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

        db.prepare(`
            INSERT INTO observaciones_vivo (
                id, partido_id, liga_id, liga_nombre, local, visita, fecha,
                minuto, goles_l, goles_v,
                sot_l, sot_v, shots_l, shots_v, cor_l, cor_v, pos_l, pos_v, saves_l, saves_v, rojas_l, rojas_v,
                clr_l, clr_v, blk_l, blk_v,
                delta_min, delta_sot_l, delta_sot_v, delta_shots_l, delta_shots_v, delta_cor_l, delta_cor_v,
                lambda_base_l, lambda_base_v, lambda_vivo_l, lambda_vivo_v,
                jugada_clave, jugada_mercado
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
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
    const minFrac = U.clamp((Number(r.minuto) || 0) / 90, 0, 1);
    const gDiff = U.clamp(((Number(r.goles_l) || 0) - (Number(r.goles_v) || 0)) / 3, -1, 1);
    const sotDiff = U.clamp(((Number(r.sot_l) || 0) - (Number(r.sot_v) || 0)) / 6, -1.5, 1.5);
    const sotSum = U.clamp(((Number(r.sot_l) || 0) + (Number(r.sot_v) || 0)) / 10, 0, 2);
    const corSum = U.clamp(((Number(r.cor_l) || 0) + (Number(r.cor_v) || 0)) / 12, 0, 2);
    const dSotSum = U.clamp(((Number(r.delta_sot_l) || 0) + (Number(r.delta_sot_v) || 0)) / 4, 0, 2);
    const rojasAbs = U.clamp((Number(r.rojas_l) || 0) + (Number(r.rojas_v) || 0), 0, 3) / 3;
    const lamSum = U.clamp(((Number(r.lambda_vivo_l) || 1.2) + (Number(r.lambda_vivo_v) || 1.1)) / 3, 0.2, 2);
    const clrSum = U.clamp(((Number(r.clr_l) || 0) + (Number(r.clr_v) || 0)) / 35, 0, 1.5);
    const blkSum = U.clamp(((Number(r.blk_l) || 0) + (Number(r.blk_v) || 0)) / 10, 0, 1.5);
    return [1, minFrac, gDiff, sotDiff, sotSum, corSum, dSotSum, rojasAbs, lamSum, clrSum, blkSum];
}

const sigmoid = z => 1 / (1 + Math.exp(-U.clamp(z, -20, 20)));
const dot = (w, x) => w.reduce((s, wi, i) => s + wi * x[i], 0);

/**
 * Entrenamiento real walk-forward sobre `observaciones_vivo`:
 * Entrena regresión logística L2 sobre el 70% más antiguo de partidos y valida
 * fuera de muestra sobre el 30% más reciente. Solo promueve el modelo si
 * reduce realmente el log-loss frente al promedio base.
 */
function entrenarWalkForward(dbOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        asegurarTablaObservaciones(db);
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

        // Split estricto por partido en orden temporal (sin fuga entre snapshots del mismo partido)
        const ordenPartidos = Array.from(partidosUnicos);
        const corte = Math.floor(ordenPartidos.length * 0.70);
        const setTrain = new Set(ordenPartidos.slice(0, corte));
        const train = filas.filter(f => setTrain.has(f.partido_id));
        const test = filas.filter(f => !setTrain.has(f.partido_id));
        if (train.length < 40 || test.length < 15) {
            return { entrenado: false, validadoWalkForward: false, motivo: 'Split train/test insuficiente' };
        }

        const w = new Array(11).fill(0);
        const lr = 0.08;
        const l2 = 0.02;
        for (let ep = 0; ep < 180; ep++) {
            const grad = new Array(w.length).fill(0);
            for (const r of train) {
                const x = extraerVectorML(r);
                const y = ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0;
                const p = sigmoid(dot(w, x));
                const err = p - y;
                for (let j = 0; j < w.length; j++) grad[j] += err * x[j];
            }
            for (let j = 0; j < w.length; j++) {
                const reg = j === 0 ? 0 : l2 * w[j];
                w[j] -= lr * (grad[j] / train.length + reg);
            }
        }

        const yBase = U.clamp(
            train.reduce((s, r) => s + (((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0), 0) / train.length,
            0.05, 0.95
        );

        let llModelo = 0, llBase = 0;
        for (const r of test) {
            const x = extraerVectorML(r);
            const y = ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0;
            const pm = U.clamp(sigmoid(dot(w, x)), 1e-6, 1 - 1e-6);
            llModelo += -(y * Math.log(pm) + (1 - y) * Math.log(1 - pm));
            llBase += -(y * Math.log(yBase) + (1 - y) * Math.log(1 - yBase));
        }
        llModelo = +(llModelo / test.length).toFixed(5);
        llBase = +(llBase / test.length).toFixed(5);

        const validado = llModelo < (llBase - 0.003);
        const payload = {
            actualizadoEn: new Date().toISOString(),
            observacionesTrain: train.length,
            observacionesTest: test.length,
            partidosDistintos: ordenPartidos.length,
            logLossOutOfSample: llModelo,
            logLossBaseline: llBase,
            validadoWalkForward: validado,
            pesosGolAdicional: validado ? w.map(v => +v.toFixed(6)) : null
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
        return m && m.validadoWalkForward && Array.isArray(m.pesosGolAdicional) ? m : null;
    } catch (e) {
        return null;
    }
}

function predecirProbGolAdicionalML(obs) {
    const m = leerModeloAprendido();
    if (!m) return null;
    const x = extraerVectorML(obs);
    if (x.length !== m.pesosGolAdicional.length) return null;
    return +U.clamp(sigmoid(dot(m.pesosGolAdicional, x)), 0.05, 0.95).toFixed(4);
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
    necesitaCaptura,
    calcularDeltaReciente,
    guardarObservacionVivo,
    cerrarObservacionesPartido,
    buscarCasosSimilares,
    entrenarWalkForward,
    leerModeloAprendido,
    predecirProbGolAdicionalML,
    resumenObservaciones
};
