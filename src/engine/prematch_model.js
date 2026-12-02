'use strict';

const { scoreMatrix } = require('./score_matrix');

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => value === null || value === undefined || value === ''
    ? null
    : Number.isFinite(Number(value)) ? Number(value) : null;

function mean(values) {
    const usable = values.map(finite).filter(value => value !== null);
    return usable.length ? usable.reduce((sum, value) => sum + value, 0) / usable.length : null;
}

function shrink(value, prior, games, priorWeight = 6) {
    if (value === null) return prior;
    const n = Math.max(0, finite(games) || 0);
    return ((value * n) + (prior * priorWeight)) / (n + priorWeight);
}

function impliedOdds(odds) {
    if (!odds || ![odds.H, odds.D, odds.A].every(value => finite(value) > 1)) return null;
    const inverse = [odds.H, odds.D, odds.A].map(value => 1 / value);
    const sum = inverse.reduce((a, b) => a + b, 0);
    return { home: inverse[0] / sum, draw: inverse[1] / sum, away: inverse[2] / sum };
}

function fitOpeningOdds(odds) {
    const target = impliedOdds(odds);
    if (!target) return null;
    let totalsTarget = null;
    const line = finite(odds.line);
    if (line !== null && finite(odds.Over) > 1 && finite(odds.Under) > 1) {
        const inverseOver = 1 / Number(odds.Over);
        const inverseUnder = 1 / Number(odds.Under);
        const total = inverseOver + inverseUnder;
        totalsTarget = { line, over: inverseOver / total, under: inverseUnder / total };
    }
    let best = null;
    for (let home = 0.35; home <= 4.5; home += 0.05) {
        for (let away = 0.35; away <= 4.5; away += 0.05) {
            const probabilities = scoreMatrix(home, away, {
                lines: totalsTarget ? [totalsTarget.line] : undefined
            }).probabilities;
            const p = probabilities['1x2'];
            let error = (p.home - target.home) ** 2 + (p.draw - target.draw) ** 2 + (p.away - target.away) ** 2;
            if (totalsTarget) {
                const totalMarket = probabilities.totals[String(totalsTarget.line)];
                error += (totalMarket.over - totalsTarget.over) ** 2
                    + (totalMarket.under - totalsTarget.under) ** 2;
            }
            if (!best || error < best.error) best = { lambda_home: home, lambda_away: away, error };
        }
    }
    return best;
}

function recentRates(form, splitKey) {
    const split = form?.[splitKey];
    if (!split || !finite(split.pj) || split.pj < 1) return null;
    return { gf: finite(split.gf), ga: finite(split.gc), games: finite(split.pj) };
}

function estimatePrematch(context = {}) {
    const standings = context.standings || {};
    const entries = Array.isArray(standings.entries) ? standings.entries : [];
    const perGame = (row, field) => {
        const games = finite(row?.gamesPlayed);
        const goals = finite(row?.[field]);
        return games > 0 && goals !== null ? goals / games : null;
    };
    const averageFor = mean(entries.map(row => perGame(row, 'pointsFor')));
    const averageAgainst = mean(entries.map(row => perGame(row, 'pointsAgainst')));
    const leagueGoalRate = mean([averageFor, averageAgainst]) || 1.35;
    const marketFit = fitOpeningOdds(context.openingOdds);
    const home = standings.home || null;
    const away = standings.away || null;
    const haveTable = [home, away].every(row => finite(row?.gamesPlayed) > 0
        && finite(row?.pointsFor) !== null && finite(row?.pointsAgainst) !== null);
    const formHome = context.forms?.home || {};
    const formAway = context.forms?.away || {};
    let lambdaHome = null;
    let lambdaAway = null;
    let source = 'none';

    if (haveTable && averageFor && averageAgainst) {
        const hAttackSeason = finite(home.pointsFor) / finite(home.gamesPlayed);
        const hDefenseSeason = finite(home.pointsAgainst) / finite(home.gamesPlayed);
        const aAttackSeason = finite(away.pointsFor) / finite(away.gamesPlayed);
        const aDefenseSeason = finite(away.pointsAgainst) / finite(away.gamesPlayed);
        const hRecentHome = recentRates(formHome, 'splitCasa');
        const aRecentAway = recentRates(formAway, 'splitFuera');
        const hAttack = 0.65 * shrink(hAttackSeason, averageFor, home.gamesPlayed)
            + 0.35 * shrink(hRecentHome?.gf ?? null, hAttackSeason, hRecentHome?.games ?? 0, 3);
        const aDefense = 0.65 * shrink(aDefenseSeason, averageAgainst, away.gamesPlayed)
            + 0.35 * shrink(aRecentAway?.ga ?? null, aDefenseSeason, aRecentAway?.games ?? 0, 3);
        const aAttack = 0.65 * shrink(aAttackSeason, averageFor, away.gamesPlayed)
            + 0.35 * shrink(aRecentAway?.gf ?? null, aAttackSeason, aRecentAway?.games ?? 0, 3);
        const hDefense = 0.65 * shrink(hDefenseSeason, averageAgainst, home.gamesPlayed)
            + 0.35 * shrink(hRecentHome?.ga ?? null, hDefenseSeason, hRecentHome?.games ?? 0, 3);
        lambdaHome = clamp(leagueGoalRate * (hAttack / averageFor) * (aDefense / averageAgainst) * 1.04, 0.15, 4.5);
        lambdaAway = clamp(leagueGoalRate * (aAttack / averageFor) * (hDefense / averageAgainst), 0.15, 4.5);
        source = 'standings_and_form';
    } else {
        if (marketFit) {
            lambdaHome = marketFit.lambda_home;
            lambdaAway = marketFit.lambda_away;
            source = 'opening_1x2';
        }
    }

    const h2h = context.h2h;
    if (lambdaHome !== null && lambdaAway !== null && finite(h2h?.total) >= 3) {
        if (finite(h2h.gfHome) !== null) lambdaHome = 0.9 * lambdaHome + 0.1 * clamp(h2h.gfHome, 0.15, 4.5);
        if (finite(h2h.gfAway) !== null) lambdaAway = 0.9 * lambdaAway + 0.1 * clamp(h2h.gfAway, 0.15, 4.5);
    }

    if (marketFit && lambdaHome !== null && lambdaAway !== null && source === 'standings_and_form') {
        lambdaHome = 0.75 * lambdaHome + 0.25 * marketFit.lambda_home;
        lambdaAway = 0.75 * lambdaAway + 0.25 * marketFit.lambda_away;
        source = 'standings_form_opening';
    }

    const quality = source.startsWith('standings') && context.dataQuality === 'complete'
        ? 'complete'
        : (lambdaHome !== null ? 'partial' : 'minimal');
    return {
        lambda_home: lambdaHome,
        lambda_away: lambdaAway,
        dataQuality: quality,
        source,
        sourceFlags: {
            standings: haveTable,
            forms: Boolean(recentRates(formHome, 'splitCasa') || recentRates(formAway, 'splitFuera')),
            h2h: finite(h2h?.total) >= 3,
            openingOdds: Boolean(marketFit)
        }
    };
}

module.exports = { estimatePrematch, fitOpeningOdds, impliedOdds };
