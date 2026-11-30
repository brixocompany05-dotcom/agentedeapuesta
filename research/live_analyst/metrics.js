'use strict';

/**
 * metrics.js — cálculos puros de F0: deltas de 10 min y presión.
 * No toca DB ni red. Tests unitarios directos.
 */

const DELTA_FIELDS = [
    'xgot_home', 'xgot_away',
    'shots_in_box_home', 'shots_in_box_away',
    'touches_box_home', 'touches_box_away',
    'sot_home', 'sot_away',
    'big_chances_home', 'big_chances_away',
    'corners_home', 'corners_away',
    'dangerous_attacks_home', 'dangerous_attacks_away'
];

// Stats mínimos para que la presión (y por lo tanto M1/M2) sea calculable.
// Si falta cualquiera en el snapshot actual o en el baseline, el delta NO es
// exact/scaled: se marca stats_missing.
const REQUIRED_STATS = [
    'xgot_home', 'xgot_away',
    'shots_in_box_home', 'shots_in_box_away',
    'touches_box_home', 'touches_box_away',
    'sot_home', 'sot_away'
];

const DEFAULT_SCALES = {
    xgot: { mu: 0, sd: 0.35 },
    touches_box: { mu: 0, sd: 5.0 },
    shots_in_box: { mu: 0, sd: 2.0 },
    sot: { mu: 0, sd: 1.5 }
};

function clip(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function _num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function _ts(row) {
    return row?.source_ts_utc || row?.captured_at_utc || null;
}

function hasRequiredStats(row) {
    return REQUIRED_STATS.every(f => _num(row?.[f]) !== null);
}

/**
 * Calcula deltas contra el snapshot baseline.
 * - exige mismo `period` (nunca cruza 1H -> 2H)
 * - ventana 8–12 min; exact 9–11, scaled 8–12; fuera = missing
 * - normaliza a 10 min: delta * 10 / window
 */
function computeDeltas(current, baseline) {
    const empty = {
        delta_window_min: null,
        delta_baseline_snapshot_id: baseline?.snapshot_id || null,
        delta_quality: 'missing'
    };
    for (const f of DELTA_FIELDS) empty[`delta_${f}_10`] = null;

    if (!current || !baseline) return empty;
    if (String(current.period || '') !== String(baseline.period || '')) return empty;

    const tCur = Date.parse(_ts(current));
    const tBase = Date.parse(_ts(baseline));
    if (!Number.isFinite(tCur) || !Number.isFinite(tBase)) return empty;

    const windowMin = (tCur - tBase) / 60000;
    if (!Number.isFinite(windowMin) || windowMin < 8 || windowMin > 12) {
        return { ...empty, delta_window_min: Number(windowMin.toFixed(3)) };
    }

    const out = {
        delta_window_min: Number(windowMin.toFixed(3)),
        delta_baseline_snapshot_id: baseline.snapshot_id || null,
        delta_quality: (windowMin >= 9 && windowMin <= 11) ? 'exact' : 'scaled'
    };
    for (const f of DELTA_FIELDS) {
        const a = _num(current[f]);
        const b = _num(baseline[f]);
        out[`delta_${f}_10`] = (a !== null && b !== null)
            ? Number(((a - b) * 10 / windowMin).toFixed(6))
            : null;
    }
    if (!hasRequiredStats(current) || !hasRequiredStats(baseline)) {
        out.delta_quality = 'stats_missing';
    }
    return out;
}

function _z(delta, scale) {
    const v = _num(delta);
    if (v === null) return null;
    const mu = _num(scale?.mu) ?? 0;
    const sd = _num(scale?.sd);
    if (!sd || sd <= 0) return null;
    return (v - mu) / sd;
}

/** Presión por equipo: 0.40*xgot + 0.25*touches + 0.20*shots_box + 0.15*sot. */
function computePressure(deltas, scales = DEFAULT_SCALES) {
    const make = (side) => {
        const zX = _z(deltas?.[`delta_xgot_${side}_10`], scales.xgot);
        const zT = _z(deltas?.[`delta_touches_box_${side}_10`], scales.touches_box);
        const zB = _z(deltas?.[`delta_shots_in_box_${side}_10`], scales.shots_in_box);
        const zS = _z(deltas?.[`delta_sot_${side}_10`], scales.sot);
        if ([zX, zT, zB, zS].some(v => v === null)) return null;
        return Number(clip(
            0.40 * zX + 0.25 * zT + 0.20 * zB + 0.15 * zS,
            -2, 3
        ).toFixed(6));
    };
    const home = make('home');
    const away = make('away');
    return {
        pressure_home: home,
        pressure_away: away,
        pressure_total: (home !== null && away !== null) ? Number((home + away).toFixed(6)) : null,
        dominance: (home !== null && away !== null) ? Number((home - away).toFixed(6)) : null
    };
}

module.exports = {
    DELTA_FIELDS,
    REQUIRED_STATS,
    DEFAULT_SCALES,
    clip,
    computeDeltas,
    computePressure,
    hasRequiredStats
};
