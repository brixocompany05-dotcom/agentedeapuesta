'use strict';

/**
 * tickets.js — armado cuantitativo de tickets combinados.
 *
 * Reglas duras:
 *  - Solo entran jugadas prepartido con convicción fuerte, datos completos,
 *    cuota real verificada (> 1.05 y <= 6.00), sin bloqueo del motor y sin
 *    sobreprecio extremo (EV individual >= -18%).
 *  - Máximo una jugada por partido (independencia real entre selecciones).
 *  - Entre 2 y 3 selecciones por ticket, nunca 4 patas.
 *  - Fórmula exacta para mercados con devolución/void (DNB y líneas enteras):
 *      E[R_i] = w_i * odds_i + v_i * 1
 *      EV_exact = prod(E[R_i]) - 1
 *  - Ranking cuantitativo ajustado por credibilidad de mercado (encogimiento
 *    bayesiano cuando el modelo discrepa >22 pts de la cuota), penalización
 *    por patas con EV negativo, preferencia por precisión/convicción ALTA y
 *    diversificación suave entre perfiles.
 */

const MIN_VERIFIED_ODDS = 1.05;
const MAX_VERIFIED_ODDS = 6.0;
const MIN_INDIVIDUAL_EV = -0.18;
const MIN_SELECTIONS = 2;
const MAX_SELECTIONS = 3;
const ODDS_EPSILON = 1e-9;
const MAX_CANDIDATE_LEGS = 150;
const MAX_LEGS_PER_MATCH = 6;
const MAX_CREDIBLE_PROB_GAP = 0.22;
const EXCESS_GAP_SHRINKAGE = 0.35;
const MAX_CREDIBLE_LEG_MULT = 1.45;
const PARLAY_KELLY_FRACTION = 0.125; // Octavo de Kelly por mayor varianza en combinadas
const MAX_PARLAY_KELLY_PCT = 3.0;

const TICKET_PROFILES = [
    {
        key: 'conservador',
        name: 'Conservador',
        min_odds: 1.65,
        max_odds: 2.15,
        min_selections: 2,
        max_selections: 2,
        min_probability: 0.42
    },
    {
        key: 'equilibrado',
        name: 'Equilibrado',
        min_odds: 2.15,
        max_odds: 3.10,
        min_selections: 2,
        max_selections: 3,
        min_probability: 0.30
    },
    {
        key: 'cuota-alta',
        name: 'Cuota alta',
        min_odds: 3.10,
        max_odds: 4.80,
        min_selections: 2,
        max_selections: 3,
        min_probability: 0.20
    }
];

function numberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function legOdds(leg) {
    return numberOrNull(leg?.odds ?? leg?.market_odds);
}

function legProbability(leg) {
    return numberOrNull(leg?.probability);
}

function legPushProbability(leg) {
    const push = numberOrNull(leg?.push_probability);
    if (push === null || push <= 0 || push >= 1) return 0;
    return push;
}

/**
 * Retorno esperado exacto de una pata individual considerando devolución (void/push).
 * - Para DNB: probability es condicional P(W | no empate), por lo que:
 *     w = p * (1 - v),  E[R] = w * odds + v * 1 = (1 - v) * p * odds + v.
 * - Para líneas enteras (OVER_UNDER 2.0/3.0): probability ya es P(ganar) incondicional:
 *     E[R] = p * odds + v * 1.
 * - Para mercados sin push (v = 0): E[R] = p * odds.
 */
function legExpectedReturn(leg) {
    const odds = legOdds(leg);
    const prob = legProbability(leg);
    if (odds === null || prob === null) return 0;
    const push = legPushProbability(leg);
    if (push <= 0) return prob * odds;
    if (leg.market_key === 'DNB') {
        const winProb = prob * (1 - push);
        return winProb * odds + push;
    }
    return prob * odds + push;
}

/**
 * Retorno esperado conservador para ranking: amortigua discrepancias extremas
 * entre el modelo y una cuota de mercado (protege contra cuotas obsoletas o bajas
 * de último minuto no reflejadas en tablas).
 */
function credibleLegReturn(leg) {
    const odds = legOdds(leg);
    const prob = legProbability(leg);
    if (odds === null || prob === null) return 0;
    const implied = 1 / odds;
    const gap = prob - implied;
    const effectiveProb = gap > MAX_CREDIBLE_PROB_GAP
        ? Math.min(0.99, implied + MAX_CREDIBLE_PROB_GAP + (gap - MAX_CREDIBLE_PROB_GAP) * EXCESS_GAP_SHRINKAGE)
        : prob;
    const push = legPushProbability(leg);
    let expectedMult;
    if (push <= 0) {
        expectedMult = effectiveProb * odds;
    } else if (leg.market_key === 'DNB') {
        expectedMult = effectiveProb * (1 - push) * odds + push;
    } else {
        expectedMult = effectiveProb * odds + push;
    }
    return Math.min(MAX_CREDIBLE_LEG_MULT, expectedMult);
}

function teamLabel(value, fallback) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
        return value.name || value.displayName || value.shortName || fallback;
    }
    return fallback;
}

/** Una jugada solo es usable si tiene convicción fuerte, datos completos, cuota verificada y EV sano. */
function isUsableLeg(leg) {
    if (!leg || !['ALTA', 'MEDIA'].includes(leg.conviction)) return false;
    if (leg.mode !== 'prematch') return false;
    if (leg.data_quality !== 'complete') return false;
    if (leg.blocked_reason) return false;
    if (!leg.match_id) return false;
    const odds = legOdds(leg);
    const probability = legProbability(leg);
    if (leg.conviction === 'MEDIA' && probability < 0.60) return false;
    if (odds === null || odds <= MIN_VERIFIED_ODDS || odds > MAX_VERIFIED_ODDS) return false;
    if (probability === null || probability <= 0 || probability > 1) return false;
    const individualEv = legExpectedReturn(leg) - 1;
    if (individualEv < MIN_INDIVIDUAL_EV - ODDS_EPSILON) return false;
    return true;
}

function legKey(leg) {
    return [leg.match_id, leg.market_key, leg.selection, leg.line ?? ''].join('|');
}

function ticketKey(legs) {
    return legs.map(legKey).sort().join(' & ');
}

/** Convierte un veredicto del motor en jugadas candidatas a ticket. */
function legsFromVerdict(verdict) {
    if (!verdict || verdict.mode !== 'prematch') return [];
    if (verdict.data_quality !== 'complete') return [];
    const match = verdict.match || {};
    const matchId = String(match.matchId ?? verdict.match_id ?? '');
    if (!matchId) return [];
    const drawProb = numberOrNull(verdict.markets?.['1X2']?.DRAW?.probability) || 0;
    const legs = [];
    const allPicks = Object.values(verdict.markets || {}).flatMap(group => {
        if (group === verdict.markets.OVER_UNDER) {
            return Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER]).filter(Boolean);
        }
        return Object.values(group || {});
    });
    const picks = allPicks.length ? allPicks : (Array.isArray(verdict.top_picks) ? verdict.top_picks : []);
    for (const pick of picks) {
        if (!pick || pick.blocked_reason) continue;
        if (!(pick.conviction === 'ALTA'
            || (pick.conviction === 'MEDIA' && Number(pick.probability) >= 0.60))) continue;
        const odds = legOdds(pick);
        const probability = legProbability(pick);
        if (odds === null || odds <= MIN_VERIFIED_ODDS || odds > MAX_VERIFIED_ODDS) continue;
        if (probability === null || probability <= 0 || probability > 1) continue;
        const pushProb = pick.market_key === 'DNB'
            ? drawProb
            : (numberOrNull(pick.push_probability) || 0);
        const candidate = {
            match_id: matchId,
            home: teamLabel(match.home, 'Local'),
            away: teamLabel(match.away, 'Visitante'),
            kickoff: match.kickoff || null,
            mode: verdict.mode,
            data_quality: verdict.data_quality,
            market_key: pick.market_key || null,
            selection: pick.selection || null,
            line: pick.line ?? null,
            probability,
            push_probability: pushProb,
            odds,
            fair_odds: Number((1 / probability).toFixed(2)),
            conviction: pick.conviction
        };
        candidate.leg_edge = Number((legExpectedReturn(candidate) - 1).toFixed(4));
        if (!isUsableLeg(candidate)) continue;
        legs.push(candidate);
    }
    return legs;
}

function combinationTotals(legs) {
    let totalOdds = 1;
    let probability = 1;
    let exactReturn = 1;
    let credibleReturn = 1;
    let minLegEdge = Infinity;
    let highConvictionCount = 0;
    let rottenPenalty = 0;

    for (const leg of legs) {
        const odds = legOdds(leg);
        const prob = legProbability(leg);
        const legRet = legExpectedReturn(leg);
        const legEv = legRet - 1;
        totalOdds *= odds;
        probability *= prob;
        exactReturn *= legRet;
        credibleReturn *= credibleLegReturn(leg);
        if (legEv < minLegEdge) minLegEdge = legEv;
        if (leg.conviction === 'ALTA') highConvictionCount += 1;
        if (legEv < -0.05) {
            rottenPenalty += 0.35 * Math.abs(legEv + 0.05);
        }
    }

    const combinedEdge = probability * totalOdds - 1;
    const exactEv = exactReturn - 1;
    const credibleEv = credibleReturn - 1;
    const fairTotalOdds = probability > 0 ? Number((1 / probability).toFixed(2)) : null;

    // Octavo de Kelly sobre el EV exacto (considera push/void), acotado a [0, 3%].
    const fullKelly = exactEv > 0 && totalOdds > 1 ? exactEv / (totalOdds - 1) : 0;
    const kellyPct = Number(
        Math.max(0, Math.min(MAX_PARLAY_KELLY_PCT, fullKelly * PARLAY_KELLY_FRACTION * 100)).toFixed(2)
    );

    // Puntuación cuantitativa compuesta: premia EV creíble + probabilidad real de acierto
    // + patas ALTA, y castiga patas con valor negativo y complejidad innecesaria (3ª pata).
    const convictionBonus = 0.02 * (highConvictionCount / legs.length);
    const legCountPenalty = legs.length > 2 ? 0.015 : 0;
    const hitStabilityBonus = 0.15 * Math.sqrt(Math.max(0, probability)) * Math.max(0, credibleEv);
    const qualityScore = credibleEv + hitStabilityBonus + convictionBonus - rottenPenalty - legCountPenalty;

    return {
        total_odds: totalOdds,
        fair_total_odds: fairTotalOdds,
        combined_probability: probability,
        combined_edge: combinedEdge,
        exact_ev: Number(exactEv.toFixed(6)),
        kelly_pct: kellyPct,
        min_leg_edge: Number((Number.isFinite(minLegEdge) ? minLegEdge : 0).toFixed(4)),
        quality_score: Number(qualityScore.toFixed(6))
    };
}

function considerCombination(candidates, profile, legs) {
    const minSize = Math.max(MIN_SELECTIONS, profile.min_selections);
    const maxSize = Math.min(MAX_SELECTIONS, profile.max_selections);
    if (legs.length < minSize || legs.length > maxSize) return;
    const totals = combinationTotals(legs);
    if (totals.total_odds < profile.min_odds - ODDS_EPSILON) return;
    if (totals.total_odds > profile.max_odds + ODDS_EPSILON) return;
    if (totals.combined_probability < profile.min_probability - ODDS_EPSILON) return;
    // Ningún ticket puede tener EV exacto o combinado inferior a -5%.
    if (totals.combined_edge < -0.05 - ODDS_EPSILON) return;
    if (totals.exact_ev < -0.05 - ODDS_EPSILON) return;
    candidates.push({ ...totals, legs, key: ticketKey(legs) });
}

/**
 * Limita el número de mercados redundantes por partido antes del cruce O(N^3),
 * conservando las mejores patas por EV creíble y probabilidad.
 */
function prunePerMatch(usableLegs) {
    const counts = new Map();
    const kept = [];
    for (const leg of usableLegs) {
        const count = counts.get(leg.match_id) || 0;
        if (count >= MAX_LEGS_PER_MATCH) continue;
        counts.set(leg.match_id, count + 1);
        kept.push(leg);
        if (kept.length >= MAX_CANDIDATE_LEGS) break;
    }
    return kept;
}

/**
 * Arma hasta un ticket por perfil, sin repetir la misma combinación.
 * Optimiza puntuación cuantitativa (EV exacto con push/void, credibilidad de cuota,
 * precisión combinada, penalización de patas negativas y diversificación suave).
 */
function buildTickets(legs, { profiles = TICKET_PROFILES } = {}) {
    const sorted = (Array.isArray(legs) ? legs : [])
        .filter(isUsableLeg)
        .sort((left, right) => {
            const leftRet = credibleLegReturn(left);
            const rightRet = credibleLegReturn(right);
            if (rightRet !== leftRet) return rightRet - leftRet;
            const leftExact = legExpectedReturn(left);
            const rightExact = legExpectedReturn(right);
            if (rightExact !== leftExact) return rightExact - leftExact;
            return legProbability(right) - legProbability(left);
        });
    const usable = prunePerMatch(sorted);

    const usedKeys = new Set();
    const matchUsage = new Map();
    const tickets = [];
    for (const profile of profiles) {
        const candidates = [];
        const maxSize = Math.min(MAX_SELECTIONS, profile.max_selections);
        for (let i = 0; i < usable.length; i++) {
            for (let j = i + 1; j < usable.length; j++) {
                if (usable[i].match_id === usable[j].match_id) continue;
                considerCombination(candidates, profile, [usable[i], usable[j]]);
                if (maxSize < 3) continue;
                for (let k = j + 1; k < usable.length; k++) {
                    if (usable[k].match_id === usable[i].match_id) continue;
                    if (usable[k].match_id === usable[j].match_id) continue;
                    considerCombination(candidates, profile, [usable[i], usable[j], usable[k]]);
                }
            }
        }
        const effectiveScore = candidate => {
            let sharedMatches = 0;
            for (const leg of candidate.legs) {
                if ((matchUsage.get(leg.match_id) || 0) > 0) sharedMatches += 1;
            }
            // Desempate suave a favor de partidos frescos entre perfiles sin sacrificar valor real.
            return candidate.quality_score - 0.015 * sharedMatches;
        };
        candidates.sort((left, right) => effectiveScore(right) - effectiveScore(left)
            || right.exact_ev - left.exact_ev
            || right.combined_probability - left.combined_probability);
        const chosen = candidates.find(candidate => !usedKeys.has(candidate.key));
        if (!chosen) continue;
        usedKeys.add(chosen.key);
        for (const leg of chosen.legs) {
            matchUsage.set(leg.match_id, (matchUsage.get(leg.match_id) || 0) + 1);
        }
        tickets.push({
            profile: profile.key,
            profile_name: profile.name,
            legs: chosen.legs,
            total_odds: chosen.total_odds,
            fair_total_odds: chosen.fair_total_odds,
            combined_probability: chosen.combined_probability,
            combined_edge: chosen.combined_edge,
            exact_ev: chosen.exact_ev,
            kelly_pct: chosen.kelly_pct,
            min_leg_edge: chosen.min_leg_edge,
            quality_score: chosen.quality_score
        });
    }
    return tickets;
}

module.exports = {
    MIN_VERIFIED_ODDS,
    MAX_VERIFIED_ODDS,
    MIN_INDIVIDUAL_EV,
    MIN_SELECTIONS,
    MAX_SELECTIONS,
    TICKET_PROFILES,
    buildTickets,
    combinationTotals,
    credibleLegReturn,
    isUsableLeg,
    legExpectedReturn,
    legsFromVerdict,
    legOdds,
    legProbability
};
