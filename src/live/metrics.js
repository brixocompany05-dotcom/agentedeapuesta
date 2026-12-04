'use strict';

/**
 * metrics.js — cálculos puros de F0: deltas de 10 min y presión.
 * No toca DB ni red. Tests unitarios directos.
 */

const DELTA_FIELDS = [
    'xg_home', 'xg_away',
    'xgot_home', 'xgot_away',
    'shots_home', 'shots_away',
    'shots_in_box_home', 'shots_in_box_away',
    'touches_box_home', 'touches_box_away',
    'sot_home', 'sot_away',
    'big_chances_home', 'big_chances_away',
    'corners_home', 'corners_away',
    'espn_xg_text_home', 'espn_xg_text_away',
    'espn_shots_in_box_home', 'espn_shots_in_box_away',
    'espn_big_chances_home', 'espn_big_chances_away',
    'dangerous_attacks_home', 'dangerous_attacks_away'
];

// Legacy: stats de snapshots históricos pre-migración. Ya no otorgan tier
// de presión; se conservan para lectura/backfill.
const CORE_STATS = [
    'xgot_home', 'xgot_away',
    'shots_in_box_home', 'shots_in_box_away',
    'touches_box_home', 'touches_box_away',
    'sot_home', 'sot_away'
];

// Legacy: puente xG de snapshots históricos.
const CORE_XG_STATS = [
    'xg_home', 'xg_away',
    'shots_in_box_home', 'shots_in_box_away',
    'touches_box_home', 'touches_box_away',
    'sot_home', 'sot_away'
];

// Fallback ESPN: stats de boxscore que llegan aunque FotMob no cubra el partido.
const ESPN_FALLBACK_STATS = [
    'sot_home', 'sot_away',
    'shots_home', 'shots_away',
    'corners_home', 'corners_away'
];

// Se conserva el nombre histórico: es el set "core" de FotMob.
const REQUIRED_STATS = CORE_STATS;

const DEFAULT_SCALES = {
    xgot: { mu: 0, sd: 0.35 },
    touches_box: { mu: 0, sd: 5.0 },
    shots_in_box: { mu: 0, sd: 2.0 },
    sot: { mu: 0, sd: 1.5 }
};

// Escalas de los tiers de fallback. Calibradas con la dispersión observada
// de deltas de 10' para no sobrerreaccionar a una sola stat.
const ESPN_FALLBACK_SCALES = {
    xg: { mu: 0, sd: 0.45 },
    sot: { mu: 0, sd: 1.0 },
    shots: { mu: 0, sd: 1.5 },
    corners: { mu: 0, sd: 1.0 },
    xg_text: { mu: 0, sd: 0.30 },
    espn_shots_in_box: { mu: 0, sd: 1.0 }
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

function hasCoreStats(row) {
    return CORE_STATS.every(f => _num(row?.[f]) !== null);
}

function hasFotMobXgStats(row) {
    return CORE_XG_STATS.every(f => _num(row?.[f]) !== null);
}

function hasEspnFallbackStats(row) {
    if (row?.telemetria_disponible === 0 || row?.telemetria_disponible === false) return false;
    return ESPN_FALLBACK_STATS.every(f => _num(row?.[f]) !== null);
}

/**
 * Hay stats suficientes para calcular al menos un tier de presión:
 * FotMob completo o el fallback ESPN de boxscore.
 */
function hasRequiredStats(row) {
    return hasCoreStats(row) || hasFotMobXgStats(row) || hasEspnFallbackStats(row);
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

function _zField(deltas, field, side, scale) {
    return _z(deltas?.[`delta_${field}_${side}_10`], scale);
}

function _allZ(values) {
    return values.every(v => v !== null && Number.isFinite(v));
}

function _pressureFrom(zs, weights) {
    let sum = 0;
    for (let i = 0; i < zs.length; i++) sum += zs[i] * weights[i];
    return Number(clip(sum, -2, 3).toFixed(6));
}

/**
 * Presión por equipo con los dos tiers reales de ESPN (FotMob fuera del
 * pipeline: su endpoint cerró con 401):
 *  1. espn_fallback_text: xG por commentary + SOT + tiros al área + córners
 *  2. espn_fallback:      SOT + tiros totales + córners (solo boxscore)
 *  3. none:               sin datos suficientes
 * Los snapshots históricos con xgot/xg siguen leyéndose, pero no otorgan un
 * tier de presión que ya no podemos refrescar.
 */
function _pressureForSide(deltas, side, _scales = DEFAULT_SCALES) {
    // Tier 1 — ESPN con commentary (xG por texto y tiros al área).
    const zXt = _zField(deltas, 'espn_xg_text', side, ESPN_FALLBACK_SCALES.xg_text);
    const zSf = _zField(deltas, 'sot', side, ESPN_FALLBACK_SCALES.sot);
    const zEb = _zField(deltas, 'espn_shots_in_box', side, ESPN_FALLBACK_SCALES.espn_shots_in_box);
    const zC = _zField(deltas, 'corners', side, ESPN_FALLBACK_SCALES.corners);
    if (_allZ([zXt, zSf, zEb, zC])) {
        return {
            value: _pressureFrom([zXt, zSf, zEb, zC], [0.40, 0.30, 0.20, 0.10]),
            source: 'espn_fallback_text'
        };
    }

    // Tier 2 — ESPN solo boxscore.
    const zSh = _zField(deltas, 'shots', side, ESPN_FALLBACK_SCALES.shots);
    if (_allZ([zSf, zSh, zC])) {
        return {
            value: _pressureFrom([zSf, zSh, zC], [0.50, 0.30, 0.20]),
            source: 'espn_fallback'
        };
    }

    return { value: null, source: null };
}

const PRESSURE_SOURCE_RANK = {
    espn_fallback_text: 1,
    espn_fallback: 2
};

function computePressureTiered(deltas, scales = DEFAULT_SCALES) {
    const home = _pressureForSide(deltas, 'home', scales);
    const away = _pressureForSide(deltas, 'away', scales);
    const pressureHome = home.value;
    const pressureAway = away.value;
    let pressureSource = 'none';
    if (pressureHome !== null && pressureAway !== null) {
        // Si los lados usaron tiers distintos, reportar el más débil.
        pressureSource = PRESSURE_SOURCE_RANK[home.source] >= PRESSURE_SOURCE_RANK[away.source]
            ? home.source
            : away.source;
    }
    return {
        pressure_home: pressureHome,
        pressure_away: pressureAway,
        pressure_total: (pressureHome !== null && pressureAway !== null)
            ? Number((pressureHome + pressureAway).toFixed(6))
            : null,
        dominance: (pressureHome !== null && pressureAway !== null)
            ? Number((pressureHome - pressureAway).toFixed(6))
            : null,
        pressure_source: pressureSource,
        pressure_source_home: home.source,
        pressure_source_away: away.source
    };
}

/**
 * Compatibilidad: misma firma y mismo shape histórico.
 * Para conocer la fuente usar computePressureTiered().
 */
function computePressure(deltas, scales = DEFAULT_SCALES) {
    const p = computePressureTiered(deltas, scales);
    return {
        pressure_home: p.pressure_home,
        pressure_away: p.pressure_away,
        pressure_total: p.pressure_total,
        dominance: p.dominance
    };
}

module.exports = {
    DELTA_FIELDS,
    REQUIRED_STATS,
    CORE_STATS,
    CORE_XG_STATS,
    ESPN_FALLBACK_STATS,
    DEFAULT_SCALES,
    ESPN_FALLBACK_SCALES,
    clip,
    computeDeltas,
    computePressure,
    computePressureTiered,
    hasCoreStats,
    hasFotMobXgStats,
    hasEspnFallbackStats,
    hasRequiredStats
};
