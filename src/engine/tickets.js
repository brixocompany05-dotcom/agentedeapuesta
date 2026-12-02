'use strict';

/**
 * tickets.js — armado de tickets combinados.
 *
 * Reglas duras:
 *  - Solo entran jugadas con conviccion fuerte, datos completos, cuota real
 *    verificada (> 1.05) y probabilidad valida.
 *  - Maximo una jugada por partido: un ticket nunca junta dosacar del mismo
 *    partido porque no son independientes.
 *  - Entre 2 y 3 selecciones por ticket, nunca 4 patas.
 *  - Cada perfil tiene su rango de cuota total y su piso de probabilidad
 *    combinada. Si no hay combinacion valida, el perfil se omite.
 */

const MIN_VERIFIED_ODDS = 1.05;
const MIN_SELECTIONS = 2;
const MAX_SELECTIONS = 3;
const ODDS_EPSILON = 1e-9;
const MAX_CANDIDATE_LEGS = 150;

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

function teamLabel(value, fallback) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object') {
        return value.name || value.displayName || value.shortName || fallback;
    }
    return fallback;
}

/** Una jugada solo es usable si tiene conviccion fuerte, datos completos y cuota verificada. */
function isUsableLeg(leg) {
    if (!leg || !['ALTA', 'MEDIA'].includes(leg.conviction)) return false;
    if (leg.mode !== 'prematch') return false;
    if (leg.data_quality !== 'complete') return false;
    if (!leg.match_id) return false;
    const odds = legOdds(leg);
    const probability = legProbability(leg);
    if (leg.conviction === 'MEDIA' && probability < 0.60) return false;
    if (odds === null || odds <= MIN_VERIFIED_ODDS) return false;
    if (probability === null || probability <= 0 || probability > 1) return false;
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
    const legs = [];
    const allPicks = Object.values(verdict.markets || {}).flatMap(group => {
        if (group === verdict.markets.OVER_UNDER) {
            return Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER]).filter(Boolean);
        }
        return Object.values(group || {});
    });
    const picks = allPicks.length ? allPicks : (Array.isArray(verdict.top_picks) ? verdict.top_picks : []);
    for (const pick of picks) {
        if (!pick || !(pick.conviction === 'ALTA'
            || (pick.conviction === 'MEDIA' && Number(pick.probability) >= 0.60))) continue;
        const odds = legOdds(pick);
        const probability = legProbability(pick);
        if (odds === null || odds <= MIN_VERIFIED_ODDS) continue;
        if (probability === null || probability <= 0 || probability > 1) continue;
        legs.push({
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
            odds,
            conviction: pick.conviction
        });
    }
    return legs;
}

function combinationTotals(legs) {
    let totalOdds = 1;
    let probability = 1;
    for (const leg of legs) {
        totalOdds *= leg.odds;
        probability *= leg.probability;
    }
    return {
        total_odds: totalOdds,
        combined_probability: probability,
        combined_edge: probability * totalOdds - 1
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
    if (totals.combined_edge < -0.05 - ODDS_EPSILON) return;
    candidates.push({ ...totals, legs, key: ticketKey(legs) });
}

/**
 * Arma hasta un ticket por perfil, sin repetir la misma combinacion.
 * Dentro de cada perfil gana la combinacion con mejor edge combinado.
 */
function buildTickets(legs, { profiles = TICKET_PROFILES } = {}) {
    const usable = (Array.isArray(legs) ? legs : [])
        .filter(isUsableLeg)
        .sort((left, right) => {
            const leftEdge = legProbability(left) * legOdds(left);
            const rightEdge = legProbability(right) * legOdds(right);
            if (rightEdge !== leftEdge) return rightEdge - leftEdge;
            return legProbability(right) - legProbability(left);
        })
        .slice(0, MAX_CANDIDATE_LEGS);

    const used = new Set();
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
        candidates.sort((left, right) => right.combined_edge - left.combined_edge
            || right.combined_probability - left.combined_probability);
        const chosen = candidates.find(candidate => !used.has(candidate.key));
        if (!chosen) continue;
        used.add(chosen.key);
        tickets.push({
            profile: profile.key,
            profile_name: profile.name,
            legs: chosen.legs,
            total_odds: chosen.total_odds,
            combined_probability: chosen.combined_probability,
            combined_edge: chosen.combined_edge
        });
    }
    return tickets;
}

module.exports = {
    MIN_VERIFIED_ODDS,
    MIN_SELECTIONS,
    MAX_SELECTIONS,
    TICKET_PROFILES,
    buildTickets,
    isUsableLeg,
    legsFromVerdict,
    legOdds,
    legProbability
};
