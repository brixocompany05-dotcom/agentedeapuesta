'use strict';

/**
 * AUDITORÍA DE CALIBRACIÓN Y BACKTEST FINANCIERO (PAPER TRADING)
 * ===============================================================
 * Mide si las probabilidades del modelo están bien calibradas (Brier Score +
 * buckets de confiabilidad fuera de muestra) y si generan retorno positivo
 * real en unidades frente a las cuotas guardadas (deduplicado a 1 entrada
 * operativa por partido, nunca inflando snapshots).
 */

const U = require('./util');
const GBM = require('./ml_gbm');
const MEMORIA_CASOS = require('./memoria_casos');

// Corte limpio desde la nueva estrategia de combos de valor (>= 1.45, 3.00-7.00, sin segundo plano);
// NO borra observaciones objetivas de partidos usadas para ML de goles.
const FECHA_REINICIO_HISTORIAL = '2026-11-27T01:15:00Z';

function obtenerDBPorDefecto() {
    return require('../base_datos_quant').obtenerDB();
}

function resolverProbMercadoPred(row) {
    let clave = null;
    try { clave = JSON.parse(row.metadata_json || '{}')?.claveJugada || null; } catch (e) {}
    const m = String(row.mercado || '').toLowerCase();
    const loc = String(row.local || '').toLowerCase();
    const vis = String(row.visitante || '').toLowerCase();

    if (clave === 'L' || (loc && m.includes(loc) && m.includes('1x2'))) return Number(row.prob_local);
    if (clave === 'V' || (vis && m.includes(vis) && m.includes('1x2'))) return Number(row.prob_visita);
    if (clave === 'E' || m.includes('empate')) return Number(row.prob_empate);
    return null;
}

function calcularSerieFinanciera(ops) {
    let stake = 0, profit = 0, pico = 0, maxDD = 0, ganados = 0, perdidos = 0;
    const retornos = [];
    for (const op of ops) {
        const c = Number(op.cuota);
        if (!(c > 1.01 && c <= 15)) continue;
        stake += 1;
        const ret = op.gano ? (c - 1) : -1;
        retornos.push(ret);
        if (op.gano) {
            profit += ret;
            ganados++;
        } else {
            profit += ret;
            perdidos++;
        }
        if (profit > pico) pico = profit;
        const dd = pico - profit;
        if (dd > maxDD) maxDD = dd;
    }
    const n = ganados + perdidos;
    let ic95RoiPct = null;
    if (n >= 5) {
        const media = profit / n;
        const varEmp = retornos.reduce((s, r) => s + (r - media) * (r - media), 0) / Math.max(1, n - 1);
        const se = Math.sqrt(varEmp / n);
        ic95RoiPct = [+((media - 1.96 * se) * 100).toFixed(2), +((media + 1.96 * se) * 100).toFixed(2)];
    }
    return {
        n,
        ganados,
        perdidos,
        winRate: n ? +(ganados / n).toFixed(4) : 0,
        profitUnidades: +profit.toFixed(2),
        roiPct: stake ? +((profit / stake) * 100).toFixed(2) : 0,
        maxDrawdownUnidades: +maxDD.toFixed(2),
        ic95RoiPct,
        muestraSuficiente: n >= 1000
    };
}

/**
 * Audita calibración fuera de muestra (walk-forward 70/30 por partido)
 * sobre `observaciones_vivo` frente a baselines justos de Poisson en vivo
 * (minuto restante + marcador actual) y frente a cuotas live reales.
 */
function evaluarCalibracionWalkForward(dbOverride = null, modeloOverride = null) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        MEMORIA_CASOS.asegurarTablaObservaciones(db);
        const filas = db.prepare(`
            SELECT * FROM observaciones_vivo
            WHERE cerrado = 1 AND minuto BETWEEN 10 AND 83
            ORDER BY fecha ASC, minuto ASC
        `).all();
        const partidosUnicos = Array.from(new Set(filas.map(f => f.partido_id)));
        if (filas.length < 60 || partidosUnicos.length < 25) {
            return { disponible: false, motivo: 'Muestra insuficiente para calibración out-of-sample' };
        }

        const corte = Math.floor(partidosUnicos.length * 0.70);
        const setTrain = new Set(partidosUnicos.slice(0, corte));
        const train = filas.filter(f => setTrain.has(f.partido_id));
        const test = filas.filter(f => !setTrain.has(f.partido_id));
        if (!train.length || !test.length) return { disponible: false, motivo: 'Split vacío' };

        const modelo = modeloOverride || MEMORIA_CASOS.leerModeloAprendido() || MEMORIA_CASOS.leerReporteWalkForward?.();
        const yBin = r => ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0;
        const bases = MEMORIA_CASOS.calcularBaselinesJustos(train);

        const rangos = [
            { label: '0.00-0.45', min: 0, max: 0.45, sumP: 0, sumY: 0, n: 0 },
            { label: '0.45-0.65', min: 0.45, max: 0.65, sumP: 0, sumY: 0, n: 0 },
            { label: '0.65-0.80', min: 0.65, max: 0.80, sumP: 0, sumY: 0, n: 0 },
            { label: '0.80-1.00', min: 0.80, max: 1.01, sumP: 0, sumY: 0, n: 0 }
        ];

        const sigmoid = z => 1 / (1 + Math.exp(-U.clamp(z, -20, 20)));
        let brierMod = 0, brierBase = 0;
        let brier1X2Mod = 0, brier1X2Base = 0, n1X2 = 0;
        let brier1X2Mkt = 0, n1X2Mkt = 0;

        for (const r of test) {
            const xFull = MEMORIA_CASOS.extraerVectorML(r);
            const xTree = xFull.slice(1);
            const y = yBin(r);
            const pBaseG = bases.pBaseGol(r);

            let pGol = pBaseG;
            if (modelo) {
                const pLR = (Array.isArray(modelo.pesosGolAdicional) && xFull.length === modelo.pesosGolAdicional.length)
                    ? sigmoid(modelo.pesosGolAdicional.reduce((s, wi, i) => s + wi * xFull[i], 0))
                    : null;
                const pGBRaw = (modelo.gbmGol && modelo.gbmGol.numFeatures === xTree.length)
                    ? GBM.predecirBinario(modelo.gbmGol, xTree)
                    : null;
                const pGB = (Number.isFinite(pGBRaw) && modelo.plattGol)
                    ? GBM.aplicarPlatt(pGBRaw, modelo.plattGol)
                    : pGBRaw;
                const tipoM = modelo.tipoGolGanador || modelo.tipoGolCandidatoOOF;
                if (tipoM === 'GBDT' && Number.isFinite(pGB)) pGol = pGB;
                else if (tipoM === 'ENSEMBLE' && Number.isFinite(pGB) && Number.isFinite(pLR)) pGol = 0.4 * pLR + 0.6 * pGB;
                else if (Number.isFinite(pGB)) pGol = pGB;
                else if (Number.isFinite(pLR)) pGol = pLR;
            }

            brierMod += (pGol - y) * (pGol - y);
            brierBase += (pBaseG - y) * (pBaseG - y);
            const b = rangos.find(rg => pGol >= rg.min && pGol < rg.max);
            if (b) { b.n++; b.sumP += pGol; b.sumY += y; }

            const pBase3 = bases.pBase1X2(r);
            const yk = Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
            if (modelo?.validado1X2 && modelo.gbm1X2 && modelo.gbm1X2.numFeatures === xTree.length) {
                const prior3 = modelo.gbm1X2.usaOffset ? bases.pPrior1X2(r) : null;
                const p3 = GBM.predecirMulticlase(modelo.gbm1X2, xTree, prior3);
                if (Array.isArray(p3) && p3.length === 3) {
                    for (let k = 0; k < 3; k++) {
                        const ind = k === yk ? 1 : 0;
                        brier1X2Mod += (p3[k] - ind) * (p3[k] - ind);
                        brier1X2Base += (pBase3[k] - ind) * (pBase3[k] - ind);
                    }
                    n1X2++;
                }
            }
            const lh = Number(r.live_h), ld = Number(r.live_d), la = Number(r.live_a);
            if (lh > 1.01 && ld > 1.01 && la > 1.01) {
                const inv = [1 / lh, 1 / ld, 1 / la];
                const tot = inv[0] + inv[1] + inv[2];
                const pM = inv.map(v => v / tot);
                for (let k = 0; k < 3; k++) {
                    const ind = k === yk ? 1 : 0;
                    brier1X2Mkt += (pM[k] - ind) * (pM[k] - ind);
                }
                n1X2Mkt++;
            }
        }

        const n = test.length;
        return {
            disponible: true,
            observacionesTest: n,
            brierGolModelo: +(brierMod / n).toFixed(4),
            brierGolBaseline: +(brierBase / n).toFixed(4),
            brier1X2Modelo: n1X2 ? +(brier1X2Mod / n1X2).toFixed(4) : null,
            brier1X2Baseline: n1X2 ? +(brier1X2Base / n1X2).toFixed(4) : null,
            brier1X2MercadoLive: n1X2Mkt ? +(brier1X2Mkt / n1X2Mkt).toFixed(4) : null,
            buckets: rangos.filter(b => b.n > 0).map(b => ({
                rango: b.label,
                n: b.n,
                predMedia: +(b.sumP / b.n).toFixed(3),
                realTasa: +(b.sumY / b.n).toFixed(3)
            }))
        };
    } catch (e) {
        return { disponible: false, motivo: e.message };
    }
}

/**
 * Audita Paper Trading deduplicado por partido sobre predicciones_ia y
 * observaciones_vivo con cuotas live reales (excluyendo cuotas pre-partido obsoletas
 * y jugadas ya resueltas al momento de emitirse).
 */
function auditarPaperTrading(dbOverride = null, opciones = {}) {
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        const desdeFecha = opciones?.desde !== undefined ? opciones.desde : (dbOverride ? null : FECHA_REINICIO_HISTORIAL);
        const filtroFechaSQL = desdeFecha ? ` AND COALESCE(fecha_analisis, fecha) >= ?` : '';
        const paramsFecha = desdeFecha ? [desdeFecha] : [];
        const aprobadosUnicos = [];
        const edgePositivo = [];
        const vistosPred = new Set();
        let descartadasPorCuotaPrePartido = 0;

        let CON = null;
        try { CON = require('./conocimiento_vivo'); } catch (e) {}

        try {
            const cols = new Set(db.prepare('PRAGMA table_info(predicciones_ia)').all().map(c => c.name));
            const selCuotasJson = cols.has('cuotas_json') ? 'cuotas_json' : 'NULL AS cuotas_json';
            // Seleccionar estrictamente la PRIMERA jugada oficial aprobada por partido (con o sin cuota),
            // para jamás saltar a un snapshot posterior si la primera jugada oficial no tenía cuota live.
            const rows = db.prepare(`
                SELECT partido_id, fecha, fecha_analisis, minuto, mercado, cuota, ${selCuotasJson}, acierto,
                       prob_local, prob_empate, prob_visita, metadata_json, local, visitante
                FROM predicciones_ia
                WHERE y_real IS NOT NULL AND aprobado = 1 AND mercado IS NOT NULL
                  AND acierto IN (0, 1)${filtroFechaSQL}
                ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
            `).all(...paramsFecha);

            for (const r of rows) {
                if (!r.partido_id || vistosPred.has(r.partido_id)) continue;
                let meta = {};
                try { meta = JSON.parse(r.metadata_json || '{}') || {}; } catch (e) {}
                const gMom = meta.golesAlMomento || meta.marcador || null;
                if (CON?.esJugadaYaResueltaAlEmitir && CON.esJugadaYaResueltaAlEmitir(meta.claveJugada, r.mercado, gMom)) {
                    continue;
                }
                // Fija la primera jugada oficial del partido (inmutable: 1 partido = 1 pick oficial)
                vistosPred.add(r.partido_id);
                const cNum = Number(r.cuota);
                if (!(Number.isFinite(cNum) && cNum > 1.01 && cNum <= 15)) continue;
                if (CON?.esCuotaPrePartidoObsoleta && CON.esCuotaPrePartidoObsoleta(r, meta, db)) {
                    descartadasPorCuotaPrePartido++;
                    continue;
                }
                const op = { partidoId: r.partido_id, cuota: cNum, gano: Number(r.acierto) === 1 };
                aprobadosUnicos.push(op);

                const pMkt = resolverProbMercadoPred(r);
                if (Number.isFinite(pMkt) && pMkt > 0) {
                    const ev = pMkt * cNum - 1;
                    if (ev >= 0.03) edgePositivo.push(op);
                }
            }
        } catch (e) {}

        // Cuotas en vivo guardadas en observaciones_vivo
        let totalObsConCuotaLive = 0;
        const liveOps = [];
        try {
            MEMORIA_CASOS.asegurarTablaObservaciones(db);
            const liveRows = db.prepare(`
                SELECT * FROM observaciones_vivo
                WHERE cerrado = 1 AND live_h > 1.01 AND live_d > 1.01 AND live_a > 1.01
                ORDER BY fecha ASC, minuto ASC
            `).all();
            totalObsConCuotaLive = liveRows.length;

            const vistosLive = new Set();
            for (const r of liveRows) {
                if (!r.partido_id || vistosLive.has(r.partido_id) || Number(r.minuto) < 15 || Number(r.minuto) > 82) continue;
                const p3 = MEMORIA_CASOS.predecir1X2ML(r);
                if (!Array.isArray(p3) || p3.length !== 3) continue;
                const resReal = Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
                const cuotas3 = [Number(r.live_h), Number(r.live_d), Number(r.live_a)];
                let mejorK = -1, mejorEV = 0.04;
                for (let k = 0; k < 3; k++) {
                    if (!(cuotas3[k] > 1.05 && cuotas3[k] <= 12)) continue;
                    const ev = p3[k] * cuotas3[k] - 1;
                    if (ev > mejorEV) { mejorEV = ev; mejorK = k; }
                }
                if (mejorK >= 0) {
                    vistosLive.add(r.partido_id);
                    liveOps.push({ partidoId: r.partido_id, cuota: cuotas3[mejorK], gano: resReal === mejorK });
                }
            }
        } catch (e) {}

        return {
            aprobados: calcularSerieFinanciera(aprobadosUnicos),
            descartadasPorCuotaPrePartido,
            edgePositivo: calcularSerieFinanciera(edgePositivo),
            liveConCuotas: {
                observacionesCerradasConCuotaLive: totalObsConCuotaLive,
                ...calcularSerieFinanciera(liveOps)
            }
        };
    } catch (e) {
        return {
            aprobados: calcularSerieFinanciera([]),
            descartadasPorCuotaPrePartido: 0,
            edgePositivo: calcularSerieFinanciera([]),
            liveConCuotas: { observacionesCerradasConCuotaLive: 0, ...calcularSerieFinanciera([]) }
        };
    }
}

function auditarSistemaCompleto(dbOverride = null, modeloOverride = null) {
    return {
        calibracion: evaluarCalibracionWalkForward(dbOverride, modeloOverride),
        paperTrading: auditarPaperTrading(dbOverride)
    };
}

function formatearAuditoriaTexto(audit) {
    if (!audit) return '';
    const lineas = [];
    const cal = audit.calibracion;
    if (cal?.disponible) {
        const b1 = Number.isFinite(cal.brier1X2Modelo) ? ` | Brier 1X2: ${cal.brier1X2Modelo} vs ${cal.brier1X2Baseline}` : '';
        lineas.push(`🎯 <b>Calibración (OOS n=${cal.observacionesTest}):</b> Brier gol ${cal.brierGolModelo} vs Poisson ${cal.brierGolBaseline}${b1}`);
    }
    const pt = audit.paperTrading;
    if (pt?.aprobados?.n > 0) {
        const a = pt.aprobados;
        const signo = a.profitUnidades >= 0 ? '+' : '';
        const avisoMuestra = a.n < 1000 ? ' · muestra pequeña (<1000)' : '';
        lineas.push(`💰 <b>Paper Trading (1 pick/partido con cuota live, n=${a.n}):</b> ${a.ganados}-${a.perdidos} · Balance ${signo}${a.profitUnidades}u · DD max ${a.maxDrawdownUnidades}u${avisoMuestra}`);
        if (pt.edgePositivo?.n >= 5) {
            const ep = pt.edgePositivo;
            const s2 = ep.profitUnidades >= 0 ? '+' : '';
            lineas.push(`📈 <b>Filtro EV positivo (n=${ep.n}):</b> ${ep.ganados}-${ep.perdidos} · Balance ${s2}${ep.profitUnidades}u`);
        }
    }
    if (pt?.liveConCuotas) {
        const lc = pt.liveConCuotas;
        lineas.push(`⏱️ <b>Muestra con cuotas live reales:</b> ${lc.observacionesCerradasConCuotaLive} obs${lc.n > 0 ? ` (${lc.ganados}-${lc.perdidos}, ${lc.profitUnidades >= 0 ? '+' : ''}${lc.profitUnidades}u)` : ' (en acumulación)'}`);
    }
    return lineas.join('\n');
}

function inferirProyeccion1X2(r) {
    const pL = Number(r.prob_local);
    const pE = Number(r.prob_empate);
    const pV = Number(r.prob_visita);
    if (!Number.isFinite(pL) || !Number.isFinite(pE) || !Number.isFinite(pV)) {
        return 'Proyección 1X2';
    }
    const loc = String(r.local || 'Local').trim();
    const vis = String(r.visitante || 'Visita').trim();
    if (pL >= pE && pL >= pV) return `Proyección 1X2: ${loc} (sin apuesta)`;
    if (pV >= pL && pV >= pE) return `Proyección 1X2: ${vis} (sin apuesta)`;
    return 'Proyección 1X2: Empate (sin apuesta)';
}

function clasificarTipoJugada(item) {
    if (!item || !item.operada || !item.mercadoOriginal) return 'Proyección 1X2 (sin apuesta)';
    const m = String(item.mercadoOriginal).toLowerCase();
    if (m.includes('próximo gol') || m.includes('proximo gol')) return 'Próximo Gol';
    if (m.includes('doble oportunidad') || /\b(1x|x2|12)\b/.test(m)) return 'Doble Oportunidad';
    if (m.includes('más de') || m.includes('menos de') || m.includes('over') || m.includes('under')) return 'Over / Under Goles';
    if (m.includes('dnb') || m.includes('sin empate')) return 'Sin Empate (DNB)';
    if (m.includes('empate') && !m.includes('o empate')) return 'Empate';
    if (m.includes('ganador') || m.includes('1x2')) return 'Ganador 1X2';
    return 'Otro Mercado';
}

/**
 * Devuelve todos los pronósticos únicos cerrados (1 por partido: priorizando la
 * primera jugada aprobada si existió, o la primera proyección 1X2 evaluada en el
 * partido), con conteo total de ✅ aciertos y ❌ fallos sea cual sea la jugada.
 */
function obtenerHistorialReciente(limite = 15, dbOverride = null, opciones = {}) {
    const vacio = {
        totalUnicos: 0,
        acertados: 0,
        fallados: 0,
        aprobados: { total: 0, acertados: 0, fallados: 0 },
        usuario: { total: 0, acertados: 0, fallados: 0 },
        centinelaBg: { total: 0, acertados: 0, fallados: 0 },
        soloProyeccion: { total: 0, acertados: 0, fallados: 0 },
        sinVentajaPrevia: { total: 0, acertados: 0, fallados: 0 },
        conVentajaPrevia: { total: 0, acertados: 0, fallados: 0 },
        porTipo: [],
        resumen: calcularSerieFinanciera([]),
        picks: [],
        picksOperadas: [],
        pendientes: []
    };
    try {
        const db = dbOverride || obtenerDBPorDefecto();
        const desdeFecha = opciones?.desde !== undefined ? opciones.desde : (dbOverride ? null : FECHA_REINICIO_HISTORIAL);
        const filtroFechaSQL = desdeFecha ? ` AND COALESCE(fecha_analisis, fecha) >= ?` : '';
        const paramsFecha = desdeFecha ? [desdeFecha] : [];
        let cols = new Set();
        try {
            cols = new Set(db.prepare('PRAGMA table_info(predicciones_ia)').all().map(c => c.name));
        } catch (e) {
            return vacio;
        }
        if (!cols.has('partido_id') || !cols.has('acierto')) return vacio;

        const selLiga = cols.has('liga') ? 'liga' : 'NULL AS liga';
        const selMarc = cols.has('marcador_final') ? 'marcador_final' : 'NULL AS marcador_final';
        const selMeta = cols.has('metadata_json') ? 'metadata_json' : 'NULL AS metadata_json';
        const selCuotasJson = cols.has('cuotas_json') ? 'cuotas_json' : 'NULL AS cuotas_json';
        const selPL = cols.has('prob_local') ? 'prob_local' : 'NULL AS prob_local';
        const selPE = cols.has('prob_empate') ? 'prob_empate' : 'NULL AS prob_empate';
        const selPV = cols.has('prob_visita') ? 'prob_visita' : 'NULL AS prob_visita';

        let CON = null;
        try { CON = require('./conocimiento_vivo'); } catch (e) {}

        const rows = db.prepare(`
            SELECT partido_id, ${selLiga}, fecha, fecha_analisis, minuto,
                   local, visitante, mercado, cuota, ${selCuotasJson}, aprobado, y_real, acierto,
                   ${selPL}, ${selPE}, ${selPV}, ${selMarc}, ${selMeta}
            FROM predicciones_ia
            WHERE y_real IS NOT NULL
              AND (acierto IN (0, 1) OR (aprobado = 1 AND acierto IS NULL AND mercado IS NOT NULL AND mercado <> ''))${filtroFechaSQL}
            ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
        `).all(...paramsFecha);

        // 1 registro representativo por partido: prioriza el primer pick aprobado (no resuelto antes de emitirse); si no hubo, usa la proyección 1X2
        const mapa = new Map();
        for (const r of rows) {
            if (!r.partido_id) continue;
            if (Number(r.aprobado) === 1 && CON?.esJugadaYaResueltaAlEmitir) {
                let m = {};
                try { m = JSON.parse(r.metadata_json || '{}') || {}; } catch (e) {}
                if (CON.esJugadaYaResueltaAlEmitir(m.claveJugada, r.mercado, m.golesAlMomento || m.marcador)) {
                    continue;
                }
            }
            const prev = mapa.get(r.partido_id);
            if (!prev || (Number(prev.aprobado) !== 1 && Number(r.aprobado) === 1)) {
                mapa.set(r.partido_id, r);
            }
        }

        const unicos = [];
        for (const r of mapa.values()) {
            let marcador = r.marcador_final || null;
            let meta = {};
            if (r.metadata_json) {
                try {
                    meta = JSON.parse(r.metadata_json) || {};
                    if (!marcador && meta.marcadorFinal) marcador = meta.marcadorFinal;
                } catch (e) {}
            }
            const cuotaNum = Number(r.cuota);
            const esObsoleta = Boolean(CON?.esCuotaPrePartidoObsoleta && CON.esCuotaPrePartidoObsoleta(r, meta, db));
            const tieneCuota = Number.isFinite(cuotaNum) && cuotaNum > 1.01 && cuotaNum <= 15 && !esObsoleta;
            const operada = Number(r.aprobado) === 1 && Boolean(r.mercado);
            const esNula = operada && (r.acierto === null || r.acierto === undefined) && (r.y_real !== null && r.y_real !== undefined);
            const gano = !esNula && Number(r.acierto) === 1;
            const gMomL = Number(meta.golesAlMomento?.local ?? meta.marcador?.local);
            const gMomV = Number(meta.golesAlMomento?.visitante ?? meta.golesAlMomento?.visita ?? meta.marcador?.visitante ?? meta.marcador?.visita);
            const clJ = String(meta.claveJugada || '');
            const conVentajaPrevia = operada && Number.isFinite(gMomL) && Number.isFinite(gMomV) && (
                ((clJ === 'L' || clJ === '1X' || clJ === 'DNB_L') && gMomL > gMomV) ||
                ((clJ === 'V' || clJ === 'X2' || clJ === 'DNB_V') && gMomV > gMomL)
            );

            const mercadoOriginal = operada ? String(r.mercado) : null;
            const mostradoAlUsuario = Boolean(meta.mostradoAlUsuario);
            const origenTag = meta.origenUsuario || meta.origen || null;
            const item = {
                partidoId: r.partido_id,
                liga: r.liga || '',
                fecha: r.fecha_analisis || r.fecha || '',
                minuto: Number.isFinite(Number(r.minuto)) ? Number(r.minuto) : null,
                local: String(r.local || 'Local').trim(),
                visitante: String(r.visitante || 'Visita').trim(),
                mercadoOriginal,
                mercado: mercadoOriginal || inferirProyeccion1X2(r),
                operada,
                mostradoAlUsuario,
                origen: origenTag,
                conVentajaPrevia,
                cuota: tieneCuota ? Number(cuotaNum.toFixed(2)) : null,
                esNula,
                gano,
                netUnidades: (operada && tieneCuota) ? (esNula ? 0 : Number((gano ? (cuotaNum - 1) : -1).toFixed(2))) : null,
                marcadorFinal: marcador
            };
            item.tipo = clasificarTipoJugada(item);
            unicos.push(item);
        }

        unicos.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));

        let acertados = 0, fallados = 0, nulas = 0;
        const aprobados = { total: 0, acertados: 0, fallados: 0, nulas: 0 };
        const usuarioStats = { total: 0, acertados: 0, fallados: 0, nulas: 0 };
        const centinelaBgStats = { total: 0, acertados: 0, fallados: 0, nulas: 0 };
        const soloProyeccion = { total: 0, acertados: 0, fallados: 0 };
        const sinVentajaPrevia = { total: 0, acertados: 0, fallados: 0 };
        const conVentajaPreviaStats = { total: 0, acertados: 0, fallados: 0 };
        const mapaTipos = new Map();

        for (const u of unicos) {
            if (u.esNula) {
                nulas++;
                if (u.operada) {
                    aprobados.nulas++;
                    const oGrp = u.mostradoAlUsuario ? usuarioStats : centinelaBgStats;
                    oGrp.nulas++;
                }
                continue;
            }
            if (u.gano) acertados++;
            else fallados++;

            const grp = u.operada ? aprobados : soloProyeccion;
            grp.total++;
            if (u.gano) grp.acertados++;
            else grp.fallados++;

            if (u.operada) {
                const vGrp = u.conVentajaPrevia ? conVentajaPreviaStats : sinVentajaPrevia;
                vGrp.total++;
                if (u.gano) vGrp.acertados++;
                else vGrp.fallados++;

                const oGrp = u.mostradoAlUsuario ? usuarioStats : centinelaBgStats;
                oGrp.total++;
                if (u.gano) oGrp.acertados++;
                else oGrp.fallados++;
            }

            if (!mapaTipos.has(u.tipo)) mapaTipos.set(u.tipo, { tipo: u.tipo, total: 0, acertados: 0, fallados: 0 });
            const st = mapaTipos.get(u.tipo);
            st.total++;
            if (u.gano) st.acertados++;
            else st.fallados++;
        }

        // Jugadas oficiales en curso o pendientes de cierre (y_real IS NULL), 1 por partido
        const pendientes = [];
        try {
            const pendRows = db.prepare(`
                SELECT partido_id, ${selLiga}, fecha, fecha_analisis, minuto,
                       local, visitante, mercado, cuota, ${selCuotasJson}, ${selMeta}
                FROM predicciones_ia
                WHERE y_real IS NULL AND aprobado = 1 AND mercado IS NOT NULL AND mercado <> ''${filtroFechaSQL}
                ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
            `).all(...paramsFecha);
            const mapaPend = new Map();
            for (const pr of pendRows) {
                if (!pr.partido_id || mapa.has(pr.partido_id) || mapaPend.has(pr.partido_id)) continue;
                mapaPend.set(pr.partido_id, pr);
            }
            for (const pr of mapaPend.values()) {
                let metaP = {};
                try { metaP = JSON.parse(pr.metadata_json || '{}') || {}; } catch (e) {}
                const cNum = Number(pr.cuota);
                const esObs = Boolean(CON?.esCuotaPrePartidoObsoleta && CON.esCuotaPrePartidoObsoleta(pr, metaP, db));
                const tieneC = Number.isFinite(cNum) && cNum > 1.01 && cNum <= 15 && !esObs;
                pendientes.push({
                    partidoId: pr.partido_id,
                    liga: pr.liga || '',
                    fecha: pr.fecha_analisis || pr.fecha || '',
                    minuto: Number.isFinite(Number(pr.minuto)) ? Number(pr.minuto) : null,
                    local: String(pr.local || 'Local').trim(),
                    visitante: String(pr.visitante || 'Visita').trim(),
                    mercado: String(pr.mercado),
                    cuota: tieneC ? Number(cNum.toFixed(2)) : null,
                    mostradoAlUsuario: Boolean(metaP.mostradoAlUsuario),
                    origen: metaP.origenUsuario || metaP.origen || null
                });
            }
            pendientes.sort((a, b) => {
                const uDiff = (b.mostradoAlUsuario ? 1 : 0) - (a.mostradoAlUsuario ? 1 : 0);
                if (uDiff !== 0) return uDiff;
                return String(b.fecha).localeCompare(String(a.fecha));
            });
        } catch (e) {}

        const porTipo = [...mapaTipos.values()].sort((a, b) => b.total - a.total);
        const opsFin = unicos.filter(u => u.operada && !u.esNula && u.cuota !== null);
        const resumen = calcularSerieFinanciera(opsFin);
        const topN = Math.max(1, Number(limite) || 15);
        const picks = unicos.slice(-topN).reverse();
        const picksOperadas = unicos.filter(u => u.operada).slice(-topN).reverse();

        return {
            totalUnicos: unicos.length,
            acertados,
            fallados,
            nulas,
            aprobados,
            usuario: usuarioStats,
            centinelaBg: centinelaBgStats,
            soloProyeccion,
            sinVentajaPrevia,
            conVentajaPrevia: conVentajaPreviaStats,
            porTipo,
            resumen,
            picks,
            picksOperadas,
            pendientes: pendientes.slice(0, 10)
        };
    } catch (e) {
        return vacio;
    }
}

/**
 * Formatea el historial completo de pronósticos (todas las jugadas y proyecciones)
 * en HTML limpio para Telegram (sin % ni @), marcando ✅ acierto y ❌ fallo.
 */
function formatearHistorialTexto(hist) {
    const pendientes = Array.isArray(hist?.pendientes) ? hist.pendientes : [];
    const etiquetaOrigen = (p) => {
        if (p.mostradoAlUsuario) {
            return p.origen === 'RADAR' ? ' [Radar]' : ' [Chat]';
        }
        if (p.origen === 'CENTINELA') return ' [Auto]';
        return '';
    };

    if (!hist || ((!Array.isArray(hist.picks) || hist.picks.length === 0) && pendientes.length === 0)) {
        return `📋 <b>HISTORIAL DE PRONÓSTICOS</b>\n\n` +
               `✅ <b>Acertados:</b> 0  |  ❌ <b>Fallados:</b> 0  (reiniciado)\n\n` +
               `<i>Historial limpio desde cero bajo el motor predictor puro (sin caza de cuotas ni ventaja previa).</i>\n` +
               `Usa <b>/radar</b> o consulta un partido en vivo para empezar a registrar los nuevos pronósticos al cierre.`;
    }

    const r = hist.resumen || calcularSerieFinanciera([]);
    const signoBal = r.profitUnidades >= 0 ? '+' : '';
    const hayOperadas = (hist.aprobados?.total || 0) > 0;
    const aciertosMostrados = hayOperadas ? hist.aprobados.acertados : hist.acertados;
    const fallosMostrados = hayOperadas ? hist.aprobados.fallados : hist.fallados;
    const totalMostrado = hayOperadas ? hist.aprobados.total : hist.totalUnicos;
    const finTxt = (hayOperadas && r.n > 0) ? ` · 💰 ${signoBal}${r.profitUnidades}u` : '';

    const nulasMostradas = hayOperadas ? (hist.aprobados?.nulas || 0) : (hist.nulas || 0);
    const nulaTxt = nulasMostradas > 0 ? `  |  ⚪ <b>Nulas (reembolso):</b> ${nulasMostradas}` : '';
    const lineas = [
        `📋 <b>HISTORIAL DE PRONÓSTICOS</b>`,
        `✅ <b>Acertados:</b> ${aciertosMostrados}  |  ❌ <b>Fallados:</b> ${fallosMostrados}${nulaTxt}  (${totalMostrado} ${hayOperadas ? 'jugadas recomendadas' : 'partidos'})${finTxt}`
    ];

    if (hist.usuario?.total > 0) {
        lineas.push(`👤 <b>Mostradas en /radar o chat:</b> ✅ ${hist.usuario.acertados} / ❌ ${hist.usuario.fallados}${hist.centinelaBg?.total > 0 ? ` · Auto: ✅ ${hist.centinelaBg.acertados} / ❌ ${hist.centinelaBg.fallados}` : ''}`);
    }
    if (hist.sinVentajaPrevia?.total > 0) {
        lineas.push(`⚡ <b>Sin ventaja previa (empate/abajo/goles):</b> ✅ ${hist.sinVentajaPrevia.acertados} / ❌ ${hist.sinVentajaPrevia.fallados}`);
    }
    if (hist.conVentajaPrevia?.total > 0) {
        lineas.push(`📌 <b>Con ventaja previa en marcador:</b> ✅ ${hist.conVentajaPrevia.acertados} / ❌ ${hist.conVentajaPrevia.fallados}`);
    }
    if (hist.soloProyeccion?.total > 0) {
        lineas.push(`🔭 <b>Proyecciones 1X2 (sin apuesta):</b> ✅ ${hist.soloProyeccion.acertados} / ❌ ${hist.soloProyeccion.fallados}`);
    }
    if (Array.isArray(hist.porTipo) && hist.porTipo.length > 0) {
        const tiposFiltrados = hayOperadas ? hist.porTipo.filter(t => !t.tipo.includes('sin apuesta')) : hist.porTipo;
        if (tiposFiltrados.length) {
            lineas.push(`📊 <b>Por jugada:</b> ${tiposFiltrados.map(t => `${t.tipo} (${t.acertados}✅/${t.fallados}❌)`).join(' · ')}`);
        }
    }

    if (pendientes.length > 0) {
        lineas.push(``, `⏳ <b>En curso / pendientes de cierre (${pendientes.length}):</b>`);
        pendientes.slice(0, 6).forEach((p, idx) => {
            const minTxt = p.minuto !== null ? ` · min ${p.minuto}'` : '';
            const mktLimpio = String(p.mercado || '').replace(/%/g, 'pct').replace(/\s*@\s*/g, ' en ').replace(/\s{2,}/g, ' ').trim();
            const parTxt = `${String(p.local).replace(/@/g, '').trim()} vs ${String(p.visitante).replace(/@/g, '').trim()}`;
            const cuotaTxt = p.cuota !== null ? ` · Cuota ${Number(p.cuota).toFixed(2)}` : '';
            lineas.push(`${idx + 1}. <b>${parTxt}</b>${etiquetaOrigen(p)} — ${mktLimpio}${minTxt}${cuotaTxt}`);
        });
    }

    const listaPicks = hayOperadas
        ? (Array.isArray(hist.picksOperadas) && hist.picksOperadas.length ? hist.picksOperadas : hist.picks.filter(p => p.operada))
        : hist.picks;
    if (listaPicks.length > 0) {
        lineas.push(``, `📌 <b>Últimos ${listaPicks.length} pronósticos cerrados:</b>`);

        listaPicks.forEach((p, idx) => {
            const ico = p.esNula ? '⚪' : (p.gano ? '✅' : '❌');
            const minTxt = p.minuto !== null ? ` · min ${p.minuto}'` : '';
            const marcTxt = p.marcadorFinal ? ` (${p.marcadorFinal})` : '';
            const mktLimpio = String(p.mercado || '').replace(/%/g, 'pct').replace(/\s*@\s*/g, ' en ').replace(/\s{2,}/g, ' ').trim();
            const parTxt = `${String(p.local).replace(/@/g, '').trim()} vs ${String(p.visitante).replace(/@/g, '').trim()}`;
            const extraCuota = p.esNula
                ? ' · Reembolso (Nula)'
                : (p.cuota !== null
                    ? ` · Cuota ${Number(p.cuota).toFixed(2)}${p.netUnidades !== null ? ` · <b>${p.netUnidades >= 0 ? '+' : ''}${Number(p.netUnidades).toFixed(2)}u</b>` : ''}`
                    : '');
            lineas.push(
                `${idx + 1}. ${ico} <b>${parTxt}</b>${marcTxt}${etiquetaOrigen(p)}\n` +
                `   🎯 ${mktLimpio}${minTxt}${extraCuota}`
            );
        });
    }

    return lineas.join('\n');
}

/**
 * Informe profesional de historial 100% DEL USUARIO con tabla alineada (<pre>),
 * separando En Vivo (/radar, Alertas, Chat) y Pre-partido (/hoy), ocultando
 * totalmente los escaneos internos [Auto] y proyecciones sin apuesta.
 */
function formatearInformeUsuario(histVivo, resumenPrevia = null, { filtro = 'todos' } = {}) {
    const modo = String(filtro || 'todos').toLowerCase();
    const limpiar = s => String(s || '')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1')
        .replace(/@/g, '')
        .replace(/1\.er/gi, '1er')
        .replace(/\s{2,}/g, ' ')
        .trim();
    const trunc = (s, max) => {
        const t = limpiar(s);
        return t.length > max ? t.slice(0, max) : t;
    };
    const sinAcento = s => limpiar(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const equipoCorto = (nombre, max = 6) => {
        const raw = sinAcento(nombre);
        if (/^Manchester City$/i.test(raw)) return trunc('ManCity', max);
        if (/^Manchester United$/i.test(raw)) return trunc('ManUtd', max);
        if (/^Real Madrid$/i.test(raw)) return trunc('Madrid', max);
        if (/^Real Betis$/i.test(raw)) return trunc('Betis', max);
        const l = raw
            .replace(/^(FC|CF|AC|SC|AS|CD|CA|UD|SD|FK|SK|NK|BK|IF|SV|RB)\s+/i, '')
            .replace(/\s+(FC|CF|SC|United|City|Rotterdam|Eindhoven|Town|Athletic|North End|Wanderers|Linz|Athens|Bratislava)$/i, '')
            .trim();
        return trunc(l || raw || '-', max);
    };
    const parCorto = (loc, vis) => `${equipoCorto(loc, 6)}-${equipoCorto(vis, 6)}`;
    const mercadoCorto = (m) => {
        const s = sinAcento(m);
        if (/mas de ([\d.]+)/i.test(s)) return `Mas ${s.match(/mas de ([\d.]+)/i)[1]}`;
        if (/menos de ([\d.]+)/i.test(s)) return `Men ${s.match(/menos de ([\d.]+)/i)[1]}`;
        if (/\bha\b|handicap asiatico/i.test(s)) {
            const mHa = s.match(/\(([+-]?[\d.]+)\s*(?:ha|handicap)/i);
            const eq = s.split(/\s*\(/)[0];
            return `${equipoCorto(eq, 5)} ${mHa ? mHa[1] : 'HA'}`;
        }
        if (/anota mas de 0\.5|al menos 1 gol/i.test(s)) {
            const eq = s.split(/\s+anota\b/i)[0];
            return `${equipoCorto(eq, 5)} +0.5`;
        }
        if (/doble oportunidad 1x|o empate \(1x\)/i.test(s)) {
            const eq = s.split(/\s+o empate/i)[0];
            return `${equipoCorto(eq, 7)} 1X`;
        }
        if (/doble oportunidad x2|o empate \(x2\)/i.test(s)) {
            const eq = s.split(/\s+o empate/i)[0];
            return `${equipoCorto(eq, 7)} X2`;
        }
        if (/sin empate|dnb/i.test(s)) {
            const eq = s.split(/\s*[\(\-—]/)[0];
            return `${equipoCorto(eq, 6)} DNB`;
        }
        return trunc(s, 10);
    };
    // Tabla ASCII pura (<= 35 caracteres de ancho): alineación perfecta en Telegram Web y móvil sin saltos ni desfasajes
    const construirTablaAscii = (headers, rows, anchosFijos) => {
        const anchos = headers.map((h, col) =>
            Math.max(anchosFijos[col] || h.length, h.length, ...rows.map(r => String(r[col] ?? '').length))
        );
        const sep = anchos.map(w => '-'.repeat(w)).join('-+-');
        const linea = (vals) => vals.map((v, col) => String(v ?? '').padEnd(anchos[col])).join(' | ');
        return [linea(headers), sep, ...rows.map(r => linea(r))].join('\n');
    };
    const tasaTxt = (g, p) => (g + p > 0 ? `${Math.round((g / (g + p)) * 100)}/100` : '-');

    const picksVivoAll = Array.isArray(histVivo?.picksOperadas)
        ? histVivo.picksOperadas
        : (Array.isArray(histVivo?.picks) ? histVivo.picks.filter(p => p.operada) : []);
    // Estrictamente SOLO jugadas que el usuario pidió (/radar, /alertas o chat) — CERO [Auto]
    const picksVivo = picksVivoAll.filter(p => p.mostradoAlUsuario);
    const pendVivo = (Array.isArray(histVivo?.pendientes) ? histVivo.pendientes : []).filter(p => p.mostradoAlUsuario);

    const vG = Number(histVivo?.usuario?.acertados) || 0;
    const vP = Number(histVivo?.usuario?.fallados) || 0;
    const vNul = Number(histVivo?.usuario?.nulas) || 0;

    const hG = Number(resumenPrevia?.jugadaG) || 0;
    const hP = Number(resumenPrevia?.jugadaP) || 0;
    const picksHoy = Array.isArray(resumenPrevia?.ultimos) ? resumenPrevia.ultimos : [];
    const pendHoy = Array.isArray(resumenPrevia?.pendientes) ? resumenPrevia.pendientes : [];

    const titulo = modo === 'radar'
        ? '📋 <b>MI HISTORIAL DE PRONÓSTICOS · RADAR EN VIVO</b>'
        : (modo === 'hoy' ? '📋 <b>MI HISTORIAL DE PRONÓSTICOS · PRE-PARTIDO</b>' : '📋 <b>MI HISTORIAL DE PRONÓSTICOS</b>');
    const partes = [titulo, ''];

    // TABLA 1 (SOLO CERRADOS): PRONÓSTICOS PRE-PARTIDO (/hoy) — CERO pendientes mezclados
    if (modo !== 'radar') {
        const limH = modo === 'hoy' ? 12 : 6;
        const filasHoy = [];
        for (const u of picksHoy.slice(0, limH)) {
            const est = Number(u.acierto_jugada) === 1 ? 'OK' : 'X';
            const marc = (u.goles_l !== null && u.goles_v !== null) ? `${u.goles_l}-${u.goles_v}` : '';
            filasHoy.push([parCorto(u.local, u.visitante), mercadoCorto(u.mercado), marc ? `${est} ${marc}` : est]);
        }
        if (!filasHoy.length) {
            filasHoy.push(['Sin cerradas', '-', '-']);
        }
        const tablaHoy = construirTablaAscii(['Partido', 'Jugada', 'Res'], filasHoy, [13, 10, 6]);
        partes.push(
            `📅 <b>HISTORIAL · PRE-PARTIDO (/hoy)</b>`,
            `📊 <b>Pre-partido:</b> OK <b>${hG}</b> · Fallos <b>${hP}</b> · Tasa <b>${tasaTxt(hG, hP)}</b>`,
            `<pre>\n${tablaHoy}\n</pre>`
        );
    }

    // TABLA 2 (SOLO CERRADOS): RADAR EN VIVO (solo lo que pediste, cero [Auto], cero pendientes)
    if (modo !== 'hoy') {
        if (partes.length > 2) partes.push('');
        const limV = modo === 'radar' ? 12 : 6;
        const filasVivo = [];
        for (const p of picksVivo.slice(0, limV)) {
            const est = p.esNula ? 'NUL' : (p.gano ? 'OK' : 'X');
            const marc = p.marcadorFinal ? sinAcento(p.marcadorFinal).replace(/\s+/g, '') : '';
            filasVivo.push([parCorto(p.local, p.visitante), mercadoCorto(p.mercado), marc ? `${est} ${marc}` : est]);
        }
        if (!filasVivo.length) {
            filasVivo.push(['Sin cerradas', '-', '-']);
        }
        const tablaVivo = construirTablaAscii(['Partido', 'Jugada', 'Res'], filasVivo, [13, 10, 6]);
        const notaNula = vNul > 0 ? ` · Nulas ${vNul}` : '';
        partes.push(
            `📡 <b>HISTORIAL · RADAR EN VIVO (tuyas)</b>`,
            `📊 <b>Radar En Vivo:</b> OK <b>${vG}</b> · Fallos <b>${vP}</b> · Tasa <b>${tasaTxt(vG, vP)}</b>${notaNula}`,
            `<pre>\n${tablaVivo}\n</pre>`
        );
    }

    if (modo === 'todos') {
        try {
            const tkRes = !process.env.NODE_TEST_CONTEXT ? require('../base_datos_quant').obtenerResumenTickets(5) : null;
            const tot = tkRes?.totales;
            if (tot && (tot.ganados + tot.perdidos + tot.push + tot.pendientes) > 0) {
                const sigPl = tot.plTotal >= 0 ? '+' : '';
                partes.push(
                    ``,
                    `🎟️ <b>TICKETS COMBINADOS</b> · OK <b>${tot.ganados}</b> · Fallos <b>${tot.perdidos}</b> · Pend <b>${tot.pendientes}</b> · ROI <b>${tot.roiPct >= 0 ? '+' : ''}${tot.roiPct} pct</b> (${sigPl}${tot.plTotal})`
                );
            }
        } catch (_) {}
        if (Number.isFinite(Number(resumenPrevia?.clvMedioPct)) && (resumenPrevia?.clvN || 0) > 0) {
            const clvVal = Number(resumenPrevia.clvMedioPct);
            partes.push(`📉 <b>CLV vs Cierre:</b> <b>${clvVal >= 0 ? '+' : ''}${clvVal} pct</b> (${resumenPrevia.clvN} partidos medidos)`);
        }
        partes.push(`<i>En curso: /encurso · Banca: /banca · Filtros: /historial hoy · /historial radar</i>`);
        partes.push(`<i>Descargar completo: /historialdoc · /historialdoc hoy · /historialdoc mes · /historialdoc YYYY-MM-DD</i>`);
    }
    return partes.join('\n');
}

function fechaLocalISO(fechaInput, now = new Date()) {
    if (!fechaInput) return '';
    const s = String(fechaInput).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) {
        const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
        return m ? m[1] : '';
    }
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
}

function fechaHoraLocalLegible(fechaInput) {
    if (!fechaInput) return '-';
    const s = String(fechaInput).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s.slice(0, 16);
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${y}-${mo}-${da} ${hh}:${mm}`;
}

function parsearSolicitudDocumentoHistorial(texto, now = new Date()) {
    const raw = String(texto || '').trim();
    if (!raw) return null;
    const esCmdDoc = /^\/?(historialdoc|historialcsv)\b/i.test(raw);
    const esHistorial = /^\/?(historial|paper|pronosticos|aciertos)\b/i.test(raw);
    if (!esCmdDoc && !esHistorial) return null;

    const tienePalabraDoc = /\b(doc|documento|exportar|descargar|archivo|csv|html|mes|ayer|\d{4}-\d{2}(?:-\d{2})?)\b/i.test(raw);
    if (!esCmdDoc && !tienePalabraDoc) return null;

    const formato = (/^\/?historialcsv\b/i.test(raw) || /\bcsv\b/i.test(raw)) ? 'csv' : 'html';
    let filtro = 'todos';
    if (/\b(radar|vivo)\b/i.test(raw)) filtro = 'radar';
    else if (/\b(previa)\b/i.test(raw)) filtro = 'hoy';
    else if (/\bhoy\b/i.test(raw) && /\b(radar|vivo)\b/i.test(raw)) filtro = 'todos';

    const mFecha = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    const mMes = raw.match(/\b(\d{4}-\d{2})\b/);
    let periodo = 'todos';
    let etiquetaPeriodo = 'Completo';

    const hoyStr = fechaLocalISO(now.toISOString(), now);
    if (mFecha) {
        periodo = mFecha[1];
        etiquetaPeriodo = mFecha[1];
    } else if (mMes) {
        periodo = mMes[1];
        etiquetaPeriodo = mMes[1];
    } else if (/\bayer\b/i.test(raw)) {
        const ayer = new Date(now.getTime() - 86400000);
        periodo = fechaLocalISO(ayer.toISOString(), ayer);
        etiquetaPeriodo = `${periodo} (Ayer)`;
    } else if (/\bhoy\b/i.test(raw)) {
        periodo = hoyStr;
        etiquetaPeriodo = `${periodo} (Hoy)`;
    } else if (/\bmes\b/i.test(raw)) {
        periodo = hoyStr.slice(0, 7);
        etiquetaPeriodo = `${periodo} (Mes actual)`;
    }

    return { esDocumento: true, periodo, etiquetaPeriodo, formato, filtro };
}

function escaparHtml(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escaparCsv(s) {
    const val = String(s ?? '').replace(/\r?\n/g, ' ').trim();
    if (/[",;\n]/.test(val)) return `"${val.replace(/"/g, '""')}"`;
    return val;
}

function generarDocumentoHistorial({
    periodo = 'todos',
    etiquetaPeriodo = 'Completo',
    formato = 'html',
    filtro = 'todos',
    dbOverride = null,
    desde = undefined
} = {}) {
    const histVivo = obtenerHistorialReciente(10000, dbOverride, { desde });
    let previa = { ultimos: [] };
    try {
        previa = require('./previa_aprendizaje').resumenPreviaAuditoria(10000, dbOverride, { desde });
    } catch (e) {}

    const coincidePeriodo = (fechaVal) => {
        if (!periodo || periodo === 'todos') return true;
        const f = fechaLocalISO(fechaVal);
        if (!f) return false;
        return periodo.length === 7 ? f.startsWith(periodo) : f === periodo;
    };

    const picksVivoAll = Array.isArray(histVivo?.picksOperadas)
        ? histVivo.picksOperadas
        : (Array.isArray(histVivo?.picks) ? histVivo.picks.filter(p => p.operada) : []);
    const vivoFiltrado = (filtro === 'hoy')
        ? []
        : picksVivoAll.filter(p => p.mostradoAlUsuario && coincidePeriodo(p.fecha));

    const previaRaw = Array.isArray(previa?.ultimos) ? previa.ultimos : [];
    const previaFiltrado = (filtro === 'radar')
        ? []
        : previaRaw.filter(u => coincidePeriodo(u.fecha));

    const calcResumen = (items, esVivo) => {
        let ok = 0, fallos = 0, nulas = 0;
        for (const it of items) {
            if (esVivo) {
                if (it.esNula) nulas++;
                else if (it.gano) ok++;
                else fallos++;
            } else {
                if (Number(it.acierto_jugada) === 1) ok++;
                else fallos++;
            }
        }
        const tot = ok + fallos;
        const tasa = tot > 0 ? `${Math.round((ok / tot) * 100)}/100` : '-';
        return { ok, fallos, nulas, total: items.length, tasa };
    };

    const resPrevia = calcResumen(previaFiltrado, false);
    const resVivo = calcResumen(vivoFiltrado, true);
    const slugPeriodo = String(periodo || 'todos').replace(/[^a-zA-Z0-9_-]/g, '_');
    const ext = formato === 'csv' ? 'csv' : 'html';
    const nombreArchivo = `historial_${slugPeriodo}.${ext}`;

    if (formato === 'csv') {
        const lineas = ['Seccion,Fecha,Liga,Local,Visitante,Jugada,Cuota,Marcador,Resultado'];
        for (const u of previaFiltrado) {
            const marc = (u.goles_l !== null && u.goles_v !== null) ? `${u.goles_l}-${u.goles_v}` : '';
            const res = Number(u.acierto_jugada) === 1 ? 'OK' : 'FALLO';
            lineas.push([
                'Pre-partido (/hoy)',
                fechaHoraLocalLegible(u.fecha),
                u.liga || '',
                u.local || '',
                u.visitante || '',
                u.mercado || '',
                u.cuota ? Number(u.cuota).toFixed(2) : '',
                marc,
                res
            ].map(escaparCsv).join(','));
        }
        for (const p of vivoFiltrado) {
            const res = p.esNula ? 'NULA' : (p.gano ? 'OK' : 'FALLO');
            lineas.push([
                'Radar En Vivo',
                fechaHoraLocalLegible(p.fecha),
                p.liga || '',
                p.local || '',
                p.visitante || '',
                p.mercado || '',
                p.cuota ? Number(p.cuota).toFixed(2) : '',
                p.marcadorFinal || '',
                res
            ].map(escaparCsv).join(','));
        }
        const contenido = '\uFEFF' + lineas.join('\r\n');
        const caption = `📄 <b>Historial CSV (${escaparHtml(etiquetaPeriodo)})</b>\nPre-partido: OK ${resPrevia.ok} · Fallos ${resPrevia.fallos} · Tasa ${resPrevia.tasa}\nRadar En Vivo: OK ${resVivo.ok} · Fallos ${resVivo.fallos} · Tasa ${resVivo.tasa}`;
        return {
            nombreArchivo,
            mimeType: 'text/csv; charset=utf-8',
            contenido,
            totalPrevia: previaFiltrado.length,
            totalVivo: vivoFiltrado.length,
            resumenPrevia: resPrevia,
            resumenVivo: resVivo,
            caption
        };
    }

    const renderFilasPrevia = previaFiltrado.length
        ? previaFiltrado.map(u => {
            const ok = Number(u.acierto_jugada) === 1;
            const marc = (u.goles_l !== null && u.goles_v !== null) ? `${u.goles_l}-${u.goles_v}` : '-';
            const cuota = u.cuota ? Number(u.cuota).toFixed(2) : '-';
            return `<tr>
                <td>${escaparHtml(fechaHoraLocalLegible(u.fecha))}</td>
                <td>${escaparHtml(u.local || '-')} vs ${escaparHtml(u.visitante || '-')}</td>
                <td>${escaparHtml(u.mercado || '-')}</td>
                <td>${escaparHtml(cuota)}</td>
                <td>${escaparHtml(marc)}</td>
                <td><span class="badge ${ok ? 'ok' : 'fail'}">${ok ? 'OK' : 'FALLO'}</span></td>
            </tr>`;
        }).join('\n')
        : '<tr><td colspan="6" class="empty">Sin pronósticos cerrados en este período.</td></tr>';

    const renderFilasVivo = vivoFiltrado.length
        ? vivoFiltrado.map(p => {
            const cls = p.esNula ? 'nul' : (p.gano ? 'ok' : 'fail');
            const lbl = p.esNula ? 'NULA' : (p.gano ? 'OK' : 'FALLO');
            const cuota = p.cuota ? Number(p.cuota).toFixed(2) : '-';
            return `<tr>
                <td>${escaparHtml(fechaHoraLocalLegible(p.fecha))}</td>
                <td>${escaparHtml(p.liga || '-')}</td>
                <td>${escaparHtml(p.local || '-')} vs ${escaparHtml(p.visitante || '-')}</td>
                <td>${escaparHtml(p.mercado || '-')}</td>
                <td>${escaparHtml(cuota)}</td>
                <td>${escaparHtml(p.marcadorFinal || '-')}</td>
                <td><span class="badge ${cls}">${lbl}</span></td>
            </tr>`;
        }).join('\n')
        : '<tr><td colspan="7" class="empty">Sin jugadas cerradas en este período.</td></tr>';

    const contenido = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Historial de Pronósticos - ${escaparHtml(etiquetaPeriodo)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
  .wrap { max-width: 1100px; margin: 0 auto; }
  h1 { margin: 0 0 6px; font-size: 22px; color: #f8fafc; }
  .sub { color: #94a3b8; font-size: 14px; margin-bottom: 20px; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; margin-bottom: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 14px 16px; }
  .card h2 { margin: 0 0 6px; font-size: 14px; color: #94a3b8; text-transform: uppercase; letter-spacing: .04em; }
  .card .stat { font-size: 18px; font-weight: 700; color: #f8fafc; }
  .section-title { margin: 26px 0 10px; font-size: 17px; color: #f8fafc; }
  .table-wrap { overflow-x: auto; background: #1e293b; border: 1px solid #334155; border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid #334155; }
  th { background: #0f172a; color: #94a3b8; font-weight: 600; white-space: nowrap; }
  tr:last-child td { border-bottom: none; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .badge.ok { background: #064e3b; color: #34d399; }
  .badge.fail { background: #7f1d1d; color: #fca5a5; }
  .badge.nul { background: #334155; color: #cbd5e1; }
  .empty { text-align: center; color: #94a3b8; padding: 18px; }
  @media print { body { background: #fff; color: #111; } .card, .table-wrap, th { background: #fff; color: #111; border-color: #ccc; } }
</style>
</head>
<body>
<div class="wrap">
  <h1>Historial Completo de Pronósticos</h1>
  <div class="sub">Período: <strong>${escaparHtml(etiquetaPeriodo)}</strong> · Generado: ${escaparHtml(fechaHoraLocalLegible(new Date().toISOString()))}</div>
  <div class="cards">
    <div class="card">
      <h2>Pre-partido (/hoy)</h2>
      <div class="stat">OK ${resPrevia.ok} · Fallos ${resPrevia.fallos} · Tasa ${resPrevia.tasa}</div>
    </div>
    <div class="card">
      <h2>Radar En Vivo (tuyas)</h2>
      <div class="stat">OK ${resVivo.ok} · Fallos ${resVivo.fallos}${resVivo.nulas ? ` · Nulas ${resVivo.nulas}` : ''} · Tasa ${resVivo.tasa}</div>
    </div>
  </div>
  ${filtro !== 'radar' ? `<h2 class="section-title">Pre-partido (/hoy) — ${previaFiltrado.length} registros</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Fecha</th><th>Partido</th><th>Jugada</th><th>Cuota</th><th>Marcador</th><th>Resultado</th></tr></thead>
    <tbody>${renderFilasPrevia}</tbody>
  </table></div>` : ''}
  ${filtro !== 'hoy' ? `<h2 class="section-title">Radar En Vivo (tuyas) — ${vivoFiltrado.length} registros</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Fecha</th><th>Liga</th><th>Partido</th><th>Jugada</th><th>Cuota</th><th>Marcador</th><th>Resultado</th></tr></thead>
    <tbody>${renderFilasVivo}</tbody>
  </table></div>` : ''}
</div>
</body>
</html>`;

    const caption = `📄 <b>Historial completo (${escaparHtml(etiquetaPeriodo)})</b>\nPre-partido: OK ${resPrevia.ok} · Fallos ${resPrevia.fallos} · Tasa ${resPrevia.tasa}\nRadar En Vivo: OK ${resVivo.ok} · Fallos ${resVivo.fallos} · Tasa ${resVivo.tasa}`;
    return {
        nombreArchivo,
        mimeType: 'text/html; charset=utf-8',
        contenido,
        totalPrevia: previaFiltrado.length,
        totalVivo: vivoFiltrado.length,
        resumenPrevia: resPrevia,
        resumenVivo: resVivo,
        caption
    };
}

/**
 * Comando separado /encurso: muestra EXCLUSIVAMENTE jugadas activas/pendientes
 * del usuario en 2 tablas ASCII separadas (Pre-partido y Radar En Vivo), cero cerradas y cero [Auto].
 */
function formatearEnCursoUsuario(histVivo, resumenPrevia = null, { filtro = 'todos' } = {}) {
    const modo = String(filtro || 'todos').toLowerCase();
    const limpiar = s => String(s || '')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1')
        .replace(/@/g, '')
        .replace(/1\.er/gi, '1er')
        .replace(/\s{2,}/g, ' ')
        .trim();
    const sinAcento = s => limpiar(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const trunc = (s, max) => {
        const t = sinAcento(s);
        return t.length > max ? t.slice(0, max) : t;
    };
    const equipoCorto = (nombre, max = 6) => {
        const raw = sinAcento(nombre);
        if (/^Manchester City$/i.test(raw)) return trunc('ManCity', max);
        if (/^Manchester United$/i.test(raw)) return trunc('ManUtd', max);
        if (/^Real Madrid$/i.test(raw)) return trunc('Madrid', max);
        if (/^Real Betis$/i.test(raw)) return trunc('Betis', max);
        const l = raw
            .replace(/^(FC|CF|AC|SC|AS|CD|CA|UD|SD|FK|SK|NK|BK|IF|SV|RB)\s+/i, '')
            .replace(/\s+(FC|CF|SC|United|City|Rotterdam|Eindhoven|Town|Athletic|North End|Wanderers|Linz|Athens|Bratislava)$/i, '')
            .trim();
        return trunc(l || raw || '-', max);
    };
    const parCorto = (loc, vis) => `${equipoCorto(loc, 6)}-${equipoCorto(vis, 6)}`;
    const mercadoCorto = (m) => {
        const s = sinAcento(m);
        if (/mas de ([\d.]+)/i.test(s)) return `Mas ${s.match(/mas de ([\d.]+)/i)[1]}`;
        if (/menos de ([\d.]+)/i.test(s)) return `Men ${s.match(/menos de ([\d.]+)/i)[1]}`;
        if (/\bha\b|handicap asiatico/i.test(s)) {
            const mHa = s.match(/\(([+-]?[\d.]+)\s*(?:ha|handicap)/i);
            const eq = s.split(/\s*\(/)[0];
            return `${equipoCorto(eq, 5)} ${mHa ? mHa[1] : 'HA'}`;
        }
        if (/anota mas de 0\.5|al menos 1 gol/i.test(s)) {
            const eq = s.split(/\s+anota\b/i)[0];
            return `${equipoCorto(eq, 5)} +0.5`;
        }
        if (/doble oportunidad 1x|o empate \(1x\)/i.test(s)) {
            const eq = s.split(/\s+o empate/i)[0];
            return `${equipoCorto(eq, 7)} 1X`;
        }
        if (/doble oportunidad x2|o empate \(x2\)/i.test(s)) {
            const eq = s.split(/\s+o empate/i)[0];
            return `${equipoCorto(eq, 7)} X2`;
        }
        if (/sin empate|dnb/i.test(s)) {
            const eq = s.split(/\s*[\(\-—]/)[0];
            return `${equipoCorto(eq, 6)} DNB`;
        }
        return trunc(s, 10);
    };
    const construirTablaAscii = (headers, rows, anchosFijos) => {
        const anchos = headers.map((h, col) =>
            Math.max(anchosFijos[col] || h.length, h.length, ...rows.map(r => String(r[col] ?? '').length))
        );
        const sep = anchos.map(w => '-'.repeat(w)).join('-+-');
        const linea = (vals) => vals.map((v, col) => String(v ?? '').padEnd(anchos[col])).join(' | ');
        return [linea(headers), sep, ...rows.map(r => linea(r))].join('\n');
    };

    const pendVivo = (Array.isArray(histVivo?.pendientes) ? histVivo.pendientes : []).filter(p => p.mostradoAlUsuario);
    const pendHoy = Array.isArray(resumenPrevia?.pendientes) ? resumenPrevia.pendientes : [];

    const partes = [`⏳ <b>JUGADAS EN CURSO / PENDIENTES</b>`, ''];

    if (modo !== 'radar') {
        const filasHoy = pendHoy.slice(0, 10).map(p => [
            parCorto(p.local, p.visitante),
            mercadoCorto(p.mercado),
            'PEND'
        ]);
        if (!filasHoy.length) filasHoy.push(['Ninguna', '-', '-']);
        const tHoy = construirTablaAscii(['Partido', 'Jugada', 'Est'], filasHoy, [13, 10, 4]);
        partes.push(
            `📅 <b>PRE-PARTIDO (/hoy)</b> (${pendHoy.length})`,
            `<pre>\n${tHoy}\n</pre>`
        );
    }

    if (modo !== 'hoy') {
        if (partes.length > 2) partes.push('');
        const filasVivo = pendVivo.slice(0, 10).map(p => [
            parCorto(p.local, p.visitante),
            mercadoCorto(p.mercado),
            p.minuto !== null && p.minuto !== undefined ? `${p.minuto}'` : 'VIVO'
        ]);
        if (!filasVivo.length) filasVivo.push(['Ninguna', '-', '-']);
        const tVivo = construirTablaAscii(['Partido', 'Jugada', 'Min'], filasVivo, [13, 10, 4]);
        partes.push(
            `📡 <b>RADAR EN VIVO (tuyas)</b> (${pendVivo.length})`,
            `<pre>\n${tVivo}\n</pre>`
        );
    }

    partes.push(`<i>Resultados cerrados: /historial</i>`);
    return partes.join('\n');
}

module.exports = {
    FECHA_REINICIO_HISTORIAL,
    evaluarCalibracionWalkForward,
    auditarPaperTrading,
    auditarSistemaCompleto,
    formatearAuditoriaTexto,
    obtenerHistorialReciente,
    formatearHistorialTexto,
    formatearInformeUsuario,
    formatearEnCursoUsuario,
    parsearSolicitudDocumentoHistorial,
    generarDocumentoHistorial
};
