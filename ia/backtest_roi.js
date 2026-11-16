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

const FECHA_REINICIO_HISTORIAL = '2026-11-14T21:46:00Z';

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
    for (const op of ops) {
        const c = Number(op.cuota);
        if (!(c > 1.01 && c <= 15)) continue;
        stake += 1;
        if (op.gano) {
            profit += (c - 1);
            ganados++;
        } else {
            profit -= 1;
            perdidos++;
        }
        if (profit > pico) pico = profit;
        const dd = pico - profit;
        if (dd > maxDD) maxDD = dd;
    }
    const n = ganados + perdidos;
    return {
        n,
        ganados,
        perdidos,
        winRate: n ? +(ganados / n).toFixed(4) : 0,
        profitUnidades: +profit.toFixed(2),
        roiPct: stake ? +((profit / stake) * 100).toFixed(2) : 0,
        maxDrawdownUnidades: +maxDD.toFixed(2)
    };
}

/**
 * Audita calibración fuera de muestra (walk-forward 70/30 por partido)
 * sobre `observaciones_vivo`.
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

        const modelo = modeloOverride || MEMORIA_CASOS.leerModeloAprendido();
        const yBin = r => ((Number(r.goles_restantes_l) || 0) + (Number(r.goles_restantes_v) || 0)) > 0 ? 1 : 0;
        const yBase = U.clamp(train.reduce((s, r) => s + yBin(r), 0) / train.length, 0.05, 0.95);

        const rangos = [
            { label: '0.00-0.45', min: 0, max: 0.45, sumP: 0, sumY: 0, n: 0 },
            { label: '0.45-0.65', min: 0.45, max: 0.65, sumP: 0, sumY: 0, n: 0 },
            { label: '0.65-0.80', min: 0.65, max: 0.80, sumP: 0, sumY: 0, n: 0 },
            { label: '0.80-1.00', min: 0.80, max: 1.01, sumP: 0, sumY: 0, n: 0 }
        ];

        const sigmoid = z => 1 / (1 + Math.exp(-U.clamp(z, -20, 20)));
        let brierMod = 0, brierBase = 0;
        let brier1X2Mod = 0, brier1X2Base = 0, n1X2 = 0;

        const cnt3 = [1, 1, 1];
        for (const r of train) {
            const k = Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
            cnt3[k]++;
        }
        const tot3 = cnt3[0] + cnt3[1] + cnt3[2];
        const pBase3 = cnt3.map(c => c / tot3);

        for (const r of test) {
            const xFull = MEMORIA_CASOS.extraerVectorML(r);
            const xTree = xFull.slice(1);
            const y = yBin(r);

            let pGol = yBase;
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
                if (modelo.tipoGolGanador === 'GBDT' && Number.isFinite(pGB)) pGol = pGB;
                else if (modelo.tipoGolGanador === 'ENSEMBLE' && Number.isFinite(pGB) && Number.isFinite(pLR)) pGol = 0.4 * pLR + 0.6 * pGB;
                else if (Number.isFinite(pGB)) pGol = pGB;
                else if (Number.isFinite(pLR)) pGol = pLR;
            }

            brierMod += (pGol - y) * (pGol - y);
            brierBase += (yBase - y) * (yBase - y);
            const b = rangos.find(rg => pGol >= rg.min && pGol < rg.max);
            if (b) { b.n++; b.sumP += pGol; b.sumY += y; }

            if (modelo?.validado1X2 && modelo.gbm1X2 && modelo.gbm1X2.numFeatures === xTree.length) {
                const p3 = GBM.predecirMulticlase(modelo.gbm1X2, xTree);
                if (Array.isArray(p3) && p3.length === 3) {
                    const yk = Number(r.final_l) > Number(r.final_v) ? 0 : (Number(r.final_l) === Number(r.final_v) ? 1 : 2);
                    for (let k = 0; k < 3; k++) {
                        const ind = k === yk ? 1 : 0;
                        brier1X2Mod += (p3[k] - ind) * (p3[k] - ind);
                        brier1X2Base += (pBase3[k] - ind) * (pBase3[k] - ind);
                    }
                    n1X2++;
                }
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
 * observaciones_vivo con cuotas live reales.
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

        try {
            const rows = db.prepare(`
                SELECT partido_id, fecha, fecha_analisis, minuto, mercado, cuota, acierto,
                       prob_local, prob_empate, prob_visita, metadata_json, local, visitante
                FROM predicciones_ia
                WHERE y_real IS NOT NULL AND aprobado = 1 AND cuota > 1.01 AND cuota <= 15
                  AND acierto IN (0, 1)${filtroFechaSQL}
                ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
            `).all(...paramsFecha);

            for (const r of rows) {
                if (!r.partido_id || vistosPred.has(r.partido_id)) continue;
                vistosPred.add(r.partido_id);
                const op = { partidoId: r.partido_id, cuota: Number(r.cuota), gano: Number(r.acierto) === 1 };
                aprobadosUnicos.push(op);

                const pMkt = resolverProbMercadoPred(r);
                if (Number.isFinite(pMkt) && pMkt > 0) {
                    const ev = pMkt * Number(r.cuota) - 1;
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
            edgePositivo: calcularSerieFinanciera(edgePositivo),
            liveConCuotas: {
                observacionesCerradasConCuotaLive: totalObsConCuotaLive,
                ...calcularSerieFinanciera(liveOps)
            }
        };
    } catch (e) {
        return {
            aprobados: calcularSerieFinanciera([]),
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
        lineas.push(`🎯 <b>Calibración (OOS n=${cal.observacionesTest}):</b> Brier gol ${cal.brierGolModelo} vs base ${cal.brierGolBaseline}${b1}`);
    }
    const pt = audit.paperTrading;
    if (pt?.aprobados?.n > 0) {
        const a = pt.aprobados;
        const signo = a.profitUnidades >= 0 ? '+' : '';
        lineas.push(`💰 <b>Paper Trading (1 pick/partido, n=${a.n}):</b> ${a.ganados}-${a.perdidos} · Balance ${signo}${a.profitUnidades}u · DD max ${a.maxDrawdownUnidades}u`);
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
        soloProyeccion: { total: 0, acertados: 0, fallados: 0 },
        sinVentajaPrevia: { total: 0, acertados: 0, fallados: 0 },
        conVentajaPrevia: { total: 0, acertados: 0, fallados: 0 },
        porTipo: [],
        resumen: calcularSerieFinanciera([]),
        picks: []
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
        const selPL = cols.has('prob_local') ? 'prob_local' : 'NULL AS prob_local';
        const selPE = cols.has('prob_empate') ? 'prob_empate' : 'NULL AS prob_empate';
        const selPV = cols.has('prob_visita') ? 'prob_visita' : 'NULL AS prob_visita';

        const rows = db.prepare(`
            SELECT partido_id, ${selLiga}, fecha, fecha_analisis, minuto,
                   local, visitante, mercado, cuota, aprobado, acierto,
                   ${selPL}, ${selPE}, ${selPV}, ${selMarc}, ${selMeta}
            FROM predicciones_ia
            WHERE y_real IS NOT NULL AND acierto IN (0, 1)${filtroFechaSQL}
            ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
        `).all(...paramsFecha);

        // 1 registro representativo por partido: prioriza el primer pick aprobado; si no hubo, usa la proyección 1X2
        const mapa = new Map();
        for (const r of rows) {
            if (!r.partido_id) continue;
            const prev = mapa.get(r.partido_id);
            if (!prev || (Number(prev.aprobado) !== 1 && Number(r.aprobado) === 1)) {
                mapa.set(r.partido_id, r);
            }
        }

        const unicos = [];
        for (const r of mapa.values()) {
            const cuotaNum = Number(r.cuota);
            const tieneCuota = Number.isFinite(cuotaNum) && cuotaNum > 1.01 && cuotaNum <= 15;
            const operada = Number(r.aprobado) === 1 && Boolean(r.mercado);
            const gano = Number(r.acierto) === 1;

            let marcador = r.marcador_final || null;
            let meta = {};
            if (r.metadata_json) {
                try {
                    meta = JSON.parse(r.metadata_json) || {};
                    if (!marcador && meta.marcadorFinal) marcador = meta.marcadorFinal;
                } catch (e) {}
            }
            const gMomL = Number(meta.golesAlMomento?.local ?? meta.marcador?.local);
            const gMomV = Number(meta.golesAlMomento?.visita ?? meta.marcador?.visitante);
            const clJ = String(meta.claveJugada || '');
            const conVentajaPrevia = operada && Number.isFinite(gMomL) && Number.isFinite(gMomV) && (
                ((clJ === 'L' || clJ === '1X') && gMomL > gMomV) ||
                ((clJ === 'V' || clJ === 'X2') && gMomV > gMomL)
            );

            const mercadoOriginal = operada ? String(r.mercado) : null;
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
                conVentajaPrevia,
                cuota: tieneCuota ? Number(cuotaNum.toFixed(2)) : null,
                gano,
                netUnidades: (operada && tieneCuota) ? Number((gano ? (cuotaNum - 1) : -1).toFixed(2)) : null,
                marcadorFinal: marcador
            };
            item.tipo = clasificarTipoJugada(item);
            unicos.push(item);
        }

        unicos.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));

        let acertados = 0, fallados = 0;
        const aprobados = { total: 0, acertados: 0, fallados: 0 };
        const soloProyeccion = { total: 0, acertados: 0, fallados: 0 };
        const sinVentajaPrevia = { total: 0, acertados: 0, fallados: 0 };
        const conVentajaPreviaStats = { total: 0, acertados: 0, fallados: 0 };
        const mapaTipos = new Map();

        for (const u of unicos) {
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
            }

            if (!mapaTipos.has(u.tipo)) mapaTipos.set(u.tipo, { tipo: u.tipo, total: 0, acertados: 0, fallados: 0 });
            const st = mapaTipos.get(u.tipo);
            st.total++;
            if (u.gano) st.acertados++;
            else st.fallados++;
        }

        const porTipo = [...mapaTipos.values()].sort((a, b) => b.total - a.total);
        const opsFin = unicos.filter(u => u.operada && u.cuota !== null);
        const resumen = calcularSerieFinanciera(opsFin);
        const topN = Math.max(1, Number(limite) || 15);
        const picks = unicos.slice(-topN).reverse();

        return {
            totalUnicos: unicos.length,
            acertados,
            fallados,
            aprobados,
            soloProyeccion,
            sinVentajaPrevia,
            conVentajaPrevia: conVentajaPreviaStats,
            porTipo,
            resumen,
            picks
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
    if (!hist || !Array.isArray(hist.picks) || hist.picks.length === 0) {
        return `📋 <b>HISTORIAL DE PRONÓSTICOS</b>\n\n` +
               `✅ <b>Acertados:</b> 0  |  ❌ <b>Fallados:</b> 0  (reiniciado)\n\n` +
               `<i>Historial limpio desde cero bajo las reglas nuevas (sin apuestas sobre ventaja previa, cuota >= 1.35).</i>\n` +
               `Usa <b>/radar</b> o consulta un partido en vivo para empezar a registrar los nuevos pronósticos al cierre.`;
    }

    const r = hist.resumen || calcularSerieFinanciera([]);
    const signoBal = r.profitUnidades >= 0 ? '+' : '';
    const hayOperadas = (hist.aprobados?.total || 0) > 0;
    const aciertosMostrados = hayOperadas ? hist.aprobados.acertados : hist.acertados;
    const fallosMostrados = hayOperadas ? hist.aprobados.fallados : hist.fallados;
    const totalMostrado = hayOperadas ? hist.aprobados.total : hist.totalUnicos;
    const finTxt = (hayOperadas && r.n > 0) ? ` · 💰 ${signoBal}${r.profitUnidades}u` : '';

    const lineas = [
        `📋 <b>HISTORIAL DE PRONÓSTICOS</b>`,
        `✅ <b>Acertados:</b> ${aciertosMostrados}  |  ❌ <b>Fallados:</b> ${fallosMostrados}  (${totalMostrado} ${hayOperadas ? 'jugadas recomendadas' : 'partidos'})${finTxt}`
    ];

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

    const listaPicks = hayOperadas ? hist.picks.filter(p => p.operada) : hist.picks;
    lineas.push(``, `📌 <b>Últimos ${listaPicks.length} pronósticos:</b>`);

    listaPicks.forEach((p, idx) => {
        const ico = p.gano ? '✅' : '❌';
        const minTxt = p.minuto !== null ? ` · min ${p.minuto}'` : '';
        const marcTxt = p.marcadorFinal ? ` (${p.marcadorFinal})` : '';
        const mktLimpio = String(p.mercado || '').replace(/%/g, 'pct').replace(/\s*@\s*/g, ' en ').replace(/\s{2,}/g, ' ').trim();
        const parTxt = `${String(p.local).replace(/@/g, '').trim()} vs ${String(p.visitante).replace(/@/g, '').trim()}`;
        const extraCuota = p.cuota !== null
            ? ` · Cuota ${Number(p.cuota).toFixed(2)}${p.netUnidades !== null ? ` · <b>${p.netUnidades >= 0 ? '+' : ''}${Number(p.netUnidades).toFixed(2)}u</b>` : ''}`
            : '';
        lineas.push(
            `${idx + 1}. ${ico} <b>${parTxt}</b>${marcTxt}\n` +
            `   🎯 ${mktLimpio}${minTxt}${extraCuota}`
        );
    });

    return lineas.join('\n');
}

module.exports = {
    FECHA_REINICIO_HISTORIAL,
    evaluarCalibracionWalkForward,
    auditarPaperTrading,
    auditarSistemaCompleto,
    formatearAuditoriaTexto,
    obtenerHistorialReciente,
    formatearHistorialTexto
};
