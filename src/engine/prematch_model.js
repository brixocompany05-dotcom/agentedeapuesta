'use strict';

const { scoreMatrix } = require('./score_matrix');

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => value === null || value === undefined || value === ''
    ? null
    : Number.isFinite(Number(value)) ? Number(value) : null;

function shrink(value, prior, games, priorWeight = 8) {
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

function fitOpeningOdds(odds, { homeShare = 1.45 / 2.6 } = {}) {
    odds = odds || {};
    const target = impliedOdds(odds);
    let totalsTarget = null;
    const line = finite(odds.line);
    if (line !== null && finite(odds.Over) > 1 && finite(odds.Under) > 1) {
        const inverseOver = 1 / Number(odds.Over);
        const inverseUnder = 1 / Number(odds.Under);
        const total = inverseOver + inverseUnder;
        totalsTarget = { line, over: inverseOver / total, under: inverseUnder / total };
    }
    if (!target && !totalsTarget) return null;
    homeShare = clamp(finite(homeShare) ?? 1.45 / 2.6, 0.3, 0.7);
    if (!target) {
        let best = null;
        for (let totalLambda = 0.3; totalLambda <= 4.5; totalLambda += 0.01) {
            const lambdaHome = totalLambda * homeShare;
            const lambdaAway = totalLambda - lambdaHome;
            const market = scoreMatrix(lambdaHome, lambdaAway, { lines: [totalsTarget.line] })
                .probabilities.totals[String(totalsTarget.line)];
            const nonPush = market.over + market.under;
            const overConditional = nonPush > 0 ? market.over / nonPush : 0;
            const error = (overConditional - totalsTarget.over) ** 2;
            if (!best || error < best.error) {
                best = { lambda_home: lambdaHome, lambda_away: lambdaAway, error };
            }
        }
        return best;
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
                const nonPush = totalMarket.over + totalMarket.under;
                const overConditional = nonPush > 0 ? totalMarket.over / nonPush : 0;
                error += (overConditional - totalsTarget.over) ** 2;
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

function overallRecentRates(form, minimumGames = 5) {
    if (finite(form?.matches) < minimumGames) return null;
    const gf = finite(form?.goalsFor);
    const ga = finite(form?.goalsAgainst);
    if (gf === null || ga === null) return null;
    return { gf, ga, games: finite(form.matches) };
}

function weightedLeagueRate(entries, field) {
    let goals = 0;
    let games = 0;
    for (const row of entries) {
        const rowGames = finite(row?.gamesPlayed);
        const rowGoals = finite(row?.[field]);
        if (rowGames > 0 && rowGoals !== null) {
            goals += rowGoals;
            games += rowGames;
        }
    }
    return games > 0 ? goals / games : null;
}

function posteriorRate(seasonValue, seasonGames, recent, prior) {
    const season = shrink(seasonValue, prior, seasonGames, 8);
    const form = recent
        ? shrink(recent.value, prior, recent.games, 8)
        : season;
    return 0.6 * season + 0.4 * form;
}

function capExpectedTotal(home, away, maximum = 3.6) {
    const total = home + away;
    if (total <= maximum || total <= 0) return { home, away };
    const factor = maximum / total;
    return { home: home * factor, away: away * factor };
}

function estimatePrematch(context = {}) {
    const standings = context.standings || {};
    const entries = Array.isArray(standings.entries) ? standings.entries : [];
    const averageFor = weightedLeagueRate(entries, 'pointsFor');
    const averageAgainst = weightedLeagueRate(entries, 'pointsAgainst');
    const attackPrior = averageFor ?? 1.45;
    const defensePrior = averageAgainst ?? 1.45;
    const leagueHome = averageFor ?? 1.45;
    const leagueAway = averageFor ?? 1.15;
    const home = standings.home || null;
    const away = standings.away || null;
    const haveTable = [home, away].every(row => finite(row?.gamesPlayed) > 0
        && finite(row?.pointsFor) !== null && finite(row?.pointsAgainst) !== null);
    const formHome = context.forms?.home || {};
    const formAway = context.forms?.away || {};
    const hRecentHome = (haveTable && recentRates(formHome, 'splitCasa'))
        || overallRecentRates(formHome);
    const aRecentAway = (haveTable && recentRates(formAway, 'splitFuera'))
        || overallRecentRates(formAway);
    let lambdaHome = null;
    let lambdaAway = null;
    let source = 'none';

    if (haveTable && averageFor > 0 && averageAgainst > 0) {
        const hAttackSeason = finite(home.pointsFor) / finite(home.gamesPlayed);
        const hDefenseSeason = finite(home.pointsAgainst) / finite(home.gamesPlayed);
        const aAttackSeason = finite(away.pointsFor) / finite(away.gamesPlayed);
        const aDefenseSeason = finite(away.pointsAgainst) / finite(away.gamesPlayed);
        const hAttack = posteriorRate(hAttackSeason, home.gamesPlayed,
            hRecentHome && { value: hRecentHome.gf, games: hRecentHome.games }, attackPrior);
        const aDefense = posteriorRate(aDefenseSeason, away.gamesPlayed,
            aRecentAway && { value: aRecentAway.ga, games: aRecentAway.games }, defensePrior);
        const aAttack = posteriorRate(aAttackSeason, away.gamesPlayed,
            aRecentAway && { value: aRecentAway.gf, games: aRecentAway.games }, attackPrior);
        const hDefense = posteriorRate(hDefenseSeason, home.gamesPlayed,
            hRecentHome && { value: hRecentHome.ga, games: hRecentHome.games }, defensePrior);
        lambdaHome = clamp(leagueHome * (hAttack / attackPrior) * (aDefense / defensePrior) * 1.04, 0.15, 4.5);
        lambdaAway = clamp(leagueAway * (aAttack / attackPrior) * (hDefense / defensePrior), 0.15, 4.5);
        source = 'standings_and_form';
    } else if (!haveTable && hRecentHome?.games >= 5 && aRecentAway?.games >= 5) {
        const hAttack = shrink(hRecentHome.gf, attackPrior, hRecentHome.games);
        const aDefense = shrink(aRecentAway.ga, defensePrior, aRecentAway.games);
        const aAttack = shrink(aRecentAway.gf, attackPrior, aRecentAway.games);
        const hDefense = shrink(hRecentHome.ga, defensePrior, hRecentHome.games);
        lambdaHome = clamp(leagueHome * (hAttack / attackPrior) * (aDefense / defensePrior) * 1.04, 0.15, 4.5);
        lambdaAway = clamp(leagueAway * (aAttack / attackPrior) * (hDefense / defensePrior), 0.15, 4.5);
        source = 'recent_form';
    }

    const h2h = context.h2h;
    if (lambdaHome !== null && lambdaAway !== null && finite(h2h?.total) >= 3) {
        if (finite(h2h.gfHome) !== null) lambdaHome = 0.95 * lambdaHome + 0.05 * clamp(h2h.gfHome, 0.15, 4.5);
        if (finite(h2h.gfAway) !== null) lambdaAway = 0.95 * lambdaAway + 0.05 * clamp(h2h.gfAway, 0.15, 4.5);
    }

    const homeShare = lambdaHome !== null && lambdaAway !== null && lambdaHome + lambdaAway > 0
        ? lambdaHome / (lambdaHome + lambdaAway)
        : leagueHome / (leagueHome + leagueAway);
    const marketFit = fitOpeningOdds(context.openingOdds, { homeShare });
    if (marketFit) {
        if (lambdaHome !== null && lambdaAway !== null) {
            const previousSource = source;
            lambdaHome = 0.55 * lambdaHome + 0.45 * marketFit.lambda_home;
            lambdaAway = 0.55 * lambdaAway + 0.45 * marketFit.lambda_away;
            source = previousSource === 'recent_form'
                ? 'recent_form_opening'
                : 'standings_form_opening';
        } else {
            lambdaHome = marketFit.lambda_home;
            lambdaAway = marketFit.lambda_away;
            source = 'opening_odds';
        }
    }

    if (lambdaHome !== null && lambdaAway !== null) {
        ({ home: lambdaHome, away: lambdaAway } = capExpectedTotal(lambdaHome, lambdaAway));
    }

    const quality = (source.startsWith('standings') || source.startsWith('recent_form'))
        && context.dataQuality === 'complete'
        ? 'complete'
        : (lambdaHome !== null ? 'partial' : 'minimal');
    return {
        lambda_home: lambdaHome,
        lambda_away: lambdaAway,
        dataQuality: quality,
        source,
        sourceFlags: {
            standings: haveTable,
            forms: Boolean(hRecentHome && aRecentAway),
            h2h: finite(h2h?.total) >= 3,
            openingOdds: Boolean(marketFit)
        }
    };
}

module.exports = { estimatePrematch, fitOpeningOdds, impliedOdds };
