'use strict';

/**
 * model_baseline.js — baseline-v0 para M1 y M2.
 *
 * Radar puro de contexto/presión en vivo. Solo usa stats de ESPN/FotMob;
 * no calcula cuotas, edge ni precio.
 *
 * M3 queda fuera de F1.
 */

const db = require('../db/db');
const metrics = require('./metrics');

const MODEL_VERSION = 'baseline-v0';

const DEFAULTS = {
    mu_league_total: 2.60,
    home_share: 0.54,
    mu_1H_share: 0.45,
    m1_threshold: 0.62,
    m1_min_minute: 15,
    m1_max_minute: 85,
    m1_xgot_total_min: 0.30,
    m1_shots_box_total_min: 2,
    m1_pressure_total_min: 1.0,
    m2_threshold: 0.60,
    m2_min_minute: 25,
    m2_max_minute: 35,
    m2_xgot_total_max: 0.20,
    m2_shots_box_total_max: 2,
    // La presión con deltas monótonos es >= 0; el umbral debe ser una cota
    // superior positiva. -0.2 era matemáticamente inalcanzable.
    m2_pressure_total_max: 0.50,
    pressure_xgot_weight: 0.40,
    pressure_touches_weight: 0.25,
    pressure_shots_box_weight: 0.20,
    pressure_sot_weight: 0.15,
    pressure_decay: 0.18,
    pressure_decay_ht: 0.20
};

function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function clip(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function _sum(a, b) {
    return (a === null || a === undefined || b === null || b === undefined)
        ? null
        : Number(a) + Number(b);
}

function getParams(overrides = {}) {
    return { ...DEFAULTS, ...overrides };
}

async function ensureModel(dbConn, params = getParams()) {
    const row = {
        model_version: MODEL_VERSION,
        created_at: new Date().toISOString(),
        train_n: 0,
        params_json: JSON.stringify(params),
        brier: null,
        bss: null,
        calibration_json: null,
        active: 1
    };
    await db.ensureModelRegistry(dbConn, row);
    return db.getModelRegistry(dbConn, MODEL_VERSION);
}

function _confidence(p, deltaQuality, threshold, pressureSource = null) {
    const fallback = pressureSource === 'espn_fallback' || pressureSource === 'espn_fallback_text';
    if (!fallback && p >= Math.max(threshold, 0.70) && deltaQuality === 'exact') return 'ALTA';
    if (p >= threshold && (deltaQuality === 'exact' || deltaQuality === 'scaled')) return 'MEDIA';
    return 'BAJA';
}

function _maxFinite(...values) {
    const finite = values
        .map(v => num(v))
        .filter(v => v !== null && Number.isFinite(v));
    return finite.length ? Math.max(...finite) : null;
}

const ESPN_FALLBACK_TIERS = new Set(['espn_fallback', 'espn_fallback_text']);

function _espnSides(snapshot) {
    const tier = snapshot.pressure_source || null;
    return {
        home: snapshot.pressure_source_home || tier,
        away: snapshot.pressure_source_away || tier
    };
}

/**
 * Gates de reemplazo (SOT/tiros) cuando no hay xG de AMBOS lados:
 *  - Tier puro de boxscore (espn_fallback).
 *  - Mezcla texto+boxscore (un lado no tiene xG por commentary).
 * Con ambos lados en espn_fallback_text se mantienen los gates de xG/área.
 */
function _useBoxscoreGates(snapshot) {
    const { home, away } = _espnSides(snapshot);
    if (!ESPN_FALLBACK_TIERS.has(home) && !ESPN_FALLBACK_TIERS.has(away)) return false;
    return !(home === 'espn_fallback_text' && away === 'espn_fallback_text');
}

/** Suma de dos lados tolerando un lado nulo (solo falla si faltan ambos). */
function _sumAvailable(a, b) {
    const x = num(a);
    const y = num(b);
    if (x === null && y === null) return null;
    return (x ?? 0) + (y ?? 0);
}

function _m1Context(snapshot, params, recentOverride) {
    const minute = num(snapshot.minute) ?? 0;
    const xgotFotMob = _sum(num(snapshot.delta_xgot_home_10), num(snapshot.delta_xgot_away_10));
    // Puente xG: si falta xGOT de FotMob, usar xG de FotMob (Tier fotmob_xg)
    // antes de caer al xG por texto de ESPN.
    const xgFotMob = _sum(num(snapshot.delta_xg_home_10), num(snapshot.delta_xg_away_10));
    const xgotEspnText = _sum(num(snapshot.delta_espn_xg_text_home_10), num(snapshot.delta_espn_xg_text_away_10));
    const xgotTotal = xgotFotMob ?? xgFotMob ?? xgotEspnText;
    const shotsBoxFotMob = _sum(num(snapshot.delta_shots_in_box_home_10), num(snapshot.delta_shots_in_box_away_10));
    const shotsBoxEspn = _sum(num(snapshot.delta_espn_shots_in_box_home_10), num(snapshot.delta_espn_shots_in_box_away_10));
    const shotsBoxTotal = shotsBoxFotMob ?? shotsBoxEspn;
    const sotTotal = _sum(num(snapshot.delta_sot_home_10), num(snapshot.delta_sot_away_10));
    const shotsTotal = _sum(num(snapshot.delta_shots_home_10), num(snapshot.delta_shots_away_10));
    // Si no hay xG de commentary (puro boxscore o mezcla texto+boxscore), los
    // gates de xGOT/tiros al área se reemplazan por SOT y tiros.
    const boxscoreGates = _useBoxscoreGates(snapshot);
    const pressureTotal = _sum(num(snapshot.pressure_home), num(snapshot.pressure_away));
    const recent = recentOverride !== undefined
        ? Boolean(recentOverride)
        : Boolean(snapshot.recent_goal_or_red);
    return {
        minute,
        xgotTotal,
        shotsBoxTotal,
        sotTotal,
        shotsTotal,
        pressureTotal,
        recent,
        checks: {
            minute: minute >= params.m1_min_minute && minute <= params.m1_max_minute,
            delta: snapshot.delta_quality !== 'missing',
            xgot: boxscoreGates
                ? (Number.isFinite(sotTotal) && sotTotal >= 2)
                : (Number.isFinite(xgotTotal) && xgotTotal >= params.m1_xgot_total_min),
            shotsBox: boxscoreGates
                ? (Number.isFinite(shotsTotal) && shotsTotal >= 4)
                : (Number.isFinite(shotsBoxTotal) && shotsBoxTotal >= params.m1_shots_box_total_min),
            pressure: Number.isFinite(pressureTotal) && pressureTotal >= params.m1_pressure_total_min,
            noRecentEvent: !recent
        }
    };
}

function _m2Context(snapshot, params) {
    const minute = num(snapshot.minute) ?? 0;
    const scoreHome = num(snapshot.score_home) ?? 0;
    const scoreAway = num(snapshot.score_away) ?? 0;
    const xgotFotMob = _sum(num(snapshot.delta_xgot_home_10), num(snapshot.delta_xgot_away_10));
    // Puente xG: si falta xGOT de FotMob, usar xG de FotMob (Tier fotmob_xg)
    // antes de caer al xG por texto de ESPN.
    const xgFotMob = _sum(num(snapshot.delta_xg_home_10), num(snapshot.delta_xg_away_10));
    const xgotEspnText = _sum(num(snapshot.delta_espn_xg_text_home_10), num(snapshot.delta_espn_xg_text_away_10));
    const xgotTotal = xgotFotMob ?? xgFotMob ?? xgotEspnText;
    const shotsBoxFotMob = _sum(num(snapshot.delta_shots_in_box_home_10), num(snapshot.delta_shots_in_box_away_10));
    const shotsBoxEspn = _sum(num(snapshot.delta_espn_shots_in_box_home_10), num(snapshot.delta_espn_shots_in_box_away_10));
    const shotsBoxTotal = shotsBoxFotMob ?? shotsBoxEspn;
    const sotTotal = _sum(num(snapshot.delta_sot_home_10), num(snapshot.delta_sot_away_10));
    const shotsTotal = _sum(num(snapshot.delta_shots_home_10), num(snapshot.delta_shots_away_10));
    // Puro boxscore o mezcla texto+boxscore: sin xG de ambos lados, los gates
    // se reemplazan por SOT y tiros totales.
    const boxscoreGates = _useBoxscoreGates(snapshot);
    // Bloqueo duro: si cualquier fuente detectó una ocasión clara, palo o
    // penal errado en los últimos 10', M2 no es válido.
    const bigFotMob = _sumAvailable(snapshot.delta_big_chances_home_10, snapshot.delta_big_chances_away_10);
    const bigEspn = _sumAvailable(snapshot.delta_espn_big_chances_home_10, snapshot.delta_espn_big_chances_away_10);
    const bigTotal = _maxFinite(bigFotMob, bigEspn);
    const pressureTotal = _sum(num(snapshot.pressure_home), num(snapshot.pressure_away));
    return {
        minute,
        scoreHome,
        scoreAway,
        xgotTotal,
        shotsBoxTotal,
        sotTotal,
        shotsTotal,
        bigTotal,
        pressureTotal,
        checks: {
            score00: scoreHome === 0 && scoreAway === 0,
            minute: minute >= params.m2_min_minute && minute <= params.m2_max_minute,
            period: snapshot.period === '1H',
            delta: ['exact', 'scaled'].includes(snapshot.delta_quality),
            xgot: boxscoreGates
                ? (Number.isFinite(sotTotal) && sotTotal === 0)
                : (Number.isFinite(xgotTotal) && xgotTotal <= params.m2_xgot_total_max),
            shotsBox: boxscoreGates
                ? (Number.isFinite(shotsTotal) && shotsTotal <= 2)
                : (Number.isFinite(shotsBoxTotal) && shotsBoxTotal <= params.m2_shots_box_total_max),
            bigChances: boxscoreGates
                ? true
                : (Number.isFinite(bigTotal) && bigTotal === 0),
            pressure: Number.isFinite(pressureTotal) && pressureTotal <= params.m2_pressure_total_max,
            reds: (num(snapshot.red_home) ?? 0) === 0 && (num(snapshot.red_away) ?? 0) === 0
        }
    };
}

function _contextJson(snapshot, extra) {
    return {
        xgot_home: num(snapshot.xgot_home),
        xgot_away: num(snapshot.xgot_away),
        shots_in_box_home: num(snapshot.shots_in_box_home),
        shots_in_box_away: num(snapshot.shots_in_box_away),
        touches_box_home: num(snapshot.touches_box_home),
        touches_box_away: num(snapshot.touches_box_away),
        sot_home: num(snapshot.sot_home),
        sot_away: num(snapshot.sot_away),
        corners_home: num(snapshot.corners_home),
        corners_away: num(snapshot.corners_away),
        pressure_home: num(snapshot.pressure_home),
        pressure_away: num(snapshot.pressure_away),
        pressure_source: snapshot.pressure_source || null,
        espn_xg_text_home: num(snapshot.espn_xg_text_home),
        espn_xg_text_away: num(snapshot.espn_xg_text_away),
        espn_shots_in_box_home: num(snapshot.espn_shots_in_box_home),
        espn_shots_in_box_away: num(snapshot.espn_shots_in_box_away),
        espn_big_chances_home: num(snapshot.espn_big_chances_home),
        espn_big_chances_away: num(snapshot.espn_big_chances_away),
        delta_quality: snapshot.delta_quality,
        delta_window_min: num(snapshot.delta_window_min),
        data_quality: snapshot.data_quality,
        ...extra
    };
}

function _baseReasons(snapshot, statsMissing, xgotMissing) {
    const reasons = [];
    if (statsMissing) reasons.push('stats_missing');
    if (xgotMissing) reasons.push('xgot_missing');
    return reasons;
}

/**
 * Evalúa M1 (siempre que delta exista) y M2 (solo 0-0, 25-35, 1H).
 * Devuelve un array de evaluaciones; M3 no se evalúa en F1.
 */
function evaluateSnapshot(snapshot, opts = {}) {
    const params = getParams(opts.params || {});
    const out = [];
    if (!snapshot) return out;

    const scoreHome = num(snapshot.score_home) ?? 0;
    const scoreAway = num(snapshot.score_away) ?? 0;
    const minute = num(snapshot.minute) ?? 0;
    const deltaMissing = snapshot.delta_quality === 'missing';
    const statsMissing = snapshot.delta_quality === 'stats_missing'
        || deltaMissing
        || !metrics.hasRequiredStats(snapshot);
    const xgotMissing = num(snapshot.xgot_home) === null || num(snapshot.xgot_away) === null;
    const mu = num(params.mu_league_total) ?? 2.60;
    const homeShare = num(params.home_share) ?? 0.54;
    const mu1H = num(params.mu_1H_share) ?? 0.45;
    const reds = (num(snapshot.red_home) ?? 0) + (num(snapshot.red_away) ?? 0);
    const stateMultiplier = Math.min(
        1 + 0.05 * Math.min(Math.abs(scoreHome - scoreAway), 2) + 0.08 * reds,
        1.30
    );
    const remaining = Math.max(0, 90 - minute + 2.0);
    const baseTotal = mu * (remaining / 90) * stateMultiplier;
    const pressureHome = num(snapshot.pressure_home);
    const pressureAway = num(snapshot.pressure_away);

    // M1: fuera de la ventana 15–85 no se emite predicción.
    {
        const recent = opts.recentGoalOrRed !== undefined
            ? Boolean(opts.recentGoalOrRed)
            : Boolean(snapshot.recent_goal_or_red);
        const ctx = _m1Context(snapshot, params, recent);
        let p = null;
        if (Number.isFinite(pressureHome) && Number.isFinite(pressureAway)) {
            const lambdaHome = baseTotal * homeShare * Math.exp(params.pressure_decay * clip(pressureHome, -2, 3));
            const lambdaAway = baseTotal * (1 - homeShare) * Math.exp(params.pressure_decay * clip(pressureAway, -2, 3));
            p = 1 - Math.exp(-(lambdaHome + lambdaAway));
        }
        const line = scoreHome + scoreAway + 0.5;
        const canPersist = !deltaMissing
            && minute >= params.m1_min_minute
            && minute <= params.m1_max_minute
            && p !== null
            && Number.isFinite(p)
            && p > 0;
        if (canPersist) {
            const contextOk = p >= params.m1_threshold
                && Object.values(ctx.checks).every(Boolean);
            const reasons = _baseReasons(snapshot, statsMissing, xgotMissing);
            if (!contextOk) reasons.push('context');
            out.push({
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line,
                minute,
                p_model: p,
                passes_context: contextOk,
                verdict: contextOk ? 'ALERTA' : 'NO_ALERTA',
                confidence: _confidence(p, snapshot.delta_quality, params.m1_threshold, snapshot.pressure_source),
                reason_codes: reasons,
                context: _contextJson(snapshot, {
                    pressure_total: ctx.pressureTotal,
                    dominance: (pressureHome !== null && pressureAway !== null) ? pressureHome - pressureAway : null,
                    xgot_total_10: ctx.xgotTotal,
                    shots_in_box_total_10: ctx.shotsBoxTotal,
                    sot_total_10: ctx.sotTotal,
                    shots_total_10: ctx.shotsTotal,
                    recent_goal_or_red: ctx.recent,
                    line
                }),
                model_version: MODEL_VERSION
            });
        }
    }

    // M2: solo en la ventana 0-0 / 25-35 / 1H.
    if (scoreHome === 0 && scoreAway === 0 && minute >= params.m2_min_minute && minute <= params.m2_max_minute) {
        const ctx = _m2Context(snapshot, params);
        const remainingHt = Math.max(0, 45 - minute);
        const baseHt = mu * mu1H * (remainingHt / 45);
        const pressureTotal = ctx.pressureTotal;
        let p = null;
        if (Number.isFinite(pressureTotal)) {
            const lambdaHt = baseHt * Math.exp(params.pressure_decay_ht * clip(pressureTotal, -2, 2));
            p = Math.exp(-lambdaHt);
        }
        if (p === null || !Number.isFinite(p) || p <= 0) {
            // Diagnóstico auditable cuando no hay presión calculable.
            const reasons = ['m2_stats_missing'];
            if (deltaMissing) reasons.push('delta_missing');
            if (statsMissing) reasons.push('stats_missing');
            if (xgotMissing) reasons.push('xgot_missing');
            out.push({
                market_key: 'HT_UNDER_0_5',
                selection: 'under',
                line: 0.5,
                minute,
                p_model: 0.5,
                passes_context: false,
                verdict: 'NO_ALERTA',
                confidence: 'BAJA',
                is_diagnostic: true,
                reason_codes: reasons,
                context: _contextJson(snapshot, {
                    pressure_total: null,
                    dominance: null,
                    xgot_total_10: ctx.xgotTotal,
                    shots_in_box_total_10: ctx.shotsBoxTotal,
                    sot_total_10: ctx.sotTotal,
                    shots_total_10: ctx.shotsTotal,
                    big_chances_total_10: ctx.bigTotal,
                    stats_missing: true,
                    delta_missing: deltaMissing,
                    diagnostic_p_model: true,
                    xgot_missing: xgotMissing,
                    line: 0.5
                }),
                model_version: MODEL_VERSION
            });
            return out;
        }
        const contextOk = p >= params.m2_threshold
            && Object.values(ctx.checks).every(Boolean);
        const reasons = _baseReasons(snapshot, statsMissing, xgotMissing);
        if (!contextOk) reasons.push('context');
        out.push({
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            minute,
            p_model: p,
            passes_context: contextOk,
            verdict: contextOk ? 'ALERTA' : 'NO_ALERTA',
            confidence: _confidence(p, snapshot.delta_quality, params.m2_threshold, snapshot.pressure_source),
            reason_codes: reasons,
            context: _contextJson(snapshot, {
                pressure_total: ctx.pressureTotal,
                dominance: (pressureHome !== null && pressureAway !== null) ? pressureHome - pressureAway : null,
                xgot_total_10: ctx.xgotTotal,
                shots_in_box_total_10: ctx.shotsBoxTotal,
                sot_total_10: ctx.sotTotal,
                shots_total_10: ctx.shotsTotal,
                big_chances_total_10: ctx.bigTotal,
                stats_missing: statsMissing,
                xgot_missing: xgotMissing,
                line: 0.5
            }),
            model_version: MODEL_VERSION
        });
    }

    return out;
}

module.exports = {
    MODEL_VERSION,
    DEFAULTS,
    getParams,
    ensureModel,
    evaluateSnapshot
};
