'use strict';

/**
 * AUDITORÍA, CIERRE AUTOMÁTICO Y MEMORIA REAL DE DECISIONES IA
 * ===========================================================
 * Propuesta 1 + Propuesta 3:
 *  - Registra CADA decisión de Xiaomi MiMo (`VETO`, `CAMBIO`, `APROBADA`) junto
 *    con thinking_activo (0/1), cuota original/elegida y marcador al momento.
 *  - Cierra automáticamente contra el marcador real (SQLite + Turso), midiendo si
 *    los vetos salvaron dinero (+u) o botaron ganadores (-u), si los cambios
 *    superaron la jugada original y qué rinde más (`thinking` vs rápido).
 *  - Sintetiza evidencia histórica cerrada (excluyendo ruido por tarjetas rojas
 *    y exigiendo muestra mínima) para retroalimentar el prompt de MiMo.
 */

let DB_MOD = null;
let TURSO_MOD = null;

function obtenerDB(dbOverride = null) {
    if (dbOverride) return dbOverride;
    if (!DB_MOD) DB_MOD = require('../base_datos_quant');
    return DB_MOD.obtenerDB();
}

function tursoSync() {
    if (process.env.NODE_TEST_CONTEXT) return null;
    if (!TURSO_MOD) { try { TURSO_MOD = require('./turso_sync'); } catch (_) {} }
    return TURSO_MOD;
}

function asegurarTablaDecisionesIA(dbOverride = null) {
    const db = obtenerDB(dbOverride);
    db.exec(`
        CREATE TABLE IF NOT EXISTS decisiones_ia (
            id TEXT PRIMARY KEY,
            partido_id TEXT,
            liga_id TEXT,
            liga_nombre TEXT,
            local TEXT,
            visitante TEXT,
            fase TEXT,
            tipo TEXT,
            thinking_activo INTEGER DEFAULT 0,
            clave_original TEXT,
            mercado_original TEXT,
            cuota_original REAL,
            prob_original REAL,
            clave_elegida TEXT,
            mercado_elegido TEXT,
            cuota_elegida REAL,
            prob_elegida REAL,
            goles_momento_l INTEGER,
            goles_momento_v INTEGER,
            minuto_decision INTEGER,
            razon TEXT,
            cerrado INTEGER DEFAULT 0,
            goles_l INTEGER,
            goles_v INTEGER,
            goles_l_ht INTEGER,
            goles_v_ht INTEGER,
            outcome_original TEXT,
            outcome_elegida TEXT,
            veto_acertado INTEGER,
            roi_original REAL,
            roi_elegida REAL,
            causa_fallo TEXT,
            cuota_cierre_original REAL,
            clv_original_pct REAL,
            cuota_cierre_elegida REAL,
            clv_elegida_pct REAL,
            creado_el TEXT,
            cerrado_el TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dec_ia_cerrado ON decisiones_ia(cerrado, creado_el);
        CREATE INDEX IF NOT EXISTS idx_dec_ia_partido ON decisiones_ia(partido_id, cerrado);

        -- Log append-only: conserva cada veredicto IA aunque luego se reanalice
        -- el mismo partido/fase/clave. La tabla decisiones_ia mantiene el estado
        -- oficial deduplicado para el cierre y el scorecard.
        CREATE TABLE IF NOT EXISTS decisiones_ia_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            partido_id TEXT,
            liga_id TEXT,
            local TEXT,
            visitante TEXT,
            fase TEXT,
            tipo TEXT,
            thinking_activo INTEGER DEFAULT 0,
            clave_original TEXT,
            clave_elegida TEXT,
            cuota_original REAL,
            cuota_elegida REAL,
            prob_original REAL,
            prob_elegida REAL,
            goles_momento_l INTEGER,
            goles_momento_v INTEGER,
            minuto_decision INTEGER,
            razon TEXT,
            creado_el TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_dec_ia_log_partido ON decisiones_ia_log(partido_id, fase, creado_el);
    `);
    for (const col of [
        'cuota_cierre_original REAL',
        'clv_original_pct REAL',
        'cuota_cierre_elegida REAL',
        'clv_elegida_pct REAL'
    ]) {
        try { db.exec(`ALTER TABLE decisiones_ia ADD COLUMN ${col}`); } catch (_) {}
    }
    return db;
}

const CRITERIO_DECISION_IA = Object.freeze({
    minVetosEvaluar: 50,
    minGlobalDecisivo: 100,
    minVetosPorcentaje: 20,
    minAciertoVetoPct: 45,
    minAciertoVetoFuertePct: 55
});

function evaluarCriterioIA(res) {
    const v = res?.vetos || {};
    const c = res?.cambios || {};
    const vetosN = Number(v.resueltos) || 0;
    const totalN = (Number(res?.totalCerradas) || 0);
    const uNetas = +(Number(v.unidadesSalvadas || 0) + Number(c.unidadesDelta || 0)).toFixed(2);
    const tieneMuestraVetos = vetosN >= CRITERIO_DECISION_IA.minVetosPorcentaje;

    if (vetosN < CRITERIO_DECISION_IA.minVetosEvaluar && totalN < CRITERIO_DECISION_IA.minGlobalDecisivo) {
        return {
            estado: 'RECOLECTANDO_MUESTRA',
            soloDiagnostico: true,
            etiqueta: `Recolectando muestra (${vetosN}/${CRITERIO_DECISION_IA.minVetosEvaluar} vetos · ${totalN}/${CRITERIO_DECISION_IA.minGlobalDecisivo} decisiones) · solo diagnóstico`,
            reglaFija: `Regla fija (solo diagnóstico): con >=${CRITERIO_DECISION_IA.minVetosEvaluar} vetos o >=${CRITERIO_DECISION_IA.minGlobalDecisivo} decisiones, si unidades netas < 0 o (con >=${CRITERIO_DECISION_IA.minVetosPorcentaje} vetos) acierto <${CRITERIO_DECISION_IA.minAciertoVetoPct} pct, se sugiere revisar/retirar capa IA (decisión humana).`
        };
    }
    if (uNetas < 0 || (tieneMuestraVetos && v.pctAcierto !== null && v.pctAcierto < CRITERIO_DECISION_IA.minAciertoVetoPct)) {
        return {
            estado: 'QUITAR_O_AFLOJAR_IA',
            soloDiagnostico: true,
            etiqueta: `ALERTA CRITERIO FIJO (diagnóstico): vetos ${v.pctAcierto ?? '-'} pct (n=${vetosN}) / ${uNetas >= 0 ? '+' : ''}${uNetas}u — tú decides si aflojar o retirar IA`,
            reglaFija: `Umbral incumplido (<0u o <${CRITERIO_DECISION_IA.minAciertoVetoPct} pct con >=${CRITERIO_DECISION_IA.minVetosPorcentaje} vetos). La IA no se desactiva sola.`
        };
    }
    if (tieneMuestraVetos && v.pctAcierto !== null && v.pctAcierto >= CRITERIO_DECISION_IA.minAciertoVetoFuertePct && uNetas > 0) {
        return {
            estado: 'MANTENER_CAPA_IA',
            soloDiagnostico: true,
            etiqueta: `VALIDADO POSITIVO (diagnóstico): vetos ${v.pctAcierto} pct (n=${vetosN}) y ${uNetas >= 0 ? '+' : ''}${uNetas}u — mantener capa IA`,
            reglaFija: `Supera umbral >=${CRITERIO_DECISION_IA.minAciertoVetoFuertePct} pct (n>=${CRITERIO_DECISION_IA.minVetosPorcentaje}) y balance positivo.`
        };
    }
    const notaVetos = tieneMuestraVetos
        ? `vetos ${v.pctAcierto ?? '-'} pct (n=${vetosN})`
        : `vetos insuficientes (${vetosN}/${CRITERIO_DECISION_IA.minVetosPorcentaje} min para evaluar pct)`;
    return {
        estado: 'NEUTRAL_SEGUIMIENTO',
        soloDiagnostico: true,
        etiqueta: `NEUTRAL (diagnóstico): ${notaVetos} · ${uNetas >= 0 ? '+' : ''}${uNetas}u — seguir acumulando`,
        reglaFija: `Sin señal concluyente aún (mínimo ${CRITERIO_DECISION_IA.minVetosPorcentaje} vetos para juzgar porcentaje).`
    };
}

function bucketMercadoIA(clave) {
    const c = String(clave || '').toUpperCase();
    if (!c) return null;
    if (c.startsWith('PROX_GOL')) return 'PROX_GOL';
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

function esNum(v) {
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function calcularRetornoUnidad(outcome, cuota) {
    if (!outcome) return null;
    const c = Number(cuota);
    const tieneCuota = Number.isFinite(c) && c > 1.01;
    if (outcome === 'PUSH') return 0;
    if (outcome === 'MEDIA_PERDIDA') return -0.5;
    if (outcome === 'PERDIDA') return -1.0;
    if (!tieneCuota) return null;
    if (outcome === 'GANADA') return +(c - 1).toFixed(4);
    if (outcome === 'MEDIA_GANADA') return +((c - 1) / 2).toFixed(4);
    return null;
}

function puntajeOutcome(outcome) {
    if (outcome === 'GANADA') return 2;
    if (outcome === 'MEDIA_GANADA') return 1;
    if (outcome === 'PUSH') return 0;
    if (outcome === 'MEDIA_PERDIDA') return -1;
    if (outcome === 'PERDIDA') return -2;
    return null;
}

function registrarDecisionIA(analisis, jugadaOriginal, dec, opts = {}) {
    const {
        esEnVivo = false,
        thinkingActivo = false,
        registrarOficial = true,
        dbOverride = null,
        origen = null
    } = opts || {};
    if (!analisis?.info?.partidoId || analisis.info.esPreviaDirecta || !jugadaOriginal?.clave || !dec) return null;
    if (!dbOverride && (registrarOficial === false || process.env.NODE_TEST_CONTEXT)) return null;

    const info = analisis.info;
    const estado = analisis.estado || {};
    const fase = esEnVivo ? 'VIVO' : 'PREVIA';
    const jugadaFinal = analisis.seleccion?.jugada || null;
    const claveOrig = String(jugadaOriginal.clave).toUpperCase();
    const claveElRaw = jugadaFinal?.clave ? String(jugadaFinal.clave).toUpperCase() : null;

    let tipo = 'APROBADA';
    if (origen === 'RESCATE_IA') {
        tipo = 'RESCATE_IA';
    } else if (dec.operar === false || !analisis.seleccion?.operar || !jugadaFinal) {
        tipo = 'VETO';
    } else if (claveElRaw && claveElRaw !== claveOrig) {
        tipo = 'CAMBIO';
    }

    const id = `${info.partidoId}:${fase}:${claveOrig}`;
    const ahora = new Date().toISOString();
    const fila = {
        id,
        partido_id: String(info.partidoId),
        liga_id: String(info.ligaId || 'soccer'),
        liga_nombre: String(info.ligaNombre || 'Fútbol'),
        local: String(info.local?.nombre || 'Local'),
        visitante: String(info.visitante?.nombre || 'Visita'),
        fase,
        tipo,
        thinking_activo: thinkingActivo ? 1 : 0,
        clave_original: claveOrig,
        mercado_original: String(jugadaOriginal.jugadaLimpia || jugadaOriginal.mercado || claveOrig),
        cuota_original: esNum(jugadaOriginal.cuotaMercado) ? Number(jugadaOriginal.cuotaMercado) : null,
        prob_original: esNum(jugadaOriginal.prob) ? Number(jugadaOriginal.prob) : null,
        clave_elegida: tipo === 'VETO' ? null : claveElRaw,
        mercado_elegido: tipo === 'VETO' ? null : String(jugadaFinal.jugadaLimpia || jugadaFinal.mercado || claveElRaw),
        cuota_elegida: (tipo !== 'VETO' && esNum(jugadaFinal?.cuotaMercado)) ? Number(jugadaFinal.cuotaMercado) : null,
        prob_elegida: (tipo !== 'VETO' && esNum(jugadaFinal?.prob)) ? Number(jugadaFinal.prob) : null,
        goles_momento_l: esEnVivo ? (Number(info.local?.goles) || 0) : 0,
        goles_momento_v: esEnVivo ? (Number(info.visitante?.goles) || 0) : 0,
        minuto_decision: esEnVivo ? (Number(estado.minuto ?? info.minuto) || 0) : 0,
        razon: String([
            dec.razon || '',
            analisis?.seleccion?.iaRechazoCambio ? `RECHAZADO: ${analisis.seleccion.iaRechazoCambio}` : ''
        ].filter(Boolean).join(' | ')).slice(0, 220),
        cerrado: 0,
        creado_el: ahora
    };

    try {
        const db = asegurarTablaDecisionesIA(dbOverride);
        const existente = db.prepare(`SELECT cerrado FROM decisiones_ia WHERE id = ?`).get(id);
        if (existente && existente.cerrado === 1) return null;

        db.prepare(`
            INSERT INTO decisiones_ia (
                id, partido_id, liga_id, liga_nombre, local, visitante, fase, tipo, thinking_activo,
                clave_original, mercado_original, cuota_original, prob_original,
                clave_elegida, mercado_elegido, cuota_elegida, prob_elegida,
                goles_momento_l, goles_momento_v, minuto_decision, razon, cerrado, creado_el
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            ON CONFLICT(id) DO UPDATE SET
                tipo = excluded.tipo,
                thinking_activo = excluded.thinking_activo,
                clave_elegida = excluded.clave_elegida,
                mercado_elegido = excluded.mercado_elegido,
                cuota_elegida = excluded.cuota_elegida,
                prob_elegida = excluded.prob_elegida,
                razon = excluded.razon,
                creado_el = excluded.creado_el
            WHERE decisiones_ia.cerrado = 0
        `).run(
            fila.id, fila.partido_id, fila.liga_id, fila.liga_nombre, fila.local, fila.visitante,
            fila.fase, fila.tipo, fila.thinking_activo,
            fila.clave_original, fila.mercado_original, fila.cuota_original, fila.prob_original,
            fila.clave_elegida, fila.mercado_elegido, fila.cuota_elegida, fila.prob_elegida,
            fila.goles_momento_l, fila.goles_momento_v, fila.minuto_decision, fila.razon, fila.creado_el
        );

        // Log append-only: si el mismo partido se reanaliza, decisiones_ia se
        // actualiza pero este log conserva cada veredicto para auditoría.
        let logRow = null;
        try {
            db.prepare(`
                INSERT INTO decisiones_ia_log (
                    partido_id, liga_id, local, visitante, fase, tipo, thinking_activo,
                    clave_original, clave_elegida, cuota_original, cuota_elegida,
                    prob_original, prob_elegida, goles_momento_l, goles_momento_v,
                    minuto_decision, razon, creado_el
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                fila.partido_id, fila.liga_id, fila.local, fila.visitante, fila.fase, fila.tipo, fila.thinking_activo,
                fila.clave_original, fila.clave_elegida, fila.cuota_original, fila.cuota_elegida,
                fila.prob_original, fila.prob_elegida, fila.goles_momento_l, fila.goles_momento_v,
                fila.minuto_decision, fila.razon, fila.creado_el
            );
            logRow = db.prepare(`SELECT * FROM decisiones_ia_log ORDER BY id DESC LIMIT 1`).get();
        } catch (_) {}

        const esDbPrincipal = !dbOverride || dbOverride === obtenerDB();
        if (esDbPrincipal) {
            tursoSync()?.upsertFilas('decisiones_ia', [fila], db).catch(() => {});
            if (logRow) tursoSync()?.upsertFilas('decisiones_ia_log', [logRow], db).catch(() => {});
        }
        return fila;
    } catch (_) {
        return null;
    }
}

function cerrarDecisionesPartido({
    partidoId,
    gL,
    gV,
    gL_HT = null,
    gV_HT = null,
    statsL = null,
    statsV = null,
    rojasL = 0,
    rojasV = 0,
    proximoGolScorer = null,
    cuotasCierre = null
}, dbOverride = null) {
    if (!partidoId || !esNum(gL) || !esNum(gV)) return 0;
    try {
        const db = asegurarTablaDecisionesIA(dbOverride);
        const pendientes = db.prepare(`
            SELECT * FROM decisiones_ia WHERE partido_id = ? AND cerrado = 0
        `).all(String(partidoId));
        if (!pendientes.length) return 0;

        const CON = require('./conocimiento_vivo');
        const PREV_AP = require('./previa_aprendizaje');
        const gl = Number(gL);
        const gv = Number(gV);
        const glHT = esNum(gL_HT) ? Number(gL_HT) : null;
        const gvHT = esNum(gV_HT) ? Number(gV_HT) : null;
        const ahora = new Date().toISOString();
        const actualizadas = [];

        const updStmt = db.prepare(`
            UPDATE decisiones_ia
            SET cerrado = 1, goles_l = ?, goles_v = ?, goles_l_ht = ?, goles_v_ht = ?,
                outcome_original = ?, outcome_elegida = ?, veto_acertado = ?,
                roi_original = ?, roi_elegida = ?, causa_fallo = ?,
                cuota_cierre_original = ?, clv_original_pct = ?,
                cuota_cierre_elegida = ?, clv_elegida_pct = ?, cerrado_el = ?
            WHERE id = ?
        `);

        for (const r of pendientes) {
            const golesMom = r.fase === 'VIVO'
                ? { local: Number(r.goles_momento_l || 0), visita: Number(r.goles_momento_v || 0) }
                : null;
            const outOrig = CON.evaluarJugadaReal({
                clave: r.clave_original,
                mercado: r.mercado_original,
                local: r.local,
                visita: r.visitante,
                gL: gl, gV: gv, gL_HT: glHT, gV_HT: gvHT,
                golesAlMomento: golesMom,
                proximoGolScorer
            });
            const outEleg = r.clave_elegida
                ? CON.evaluarJugadaReal({
                    clave: r.clave_elegida,
                    mercado: r.mercado_elegido,
                    local: r.local,
                    visita: r.visitante,
                    gL: gl, gV: gv, gL_HT: glHT, gV_HT: gvHT,
                    golesAlMomento: golesMom,
                    proximoGolScorer
                })
                : null;

            const roiOrig = calcularRetornoUnidad(outOrig, r.cuota_original);
            const roiEleg = calcularRetornoUnidad(outEleg, r.cuota_elegida);

            let vetoAcertado = null;
            if (r.tipo === 'VETO') {
                if (outOrig === 'PERDIDA' || outOrig === 'MEDIA_PERDIDA') vetoAcertado = 1;
                else if (outOrig === 'GANADA' || outOrig === 'MEDIA_GANADA') vetoAcertado = 0;
            } else if (r.tipo === 'CAMBIO') {
                if (roiEleg !== null && roiOrig !== null) {
                    if (roiEleg > roiOrig + 1e-4) vetoAcertado = 1;
                    else if (roiEleg < roiOrig - 1e-4) vetoAcertado = 0;
                } else {
                    const pEleg = puntajeOutcome(outEleg);
                    const pOrig = puntajeOutcome(outOrig);
                    if (pEleg !== null && pOrig !== null && pEleg !== pOrig) {
                        vetoAcertado = pEleg > pOrig ? 1 : 0;
                    }
                }
            } else {
                if (outEleg === 'GANADA' || outEleg === 'MEDIA_GANADA') vetoAcertado = 1;
                else if (outEleg === 'PERDIDA' || outEleg === 'MEDIA_PERDIDA') vetoAcertado = 0;
            }

            const claveCausa = r.tipo === 'VETO' ? r.clave_original : (r.clave_elegida || r.clave_original);
            const aciertoBin = vetoAcertado === null ? 1 : vetoAcertado;
            const causa = PREV_AP.clasificarCausaFallo({
                clave: claveCausa,
                acierto: aciertoBin,
                gL: gl, gV: gv,
                statsL, statsV, rojasL, rojasV
            });

            // CLV solo tiene sentido contra el cierre pre-partido en decisiones PREVIA (en VIVO refleja el minuto/marcador)
            const esPreviaClv = r.fase === 'PREVIA';
            const cierreOrig = (esPreviaClv && typeof PREV_AP.resolverCuotaCierreParaClave === 'function')
                ? PREV_AP.resolverCuotaCierreParaClave(r.clave_original, cuotasCierre)
                : null;
            const cOrig = Number(r.cuota_original);
            const clvOrigPct = (esPreviaClv && cOrig > 1.01 && Number(cierreOrig) > 1.01)
                ? +(((cOrig / Number(cierreOrig)) - 1) * 100).toFixed(2)
                : null;

            const cierreEleg = (esPreviaClv && r.clave_elegida && typeof PREV_AP.resolverCuotaCierreParaClave === 'function')
                ? PREV_AP.resolverCuotaCierreParaClave(r.clave_elegida, cuotasCierre)
                : null;
            const cEleg = Number(r.cuota_elegida);
            const clvElegPct = (esPreviaClv && cEleg > 1.01 && Number(cierreEleg) > 1.01)
                ? +(((cEleg / Number(cierreEleg)) - 1) * 100).toFixed(2)
                : null;

            updStmt.run(
                gl, gv, glHT, gvHT,
                outOrig, outEleg, vetoAcertado,
                roiOrig, roiEleg, causa?.tipo || null,
                cierreOrig, clvOrigPct, cierreEleg, clvElegPct, ahora, r.id
            );
            actualizadas.push(db.prepare(`SELECT * FROM decisiones_ia WHERE id = ?`).get(r.id));
        }

        const esDbPrincipal = !dbOverride || dbOverride === obtenerDB();
        if (actualizadas.length && esDbPrincipal) {
            tursoSync()?.upsertFilas('decisiones_ia', actualizadas, db).catch(() => {});
        }
        return actualizadas.length;
    } catch (_) {
        return 0;
    }
}

function resumirGrupoDecisiones(rows = []) {
    const out = {
        totalCerradas: rows.length,
        vetos: { total: 0, resueltos: 0, acertados: 0, fallados: 0, pctAcierto: null, unidadesSalvadas: 0, nConCuota: 0, clvSum: 0, clvN: 0, clvAvg: null },
        cambios: { total: 0, resueltos: 0, acertados: 0, fallados: 0, pctAcierto: null, unidadesDelta: 0, nConCuota: 0, clvSum: 0, clvN: 0, clvAvg: null },
        aprobadas: { total: 0, resueltos: 0, acertados: 0, fallados: 0, pctAcierto: null, roiUnidades: 0, nConCuota: 0, clvSum: 0, clvN: 0, clvAvg: null }
    };
    for (const r of rows) {
        if (r.tipo === 'VETO') {
            out.vetos.total++;
            if (r.veto_acertado === 1 || r.veto_acertado === 0) {
                out.vetos.resueltos++;
                if (r.veto_acertado === 1) out.vetos.acertados++;
                else out.vetos.fallados++;
            }
            if (esNum(r.roi_original)) {
                out.vetos.nConCuota++;
                out.vetos.unidadesSalvadas += -Number(r.roi_original);
            }
            if (esNum(r.clv_original_pct)) {
                out.vetos.clvN++;
                out.vetos.clvSum += Number(r.clv_original_pct);
            }
        } else if (r.tipo === 'CAMBIO') {
            out.cambios.total++;
            if (r.veto_acertado === 1 || r.veto_acertado === 0) {
                out.cambios.resueltos++;
                if (r.veto_acertado === 1) out.cambios.acertados++;
                else out.cambios.fallados++;
            }
            if (esNum(r.roi_elegida) && esNum(r.roi_original)) {
                out.cambios.nConCuota++;
                out.cambios.unidadesDelta += (Number(r.roi_elegida) - Number(r.roi_original));
            }
            if (esNum(r.clv_elegida_pct)) {
                out.cambios.clvN++;
                out.cambios.clvSum += Number(r.clv_elegida_pct);
            }
        } else {
            out.aprobadas.total++;
            if (r.veto_acertado === 1 || r.veto_acertado === 0) {
                out.aprobadas.resueltos++;
                if (r.veto_acertado === 1) out.aprobadas.acertados++;
                else out.aprobadas.fallados++;
            }
            if (esNum(r.roi_elegida)) {
                out.aprobadas.nConCuota++;
                out.aprobadas.roiUnidades += Number(r.roi_elegida);
            }
            if (esNum(r.clv_elegida_pct)) {
                out.aprobadas.clvN++;
                out.aprobadas.clvSum += Number(r.clv_elegida_pct);
            }
        }
    }
    const fmt = (g, uKey) => {
        g.pctAcierto = g.resueltos > 0 ? +((g.acertados / g.resueltos) * 100).toFixed(1) : null;
        g[uKey] = +Number(g[uKey] || 0).toFixed(2);
        g.clvAvg = g.clvN > 0 ? +(g.clvSum / g.clvN).toFixed(2) : null;
        delete g.clvSum;
    };
    fmt(out.vetos, 'unidadesSalvadas');
    fmt(out.cambios, 'unidadesDelta');
    fmt(out.aprobadas, 'roiUnidades');
    return out;
}

function obtenerResumenAuditoriaIA(dbOverride = null, { excluirRuidoRoja = false } = {}) {
    try {
        const db = asegurarTablaDecisionesIA(dbOverride);
        const pend = db.prepare(`SELECT COUNT(*) AS n FROM decisiones_ia WHERE cerrado = 0`).get()?.n || 0;
        const filtro = excluirRuidoRoja
            ? `WHERE cerrado = 1 AND COALESCE(causa_fallo, '') <> 'RUIDO_ROJA'`
            : `WHERE cerrado = 1`;
        const rows = db.prepare(`SELECT * FROM decisiones_ia ${filtro} ORDER BY cerrado_el DESC`).all();
        const global = resumirGrupoDecisiones(rows);
        const thinking = resumirGrupoDecisiones(rows.filter(r => r.thinking_activo === 1));
        const rapido = resumirGrupoDecisiones(rows.filter(r => r.thinking_activo !== 1));

        const mapaPat = new Map();
        for (const r of rows) {
            const b = bucketMercadoIA(r.tipo === 'VETO' ? r.clave_original : (r.clave_elegida || r.clave_original));
            if (!b) continue;
            const k = `${r.fase}:${b}`;
            if (!mapaPat.has(k)) mapaPat.set(k, { clave: k, fase: r.fase, bucket: b, rows: [] });
            mapaPat.get(k).rows.push(r);
        }
        const porPatron = Array.from(mapaPat.values())
            .map(g => ({ fase: g.fase, bucket: g.bucket, ...resumirGrupoDecisiones(g.rows) }))
            .sort((a, b) => b.totalCerradas - a.totalCerradas);

        const criterio = evaluarCriterioIA(global);
        return {
            pendientes: pend,
            ...global,
            criterio,
            porModo: { thinking, rapido },
            porPatron,
            ultimasVetadas: rows.filter(r => r.tipo === 'VETO').slice(0, 5)
        };
    } catch (_) {
        const vacio = resumirGrupoDecisiones([]);
        return {
            pendientes: 0,
            ...vacio,
            criterio: evaluarCriterioIA(vacio),
            porModo: { thinking: resumirGrupoDecisiones([]), rapido: resumirGrupoDecisiones([]) },
            porPatron: [],
            ultimasVetadas: []
        };
    }
}

/**
 * Propuesta 3: Genera resumen compacto con evidencia propia cerrada (sin RUIDO_ROJA)
 * y candados estadísticos de muestra mínima para calibrar el criterio de MiMo.
 */
function generarMemoriaParaPrompt(dbOverride = null, { minGlobal = 5, minPatron = 8 } = {}) {
    const res = obtenerResumenAuditoriaIA(dbOverride, { excluirRuidoRoja: true });
    const resueltosTot = res.vetos.resueltos + res.cambios.resueltos + res.aprobadas.resueltos;
    if (resueltosTot < minGlobal) return null;

    const mem = {
        muestraCerradaExclRojas: resueltosTot,
        vetos: res.vetos.resueltos > 0 ? {
            acertados: `${res.vetos.acertados}/${res.vetos.resueltos}`,
            pct: res.vetos.pctAcierto,
            uSalvadas: res.vetos.nConCuota ? res.vetos.unidadesSalvadas : null
        } : null,
        cambios: res.cambios.resueltos > 0 ? {
            superaronOriginal: `${res.cambios.acertados}/${res.cambios.resueltos}`,
            deltaU: res.cambios.nConCuota ? res.cambios.unidadesDelta : null
        } : null,
        aprobadas: res.aprobadas.resueltos > 0 ? {
            acertadas: `${res.aprobadas.acertados}/${res.aprobadas.resueltos}`,
            roiU: res.aprobadas.nConCuota ? res.aprobadas.roiUnidades : null
        } : null,
        patronesConMuestra: res.porPatron
            .filter(p => p.totalCerradas >= minPatron)
            .slice(0, 6)
            .map(p => ({
                patron: `${p.fase} ${p.bucket}`,
                n: p.totalCerradas,
                vetos: p.vetos.resueltos ? `${p.vetos.acertados}/${p.vetos.resueltos} (${p.vetos.unidadesSalvadas >= 0 ? '+' : ''}${p.vetos.unidadesSalvadas}u)` : null,
                aprobadas: p.aprobadas.resueltos ? `${p.aprobadas.acertados}/${p.aprobadas.resueltos} (${p.aprobadas.roiUnidades >= 0 ? '+' : ''}${p.aprobadas.roiUnidades}u)` : null
            })),
        reglaEstadistica: `Usa patrones con muestra >=${minPatron} solo como ajuste fino de riesgo; nunca bloquees un mercado completo por rachas cortas.`
    };
    return mem;
}

function formatearAuditoriaIATexto(res) {
    if (!res) return '';
    const v = res.vetos || {};
    const c = res.cambios || {};
    const a = res.aprobadas || {};
    const total = (v.total || 0) + (c.total || 0) + (a.total || 0);
    if (!total && !(res.pendientes > 0)) {
        return `🤖 <b>Auditoría IA MiMo:</b> Aún sin decisiones registradas (pendientes: 0).`;
    }

    const fmtPct = (g) => g.pctAcierto !== null ? `${g.pctAcierto}%` : '-';
    const fmtU = (u, n) => n > 0 ? ` (${u >= 0 ? '+' : ''}${u.toFixed(2)}u)` : '';
    const fmtClv = (g) => g.clvN > 0 ? ` · CLV ${g.clvAvg >= 0 ? '+' : ''}${g.clvAvg}%` : '';
    const lineas = [
        `🤖 <b>AUDITORÍA REAL IA (XIAOMI MIMO)</b> · pendientes: ${res.pendientes || 0}`,
        `• <b>Vetos:</b> ${v.acertados}/${v.resueltos} salvados (${fmtPct(v)})${fmtU(v.unidadesSalvadas, v.nConCuota)}${fmtClv(v)}`,
        `• <b>Cambios de mercado:</b> ${c.acertados}/${c.resueltos} mejores${fmtU(c.unidadesDelta, c.nConCuota)}${fmtClv(c)}`,
        `• <b>Aprobadas:</b> ${a.acertados}/${a.resueltos} (${fmtPct(a)})${fmtU(a.roiUnidades, a.nConCuota)}${fmtClv(a)}`
    ];

    if (res.criterio?.etiqueta) {
        lineas.push(`• <b>Criterio pre-registrado:</b> ${res.criterio.etiqueta}`);
    }
    const th = res.porModo?.thinking;
    const rp = res.porModo?.rapido;
    if ((th?.totalCerradas || 0) > 0 && (rp?.totalCerradas || 0) > 0) {
        lineas.push(`• <b>Modo:</b> Thinking ${th.aprobadas.acertados}/${th.aprobadas.resueltos} aprob · Rápido ${rp.aprobadas.acertados}/${rp.aprobadas.resueltos} aprob`);
    }
    return lineas.join('\n');
}

/**
 * Historial de vetos IA: qué jugada original tenía el modelo, si acertó y si
 * el veto de la IA fue correcto. No son apuestas; es memoria de decisiones.
 */
function resumenVetosIA({ limite = 10, dbOverride = null } = {}) {
    const vacio = {
        total: 0, resueltos: 0, aciertos: 0, fallos: 0, nulas: 0,
        pendientes: 0, sinDato: 0, tasaAciertoPct: null, porFase: {},
        vetosEvaluados: 0, vetosAcertados: 0, tasaVetoPct: null,
        roiOriginalMedio: null, roiMuestra: 0, ultimas: []
    };
    try {
        const db = asegurarTablaDecisionesIA(dbOverride);
        const filas = db.prepare(`
            SELECT id, partido_id, liga_nombre, local, visitante, fase,
                   minuto_decision, clave_original, mercado_original, cuota_original,
                   prob_original, goles_momento_l, goles_momento_v, razon, cerrado,
                   goles_l, goles_v, outcome_original, veto_acertado, roi_original,
                   creado_el, cerrado_el
            FROM decisiones_ia
            WHERE tipo = 'VETO'
            ORDER BY COALESCE(cerrado_el, creado_el) DESC
        `).all();

        const clasificar = (outcome) => {
            const o = String(outcome || '').toUpperCase();
            if (o === 'GANADA' || o === 'MEDIA_GANADA') return 'ACERTÓ';
            if (o === 'PERDIDA' || o === 'MEDIA_PERDIDA') return 'FALLÓ';
            if (o === 'PUSH') return 'NULA';
            return null;
        };

        const items = filas.map(f => {
            const closed = Number(f.cerrado) === 1;
            const base = clasificar(f.outcome_original);
            const resultado = !closed ? 'PENDIENTE' : (base || 'SIN DATO');
            const final = closed && Number.isFinite(Number(f.goles_l)) && Number.isFinite(Number(f.goles_v))
                ? `${Number(f.goles_l)} - ${Number(f.goles_v)}`
                : null;
            return {
                id: f.id,
                partidoId: f.partido_id,
                liga: f.liga_nombre,
                local: f.local,
                visita: f.visitante,
                fase: f.fase,
                minuto: f.minuto_decision,
                clave: f.clave_original,
                mercado: f.mercado_original || f.clave_original,
                cuota: f.cuota_original,
                probabilidad: f.prob_original,
                marcadorAlMomento: (Number.isFinite(Number(f.goles_momento_l)) && Number.isFinite(Number(f.goles_momento_v)))
                    ? `${Number(f.goles_momento_l)} - ${Number(f.goles_momento_v)}`
                    : null,
                marcadorFinal: final,
                resultado,
                vetoAcertado: (f.veto_acertado === null || f.veto_acertado === undefined)
                    ? null
                    : Number(f.veto_acertado) === 1,
                roiOriginal: Number.isFinite(Number(f.roi_original)) ? Number(f.roi_original) : null,
                razon: f.razon || null,
                fecha: f.cerrado_el || f.creado_el
            };
        });

        const resueltos = items.filter(x => x.resultado === 'ACERTÓ' || x.resultado === 'FALLÓ');
        const aciertos = items.filter(x => x.resultado === 'ACERTÓ').length;
        const fallos = items.filter(x => x.resultado === 'FALLÓ').length;
        const vetosEvaluados = items.filter(x => x.vetoAcertado !== null).length;
        const vetosAcertados = items.filter(x => x.vetoAcertado === true).length;
        const conRoi = items.filter(x => x.roiOriginal !== null && x.resultado !== 'PENDIENTE' && x.resultado !== 'SIN DATO');
        const roiOriginalMedio = conRoi.length
            ? +(conRoi.reduce((s, x) => s + x.roiOriginal, 0) / conRoi.length).toFixed(3)
            : null;
        const porFase = items.reduce((acc, x) => {
            const f = x.fase || 'OTRA';
            acc[f] = (acc[f] || 0) + 1;
            return acc;
        }, {});

        return {
            total: items.length,
            porFase,
            resueltos: resueltos.length,
            aciertos,
            fallos,
            nulas: items.filter(x => x.resultado === 'NULA').length,
            pendientes: items.filter(x => x.resultado === 'PENDIENTE').length,
            sinDato: items.filter(x => x.resultado === 'SIN DATO').length,
            tasaAciertoPct: resueltos.length ? +((aciertos / resueltos.length) * 100).toFixed(1) : null,
            vetosEvaluados,
            vetosAcertados,
            tasaVetoPct: vetosEvaluados ? +((vetosAcertados / vetosEvaluados) * 100).toFixed(1) : null,
            roiOriginalMedio,
            roiMuestra: conRoi.length,
            ultimas: items.slice(0, Math.max(1, Number(limite) || 10))
        };
    } catch (_) {
        return vacio;
    }
}

module.exports = {
    CRITERIO_DECISION_IA,
    asegurarTablaDecisionesIA,
    bucketMercadoIA,
    calcularRetornoUnidad,
    evaluarCriterioIA,
    registrarDecisionIA,
    cerrarDecisionesPartido,
    obtenerResumenAuditoriaIA,
    generarMemoriaParaPrompt,
    formatearAuditoriaIATexto,
    resumenVetosIA
};
