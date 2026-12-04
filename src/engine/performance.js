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
 * @property {number | null} [odds]
 * @property {number | null} [profit_1u]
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
    let profitSum = 0;
    let pricedCount = 0;

    for (const row of rows) {
        const status = String(row.status || '').toLowerCase();
        if (status === 'won') won++;
        else if (status === 'lost') lost++;
        else if (status === 'void' || status === 'push') voided++;
        else continue;

        if (status === 'won' || status === 'lost') {
            const p = toNum(row.probability);
            const y = status === 'won' ? 1 : 0;
            if (p !== null && p >= 0 && p <= 1) {
                probSum += p;
                probCount++;
                brierSum += (p - y) ** 2;
                brierCount++;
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
        priced_count: pricedCount,
        profit_units: pricedCount > 0 ? round(profitSum, 3) : null,
        roi_pct: round(roiPct, 2)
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

    return {
        ...summary,
        by_market: byMarket,
        calibration_buckets: calibrationBuckets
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
            SELECT market, status, probability, odds, profit_1u
            FROM prematch_predictions
            ${prematchWhere}
        `, params),
        dbImpl.query(conn, `
            SELECT market_key AS market, status, p_model AS probability, market_odds AS odds, profit_1u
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
        `Bot estimaba: ${fmtPct(overall.avg_estimated_prob)} · Error Brier: ${overall.brier_score !== null ? overall.brier_score.toFixed(3) : 'N/D'}`
    );

    if (overall.priced_count > 0) {
        lines.push(
            `Balance real (${overall.priced_count} con cuota): <b>${fmtUnits(overall.profit_units)}</b> (ROI ${fmtRoi(overall.roi_pct)})`
        );
    } else {
        lines.push('Balance real: sin pronósticos liquidados con cuota verificada todavía.');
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

    lines.push(
        '',
        `Pendientes ahora: ${report.open_counts.prematch} de previa · ${report.open_counts.live} en vivo.`
    );
    return lines.join('\n');
}

module.exports = {
    summarizeRows,
    computeMetrics,
    queryPerformanceReport,
    formatPerformanceMessage
};
