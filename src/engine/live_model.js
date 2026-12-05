// @ts-check
'use strict';

const { estimatePrematch, fitLiveOdds } = require('./prematch_model');

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * @param {any} value
 */
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;

/**
 * @param {any} value
 * @returns {number|null}
 */
const finiteOrNull = value => value !== null && value !== undefined && value !== ''
    && Number.isFinite(Number(value))
    ? Number(value)
    : null;

/**
 * Curva empírica no-lineal de intensidad de gol por tramo de minuto en fútbol real:
 * ~43% en el 1T (0'-45') y ~57% en el 2T (45'-94') por fatiga, cambios y descuento.
 * Evita el sesgo de decaimiento lineal que subestima goles tardíos (min 70'-90'+).
 *
 * @param {number} minute
 * @returns {number} Fracción [0, 1] de los goles esperados totales aún por ocurrir
 */
function remainingGoalShare(minute) {
    const m = clamp(number(minute), 0, 94);
    const segments = [
        { start: 0, end: 15, rate: 0.82 },
        { start: 15, end: 30, rate: 0.94 },
        { start: 30, end: 45, rate: 1.00 },
        { start: 45, end: 60, rate: 1.04 },
        { start: 60, end: 75, rate: 1.12 },
        { start: 75, end: 94, rate: 1.24 }
    ];
    let totalMass = 0;
    let remainingMass = 0;
    for (const seg of segments) {
        const len = seg.end - seg.start;
        totalMass += len * seg.rate;
        if (m < seg.end) {
            const remLen = seg.end - Math.max(m, seg.start);
            remainingMass += remLen * seg.rate;
        }
    }
    return totalMass > 0 ? clamp(remainingMass / totalMass, 0, 1) : 0;
}

/**
 * Actualización Bayesiana conjugada Gamma-Poisson usando xG real por localización de remate
 * extraído del jugada-a-jugada de ESPN (`xgShotL/V` y `peligroRec10XGL/V`):
 *   lambda_post = (k0 * lambda0 + xG_obs) / (k0 + elapsedShare)
 * Propiedad exacta: si xG_obs == lambda0 * elapsedShare, el multiplicador es 1.0000.
 *
 * @param {number} teamPriorLambda
 * @param {number} elapsedShare
 * @param {number|null} xgCumulative
 * @param {number|null} xgRecent10
 * @param {number} [recent10Share] fracción real de goles esperados en los
 *   últimos 10 minutos (curva no-lineal `remainingGoalShare`); default 10/90
 *   plano para compatibilidad con llamadas de 4 argumentos.
 * @returns {number|null}
 */
function gammaPoissonXgMultiplier(teamPriorLambda, elapsedShare, xgCumulative, xgRecent10, recent10Share = 10 / 90) {
    if (xgCumulative === null || !(teamPriorLambda > 0.05) || elapsedShare < 0.06) return null;
    // Prior pseudo-muestra k0 = 1.35 partidos: evita sobrerreaccionar a 10 minutos,
    // pero da ~34% de peso real al xG observado al minuto 70.
    const k0 = 1.35;
    const safeXg = Math.max(0, xgCumulative);
    const posteriorLambda = (k0 * teamPriorLambda + safeXg) / (k0 + elapsedShare);
    let ratio = posteriorLambda / teamPriorLambda;

    // Ajuste fino por momentum xG de los últimos 10 minutos, comparado contra
    // la fracción REAL de goles esperados en esa ventana (no-lineal por tramo;
    // plano 1/9 subestimaba la actividad esperada al final y sobreconfiaba).
    if (xgRecent10 !== null && elapsedShare >= 0.12) {
        const safeRecentShare = clamp(finiteOrNull(recent10Share) ?? (10 / 90), 0.04, 0.25);
        const exp10 = teamPriorLambda * safeRecentShare;
        const recentRatio = (Math.max(0, xgRecent10) + 0.25) / (exp10 + 0.25);
        const recentTilt = 1 + Math.tanh(Math.log(clamp(recentRatio, 0.35, 3.0))) * 0.10;
        ratio *= recentTilt;
    }

    return clamp(ratio, 0.75, 1.28);
}

/**
 * Calcula un multiplicador de ritmo/presión CENTRADO EN 1.0 usando actualización
 * Bayesiana Gamma-Poisson de tiros al arco, tiros totales, córners y ataques peligrosos
 * comparados contra la producción esperada para el λ prepartido del equipo.
 *
 * @param {'home'|'away'} side
 * @param {number} teamPriorLambda
 * @param {number} minute
 * @param {any} stats
 * @param {any} deltas
 */
function computeCenteredPressure(side, teamPriorLambda, minute, stats, deltas) {
    const suffix = side === 'home' ? 'Home' : 'Away';
    const sot = finiteOrNull(stats[`shotsOnTarget${suffix}`]);
    const totalShots = finiteOrNull(stats[`totalShots${suffix}`]);
    const corners = finiteOrNull(stats[`corners${suffix}`]);
    const danger = finiteOrNull(stats[`dangerousAttacks${suffix}`]);
    const possession = finiteOrNull(stats[`possession${suffix}`]);

    const deltaSot = finiteOrNull(deltas[`delta_sot_${side}_10`]);
    const deltaShots = finiteOrNull(deltas[`delta_shots_${side}_10`]);
    const deltaCorners = finiteOrNull(deltas[`delta_corners_${side}_10`]);
    const deltaDanger = finiteOrNull(deltas[`delta_dangerous_attacks_${side}_10`]);

    const hasAnyCumulative = sot !== null || totalShots !== null || corners !== null || danger !== null;
    const hasAnyDelta = deltaSot !== null || deltaShots !== null || deltaCorners !== null || deltaDanger !== null;

    if (!hasAnyCumulative && !hasAnyDelta && possession === null) return 1;

    const lambdaScale = clamp((teamPriorLambda || 1.35) / 1.35, 0.55, 1.85);
    const exp90 = {
        sot: 4.4 * lambdaScale,
        shots: 12.2 * lambdaScale,
        corners: 4.8 * lambdaScale,
        danger: 45.0 * lambdaScale
    };

    const elapsed = clamp(minute, 5, 92);
    const elapsedShare = elapsed / 90;

    let cumScore = 0;
    let cumWeight = 0;
    const addCumulative = (obs, expected90, priorPseudoCount, weight) => {
        if (obs === null) return;
        const expectedNow = expected90 * elapsedShare;
        const posteriorRatio = (Math.max(0, obs) + priorPseudoCount) / (expectedNow + priorPseudoCount);
        cumScore += Math.log(clamp(posteriorRatio, 0.35, 2.8)) * weight;
        cumWeight += weight;
    };
    addCumulative(sot, exp90.sot, 1.6, 0.45);
    addCumulative(danger, exp90.danger, 12.0, 0.25);
    addCumulative(totalShots, exp90.shots, 4.0, 0.18);
    addCumulative(corners, exp90.corners, 2.0, 0.12);

    const timeConfidence = elapsed / (elapsed + 22);
    const cumulativeSignal = cumWeight > 0 ? (cumScore / cumWeight) * timeConfidence : 0;

    let momScore = 0;
    let momWeight = 0;
    const addMomentum = (delta, expected90, priorPseudo, weight) => {
        if (delta === null) return;
        const expected10 = expected90 * (10 / 90);
        const ratio = (Math.max(0, delta) + priorPseudo) / (expected10 + priorPseudo);
        momScore += Math.log(clamp(ratio, 0.35, 3.2)) * weight;
        momWeight += weight;
    };
    addMomentum(deltaSot, exp90.sot, 0.75, 0.48);
    addMomentum(deltaDanger, exp90.danger, 4.5, 0.24);
    addMomentum(deltaShots, exp90.shots, 1.5, 0.16);
    addMomentum(deltaCorners, exp90.corners, 0.8, 0.12);

    const momentumSignal = momWeight > 0 ? (momScore / momWeight) : 0;

    let combinedSignal = 0;
    if (cumWeight > 0 && momWeight > 0) {
        combinedSignal = 0.55 * cumulativeSignal + 0.45 * momentumSignal;
    } else if (cumWeight > 0) {
        combinedSignal = cumulativeSignal;
    } else if (momWeight > 0) {
        combinedSignal = momentumSignal;
    }

    const possessionFactor = possession === null
        ? 1
        : clamp(1 + (possession - 50) * 0.0012, 0.94, 1.06);

    return clamp((1 + Math.tanh(combinedSignal * 1.15) * 0.22) * possessionFactor, 0.76, 1.24);
}

/**
 * Factor empírico de tarjetas rojas:
 * - 11 vs 10: equipo con 10 cae ~32% (0.68x) y rival sube ~28% (1.28x).
 * - 10 vs 10 (mismo número de rojas): se abren espacios para ambos (~1.05x).
 *
 * @param {number} redHome
 * @param {number} redAway
 */
function redCardMultipliers(redHome, redAway) {
    if (redHome === 0 && redAway === 0) return { home: 1, away: 1 };
    if (redHome === redAway) {
        const openBoost = Math.pow(1.05, Math.min(redHome, 2));
        return { home: openBoost, away: openBoost };
    }
    const netAdvHome = redAway - redHome;
    const sharedOpenBoost = Math.min(redHome, redAway) > 0 ? 1.03 : 1;
    const home = (netAdvHome > 0 ? Math.pow(1.28, netAdvHome) : Math.pow(0.68, -netAdvHome)) * sharedOpenBoost;
    const away = (netAdvHome < 0 ? Math.pow(1.28, -netAdvHome) : Math.pow(0.68, netAdvHome)) * sharedOpenBoost;
    return { home: clamp(home, 0.35, 1.75), away: clamp(away, 0.35, 1.75) };
}

/**
 * Ajuste por estado del marcador y contexto de vuelta en eliminatoria.
 * @param {number} minute
 * @param {number} scoreHome
 * @param {number} scoreAway
 * @param {any} eliminatoria
 */
function gameStateMultipliers(minute, scoreHome, scoreAway, eliminatoria) {
    let home = 1;
    let away = 1;
    let urgency = false;

    const diff = scoreHome - scoreAway;
    const absDiff = Math.abs(diff);

    const isSecondLeg = Boolean(eliminatoria?.esVuelta)
        && Number.isFinite(Number(eliminatoria?.globalLocal))
        && Number.isFinite(Number(eliminatoria?.globalVisita));
    const effectiveDiff = isSecondLeg
        ? Number(eliminatoria.globalLocal) - Number(eliminatoria.globalVisita)
        : diff;
    const effectiveAbs = Math.abs(effectiveDiff);

    if (minute >= 60) {
        const lateRamp = clamp((minute - 60) / 22, 0, 1);
        if (effectiveAbs === 1) {
            urgency = minute >= 65;
            const trailingBoost = 1.06 + lateRamp * 0.13;
            const leadingFactor = 0.98 - lateRamp * 0.03;
            if (effectiveDiff < 0) {
                home *= trailingBoost;
                away *= leadingFactor;
            } else {
                away *= trailingBoost;
                home *= leadingFactor;
            }
        } else if (effectiveAbs === 2 && minute >= 65) {
            urgency = true;
            const trailingFactor = minute < 82 ? 1.06 : 0.97;
            const leadingFactor = 0.90;
            if (effectiveDiff < 0) {
                home *= trailingFactor;
                away *= leadingFactor;
            } else {
                away *= trailingFactor;
                home *= leadingFactor;
            }
        } else if (effectiveAbs >= 3 && minute >= 65) {
            if (effectiveDiff < 0) {
                home *= 0.88;
                away *= 0.82;
            } else {
                away *= 0.88;
                home *= 0.82;
            }
        } else if (absDiff === 0 && scoreHome === 0 && scoreAway === 0 && minute >= 72 && !isSecondLeg) {
            home *= 0.94;
            away *= 0.94;
        }
    }

    return { home, away, urgency };
}

/**
 * @param {any} [context]
 */
function estimateLive(context = {}) {
    const prior = context.prior || estimatePrematch(context);
    if (!Number.isFinite(prior?.lambda_home) || !Number.isFinite(prior?.lambda_away)) {
        return { ...prior, lambda_home_remaining: null, lambda_away_remaining: null, dataQuality: 'minimal' };
    }

    const minute = clamp(number(context.minute), 0, 99);
    const scoreHome = Math.max(0, number(context.scoreHome));
    const scoreAway = Math.max(0, number(context.scoreAway));
    const redHome = Math.max(0, number(context.redCardsHome));
    const redAway = Math.max(0, number(context.redCardsAway));
    const remaining = clamp(93.5 - minute, 0, 93.5);
    const remainingShare = remainingGoalShare(minute);
    const elapsedShare = clamp(1 - remainingShare, 0, 1);

    let homeRate = prior.lambda_home * remainingShare;
    let awayRate = prior.lambda_away * remainingShare;

    const reds = redCardMultipliers(redHome, redAway);
    homeRate *= reds.home;
    awayRate *= reds.away;

    const stats = context.stats || {};
    const deltas = context.deltas || {};
    const boxPressureHome = computeCenteredPressure('home', prior.lambda_home, minute, stats, deltas);
    const boxPressureAway = computeCenteredPressure('away', prior.lambda_away, minute, stats, deltas);

    // Actualización Bayesiana Gamma-Poisson usando xG real:
    //  1) 365Scores (`stats.xgHome/xgAway` + xGOT) tiene prioridad sobre la
    //     estimación por texto de ESPN (`contextoVivo.xgShotL/V`).
    //  2) Si faltan xG de 365Scores en algún lado, fallback exacto a ESPN text.
    const cv = context.contextoVivo;
    /** @type {number|null} */
    let xgMultHome = null;
    /** @type {number|null} */
    let xgMultAway = null;
    /** @type {'scores365' | 'espn_text' | 'none'} */
    let xg_source = 'none';
    const xgHome365 = finiteOrNull(stats.xgHome);
    const xgAway365 = finiteOrNull(stats.xgAway);
    // Fracción real de goles esperados en los últimos 10 minutos según la
    // propia curva no-lineal (el 2T tardío pesa más que un ritmo plano 1/9).
    const recent10Share = Math.max(0.05, remainingGoalShare(Math.max(0, minute - 10)) - remainingGoalShare(minute));
    if (xgHome365 !== null && xgAway365 !== null) {
        const xgotHome = finiteOrNull(stats.xgotHome);
        const xgotAway = finiteOrNull(stats.xgotAway);
        // Blend suave con xGOT para capturar calidad de remate al arco sin
        // sobreajustar a atajadas/desvíos puntuales.
        const xgEfectivoHome = xgotHome !== null ? 0.75 * xgHome365 + 0.25 * xgotHome : xgHome365;
        const xgEfectivoAway = xgotAway !== null ? 0.75 * xgAway365 + 0.25 * xgotAway : xgAway365;
        xgMultHome = gammaPoissonXgMultiplier(
            prior.lambda_home, elapsedShare, xgEfectivoHome, finiteOrNull(deltas.delta_xg_home_10), recent10Share);
        xgMultAway = gammaPoissonXgMultiplier(
            prior.lambda_away, elapsedShare, xgEfectivoAway, finiteOrNull(deltas.delta_xg_away_10), recent10Share);
        // Recién etiquetar la fuente si el multiplicador realmente se calculó:
        // en minutos 1–5 elapsedShare < 0.06 y gamma devuelve null en ambos.
        if (xgMultHome !== null || xgMultAway !== null) xg_source = 'scores365';
    } else if (cv && typeof cv === 'object' && cv.tieneComentario) {
        const xgL = finiteOrNull(cv.xgShotL);
        const xgV = finiteOrNull(cv.xgShotV);
        const recL = finiteOrNull(cv.peligroRec10XGL);
        const recV = finiteOrNull(cv.peligroRec10XGV);
        const parsedShots = number(cv.rematesParsedL) + number(cv.rematesParsedV);
        if (parsedShots > 0 || (minute >= 20 && xgL !== null && xgV !== null)) {
            xgMultHome = gammaPoissonXgMultiplier(prior.lambda_home, elapsedShare, xgL, recL, recent10Share);
            xgMultAway = gammaPoissonXgMultiplier(prior.lambda_away, elapsedShare, xgV, recV, recent10Share);
            if (xgMultHome !== null || xgMultAway !== null) xg_source = 'espn_text';
        }
    }

    // Fusión sin doble conteo: con xG de texto de ESPN se mantiene 55/45 fijo.
    // Con xG real de 365Scores el peso crece con el minuto (0.55 → 0.75) para
    // no duplicar la señal de tiros que ya trae el boxPressure. Sin mult por
    // xGOT−goles: el xGOT ya entró limpio en 0.75·xG + 0.25·xGOT.
    const xgWeight = xg_source === 'scores365'
        ? clamp(0.55 + 0.20 * elapsedShare, 0.55, 0.75)
        : 0.55;
    const pressureHome = xgMultHome !== null ? (xgWeight * xgMultHome + (1 - xgWeight) * boxPressureHome) : boxPressureHome;
    const pressureAway = xgMultAway !== null ? (xgWeight * xgMultAway + (1 - xgWeight) * boxPressureAway) : boxPressureAway;
    homeRate *= pressureHome;
    awayRate *= pressureAway;

    const gameState = gameStateMultipliers(minute, scoreHome, scoreAway, context.eliminatoria);
    homeRate *= gameState.home;
    awayRate *= gameState.away;

    // Señales tácticas reales ya extraídas de ESPN ($0):
    // portero lesionado/reemplazado, atacante lesionado, balance de cambios y ocasiones claras/palos.
    let tacticalHome = 1;
    let tacticalAway = 1;
    if (cv && typeof cv === 'object') {
        if (cv.lesionPorteroL || cv.porteroSalioL) tacticalAway *= 1.10;
        if (cv.lesionPorteroV || cv.porteroSalioV) tacticalHome *= 1.10;
        if (cv.lesionAtacanteL) tacticalHome *= 0.94;
        if (cv.lesionAtacanteV) tacticalAway *= 0.94;

        const balH = number(cv.balanceCambiosL);
        const balA = number(cv.balanceCambiosV);
        if (balH !== 0) tacticalHome *= clamp(1 + balH * 0.02, 0.94, 1.06);
        if (balA !== 0) tacticalAway *= clamp(1 + balA * 0.02, 0.94, 1.06);

        // Si xG de commentary NO estuvo activo, usar ocasiones claras y palos como proxy
        if (cv.tieneComentario && xgMultHome === null && xgMultAway === null) {
            const clearH = Math.max(0, number(cv.ocasionClaraL)) + Math.max(0, number(cv.palosL)) * 0.5;
            const clearA = Math.max(0, number(cv.ocasionClaraV)) + Math.max(0, number(cv.palosV)) * 0.5;
            if (clearH > 0) tacticalHome *= clamp(1 + Math.min(clearH, 4) * 0.02, 1, 1.08);
            if (clearA > 0) tacticalAway *= clamp(1 + Math.min(clearA, 4) * 0.02, 1, 1.08);
        }
        tacticalHome = clamp(tacticalHome, 0.85, 1.20);
        tacticalAway = clamp(tacticalAway, 0.85, 1.20);
        homeRate *= tacticalHome;
        awayRate *= tacticalAway;
    }

    // Fusión Bayesiana con cuotas reales EN VIVO cuando están verificadas:
    // protege contra puntos ciegos en campo (clima, lesiones no reportadas, pacto de empate)
    // sin anular la ventaja estadística del motor.
    let liveMarketFused = false;
    if (context.liveOdds && remainingShare > 0.03) {
        const modelTotal = homeRate + awayRate;
        const modelShare = modelTotal > 0 ? homeRate / modelTotal : 0.52;
        const liveFit = fitLiveOdds(context.liveOdds, {
            scoreHome,
            scoreAway,
            homeShare: modelShare,
            rho: prior.rho,
            cov: prior.cov,
            remainingShare
        });
        if (liveFit && liveFit.error < 0.018) {
            const liveMarketWeight = (liveFit.has1x2 && liveFit.hasTotals) ? 0.40 : 0.30;
            const modelWeight = 1 - liveMarketWeight;
            homeRate = modelWeight * homeRate + liveMarketWeight * liveFit.lambda_home;
            awayRate = modelWeight * awayRate + liveMarketWeight * liveFit.lambda_away;
            liveMarketFused = true;
        }
    }

    return {
        ...prior,
        lambda_home_remaining: clamp(homeRate, 0, 5),
        lambda_away_remaining: clamp(awayRate, 0, 5),
        remaining_minutes: remaining,
        remaining_goal_share: Number(remainingShare.toFixed(4)),
        liveMarketFused,
        dataQuality: prior.dataQuality === 'minimal'
            ? 'minimal'
            : context.liveDataQuality || (context.liveStatsAvailable ? prior.dataQuality : 'partial'),
        adjustments: {
            red_cards_home: redHome,
            red_cards_away: redAway,
            red_mult_home: Number(reds.home.toFixed(4)),
            red_mult_away: Number(reds.away.toFixed(4)),
            pressure_home: Number(pressureHome.toFixed(4)),
            pressure_away: Number(pressureAway.toFixed(4)),
            xg_mult_home: xgMultHome !== null ? Number(xgMultHome.toFixed(4)) : null,
            xg_mult_away: xgMultAway !== null ? Number(xgMultAway.toFixed(4)) : null,
            xg_source,
            game_state_home: Number(gameState.home.toFixed(4)),
            game_state_away: Number(gameState.away.toFixed(4)),
            tactical_home: Number(tacticalHome.toFixed(4)),
            tactical_away: Number(tacticalAway.toFixed(4)),
            live_market_fused: liveMarketFused,
            trailing_team_urgency: gameState.urgency
        }
    };
}

module.exports = {
    estimateLive,
    remainingGoalShare,
    gammaPoissonXgMultiplier,
    computeCenteredPressure,
    redCardMultipliers
};
