// @ts-check
'use strict';

/**
 * Auditoría real de rendimiento, ROI y calibración de probabilidades del modelo
 * sobre predicciones cerradas (prepartido y en vivo).
 */

const db = require('../db/db');
const { escapeHtml, marketName } = require('../telegram/formatter');

/**
 * @typedef {Object} SettledPredictionRow
 * @property {string} market
 * @property {string} status
 * @property {number | null} probability
 * @property {number | null} [p_base]
 * @property {number | boolean | null} [ai_applied]
 * @property {string | null} [context_json]
 * @property {number | null} [odds]
 * @property {number | null} [profit_1u]
 * @property {number | null} [closing_odds]
 * @property {number | null} [clv_pct]
 */

/** @param {unknown} value @returns {number | null} */
function toNum(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** @param {number | null} value @param {number} [decimals] */
function round(value, decimals = 4) {
    if (value === null || !Number.isFinite(value)) return null;
    return Number(value.toFixed(decimals));
}

const CALIBRATION_BUCKETS = [
    { label: '<50%', min: 0, max: 0.5 },
    { label: '50-59%', min: 0.5, max: 0.6 },
    { label: '60-69%', min: 0.6, max: 0.7 },
    { label: '70-79%', min: 0.7, max: 0.8 },
    { label: '80%+', min: 0.8, max: 1.01 }
];

/**
 * Calcula métricas agregadas sobre un arreglo de predicciones liquidadas.
 * @param {SettledPredictionRow[]} rows
 */
function summarizeRows(rows) {
    let won = 0;
    let lost = 0;
    let voided = 0;
    let probSum = 0;
    let probCount = 0;
    let brierSum = 0;
    let brierCount = 0;
    let logLossSum = 0;
    let logLossCount = 0;
    let profitSum = 0;
    let pricedCount = 0;
    let clvCount = 0;
    let clvSum = 0;
    let clvBeatCount = 0;

    for (const row of rows) {
        const status = String(row.status || '').toLowerCase();
        if (status === 'won') won++;
        else if (status === 'lost') lost++;
        else if (status === 'void' || status === 'push') voided++;
        else continue;

        const clvPctValue = toNum(row.clv_pct);
        if (clvPctValue !== null) {
            clvCount++;
            clvSum += clvPctValue;
            if (clvPctValue > 0) clvBeatCount++;
        }

        if (status === 'won' || status === 'lost') {
            const p = toNum(row.probability);
            const y = status === 'won' ? 1 : 0;
            if (p !== null && p >= 0 && p <= 1) {
                probSum += p;
                probCount++;
                brierSum += (p - y) ** 2;
                brierCount++;
                const pClamped = Math.min(1 - 1e-6, Math.max(1e-6, p));
                logLossSum += y === 1 ? -Math.log(pClamped) : -Math.log(1 - pClamped);
                logLossCount++;
            }
            const profit = toNum(row.profit_1u);
            if (profit !== null) {
                profitSum += profit;
                pricedCount++;
            }
        }
    }

    const decided = won + lost;
    const winRate = decided > 0 ? won / decided : null;
    const avgEstimated = probCount > 0 ? probSum / probCount : null;
    const calibrationGap = winRate !== null && avgEstimated !== null
        ? winRate - avgEstimated
        : null;
    const brierScore = brierCount > 0 ? brierSum / brierCount : null;
    const logLoss = logLossCount > 0 ? logLossSum / logLossCount : null;
    const roiPct = pricedCount > 0 ? (profitSum / pricedCount) * 100 : null;

    return {
        total: won + lost + voided,
        decided,
        won,
        lost,
        void: voided,
        win_rate: round(winRate, 4),
        avg_estimated_prob: round(avgEstimated, 4),
        calibration_gap: round(calibrationGap, 4),
        brier_score: round(brierScore, 4),
        log_loss: round(logLoss, 4),
        priced_count: pricedCount,
        profit_units: pricedCount > 0 ? round(profitSum, 3) : null,
        roi_pct: round(roiPct, 2),
        clv_count: clvCount,
        avg_clv_pct: clvCount > 0 ? round(clvSum / clvCount, 2) : null,
        beat_closing_rate: clvCount > 0 ? round(clvBeatCount / clvCount, 4) : null
    };
}

/**
 * Calcula resumen general, desglose por mercado y cubetas de calibración.
 * @param {SettledPredictionRow[]} rows
 */
function computeMetrics(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const summary = summarizeRows(list);

    /** @type {Map<string, SettledPredictionRow[]>} */
    const marketGroups = new Map();
    for (const row of list) {
        const key = String(row.market || 'UNKNOWN').toUpperCase();
        const group = marketGroups.get(key);
        if (group) group.push(row);
        else marketGroups.set(key, [row]);
    }

    const byMarket = [...marketGroups.entries()]
        .map(([market, groupRows]) => ({
            market,
            ...summarizeRows(groupRows)
        }))
        .sort((a, b) => b.decided - a.decided || b.total - a.total || a.market.localeCompare(b.market));

    const calibrationBuckets = CALIBRATION_BUCKETS.map(bucket => {
        const bucketRows = list.filter(row => {
            const st = String(row.status || '').toLowerCase();
            if (st !== 'won' && st !== 'lost') return false;
            const p = toNum(row.probability);
            return p !== null && p >= bucket.min && p < bucket.max;
        });
        const stats = summarizeRows(bucketRows);
        return {
            bucket: bucket.label,
            decided: stats.decided,
            won: stats.won,
            avg_estimated_prob: stats.avg_estimated_prob,
            actual_win_rate: stats.win_rate,
            calibration_gap: stats.calibration_gap
        };
    }).filter(bucket => bucket.decided > 0);

    // ECE: error de calibración esperado, ponderado por el peso de cada bucket.
    const eceTotalDecided = calibrationBuckets.reduce((sum, bucket) => sum + bucket.decided, 0);
    /** @type {number | null} */
    let ece = null;
    if (eceTotalDecided > 0) {
        let weightedGap = 0;
        let incomplete = false;
        for (const bucket of calibrationBuckets) {
            const actual = toNum(bucket.actual_win_rate);
            const estimated = toNum(bucket.avg_estimated_prob);
            if (actual === null || estimated === null) {
                incomplete = true;
                break;
            }
            weightedGap += (bucket.decided / eceTotalDecided) * Math.abs(actual - estimated);
        }
        ece = incomplete ? null : weightedGap;
    }

    return {
        ...summary,
        ece: round(ece, 4),
        by_market: byMarket,
        calibration_buckets: calibrationBuckets
    };
}

/**
 * Ranked Probability Score (Constantinou & Fenton, 2012) para R resultados
 * ordenados (ej. 1X2: [pHome, pDraw, pAway]):
 *   RPS = (1/(R-1)) · Σ_{i=0..R-2} (Σ_{j=0..i} (p_j − e_j))²
 * Menor es mejor (0 = predicción perfecta). Normaliza si la suma está cerca
 * de 1 (0.95–1.05); fuera de ese rango o con entradas inválidas devuelve null.
 * @param {unknown} probs
 * @param {unknown} actualIndex
 * @returns {number | null} RPS redondeado a 6 decimales
 */
function rankedProbabilityScore(probs, actualIndex) {
    if (!Array.isArray(probs) || probs.length < 2) return null;
    /** @type {number[]} */
    const values = [];
    for (const prob of probs) {
        const value = toNum(prob);
        if (value === null || value < 0) return null;
        values.push(value);
    }
    const sum = values.reduce((a, b) => a + b, 0);
    if (!(sum > 0) || sum < 0.95 || sum > 1.05) return null;
    const rounds = values.length;
    const idx = typeof actualIndex === 'number' ? actualIndex : NaN;
    if (!Number.isInteger(idx) || idx < 0 || idx >= rounds) return null;
    const normalized = values.map(value => value / sum);
    let cumulativeDiff = 0;
    let squaredSum = 0;
    for (let i = 0; i < rounds - 1; i++) {
        cumulativeDiff += normalized[i] - (i === idx ? 1 : 0);
        squaredSum += cumulativeDiff ** 2;
    }
    return Number((squaredSum / (rounds - 1)).toFixed(6));
}

/**
 * Temperature Scaling SOLO-DIAGNÓSTICO (no se aplica al motor en vivo):
 * busca por grilla fina T ∈ [0.50, 2.50] (paso 0.01) el T que minimiza el
 * Log Loss de p_cal = 1 / (1 + exp(-logit(p) / T)), con p acotado a
 * [1e-5, 1 - 1e-5]. Sirve para auditar calibración cuando se junten
 * ≥400 predicciones limpias (ej. con xG real de 365Scores).
 * @param {SettledPredictionRow[]} rows
 * @param {{ minSamples?: number }} [options]
 */
function fitTemperatureScaling(rows, { minSamples = 30 } = {}) {
    /** @type {{ logit: number, y: number }[]} */
    const samples = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        const status = String(row?.status || '').toLowerCase();
        if (status !== 'won' && status !== 'lost') continue;
        const pRaw = toNum(row.probability);
        if (pRaw === null || pRaw < 0 || pRaw > 1) continue;
        const p = Math.min(1 - 1e-5, Math.max(1e-5, pRaw));
        samples.push({ logit: Math.log(p / (1 - p)), y: status === 'won' ? 1 : 0 });
    }

    const decided = samples.length;
    const sufficient = decided > 0 && decided >= minSamples;
    if (!decided) {
        return {
            sufficient: false,
            decided: 0,
            temperature: null,
            log_loss_raw: null,
            log_loss_calibrated: null,
            brier_raw: null,
            brier_calibrated: null,
            improvement_log_loss: null
        };
    }

    const metricsAt = temperature => {
        let logLossSum = 0;
        let brierSum = 0;
        for (const sample of samples) {
            const pCal = 1 / (1 + Math.exp(-sample.logit / temperature));
            const pClamped = Math.min(1 - 1e-6, Math.max(1e-6, pCal));
            logLossSum += sample.y === 1 ? -Math.log(pClamped) : -Math.log(1 - pClamped);
            brierSum += (pCal - sample.y) ** 2;
        }
        return {
            logLoss: logLossSum / decided,
            brier: brierSum / decided
        };
    };

    const raw = metricsAt(1);
    let bestTemperature = 1;
    let best = raw;
    for (let cents = 50; cents <= 250; cents++) {
        const temperature = cents / 100;
        const candidate = metricsAt(temperature);
        if (candidate.logLoss < best.logLoss) {
            best = candidate;
            bestTemperature = temperature;
        }
    }

    return {
        sufficient,
        decided,
        temperature: Number(bestTemperature.toFixed(2)),
        log_loss_raw: round(raw.logLoss, 4),
        log_loss_calibrated: round(best.logLoss, 4),
        brier_raw: round(raw.brier, 4),
        brier_calibrated: round(best.brier, 4),
        improvement_log_loss: round(raw.logLoss - best.logLoss, 4)
    };
}

/**
 * Extrae `p_base` y `ai_applied` de una fila liquidada (columna directa o `context_json`).
 * @param {SettledPredictionRow} row
 */
function extractAiBaseProb(row) {
    let pBase = toNum(row.p_base);
    let aiApplied = Boolean(Number(row.ai_applied));
    if ((pBase === null || !aiApplied) && typeof row.context_json === 'string' && row.context_json.trim()) {
        try {
            const ctx = JSON.parse(row.context_json);
            if (pBase === null) pBase = toNum(ctx?.p_base);
            if (!aiApplied) aiApplied = Boolean(ctx?.ai_applied);
        } catch (_) {
            // Ignorar JSON malformado en filas históricas
        }
    }
    return { pBase, aiApplied };
}

/**
 * Compara matemáticamente fórmula pura (`p_base`) vs modelo híbrido con IA (`probability`)
 * sobre las predicciones liquidadas donde la IA aplicó ajuste.
 * @param {SettledPredictionRow[]} rows
 */
function computeAiComparison(rows) {
    let decided = 0;
    let won = 0;
    let brierBaseSum = 0;
    let brierAiSum = 0;
    let improvedCount = 0;
    let worsenedCount = 0;

    for (const row of Array.isArray(rows) ? rows : []) {
        const st = String(row.status || '').toLowerCase();
        if (st !== 'won' && st !== 'lost') continue;
        const pAi = toNum(row.probability);
        const { pBase, aiApplied } = extractAiBaseProb(row);
        if (!aiApplied || pBase === null || pAi === null) continue;
        if (pBase < 0 || pBase > 1 || pAi < 0 || pAi > 1) continue;

        const y = st === 'won' ? 1 : 0;
        const errBase = (pBase - y) ** 2;
        const errAi = (pAi - y) ** 2;
        decided++;
        if (y === 1) won++;
        brierBaseSum += errBase;
        brierAiSum += errAi;
        if (errAi + 1e-6 < errBase) improvedCount++;
        else if (errAi > errBase + 1e-6) worsenedCount++;
    }

    const brierBase = decided > 0 ? brierBaseSum / decided : null;
    const brierAi = decided > 0 ? brierAiSum / decided : null;
    const brierDelta = brierBase !== null && brierAi !== null ? brierAi - brierBase : null;
    let verdict = 'insuficiente';
    if (decided >= 20 && brierDelta !== null) {
        if (brierDelta <= -0.003) verdict = 'mejorando';
        else if (brierDelta >= 0.003) verdict = 'empeorando';
        else verdict = 'neutro';
    }

    return {
        decided,
        won,
        win_rate: decided > 0 ? round(won / decided, 4) : null,
        brier_base: round(brierBase, 4),
        brier_ai: round(brierAi, 4),
        brier_delta: round(brierDelta, 4),
        improved_count: improvedCount,
        worsened_count: worsenedCount,
        verdict
    };
}

/**
 * Consulta y agrega el rendimiento real de pronósticos cerrados (previa + vivo).
 * @param {any} conn
 * @param {{ days?: number, dbImpl?: any }} [options]
 */
async function queryPerformanceReport(conn, { days = 30, dbImpl = db } = {}) {
    const safeDays = Number.isFinite(Number(days)) ? Math.max(0, Math.min(365, Math.trunc(Number(days)))) : 30;
    const cutoffIso = safeDays > 0
        ? new Date(Date.now() - safeDays * 24 * 3600 * 1000).toISOString()
        : null;

    const prematchWhere = cutoffIso
        ? "WHERE status IN ('won', 'lost', 'void') AND COALESCE(settled_at, created_at) >= ?"
        : "WHERE status IN ('won', 'lost', 'void')";
    const liveWhere = cutoffIso
        ? "WHERE verdict = 'ALERTA' AND status IN ('won', 'lost', 'void') AND COALESCE(settled_at, created_at) >= ?"
        : "WHERE verdict = 'ALERTA' AND status IN ('won', 'lost', 'void')";
    const params = cutoffIso ? [cutoffIso] : [];

    const [prematchRes, liveRes, openPrematchRes, openLiveRes] = await Promise.all([
        dbImpl.query(conn, `
            SELECT market, status, probability, p_base, ai_applied, odds, profit_1u, closing_odds, clv_pct
            FROM prematch_predictions
            ${prematchWhere}
        `, params),
        dbImpl.query(conn, `
            SELECT market_key AS market, status, p_model AS probability, context_json, market_odds AS odds, profit_1u, closing_odds, clv_pct
            FROM model_predictions
            ${liveWhere}
        `, params),
        dbImpl.query(conn, "SELECT COUNT(*) AS n FROM prematch_predictions WHERE status = 'open'"),
        dbImpl.query(conn, "SELECT COUNT(*) AS n FROM model_predictions WHERE verdict = 'ALERTA' AND status = 'open'")
    ]);

    const prematchRows = /** @type {SettledPredictionRow[]} */ (prematchRes.rows || []);
    const liveRows = /** @type {SettledPredictionRow[]} */ (liveRes.rows || []);
    const allRows = [...prematchRows, ...liveRows];

    return {
        days: safeDays,
        generated_at: new Date().toISOString(),
        overall: computeMetrics(allRows),
        prematch: computeMetrics(prematchRows),
        live: computeMetrics(liveRows),
        ai_ab: computeAiComparison(allRows),
        open_counts: {
            prematch: Number(openPrematchRes.rows?.[0]?.n) || 0,
            live: Number(openLiveRes.rows?.[0]?.n) || 0
        }
    };
}

/** @param {number | null} value */
function fmtPct(value) {
    return value === null || !Number.isFinite(value) ? 'sin datos' : `${(value * 100).toFixed(1)}%`;
}

/** @param {number | null} value */
function fmtUnits(value) {
    if (value === null || !Number.isFinite(value)) return 'sin cuotas';
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)} u`;
}

/** @param {number | null} value */
function fmtRoi(value) {
    if (value === null || !Number.isFinite(value)) return 'N/D';
    return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
}

/**
 * Formatea el reporte de rendimiento y calibración en español claro para Telegram.
 * @param {Awaited<ReturnType<typeof queryPerformanceReport>>} report
 * @returns {string}
 */
function formatPerformanceMessage(report) {
    const periodLabel = report.days > 0 ? `últimos ${report.days} días` : 'todo el historial';
    const overall = report.overall;
    /** @type {string[]} */
    const lines = [
        `<b>Métricas reales del modelo (${escapeHtml(periodLabel)})</b>`
    ];

    if (overall.decided === 0) {
        lines.push(
            'Todavía no hay pronósticos liquidados en este período.',
            `Pendientes abiertos: ${report.open_counts.prematch} de previa · ${report.open_counts.live} en vivo.`
        );
        return lines.join('\n');
    }

    lines.push(
        `Acierto global: <b>${overall.won}/${overall.decided} (${fmtPct(overall.win_rate)})</b>`,
        `Bot estimaba: ${fmtPct(overall.avg_estimated_prob)} · Error Brier: ${overall.brier_score !== null ? overall.brier_score.toFixed(3) : 'N/D'} · Log Loss: ${overall.log_loss !== null && overall.log_loss !== undefined ? Number(overall.log_loss).toFixed(3) : 'N/D'}`
    );

    if (overall.priced_count > 0) {
        lines.push(
            `Balance real (${overall.priced_count} con cuota): <b>${fmtUnits(overall.profit_units)}</b> (ROI ${fmtRoi(overall.roi_pct)})`
        );
    } else {
        lines.push('Balance real: sin pronósticos liquidados con cuota verificada todavía.');
    }

    if (overall.clv_count > 0) {
        const avgClv = Number(overall.avg_clv_pct);
        lines.push(
            `CLV medio (${overall.clv_count}): <b>${avgClv >= 0 ? '+' : ''}${avgClv.toFixed(2)}%</b> (batió cierre ${fmtPct(overall.beat_closing_rate)})`
        );
    }

    if (overall.decided < 30) {
        lines.push('Nota: muestra todavía pequeña (conviene acumular al menos 100-200 jugadas cerradas).');
    } else if (overall.calibration_gap !== null) {
        const gapPct = (overall.calibration_gap * 100).toFixed(1);
        if (Math.abs(overall.calibration_gap) <= 0.04) {
            lines.push(`Calibración: bien alineada (${overall.calibration_gap >= 0 ? '+' : ''}${gapPct} pts vs estimado).`);
        } else if (overall.calibration_gap < -0.04) {
            lines.push(`Calibración: el modelo está sobreconfiado (${gapPct} pts por debajo de lo estimado).`);
        } else {
            lines.push(`Calibración: el modelo rinde por encima de lo estimado (+${gapPct} pts).`);
        }
    }

    lines.push(
        '',
        '<b>Por modalidad</b>',
        `- Prepartido: ${report.prematch.won}/${report.prematch.decided} (${fmtPct(report.prematch.win_rate)}) · ${fmtUnits(report.prematch.profit_units)}`,
        `- En vivo: ${report.live.won}/${report.live.decided} (${fmtPct(report.live.win_rate)}) · ${fmtUnits(report.live.profit_units)}`
    );

    if (overall.by_market.length) {
        lines.push('', '<b>Mercados principales</b>');
        for (const item of overall.by_market.slice(0, 6)) {
            if (item.decided === 0) continue;
            const name = escapeHtml(marketName(item.market));
            const roiStr = item.priced_count > 0 ? ` · ${fmtUnits(item.profit_units)}` : '';
            lines.push(`- ${name}: ${item.won}/${item.decided} (${fmtPct(item.win_rate)})${roiStr}`);
        }
    }

    if (overall.calibration_buckets.length) {
        lines.push('', '<b>Calibración por confianza</b>');
        for (const bucket of overall.calibration_buckets) {
            lines.push(`- Estimado ${bucket.bucket}: acertó ${fmtPct(bucket.actual_win_rate)} (${bucket.won}/${bucket.decided})`);
        }
    }

    if (report.ai_ab && report.ai_ab.decided > 0) {
        const ab = report.ai_ab;
        const deltaStr = ab.brier_delta !== null
            ? `${ab.brier_delta <= 0 ? '' : '+'}${ab.brier_delta.toFixed(4)}`
            : 'N/D';
        const verdictLabel = ab.verdict === 'mejorando'
            ? 'la IA está mejorando el error Brier'
            : ab.verdict === 'empeorando'
                ? 'la IA está empeorando el error (revisar/apagar)'
                : ab.verdict === 'neutro'
                    ? 'efecto neutro hasta ahora'
                    : 'muestra pequeña (<20 picks con ajuste IA)';
        lines.push(
            '',
            '<b>Comparación A/B (Fórmula pura vs Híbrido DeepSeek)</b>',
            `- Jugadas con ajuste IA: ${ab.decided} (acercó ${ab.improved_count} · alejó ${ab.worsened_count})`,
            `- Brier fórmula: ${ab.brier_base !== null ? ab.brier_base.toFixed(4) : 'N/D'} · Brier con IA: ${ab.brier_ai !== null ? ab.brier_ai.toFixed(4) : 'N/D'} (Δ ${deltaStr})`,
            `- Diagnóstico: ${escapeHtml(verdictLabel)}`
        );
    }

    lines.push(
        '',
        `Pendientes ahora: ${report.open_counts.prematch} de previa · ${report.open_counts.live} en vivo.`
    );
    return lines.join('\n');
}

module.exports = {
    summarizeRows,
    computeMetrics,
    computeAiComparison,
    rankedProbabilityScore,
    fitTemperatureScaling,
    queryPerformanceReport,
    formatPerformanceMessage
};
