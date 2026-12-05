'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreMatrix, effectiveDixonColesRho } = require('../src/engine/score_matrix');
const { estimatePrematch, fitOpeningOdds, powerDevig } = require('../src/engine/prematch_model');
const { estimateLive, remainingGoalShare, computeCenteredPressure, redCardMultipliers } = require('../src/engine/live_model');
const service = require('../src/engine/service');

test('Dixon-Coles applies rho only at 0-0 (disables from the first goal on) and bounds rho for high lambdas', () => {
    const prematch = scoreMatrix(1.4, 1.1);
    assert.equal(prematch.rho_effective, -0.1);

    const liveOneGoal = scoreMatrix(0.8, 0.7, { scoreHome: 1, scoreAway: 0 });
    assert.equal(liveOneGoal.rho_effective, 0);

    const liveHighScore = scoreMatrix(0.7, 0.6, { scoreHome: 2, scoreAway: 1 });
    assert.equal(liveHighScore.rho_effective, 0);

    // High lambda domain safety: 1 + maxRate * rho >= 0.25
    const boundedRho = effectiveDixonColesRho(-0.2, 4.5, 1.0, 0);
    assert.ok(1 + 4.5 * boundedRho >= 0.2499);
});

test('powerDevig removes favorite-longshot bias and 2-stage fitOpeningOdds fits 1X2 + totals + BTTS accurately', () => {
    const odds = [1.45, 4.5, 7.0];
    const power = powerDevig(odds);
    assert.ok(power);
    assert.ok(Math.abs(power.reduce((a, b) => a + b, 0) - 1) < 1e-9);

    const rawInv = odds.map(o => 1 / o);
    const propSum = rawInv.reduce((a, b) => a + b, 0);
    const propHome = rawInv[0] / propSum;
    const propAway = rawInv[2] / propSum;
    // Power method attributes more true probability to the heavy favorite and less to the longshot
    assert.ok(power[0] > propHome, `expected power favorite ${power[0]} > proportional ${propHome}`);
    assert.ok(power[2] < propAway, `expected power longshot ${power[2]} < proportional ${propAway}`);

    const fitted = fitOpeningOdds({
        H: 1.85,
        D: 3.60,
        A: 4.30,
        Over: 1.90,
        Under: 1.90,
        line: 2.5,
        bttsSi: 1.80,
        bttsNo: 2.00,
        sharp: true
    });
    assert.ok(fitted);
    assert.equal(fitted.has1x2, true);
    assert.equal(fitted.hasTotals, true);
    assert.equal(fitted.hasBtts, true);
    assert.equal(fitted.sharp, true);
    assert.ok(fitted.error < 0.005, `fit error too high: ${fitted.error}`);
    assert.ok(fitted.lambda_home > fitted.lambda_away);
});

test('prematch model preserves exact league total without inflation and applies rest-day fatigue', () => {
    const avgEntries = Array.from({ length: 8 }, () => ({
        gamesPlayed: 20, pointsFor: 27, pointsAgainst: 27
    }));
    const avgTeam = { gamesPlayed: 20, pointsFor: 27, pointsAgainst: 27 };
    const neutral = estimatePrematch({
        dataQuality: 'complete',
        standings: { home: avgTeam, away: avgTeam, entries: avgEntries },
        forms: {}
    });
    const total = neutral.lambda_home + neutral.lambda_away;
    // 27/20 = 1.35 per team -> 2.70 total, zero artificial inflation
    assert.ok(Math.abs(total - 2.70) < 0.02, `expected total ~2.70, got ${total}`);
    const ratio = neutral.lambda_home / neutral.lambda_away;
    assert.ok(ratio > 1.18 && ratio < 1.25, `expected realistic home advantage ~1.21, got ${ratio}`);

    const kickoff = Date.parse('2026-12-10T18:00:00Z');
    const fatigued = estimatePrematch({
        dataQuality: 'complete',
        kickoff,
        standings: { home: avgTeam, away: avgTeam, entries: avgEntries },
        forms: {
            home: { lastMatchAt: kickoff - 2.5 * 86_400_000 },
            away: { lastMatchAt: kickoff - 7.0 * 86_400_000 }
        }
    });
    assert.equal(fatigued.restAdjustment?.fatigued, 'home');
    assert.ok(fatigued.lambda_home < neutral.lambda_home);
    assert.ok(fatigued.lambda_away > neutral.lambda_away);
});

test('live model uses non-linear goal curve, centered Bayesian tempo (lowers dead games), realistic reds, and 2nd-leg urgency', () => {
    // 1) Non-linear curve: 2nd half carries > 55% of total goals; late minutes > linear
    assert.ok(remainingGoalShare(45) > 0.55 && remainingGoalShare(45) < 0.60);
    assert.ok(remainingGoalShare(75) > (93.5 - 75) / 90);
    assert.equal(remainingGoalShare(0), 1);
    assert.equal(remainingGoalShare(94), 0);

    // 2) Centered Bayesian pressure: dead match DEFLATES lambda, active siege INFLATES lambda
    const deadPressure = computeCenteredPressure('home', 1.4, 60, {
        shotsOnTargetHome: 0,
        totalShotsHome: 2,
        cornersHome: 1,
        dangerousAttacksHome: 8
    }, {
        delta_sot_home_10: 0,
        delta_shots_home_10: 0,
        delta_corners_home_10: 0,
        delta_dangerous_attacks_home_10: 1
    });
    assert.ok(deadPressure < 0.88, `dead match pressure should deflate lambda (<0.88), got ${deadPressure}`);

    const avgPressure = computeCenteredPressure('home', 1.35, 60, {
        shotsOnTargetHome: 3,
        totalShotsHome: 8,
        cornersHome: 3,
        dangerousAttacksHome: 30
    }, {});
    assert.ok(avgPressure > 0.96 && avgPressure < 1.04, `average match pressure should stay ~1.0, got ${avgPressure}`);

    const siegePressure = computeCenteredPressure('home', 1.4, 60, {
        shotsOnTargetHome: 8,
        totalShotsHome: 18,
        cornersHome: 8,
        dangerousAttacksHome: 55
    }, {
        delta_sot_home_10: 3,
        delta_shots_home_10: 5,
        delta_dangerous_attacks_home_10: 14
    });
    assert.ok(siegePressure > 1.14, `siege pressure should lift lambda (>1.14), got ${siegePressure}`);

    // 3) Empirical red cards: 11v10 strong swing; 10v10 opens game
    const red11v10 = redCardMultipliers(1, 0);
    assert.ok(red11v10.home < 0.72 && red11v10.away > 1.24);
    const red10v10 = redCardMultipliers(1, 1);
    assert.ok(red10v10.home > 1.03 && red10v10.away > 1.03);

    // 4) Second-leg knockout aggregate deficit triggers urgency even when match score is tied
    const prior = { lambda_home: 1.5, lambda_away: 1.2, dataQuality: 'complete' };
    const tiedLeague = estimateLive({ prior, minute: 75, scoreHome: 1, scoreAway: 1 });
    const tiedKnockoutTrailing = estimateLive({
        prior,
        minute: 75,
        scoreHome: 1,
        scoreAway: 1,
        eliminatoria: { esVuelta: true, globalLocal: 1, globalVisita: 2 }
    });
    assert.ok(tiedKnockoutTrailing.lambda_home_remaining > tiedLeague.lambda_home_remaining);
    assert.equal(tiedKnockoutTrailing.adjustments.trailing_team_urgency, true);

    // 5) Blowout (3-0 at 75') winds down both teams
    const blowout = estimateLive({ prior, minute: 75, scoreHome: 3, scoreAway: 0 });
    assert.ok(blowout.lambda_home_remaining < tiedLeague.lambda_home_remaining);
});

test('buildModelPrematchOdds merges sharp 5Dollar closing lines and attachMarketEdges adds fair_odds + quarter-Kelly', () => {
    const merged = service.buildModelPrematchOdds(
        { H: 2.1, D: 3.3, A: 3.6 },
        {
            markets: [
                { market_key: '1X2', selection: 'home', line: 0, price: 1.95, phase: 'closing', derived: false },
                { market_key: '1X2', selection: 'draw', line: 0, price: 3.45, phase: 'closing', derived: false },
                { market_key: '1X2', selection: 'away', line: 0, price: 4.10, phase: 'closing', derived: false },
                { market_key: 'OVER_UNDER', selection: 'over', line: 2.5, price: 1.88, phase: 'closing', derived: false },
                { market_key: 'OVER_UNDER', selection: 'under', line: 2.5, price: 1.96, phase: 'closing', derived: false },
                { market_key: 'BTTS', selection: 'yes', line: 0, price: 1.78, phase: 'closing', derived: false },
                { market_key: 'BTTS', selection: 'no', line: 0, price: 2.02, phase: 'closing', derived: false }
            ]
        }
    );
    assert.equal(merged.H, 1.95);
    assert.equal(merged.line, 2.5);
    assert.equal(merged.Over, 1.88);
    assert.equal(merged.bttsSi, 1.78);
    assert.equal(merged.sharp, true);

    const verdict = {
        top_picks: [
            { market_key: '1X2', selection: 'HOME', line: 0, probability: 0.60, conviction: 'ALTA' },
            { market_key: '1X2', selection: 'AWAY', line: 0, probability: 0.25, conviction: 'MEDIA' }
        ]
    };
    service.attachMarketEdges(verdict, {
        snapshotMarkets: [
            { market_key: '1X2', selection: 'HOME', line: 0, price: 1.90 },
            { market_key: '1X2', selection: 'AWAY', line: 0, price: 3.50 }
        ]
    });
    assert.equal(verdict.top_picks[0].fair_odds, 1.67);
    assert.ok(verdict.top_picks[0].edge > 0.13);
    assert.ok(verdict.top_picks[0].kelly_pct > 0 && verdict.top_picks[0].kelly_pct <= 5);
    assert.equal(verdict.top_picks[1].fair_odds, 4);
    assert.equal(verdict.top_picks[1].kelly_pct, 0);
    assert.equal(verdict.top_picks[1].value_warning, 'negative_edge');
});

test('Bivariate Poisson preserves exact marginal means, produces positive goal covariance, and coherent Asian handicaps', () => {
    const { bivariatePoissonGrid } = require('../src/engine/score_matrix');
    const muH = 1.65;
    const muA = 1.25;
    const grid = bivariatePoissonGrid(muH, muA, 0.08, 12);
    let mass = 0;
    let meanH = 0;
    let meanA = 0;
    let cross = 0;
    for (let h = 0; h < grid.length; h++) {
        for (let a = 0; a < grid[h].length; a++) {
            const p = grid[h][a];
            mass += p;
            meanH += h * p;
            meanA += a * p;
            cross += h * a * p;
        }
    }
    assert.ok(Math.abs(mass - 1) < 1e-6);
    assert.ok(Math.abs(meanH - muH) < 1e-4, `expected E[X]=${muH}, got ${meanH}`);
    assert.ok(Math.abs(meanA - muA) < 1e-4, `expected E[Y]=${muA}, got ${meanA}`);
    const cov = cross - meanH * meanA;
    assert.ok(cov > 0.075 && cov < 0.085, `expected Cov(X,Y)~0.08, got ${cov}`);

    const sm = scoreMatrix(1.8, 1.1, { cov: 0.045, rho: -0.10 });
    assert.ok(Math.abs(sm.probabilities.asian_handicap.home_minus_1_5 + sm.probabilities.asian_handicap.away_plus_1_5 - 1) < 1e-12);
    assert.ok(sm.probabilities.asian_handicap.home_minus_1_5 < sm.probabilities['1x2'].home);
});

test('league priors differentiate Bundesliga vs Argentina and remove home bias in neutral tournaments', () => {
    const { getLeaguePrior } = require('../src/engine/league_priors');
    const ger = getLeaguePrior('ger.1');
    const arg = getLeaguePrior('arg.1');
    const worldCup = getLeaguePrior('fifa.world');

    assert.ok(ger.leagueRate > arg.leagueRate);
    assert.ok(arg.homeShare > ger.homeShare);
    assert.ok(arg.rho < ger.rho);
    assert.equal(worldCup.neutral, true);
    assert.ok(worldCup.homeShare <= 0.51);

    const avgEntries = Array.from({ length: 8 }, () => ({
        gamesPlayed: 20, pointsFor: 26, pointsAgainst: 26
    }));
    const avgTeam = { gamesPlayed: 20, pointsFor: 26, pointsAgainst: 26 };
    const argEstimate = estimatePrematch({
        leagueSlug: 'arg.1',
        dataQuality: 'complete',
        standings: { home: avgTeam, away: avgTeam, entries: avgEntries }
    });
    const neutralEstimate = estimatePrematch({
        leagueSlug: 'fifa.world',
        dataQuality: 'complete',
        standings: { home: avgTeam, away: avgTeam, entries: avgEntries }
    });
    assert.ok(argEstimate.lambda_home / argEstimate.lambda_away > 1.30);
    assert.ok(Math.abs(neutralEstimate.lambda_home - neutralEstimate.lambda_away) < 0.06);
});

test('Opponent-Adjusted Strength of Schedule (SOS) rewards scoring against elite defenses over bottom defenses', () => {
    const now = Date.parse('2026-12-10T18:00:00Z');
    const entries = [
        { teamId: 'homeA', gamesPlayed: 15, pointsFor: 22, pointsAgainst: 18 },
        { teamId: 'away', gamesPlayed: 15, pointsFor: 20, pointsAgainst: 20 },
        { teamId: 'fortress1', gamesPlayed: 15, pointsFor: 28, pointsAgainst: 8 },
        { teamId: 'fortress2', gamesPlayed: 15, pointsFor: 25, pointsAgainst: 9 },
        { teamId: 'leaky1', gamesPlayed: 15, pointsFor: 12, pointsAgainst: 34 },
        { teamId: 'leaky2', gamesPlayed: 15, pointsFor: 14, pointsAgainst: 32 }
    ];
    const makeRecent = oppIds => oppIds.map((opponentId, i) => ({
        date: now - (i + 1) * 7 * 86_400_000,
        teamIsHome: true,
        opponentId,
        goalsFor: 2,
        goalsAgainst: 1
    }));

    const toughSchedule = estimatePrematch({
        leagueSlug: 'eng.1',
        now,
        dataQuality: 'complete',
        standings: { home: entries[0], away: entries[1], entries },
        forms: {
            home: { matches: 4, recentMatches: makeRecent(['fortress1', 'fortress2', 'fortress1', 'fortress2']) },
            away: { matches: 4, splitFuera: { pj: 4, gf: 1.1, gc: 1.3 } }
        }
    });
    const easySchedule = estimatePrematch({
        leagueSlug: 'eng.1',
        now,
        dataQuality: 'complete',
        standings: { home: entries[0], away: entries[1], entries },
        forms: {
            home: { matches: 4, recentMatches: makeRecent(['leaky1', 'leaky2', 'leaky1', 'leaky2']) },
            away: { matches: 4, splitFuera: { pj: 4, gf: 1.1, gc: 1.3 } }
        }
    });

    assert.equal(toughSchedule.sosApplied, true);
    assert.equal(easySchedule.sosApplied, true);
    assert.ok(toughSchedule.lambda_home > easySchedule.lambda_home + 0.12,
        `SOS should rate tough schedule (${toughSchedule.lambda_home}) well above easy (${easySchedule.lambda_home})`);
});

test('Gamma-Poisson live xG update is exact-neutral on expectation and live market odds fusion tempers blind spots', () => {
    const { gammaPoissonXgMultiplier } = require('../src/engine/live_model');
    // Exact neutrality: prior=1.5, elapsedShare=0.5 -> expected xG = 0.75
    const neutralMult = gammaPoissonXgMultiplier(1.5, 0.5, 0.75, null);
    assert.ok(Math.abs(neutralMult - 1) < 1e-9, `expected exact 1.0 neutrality, got ${neutralMult}`);

    const coldMult = gammaPoissonXgMultiplier(1.6, 0.6, 0.10, 0.0);
    const hotMult = gammaPoissonXgMultiplier(1.2, 0.6, 1.85, 0.65);
    assert.ok(coldMult < 0.85, `cold xG should reduce lambda (<0.85), got ${coldMult}`);
    assert.ok(hotMult > 1.18, `hot xG should boost lambda (>1.18), got ${hotMult}`);

    // Live market odds fusion: 0-0 at 65' where bookmaker prices a very tight finish (Under 0.5 = 1.65 / Over 0.5 = 2.25)
    const prior = { lambda_home: 1.8, lambda_away: 1.4, rho: -0.10, cov: 0.04, dataQuality: 'complete' };
    const withoutLiveOdds = estimateLive({
        prior,
        minute: 65,
        scoreHome: 0,
        scoreAway: 0
    });
    const withTightLiveOdds = estimateLive({
        prior,
        minute: 65,
        scoreHome: 0,
        scoreAway: 0,
        liveOdds: { H: 3.1, D: 1.85, A: 4.5, line: 0.5, Over: 2.25, Under: 1.65 }
    });
    assert.equal(withTightLiveOdds.liveMarketFused, true);
    assert.ok(
        (withTightLiveOdds.lambda_home_remaining + withTightLiveOdds.lambda_away_remaining)
        < (withoutLiveOdds.lambda_home_remaining + withoutLiveOdds.lambda_away_remaining),
        'tight live market odds should pull down remaining expected goals'
    );
});

test('per-market guards block DNB void traps, live DRAW false ALTA, OVER-only UNDERs, and trivial live markets', () => {
    const { classify, buildVerdict } = require('../src/engine/verdict');

    // 1) DNB conditional void-trap: 16% win + 78% draw => DNB = 72.7% must NOT fire ALTA/MEDIA
    const voidTrapPolicy = {
        mode: 'live',
        minute: 75,
        scoreHome: 0,
        scoreAway: 0,
        lambdaHome: 0.22,
        lambdaAway: 0.10,
        marketProbabilities: { '1x2': { home: 0.16, draw: 0.78, away: 0.06 } }
    };
    assert.equal(classify(0.727, 'complete', 'DNB', 'HOME', null, voidTrapPolicy), 'DESCARTAR');

    // 2) Live 1X2 DRAW does not fire ALTA at prematch threshold (0.34) nor when untied
    const liveTied42 = {
        mode: 'live',
        minute: 55,
        scoreHome: 0,
        scoreAway: 0,
        lambdaHome: 0.50,
        lambdaAway: 0.45,
        marketProbabilities: { '1x2': { home: 0.31, draw: 0.42, away: 0.27 } }
    };
    assert.equal(classify(0.42, 'complete', '1X2', 'DRAW', null, liveTied42), 'DESCARTAR');

    const liveUntiedDraw = {
        mode: 'live',
        minute: 60,
        scoreHome: 1,
        scoreAway: 0,
        lambdaHome: 0.30,
        lambdaAway: 0.45,
        marketProbabilities: { '1x2': { home: 0.40, draw: 0.58, away: 0.02 } }
    };
    assert.equal(classify(0.58, 'complete', '1X2', 'DRAW', null, liveUntiedDraw), 'MEDIA');

    // 3) Live 1-1 blocks BOTH BTTS YES and BTTS NO and excludes settled/over-only markets from avoid
    const live11 = buildVerdict({
        mode: 'live',
        lambdaHome: 0.65,
        lambdaAway: 0.55,
        scoreHome: 1,
        scoreAway: 1,
        dataQuality: 'complete',
        match: { minute: 62 }
    });
    assert.equal(live11.markets.BTTS.YES.blocked_reason, 'both_teams_already_scored');
    assert.equal(live11.markets.BTTS.NO.blocked_reason, 'both_teams_already_scored');
    assert.equal(live11.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5.UNDER.blocked_reason, 'over_only_market');
    assert.equal(live11.markets.OVER_UNDER.OVER_CURRENT_PLUS_1_5.UNDER.blocked_reason, 'over_only_market');
    assert.ok(!live11.avoid.some(p => p.market_key === 'BTTS'));
    assert.ok(!live11.avoid.some(p => p.market_key === 'OVER_CURRENT_PLUS_0_5' && p.selection === 'UNDER'));

    // 4) Early 0-0 min 10 blocks OVER_CURRENT_PLUS_0_5 (Over 0.5 trivial early odds)
    const early00 = buildVerdict({
        mode: 'live',
        lambdaHome: 1.5,
        lambdaAway: 1.2,
        scoreHome: 0,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 10 }
    });
    assert.equal(early00.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5.OVER.blocked_reason, 'live_line_too_early');

    // 5) Late 0-0 min 70 blocks BTTS NO; late 2-0 min 72 blocks leader 1X2/DNB/1X; min 87 blocks everything
    const late00 = buildVerdict({
        mode: 'live',
        lambdaHome: 0.35,
        lambdaAway: 0.25,
        scoreHome: 0,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 70 }
    });
    assert.equal(late00.markets.BTTS.NO.blocked_reason, 'live_btts_no_too_late');

    const lead20 = buildVerdict({
        mode: 'live',
        lambdaHome: 0.35,
        lambdaAway: 0.25,
        scoreHome: 2,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 72 }
    });
    assert.equal(lead20.markets['1X2'].HOME.blocked_reason, 'live_lead_too_large');
    assert.equal(lead20.markets.DNB.HOME.blocked_reason, 'live_lead_too_large');
    assert.equal(lead20.markets.DOUBLE_CHANCE['1X'].blocked_reason, 'live_lead_too_large');

    const min87 = buildVerdict({
        mode: 'live',
        lambdaHome: 0.2,
        lambdaAway: 0.15,
        scoreHome: 1,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 87 }
    });
    assert.equal(min87.top_picks.length, 0);
});

test('exact joint score-matrix coherence blocks contradictory scripts while allowing true blowout scripts', () => {
    const { buildVerdict, jointCoherenceOverlap } = require('../src/engine/verdict');

    const balancedMatrix = scoreMatrix(1.3, 1.2).matrix;
    // Impossible pair: BTTS YES + UNDER 1.5 => exact 0 overlap
    assert.equal(jointCoherenceOverlap(
        { market_key: 'BTTS', selection: 'YES' },
        { market_key: 'OVER_UNDER', selection: 'UNDER', line: 1.5 },
        balancedMatrix
    ), 0);
    // Impossible pair: 1X2 DRAW + DOUBLE_CHANCE 12 => exact 0 overlap
    assert.equal(jointCoherenceOverlap(
        { market_key: '1X2', selection: 'DRAW' },
        { market_key: 'DOUBLE_CHANCE', selection: '12' },
        balancedMatrix
    ), 0);
    // Contradictory script: BTTS YES + UNDER 2.5 (only 1-1 survives) => overlap < 0.35
    assert.ok(jointCoherenceOverlap(
        { market_key: 'BTTS', selection: 'YES' },
        { market_key: 'OVER_UNDER', selection: 'UNDER', line: 2.5 },
        balancedMatrix
    ) < 0.35);

    // Every pair emitted in top_picks across diverse scenarios must satisfy exact coherence >= 0.35
    const scenarios = [
        { lambdaHome: 1.0, lambdaAway: 1.0 },
        { lambdaHome: 1.5, lambdaAway: 1.4 },
        { lambdaHome: 2.2, lambdaAway: 1.4 },
        { lambdaHome: 3.6, lambdaAway: 0.3 },
        { lambdaHome: 0.7, lambdaAway: 0.6 }
    ];
    for (const sc of scenarios) {
        const verdict = buildVerdict({ ...sc, dataQuality: 'complete' });
        for (let i = 0; i < verdict.top_picks.length; i++) {
            for (let j = i + 1; j < verdict.top_picks.length; j++) {
                const ov = jointCoherenceOverlap(
                    verdict.top_picks[i],
                    verdict.top_picks[j],
                    verdict.score_matrix,
                    0,
                    0
                );
                assert.ok(ov >= 0.35, `incoherent picks ${verdict.top_picks[i].market_key}/${verdict.top_picks[i].selection} + ${verdict.top_picks[j].market_key}/${verdict.top_picks[j].selection} (overlap=${ov})`);
            }
        }
    }

    // True blowout (3.6 vs 0.3): BTTS NO + OVER 2.5 are jointly coherent (3-0 / 4-0 expected)
    const blowout = buildVerdict({ lambdaHome: 3.6, lambdaAway: 0.3, dataQuality: 'complete' });
    const hasBttsNo = blowout.top_picks.some(p => p.market_key === 'BTTS' && p.selection === 'NO');
    const hasOver25 = blowout.top_picks.some(p => p.market_key === 'OVER_UNDER' && p.selection === 'OVER' && p.line === 2.5);
    assert.equal(hasBttsNo, true);
    assert.equal(hasOver25, true);
});

test('deliverAlert blocks live alerts without positive EV (odds < 1.15 or edge < 2%) and delivers edge >= 2%', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const db = require('../src/db/db');
    const alerts = require('../src/live/alerts');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-val-'));
    const conn = await db.openDb(path.join(dir, 'test.sqlite'));
    try {
        const makeRow = (id, price, pModel) => alerts.buildAlertRow({
            snapshot: {
                snapshot_id: `s-${id}`, match_id: `m-${id}`, league_id: 'eng.1',
                league_name: 'Premier League', period: '2H', minute: 60,
                score_home: 0, score_away: 0, data_quality: 'complete'
            },
            match: { match_id: `m-${id}`, league_id: 'eng.1', league_name: 'Premier League', home_team: 'A', away_team: 'B' },
            evaluation: {
                market_key: 'OVER_CURRENT_PLUS_0_5', selection: 'OVER', line: 0.5,
                p_model: pModel, passes_context: true, verdict: 'ALERTA',
                confidence: 'ALTA', conviction: 'ALTA', model_version: 'multimarket-v1',
                reason_codes: [], context: {}
            },
            predictionId: `pred-${id}`,
            market: { price, bookmaker: 'Bet365' }
        });

        const trivial = makeRow('triv', 1.12, 0.90); // trivial odds < 1.15
        const lowEdge = makeRow('low', 2.00, 0.5075); // edge = 2.00*0.5075 - 1 = 1.5% < 2%
        const negEdge = makeRow('neg', 1.20, 0.72); // edge = 1.20*0.72 - 1 = -13.6%
        const goodEdge = makeRow('good', 2.00, 0.55); // edge = 2.00*0.55 - 1 = 10% >= 2%
        await db.insertAlertIfAbsent(conn, trivial);
        await db.insertAlertIfAbsent(conn, lowEdge);
        await db.insertAlertIfAbsent(conn, negEdge);
        await db.insertAlertIfAbsent(conn, goodEdge);

        let sentCalls = 0;
        const opts = {
            dryRun: false,
            token: 't',
            chatId: 'c',
            sleepImpl: async () => {},
            fetchImpl: async () => { sentCalls++; return { ok: true, json: async () => ({ ok: true }) }; }
        };
        const r1 = await alerts.deliverAlert(conn, trivial, opts);
        const r2 = await alerts.deliverAlert(conn, lowEdge, opts);
        const r3 = await alerts.deliverAlert(conn, negEdge, opts);
        const r4 = await alerts.deliverAlert(conn, goodEdge, opts);
        assert.equal(r1.status, 'low_value_or_trivial_odds');
        assert.equal(r2.status, 'low_value_or_trivial_odds');
        assert.equal(r3.status, 'low_value_or_trivial_odds');
        assert.equal(r4.status, 'sent');
        assert.equal(sentCalls, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


