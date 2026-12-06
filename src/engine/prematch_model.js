// @ts-check
'use strict';

const { scoreMatrix } = require('./score_matrix');
const { getLeaguePrior } = require('./league_priors');

/**
 * @param {number} value
 * @param {number} min
 * @param {number} max
 */
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * @param {any} value
 * @returns {number|null}
 */
const finite = value => value === null || value === undefined || value === ''
    ? null
    : Number.isFinite(Number(value)) ? Number(value) : null;

/**
 * Shrinkage empírico Bayesiano hacia un prior de liga.
 * @param {number|null} value
 * @param {number} prior
 * @param {number|null} games
 * @param {number} [priorWeight]
 */
function shrink(value, prior, games, priorWeight = 8) {
    if (value === null) return prior;
    const n = Math.max(0, finite(games) || 0);
    return ((value * n) + (prior * priorWeight)) / (n + priorWeight);
}

/**
 * Compresión suave de goleadas atípicas (>4 goles) para evitar que un 7-0 distorsione la fuerza real.
 * @param {number} goals
 */
function dampGoals(goals) {
    return goals > 4 ? 4 + 0.5 * (goals - 4) : goals;
}

/**
 * Elimina el margen (vig) de la casa usando el Método de Potencia (Power Devig),
 * que corrige el sesgo favorito-underdog mucho mejor que la división proporcional simple.
 * Resuelve sum((1 / o_i)^k) = 1 mediante bisección rápida.
 *
 * @param {number[]} decimalOdds
 * @returns {number[]|null}
 */
function powerDevig(decimalOdds) {
    if (!Array.isArray(decimalOdds) || decimalOdds.length < 2) return null;
    if (!decimalOdds.every(o => Number.isFinite(o) && o > 1)) return null;
    const raw = decimalOdds.map(o => 1 / o);
    const rawSum = raw.reduce((a, b) => a + b, 0);
    if (!(rawSum > 0)) return null;
    if (Math.abs(rawSum - 1) < 1e-6) return raw.map(p => p / rawSum);

    let lo = 0.25;
    let hi = 4.0;
    for (let i = 0; i < 24; i++) {
        const mid = 0.5 * (lo + hi);
        let sum = 0;
        for (const p of raw) sum += Math.pow(p, mid);
        if (sum > 1) lo = mid;
        else hi = mid;
    }
    const k = 0.5 * (lo + hi);
    const powered = raw.map(p => Math.pow(p, k));
    const norm = powered.reduce((a, b) => a + b, 0);
    return norm > 0 ? powered.map(p => p / norm) : raw.map(p => p / rawSum);
}

/**
 * Shin devigging (Hyun Shin, 1993): elimina el margen asumiendo apuestas con
 * riesgo desigual (insiders vs público), lo que corrige el sesgo
 * favorito-underdog mejor que la división proporcional, sobre todo en 1X2
 * con empates/underdogs largos. Con q_i = 1/o_i y S = sum(q_i):
 *   p_i(z) = (sqrt(z^2 + 4(1-z) q_i^2 / S) - z) / (2(1-z))
 * f(z) = sum(p_i(z)) es estrictamente decreciente en z ∈ (0,1), con
 * f(0) = sqrt(S) > 1 y f(1-) = sum(q_i^2)/S < 1: se resuelve f(z) = 1 por
 * bisección (32 iteraciones) y se normaliza al final.
 *
 * @param {number[]} decimalOdds
 * @returns {number[]|null}
 */
function shinDevig(decimalOdds) {
    if (!Array.isArray(decimalOdds) || decimalOdds.length < 2) return null;
    if (!decimalOdds.every(o => Number.isFinite(o) && o > 1)) return null;
    const q = decimalOdds.map(o => 1 / o);
    const S = q.reduce((a, b) => a + b, 0);
    if (!(S > 0)) return null;
    if (Math.abs(S - 1) < 1e-6) return q.map(p => p / S);

    const probAt = z => q.map(qi => (Math.sqrt(z * z + 4 * (1 - z) * (qi * qi) / S) - z) / (2 * (1 - z)));
    let lo = 0;
    let hi = 0.9999;
    for (let i = 0; i < 32; i++) {
        const mid = 0.5 * (lo + hi);
        const sum = probAt(mid).reduce((a, b) => a + b, 0);
        if (sum > 1) lo = mid;
        else hi = mid;
    }
    const probs = probAt(0.5 * (lo + hi));
    const sum = probs.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) return null;
    return probs.map(p => p / sum);
}

/**
 * @param {any} odds
 */
function impliedOdds(odds) {
    if (!odds) return null;
    const h = finite(odds.H);
    const d = finite(odds.D);
    const a = finite(odds.A);
    if (h === null || d === null || a === null || !(h > 1 && d > 1 && a > 1)) return null;
    const probs = shinDevig([h, d, a]);
    if (!probs) return null;
    return { home: probs[0], draw: probs[1], away: probs[2] };
}

/**
 * Solver inverso en 2 etapas (gruesa -> fina) que recupera (lambda_home, lambda_away)
 * implícitos en cuotas de mercado usando la MISMA distribución Bivariate Poisson + Dixon-Coles
 * del motor (sirve tanto para previa con marcador 0-0 como para en vivo con marcador actual).
 *
 * @param {any} odds
 * @param {{ homeShare?: number, scoreHome?: number, scoreAway?: number, rho?: number, cov?: number, maxLambda?: number }} [options]
 */
function fitMarketOdds(odds, options = {}) {
    odds = odds || {};
    const scoreHome = Math.max(0, Math.trunc(finite(options.scoreHome) ?? 0));
    const scoreAway = Math.max(0, Math.trunc(finite(options.scoreAway) ?? 0));
    const rho = finite(options.rho) ?? -0.10;
    const cov = finite(options.cov) ?? 0.04;
    const maxLambda = clamp(finite(options.maxLambda) ?? 4.5, 1.0, 5.0);
    const minLambda = scoreHome + scoreAway > 0 ? 0.02 : 0.15;

    const target = impliedOdds(odds);

    /** @type {{ line: number, over: number, under: number }|null} */
    let totalsTarget = null;
    const line = finite(odds.line);
    const overPrice = finite(odds.Over);
    const underPrice = finite(odds.Under);
    if (line !== null && overPrice !== null && underPrice !== null
        && overPrice > 1 && underPrice > 1 && line > (scoreHome + scoreAway)) {
        const probs = powerDevig([overPrice, underPrice]);
        if (probs) totalsTarget = { line, over: probs[0], under: probs[1] };
    }

    /** @type {{ yes: number, no: number }|null} */
    let bttsTarget = null;
    const bttsYesPrice = finite(odds.bttsSi ?? odds.btts_yes);
    const bttsNoPrice = finite(odds.bttsNo ?? odds.btts_no);
    if (bttsYesPrice !== null && bttsNoPrice !== null
        && bttsYesPrice > 1 && bttsNoPrice > 1 && !(scoreHome > 0 && scoreAway > 0)) {
        const probs = powerDevig([bttsYesPrice, bttsNoPrice]);
        if (probs) bttsTarget = { yes: probs[0], no: probs[1] };
    }

    if (!target && !totalsTarget) return null;
    const safeHomeShare = clamp(finite(options.homeShare) ?? 0.548, 0.25, 0.75);

    if (!target && totalsTarget) {
        /** @type {{ lambda_home: number, lambda_away: number, error: number, has1x2: boolean, hasTotals: boolean, hasBtts: boolean, sharp: boolean }|null} */
        let best = null;
        const startTotal = scoreHome + scoreAway > 0 ? 0.04 : 0.30;
        const endTotal = Math.min(4.8, maxLambda * 1.6);
        for (let totalLambda = startTotal; totalLambda <= endTotal; totalLambda += 0.015) {
            const lambdaHome = totalLambda * safeHomeShare;
            const lambdaAway = totalLambda - lambdaHome;
            const probs = scoreMatrix(lambdaHome, lambdaAway, {
                scoreHome,
                scoreAway,
                rho,
                cov,
                lines: [totalsTarget.line]
            }).probabilities;
            const market = probs.totals[String(totalsTarget.line)];
            const nonPush = market.over + market.under;
            const overConditional = nonPush > 0 ? market.over / nonPush : 0;
            let error = (overConditional - totalsTarget.over) ** 2;
            if (bttsTarget) {
                error += 0.5 * (probs.btts.yes - bttsTarget.yes) ** 2;
            }
            if (!best || error < best.error) {
                best = {
                    lambda_home: Number(lambdaHome.toFixed(4)),
                    lambda_away: Number(lambdaAway.toFixed(4)),
                    error,
                    has1x2: false,
                    hasTotals: true,
                    hasBtts: Boolean(bttsTarget),
                    sharp: Boolean(odds.sharp || odds.phase === 'closing')
                };
            }
        }
        return best;
    }
    if (!target) return null;

    const evalPair = (home, away) => {
        const probabilities = scoreMatrix(home, away, {
            scoreHome,
            scoreAway,
            rho,
            cov,
            lines: totalsTarget ? [totalsTarget.line] : undefined
        }).probabilities;
        const p = probabilities['1x2'];
        let error = (p.home - target.home) ** 2
            + (p.draw - target.draw) ** 2
            + (p.away - target.away) ** 2;
        if (totalsTarget) {
            const totalMarket = probabilities.totals[String(totalsTarget.line)];
            const nonPush = totalMarket.over + totalMarket.under;
            const overConditional = nonPush > 0 ? totalMarket.over / nonPush : 0;
            error += 1.15 * (overConditional - totalsTarget.over) ** 2;
        }
        if (bttsTarget) {
            error += 0.45 * (probabilities.btts.yes - bttsTarget.yes) ** 2;
        }
        return error;
    };

    const coarseStep = maxLambda <= 2.5 ? 0.10 : 0.15;
    const fineStep = maxLambda <= 2.5 ? 0.01 : 0.015;
    const coarseStart = scoreHome + scoreAway > 0 ? 0.04 : 0.25;

    /** @type {{ lambda_home: number, lambda_away: number, error: number }|null} */
    let best = null;
    for (let home = coarseStart; home <= maxLambda + 1e-9; home += coarseStep) {
        for (let away = coarseStart; away <= maxLambda + 1e-9; away += coarseStep) {
            const error = evalPair(home, away);
            if (!best || error < best.error) best = { lambda_home: home, lambda_away: away, error };
        }
    }
    if (!best) return null;

    const span = coarseStep * 1.25;
    const minH = Math.max(minLambda, best.lambda_home - span);
    const maxH = Math.min(maxLambda, best.lambda_home + span);
    const minA = Math.max(minLambda, best.lambda_away - span);
    const maxA = Math.min(maxLambda, best.lambda_away + span);
    for (let home = minH; home <= maxH + 1e-9; home += fineStep) {
        for (let away = minA; away <= maxA + 1e-9; away += fineStep) {
            const error = evalPair(home, away);
            if (error < best.error) best = { lambda_home: home, lambda_away: away, error };
        }
    }

    return {
        lambda_home: Number(best.lambda_home.toFixed(4)),
        lambda_away: Number(best.lambda_away.toFixed(4)),
        error: best.error,
        has1x2: true,
        hasTotals: Boolean(totalsTarget),
        hasBtts: Boolean(bttsTarget),
        sharp: Boolean(odds.sharp || odds.phase === 'closing')
    };
}

/**
 * Wrapper prepartido para compatibilidad y legibilidad.
 * @param {any} odds
 * @param {{ homeShare?: number, rho?: number, cov?: number }} [options]
 */
function fitOpeningOdds(odds, options = {}) {
    return fitMarketOdds(odds, { ...options, scoreHome: 0, scoreAway: 0, maxLambda: 4.5 });
}

/**
 * Solver inverso en vivo: recupera (lambda_home_remaining, lambda_away_remaining)
 * implícitos en cuotas en vivo dado el marcador actual (scoreHome, scoreAway).
 * @param {any} odds
 * @param {{ scoreHome: number, scoreAway: number, homeShare?: number, rho?: number, cov?: number, remainingShare?: number }} options
 */
function fitLiveOdds(odds, options) {
    const remShare = clamp(finite(options?.remainingShare) ?? 1, 0.05, 1);
    // Tope realista de goles restantes según tiempo que queda (evita soluciones patológicas al min 85)
    const maxLambda = clamp(1.2 + remShare * 3.0, 1.2, 4.2);
    return fitMarketOdds(odds, { ...options, maxLambda });
}

/**
 * Calcula tasas recientes ajustadas por Fuerza de Rival (Strength of Schedule - SOS),
 * decaimiento exponencial Dixon-Coles y compresión de goleadas cuando disponemos de
 * `recentMatches` y tabla de liga (`entries`).
 *
 * @param {any} form
 * @param {boolean|null} venueFilter true = solo casa, false = solo fuera, null = todos
 * @param {Map<string, { atkRel: number, defRel: number }>} opponentStrengths
 * @param {number} nowMs
 */
function opponentAdjustedRecentRates(form, venueFilter, opponentStrengths, nowMs) {
    const list = Array.isArray(form?.recentMatches) ? form.recentMatches : [];
    if (!list.length || !opponentStrengths.size) return null;
    const filtered = venueFilter === null
        ? list
        : list.filter(item => Boolean(item?.teamIsHome) === venueFilter);
    if (!filtered.length) return null;

    let wSum = 0;
    let gfSum = 0;
    let gaSum = 0;
    let matchedOpponents = 0;

    for (const item of filtered) {
        const gf = finite(item?.goalsFor);
        const ga = finite(item?.goalsAgainst);
        if (gf === null || ga === null) continue;
        const dateMs = finite(item?.date);
        const daysAgo = dateMs !== null ? Math.max(0, (nowMs - dateMs) / 86_400_000) : 20;
        const w = Math.exp(-0.0065 * Math.min(daysAgo, 365));

        const oppId = item?.opponentId ? String(item.opponentId) : null;
        const opp = oppId ? opponentStrengths.get(oppId) : null;
        if (opp) matchedOpponents++;

        // Ajustar goles anotados por la calidad defensiva del rival y recibidos por su ataque
        const oppDefFactor = opp ? clamp(opp.defRel, 0.68, 1.42) : 1;
        const oppAtkFactor = opp ? clamp(opp.atkRel, 0.68, 1.42) : 1;

        gfSum += (dampGoals(gf) / oppDefFactor) * w;
        gaSum += (dampGoals(ga) / oppAtkFactor) * w;
        wSum += w;
    }

    if (matchedOpponents === 0 || !(wSum > 0)) return null;
    return {
        gf: gfSum / wSum,
        ga: gaSum / wSum,
        games: wSum,
        venueMatched: venueFilter !== null,
        sosApplied: true
    };
}

/**
 * Extrae tasas recientes del split local/visita, priorizando los promedios
 * con decaimiento exponencial Dixon-Coles y compresión de goleadas si existen.
 * @param {any} form
 * @param {'splitCasa'|'splitFuera'} splitKey
 */
function recentRates(form, splitKey) {
    const split = form?.[splitKey];
    const pj = finite(split?.pj);
    if (!split || pj === null || pj < 1) return null;
    const gf = finite(split.weightedGf) ?? finite(split.gf);
    const ga = finite(split.weightedGc) ?? finite(split.gc);
    const games = finite(split.effectiveGames) ?? pj;
    if (gf === null || ga === null) return null;
    return { gf, ga, games, venueMatched: true, sosApplied: false };
}

/**
 * @param {any} form
 * @param {number} [minimumGames]
 */
function overallRecentRates(form, minimumGames = 5) {
    const matches = finite(form?.matches);
    if (matches === null || matches < minimumGames) return null;
    const weighted = form?.weightedOverall;
    const gf = finite(weighted?.goalsFor) ?? finite(form?.goalsFor);
    const ga = finite(weighted?.goalsAgainst) ?? finite(form?.goalsAgainst);
    const games = finite(weighted?.effectiveGames) ?? matches;
    if (gf === null || ga === null) return null;
    return { gf, ga, games, venueMatched: false, sosApplied: false };
}

/**
 * @param {any[]} entries
 * @param {string} field
 */
function weightedLeagueRate(entries, field) {
    let goals = 0;
    let games = 0;
    for (const row of entries) {
        const rowGames = finite(row?.gamesPlayed);
        const rowGoals = finite(row?.[field]);
        if (rowGames !== null && rowGames > 0 && rowGoals !== null) {
            goals += rowGoals;
            games += rowGames;
        }
    }
    return games > 0 ? goals / games : null;
}

/**
 * Construye el mapa de fuerza relativa ofensiva y defensiva de cada rival en la tabla.
 * @param {any[]} entries
 * @param {number} attackPrior
 * @param {number} defensePrior
 */
function buildOpponentStrengthMap(entries, attackPrior, defensePrior) {
    /** @type {Map<string, { atkRel: number, defRel: number }>} */
    const map = new Map();
    if (!Array.isArray(entries) || entries.length < 3) return map;
    for (const row of entries) {
        const id = row?.teamId ? String(row.teamId) : null;
        const gp = finite(row?.gamesPlayed);
        const gf = finite(row?.pointsFor);
        const ga = finite(row?.pointsAgainst);
        if (!id || gp === null || gp <= 0 || gf === null || ga === null) continue;
        const atkRel = shrink(gf / gp, attackPrior, gp, 8) / attackPrior;
        const defRel = shrink(ga / gp, defensePrior, gp, 8) / defensePrior;
        map.set(id, { atkRel, defRel });
    }
    return map;
}

/**
 * Combina fuerza de temporada (60%) con forma reciente (40%) en escala relativa al prior
 * correspondiente (neutralizando doble conteo cuando la forma reciente ya es split local/visita).
 *
 * @param {number} seasonValue
 * @param {number} seasonGames
 * @param {number} seasonPrior
 * @param {{ value: number, games: number, prior: number }|null} recent
 */
function posteriorStrengthRatio(seasonValue, seasonGames, seasonPrior, recent) {
    const safeSeasonPrior = seasonPrior > 0 ? seasonPrior : 1.35;
    const seasonRatio = shrink(seasonValue, safeSeasonPrior, seasonGames, 8) / safeSeasonPrior;
    if (!recent || !(recent.prior > 0)) return seasonRatio;
    const recentRatio = shrink(recent.value, recent.prior, recent.games, 6) / recent.prior;
    return 0.6 * seasonRatio + 0.4 * recentRatio;
}

/**
 * @param {number} home
 * @param {number} away
 * @param {number} [maximum]
 */
function capExpectedTotal(home, away, maximum = 3.6) {
    const total = home + away;
    if (total <= maximum || total <= 0) return { home, away };
    const factor = maximum / total;
    return { home: home * factor, away: away * factor };
}

/**
 * Calcula días de descanso previos al partido (cuando existen timestamps válidos).
 * @param {any} kickoff
 * @param {any} lastMatchAt
 */
function restDaysBefore(kickoff, lastMatchAt) {
    const kMs = typeof kickoff === 'number' ? kickoff : Date.parse(String(kickoff || ''));
    const lMs = typeof lastMatchAt === 'number' ? lastMatchAt : Date.parse(String(lastMatchAt || ''));
    if (!Number.isFinite(kMs) || !Number.isFinite(lMs) || kMs <= lMs) return null;
    const days = (kMs - lMs) / 86_400_000;
    return days >= 0.5 && days <= 25 ? days : null;
}

/**
 * @param {any} [context]
 */
function estimatePrematch(context = {}) {
    const leaguePrior = getLeaguePrior(context.leagueSlug, {
        neutralVenue: Boolean(context.neutralVenue),
        competitionName: context.competitionName || null
    });
    const standings = context.standings || {};
    const entries = Array.isArray(standings.entries) ? standings.entries : [];
    const rawAverageFor = weightedLeagueRate(entries, 'pointsFor');
    const rawAverageAgainst = weightedLeagueRate(entries, 'pointsAgainst');

    // Si la tabla recibida tiene pocos equipos (< 4, p. ej. fallback de 2 equipos),
    // encoger la media de liga hacia el prior calibrado de la liga para evitar distorsión.
    const tableCoverage = entries.length;
    const shrinkLeaguePrior = raw => {
        if (raw === null) return null;
        if (tableCoverage >= 4) return raw;
        const weight = Math.max(0, 4 - tableCoverage);
        return ((raw * tableCoverage) + (leaguePrior.leagueRate * weight)) / (tableCoverage + weight);
    };
    const averageFor = shrinkLeaguePrior(rawAverageFor);
    const averageAgainst = shrinkLeaguePrior(rawAverageAgainst);

    const attackPrior = averageFor ?? leaguePrior.leagueRate;
    const defensePrior = averageAgainst ?? leaguePrior.leagueRate;
    const leagueRate = (attackPrior + defensePrior) / 2;

    // Descomposición balanceada de ventaja local calibrada por liga:
    // leagueHome + leagueAway === 2 * leagueRate (sin inflar artificialmente el total de goles).
    const leagueHome = leagueRate * 2 * leaguePrior.homeShare;
    const leagueAway = leagueRate * 2 * (1 - leaguePrior.homeShare);

    const home = standings.home || null;
    const away = standings.away || null;
    const haveTable = [home, away].every(row => {
        const gp = finite(row?.gamesPlayed);
        return gp !== null && gp > 0
            && finite(row?.pointsFor) !== null
            && finite(row?.pointsAgainst) !== null;
    });

    const opponentMap = buildOpponentStrengthMap(entries, attackPrior, defensePrior);
    const nowMs = finite(context.now)
        ?? (context.kickoff ? (typeof context.kickoff === 'number' ? context.kickoff : Date.parse(String(context.kickoff))) : null)
        ?? Date.now();
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();

    const formHome = context.forms?.home || {};
    const formAway = context.forms?.away || {};
    const hRecentHome = (haveTable && opponentAdjustedRecentRates(formHome, true, opponentMap, safeNowMs))
        || (haveTable && recentRates(formHome, 'splitCasa'))
        || opponentAdjustedRecentRates(formHome, null, opponentMap, safeNowMs)
        || overallRecentRates(formHome);
    const aRecentAway = (haveTable && opponentAdjustedRecentRates(formAway, false, opponentMap, safeNowMs))
        || (haveTable && recentRates(formAway, 'splitFuera'))
        || opponentAdjustedRecentRates(formAway, null, opponentMap, safeNowMs)
        || overallRecentRates(formAway);

    const sosApplied = Boolean(hRecentHome?.sosApplied || aRecentAway?.sosApplied);

    /** @type {number|null} */
    let lambdaHome = null;
    /** @type {number|null} */
    let lambdaAway = null;
    let source = 'none';
    let minSeasonGames = 0;

    if (haveTable && attackPrior > 0 && defensePrior > 0) {
        const hGames = finite(home.gamesPlayed) || 1;
        const aGames = finite(away.gamesPlayed) || 1;
        minSeasonGames = Math.min(hGames, aGames);
        const hAttackSeason = (finite(home.pointsFor) || 0) / hGames;
        const hDefenseSeason = (finite(home.pointsAgainst) || 0) / hGames;
        const aAttackSeason = (finite(away.pointsFor) || 0) / aGames;
        const aDefenseSeason = (finite(away.pointsAgainst) || 0) / aGames;

        const hRecentGfPrior = hRecentHome?.venueMatched ? leagueHome : attackPrior;
        const hRecentGaPrior = hRecentHome?.venueMatched ? leagueAway : defensePrior;
        const aRecentGfPrior = aRecentAway?.venueMatched ? leagueAway : attackPrior;
        const aRecentGaPrior = aRecentAway?.venueMatched ? leagueHome : defensePrior;

        const hAttackRel = posteriorStrengthRatio(hAttackSeason, hGames, attackPrior,
            hRecentHome && { value: hRecentHome.gf, games: hRecentHome.games, prior: hRecentGfPrior });
        const aDefenseRel = posteriorStrengthRatio(aDefenseSeason, aGames, defensePrior,
            aRecentAway && { value: aRecentAway.ga, games: aRecentAway.games, prior: aRecentGaPrior });
        const aAttackRel = posteriorStrengthRatio(aAttackSeason, aGames, attackPrior,
            aRecentAway && { value: aRecentAway.gf, games: aRecentAway.games, prior: aRecentGfPrior });
        const hDefenseRel = posteriorStrengthRatio(hDefenseSeason, hGames, defensePrior,
            hRecentHome && { value: hRecentHome.ga, games: hRecentHome.games, prior: hRecentGaPrior });

        lambdaHome = clamp(leagueHome * hAttackRel * aDefenseRel, 0.15, 4.5);
        lambdaAway = clamp(leagueAway * aAttackRel * hDefenseRel, 0.15, 4.5);
        source = 'standings_and_form';
    } else if (!haveTable && hRecentHome && aRecentAway && hRecentHome.games >= 3 && aRecentAway.games >= 3
        && (finite(formHome?.matches) ?? hRecentHome.games) >= 5
        && (finite(formAway?.matches) ?? aRecentAway.games) >= 5) {
        const hGfPrior = hRecentHome.venueMatched ? leagueHome : attackPrior;
        const hGaPrior = hRecentHome.venueMatched ? leagueAway : defensePrior;
        const aGfPrior = aRecentAway.venueMatched ? leagueAway : attackPrior;
        const aGaPrior = aRecentAway.venueMatched ? leagueHome : defensePrior;

        const hAttackRel = shrink(hRecentHome.gf, hGfPrior, hRecentHome.games, 6) / hGfPrior;
        const aDefenseRel = shrink(aRecentAway.ga, aGaPrior, aRecentAway.games, 6) / aGaPrior;
        const aAttackRel = shrink(aRecentAway.gf, aGfPrior, aRecentAway.games, 6) / aGfPrior;
        const hDefenseRel = shrink(hRecentHome.ga, hGaPrior, hRecentHome.games, 6) / hGaPrior;

        lambdaHome = clamp(leagueHome * hAttackRel * aDefenseRel, 0.15, 4.5);
        lambdaAway = clamp(leagueAway * aAttackRel * hDefenseRel, 0.15, 4.5);
        source = 'recent_form';
    }

    // Fase 1: prior histórico ajustado por rival. Se mezcla con tabla/forma
    // según el nivel de cobertura (1 = xG completo pesa más; 3 = prior débil).
    const ratingsPriorRaw = context.ratingsPrior || context.historicalRatings || null;
    const ratingsLambdaHome = finite(ratingsPriorRaw?.lambdaHome ?? ratingsPriorRaw?.lambda_home);
    const ratingsLambdaAway = finite(ratingsPriorRaw?.lambdaAway ?? ratingsPriorRaw?.lambda_away);
    const ratingsLevel = clamp(Math.trunc(finite(ratingsPriorRaw?.level) ?? 3), 1, 3);
    let ratingsApplied = false;
    if (ratingsLambdaHome !== null && ratingsLambdaAway !== null && ratingsLambdaHome > 0 && ratingsLambdaAway > 0) {
        const ratingsWeight = ratingsLevel === 1 ? 0.60 : ratingsLevel === 2 ? 0.45 : 0.20;
        if (lambdaHome !== null && lambdaAway !== null) {
            lambdaHome = clamp((1 - ratingsWeight) * lambdaHome + ratingsWeight * ratingsLambdaHome, 0.15, 4.5);
            lambdaAway = clamp((1 - ratingsWeight) * lambdaAway + ratingsWeight * ratingsLambdaAway, 0.15, 4.5);
            source = `${source}_ratings`;
        } else {
            lambdaHome = clamp(ratingsLambdaHome, 0.15, 4.5);
            lambdaAway = clamp(ratingsLambdaAway, 0.15, 4.5);
            source = `historical_ratings_level${ratingsLevel}`;
        }
        ratingsApplied = true;
    }

    // Ajuste suave por H2H (escalado según muestra, máx 7%)
    const h2h = context.h2h;
    const h2hTotal = finite(h2h?.total) || 0;
    if (lambdaHome !== null && lambdaAway !== null && h2hTotal >= 3) {
        const h2hWeight = clamp(0.03 + (h2hTotal - 3) * 0.01, 0.03, 0.07);
        const h2hHome = finite(h2h.gfHome);
        const h2hAway = finite(h2h.gfAway);
        if (h2hHome !== null) lambdaHome = (1 - h2hWeight) * lambdaHome + h2hWeight * clamp(h2hHome, 0.15, 4.5);
        if (h2hAway !== null) lambdaAway = (1 - h2hWeight) * lambdaAway + h2hWeight * clamp(h2hAway, 0.15, 4.5);
    }

    // Ajuste por fatiga / congestión de calendario (<= 3.2 días vs >= 5 días de descanso)
    /** @type {{ fatigued: 'home'|'away', homeRest: number, awayRest: number }|null} */
    let restAdjustment = null;
    if (lambdaHome !== null && lambdaAway !== null && context.kickoff) {
        const homeRest = restDaysBefore(context.kickoff, formHome?.lastMatchAt);
        const awayRest = restDaysBefore(context.kickoff, formAway?.lastMatchAt);
        if (homeRest !== null && awayRest !== null) {
            if (homeRest <= 3.2 && awayRest >= 5.0 && (awayRest - homeRest) >= 2.0) {
                lambdaHome = clamp(lambdaHome * 0.965, 0.15, 4.5);
                lambdaAway = clamp(lambdaAway * 1.025, 0.15, 4.5);
                restAdjustment = { fatigued: 'home', homeRest: Number(homeRest.toFixed(1)), awayRest: Number(awayRest.toFixed(1)) };
            } else if (awayRest <= 3.2 && homeRest >= 5.0 && (homeRest - awayRest) >= 2.0) {
                lambdaAway = clamp(lambdaAway * 0.965, 0.15, 4.5);
                lambdaHome = clamp(lambdaHome * 1.025, 0.15, 4.5);
                restAdjustment = { fatigued: 'away', homeRest: Number(homeRest.toFixed(1)), awayRest: Number(awayRest.toFixed(1)) };
            }
        }
    }

    const homeShare = lambdaHome !== null && lambdaAway !== null && lambdaHome + lambdaAway > 0
        ? lambdaHome / (lambdaHome + lambdaAway)
        : leaguePrior.homeShare;
    const marketFit = fitOpeningOdds(context.openingOdds, {
        homeShare,
        rho: leaguePrior.rho,
        cov: leaguePrior.cov
    });
    if (marketFit) {
        if (lambdaHome !== null && lambdaAway !== null) {
            const previousSource = source;
            // Peso adaptativo por precisión: inicio de temporada (<6 PJ) o cuotas de cierre sharp confían más en el mercado
            let marketWeight = 0.45;
            if (marketFit.has1x2 && marketFit.hasTotals) {
                marketWeight = marketFit.sharp ? 0.52 : 0.48;
                if (haveTable && minSeasonGames > 0 && minSeasonGames < 6) {
                    marketWeight = Math.min(0.58, marketWeight + 0.06);
                }
            } else if (!marketFit.has1x2 || !marketFit.hasTotals) {
                marketWeight = 0.38;
            }
            const modelWeight = 1 - marketWeight;
            lambdaHome = modelWeight * lambdaHome + marketWeight * marketFit.lambda_home;
            lambdaAway = modelWeight * lambdaAway + marketWeight * marketFit.lambda_away;
            source = previousSource === 'recent_form'
                ? 'recent_form_opening'
                : 'standings_form_opening';
        } else {
            lambdaHome = marketFit.lambda_home;
            lambdaAway = marketFit.lambda_away;
            source = 'opening_odds';
        }
    }

    // Fase 2: impacto acotado de alineaciones/bajas, aplicado tras el blend de
    // mercado para que el ajuste final respete el techo ±12% calculado fuera.
    const lineupImpactRaw = context.lineupImpact || null;
    const lineupMultHome = finite(lineupImpactRaw?.multiplierHome ?? lineupImpactRaw?.multiplier_home);
    const lineupMultAway = finite(lineupImpactRaw?.multiplierAway ?? lineupImpactRaw?.multiplier_away);
    /** @type {{ multiplierHome: number, multiplierAway: number }|null} */
    let lineupAdjustment = null;
    if (lambdaHome !== null && lambdaAway !== null && lineupMultHome !== null && lineupMultAway !== null) {
        const safeHome = clamp(lineupMultHome, 0.88, 1.12);
        const safeAway = clamp(lineupMultAway, 0.88, 1.12);
        lambdaHome = clamp(lambdaHome * safeHome, 0.15, 4.5);
        lambdaAway = clamp(lambdaAway * safeAway, 0.15, 4.5);
        lineupAdjustment = {
            multiplierHome: Number(safeHome.toFixed(4)),
            multiplierAway: Number(safeAway.toFixed(4))
        };
    }

    if (lambdaHome !== null && lambdaAway !== null) {
        ({ home: lambdaHome, away: lambdaAway } = capExpectedTotal(lambdaHome, lambdaAway));
    }

    const quality = (source.startsWith('standings') || source.startsWith('recent_form')
        || (source.startsWith('historical_ratings') && ratingsLevel <= 2))
        && context.dataQuality === 'complete'
        ? 'complete'
        : (lambdaHome !== null ? 'partial' : 'minimal');
    return {
        lambda_home: lambdaHome,
        lambda_away: lambdaAway,
        rho: leaguePrior.rho,
        cov: leaguePrior.cov,
        leaguePrior,
        sosApplied,
        dataQuality: quality,
        source,
        restAdjustment,
        ratingsPrior: ratingsPriorRaw,
        ratingsApplied,
        ratingsLevel: ratingsApplied ? ratingsLevel : null,
        lineupAdjustment,
        sourceFlags: {
            standings: haveTable,
            forms: Boolean(hRecentHome && aRecentAway),
            sos: sosApplied,
            h2h: h2hTotal >= 3,
            openingOdds: Boolean(marketFit),
            ratings: ratingsApplied,
            ratingsLevel: ratingsApplied ? ratingsLevel : null,
            lineupImpact: Boolean(lineupAdjustment)
        }
    };
}

module.exports = { estimatePrematch, fitOpeningOdds, fitLiveOdds, fitMarketOdds, impliedOdds, powerDevig, shinDevig };
