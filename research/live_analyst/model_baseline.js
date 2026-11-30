'use strict';

/**
 * model_baseline.js — baseline-v0 para M1 y M2.
 *
 * Fórmulas y reglas exactas de MVP_DESIGN.md. Sin odds como feature: las
 * cuotas solo se usan en el gate de precio.
 *
 * M3 queda fuera de F1 (la sonda F0 no encontró team totals/next goal).
 */

const db = require('./db');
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
    m2_min_minute: 20,
    m2_max_minute: 32,
    m2_xgot_total_max: 0.20,
    m2_shots_box_total_max: 2,
    m2_pressure_total_max: -0.2,
    pressure_xgot_weight: 0.40,
    pressure_touches_weight: 0.25,
    pressure_shots_box_weight: 0.20,
    pressure_sot_weight: 0.15,
    pressure_decay: 0.18,
    pressure_decay_ht: 0.20,
    price_buffer: 1.05,
    min_odds: 1.10,
    max_odds: 6.00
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

function _marketFor(markets, marketKey, selection, line) {
    const list = Array.isArray(markets) ? markets : [];
    return list.find(m => m.market_key === marketKey
        && m.selection === selection
        && Math.abs(Number(m.line) - Number(line)) < 1e-9) || null;
}

function _priceResult(market, p, params) {
    const odds = num(market?.price);
    const fair = 1 / p;
    const min = fair * params.price_buffer;
    const inRange = odds !== null && odds >= params.min_odds && odds <= params.max_odds;
    const passesPrice = odds !== null && inRange && odds >= min;
    return {
        market_odds: odds,
        fair_odds: fair,
        min_odds: min,
        passes_price: passesPrice,
        price_in_range: inRange,
        edge_pct: odds !== null ? p * odds - 1 : null
    };
}

function _confidence(p, deltaQuality, threshold) {
    if (p >= Math.max(threshold, 0.70) && deltaQuality === 'exact') return 'ALTA';
    if (p >= threshold && (deltaQuality === 'exact' || deltaQuality === 'scaled')) return 'MEDIA';
    return 'BAJA';
}

function _m1Context(snapshot, params, recentOverride) {
    const minute = num(snapshot.minute) ?? 0;
    const xgotTotal = _sum(num(snapshot.delta_xgot_home_10), num(snapshot.delta_xgot_away_10));
    const shotsBoxTotal = _sum(num(snapshot.delta_shots_in_box_home_10), num(snapshot.delta_shots_in_box_away_10));
    const pressureTotal = _sum(num(snapshot.pressure_home), num(snapshot.pressure_away));
    const recent = recentOverride !== undefined
        ? Boolean(recentOverride)
        : Boolean(snapshot.recent_goal_or_red);
    return {
        minute,
        xgotTotal,
        shotsBoxTotal,
        pressureTotal,
        recent,
        checks: {
            minute: minute >= params.m1_min_minute && minute <= params.m1_max_minute,
            delta: snapshot.delta_quality !== 'missing',
            xgot: Number.isFinite(xgotTotal) && xgotTotal >= params.m1_xgot_total_min,
            shotsBox: Number.isFinite(shotsBoxTotal) && shotsBoxTotal >= params.m1_shots_box_total_min,
            pressure: Number.isFinite(pressureTotal) && pressureTotal >= params.m1_pressure_total_min,
            noRecentEvent: !recent
        }
    };
}

function _m2Context(snapshot, params) {
    const minute = num(snapshot.minute) ?? 0;
    const scoreHome = num(snapshot.score_home) ?? 0;
    const scoreAway = num(snapshot.score_away) ?? 0;
    const xgotTotal = _sum(num(snapshot.delta_xgot_home_10), num(snapshot.delta_xgot_away_10));
    const shotsBoxTotal = _sum(num(snapshot.delta_shots_in_box_home_10), num(snapshot.delta_shots_in_box_away_10));
    const bigTotal = _sum(num(snapshot.delta_big_chances_home_10), num(snapshot.delta_big_chances_away_10));
    const pressureTotal = _sum(num(snapshot.pressure_home), num(snapshot.pressure_away));
    return {
        minute,
        scoreHome,
        scoreAway,
        xgotTotal,
        shotsBoxTotal,
        bigTotal,
        pressureTotal,
        checks: {
            score00: scoreHome === 0 && scoreAway === 0,
            minute: minute >= params.m2_min_minute && minute <= params.m2_max_minute,
            period: snapshot.period === '1H',
            delta: snapshot.delta_quality !== 'missing',
            xgot: Number.isFinite(xgotTotal) && xgotTotal <= params.m2_xgot_total_max,
            shotsBox: Number.isFinite(shotsBoxTotal) && shotsBoxTotal <= params.m2_shots_box_total_max,
            bigChances: Number.isFinite(bigTotal) && bigTotal === 0,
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
        delta_quality: snapshot.delta_quality,
        delta_window_min: num(snapshot.delta_window_min),
        data_quality: snapshot.data_quality,
        ...extra
    };
}

/**
 * Evalúa M1 (siempre que delta exista) y M2 (solo 0-0, 20-32, 1H).
 * Devuelve un array de evaluaciones; M3 no se evalúa en F1.
 */
function evaluateSnapshot(snapshot, markets, opts = {}) {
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

    // M1: fuera de la ventana 15–85 no se emite predicción (evita p=0/Infinity
    // en tiempo de descuento, p.ej. minuto 92).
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
        const market = _marketFor(markets, 'OVER_CURRENT_PLUS_0_5', 'over', line);
        const fairOdds = (p !== null && Number.isFinite(p) && p > 0) ? 1 / p : null;
        const minOdds = fairOdds !== null ? fairOdds * params.price_buffer : null;
        const canPersist = !deltaMissing
            && minute >= params.m1_min_minute
            && minute <= params.m1_max_minute
            && p !== null
            && Number.isFinite(p)
            && p > 0
            && Number.isFinite(fairOdds)
            && Number.isFinite(minOdds);
        if (!canPersist) {
            // No se inserta model_predictions fuera de ventana o con p inválida.
        } else {
            const price = _priceResult(market, p, params);
            const contextOk = p >= params.m1_threshold
                && Object.values(ctx.checks).every(Boolean);
            const verdict = !contextOk
                ? 'NO_ALERTA'
                : (price.market_odds === null ? 'NO_ALERTA' : (price.passes_price ? 'ENTRAR' : 'NO ENTRAR - mal precio'));
            const reasons = [];
            if (statsMissing) reasons.push('stats_missing');
            if (xgotMissing) reasons.push('xgot_missing');
            if (!contextOk) reasons.push('context');
            if (price.market_odds === null) reasons.push('no_price');
            else if (!price.price_in_range) reasons.push('price_out_of_range');
            else if (!price.passes_price) reasons.push('price_below_min');
            out.push({
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line,
                minute,
                p_model: p,
                fair_odds: fairOdds,
                min_odds: minOdds,
                market_odds: price.market_odds,
                edge_pct: price.edge_pct,
                passes_context: contextOk,
                passes_price: price.passes_price,
                verdict,
                confidence: _confidence(p, snapshot.delta_quality, params.m1_threshold),
                reason_codes: reasons,
                context: _contextJson(snapshot, {
                    pressure_total: ctx.pressureTotal,
                    dominance: (pressureHome !== null && pressureAway !== null) ? pressureHome - pressureAway : null,
                    xgot_total_10: ctx.xgotTotal,
                    shots_in_box_total_10: ctx.shotsBoxTotal,
                    recent_goal_or_red: ctx.recent,
                    line
                }),
                model_version: MODEL_VERSION
            });
        }
    }

    // M2: solo en la ventana 0-0 / 20-32 / 1H.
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
        const market = _marketFor(markets, 'HT_UNDER_0_5', 'under', 0.5);
        const m2LineMissing = Boolean(opts.m2LineMissing);
        const m2Status = opts.m2Status
            || (m2LineMissing ? 'line_missing' : (market ? 'line_0.5' : null));
        const fairOdds = (p !== null && Number.isFinite(p) && p > 0) ? 1 / p : null;
        const minOdds = fairOdds !== null ? fairOdds * params.price_buffer : null;
        if (p === null || !Number.isFinite(p) || p <= 0
            || !Number.isFinite(fairOdds) || !Number.isFinite(minOdds)) {
            // No hay presión calculable (stats NULL). Persistimos igual una fila
            // diagnóstica NO_ALERTA para que el silencio sea auditable.
            const diagP = 0.5;
            const diagFair = 2.0;
            const diagMin = diagFair * params.price_buffer;
            const price = _priceResult(market, diagP, params);
            const reasons = ['m2_stats_missing'];
            if (deltaMissing) reasons.push('delta_missing');
            if (statsMissing) reasons.push('stats_missing');
            if (xgotMissing) reasons.push('xgot_missing');
            if (m2LineMissing) reasons.push('m2_line_missing');
            if (m2Status === 'other_line') reasons.push('m2_other_line');
            out.push({
                market_key: 'HT_UNDER_0_5',
                selection: 'under',
                line: 0.5,
                minute,
                p_model: diagP,
                fair_odds: diagFair,
                min_odds: diagMin,
                market_odds: price.market_odds,
                edge_pct: null,
                passes_context: false,
                passes_price: false,
                verdict: 'NO_ALERTA',
                confidence: 'BAJA',
                reason_codes: reasons,
                context: _contextJson(snapshot, {
                    pressure_total: null,
                    dominance: null,
                    xgot_total_10: ctx.xgotTotal,
                    shots_in_box_total_10: ctx.shotsBoxTotal,
                    big_chances_total_10: ctx.bigTotal,
                    stats_missing: true,
                    delta_missing: deltaMissing,
                    diagnostic_p_model: true,
                    m2_line_missing: m2LineMissing,
                    m2_status: m2Status,
                    xgot_missing: xgotMissing,
                    line: 0.5
                }),
                model_version: MODEL_VERSION
            });
            return out;
        }
        const price = _priceResult(market, p, params);
        const contextOk = p >= params.m2_threshold
            && Object.values(ctx.checks).every(Boolean);
        const verdict = !contextOk
            ? 'NO_ALERTA'
            : (price.market_odds === null ? 'NO_ALERTA' : (price.passes_price ? 'ENTRAR' : 'NO ENTRAR - mal precio'));
        const reasons = [];
        if (statsMissing) reasons.push('stats_missing');
        if (xgotMissing) reasons.push('xgot_missing');
        if (!contextOk) reasons.push('context');
        if (m2LineMissing) reasons.push('m2_line_missing');
        if (m2Status === 'other_line') reasons.push('m2_other_line');
        if (price.market_odds === null) reasons.push('no_price');
        else if (!price.price_in_range) reasons.push('price_out_of_range');
        else if (!price.passes_price) reasons.push('price_below_min');
        out.push({
            market_key: 'HT_UNDER_0_5',
            selection: 'under',
            line: 0.5,
            minute,
            p_model: p,
            fair_odds: fairOdds,
            min_odds: minOdds,
            market_odds: price.market_odds,
            edge_pct: price.edge_pct,
            passes_context: contextOk,
            passes_price: price.passes_price,
            verdict,
            confidence: _confidence(p, snapshot.delta_quality, params.m2_threshold),
            reason_codes: reasons,
            context: _contextJson(snapshot, {
                pressure_total: ctx.pressureTotal,
                dominance: (pressureHome !== null && pressureAway !== null) ? pressureHome - pressureAway : null,
                xgot_total_10: ctx.xgotTotal,
                shots_in_box_total_10: ctx.shotsBoxTotal,
                big_chances_total_10: ctx.bigTotal,
                stats_missing: statsMissing,
                m2_line_missing: m2LineMissing,
                m2_status: m2Status,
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
    evaluateSnapshot,
    _marketFor
};
