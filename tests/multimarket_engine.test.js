'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimatePrematch } = require('../src/engine/prematch_model');
const { estimateLive } = require('../src/engine/live_model');
const { buildVerdict, classify } = require('../src/engine/verdict');

const tableContext = (homeFor, homeAgainst, awayFor, awayAgainst, h2h = null) => ({
    dataQuality: 'complete',
    standings: {
        home: { gamesPlayed: 20, pointsFor: homeFor, pointsAgainst: homeAgainst },
        away: { gamesPlayed: 20, pointsFor: awayFor, pointsAgainst: awayAgainst },
        entries: [
            { gamesPlayed: 20, pointsFor: 30, pointsAgainst: 22 },
            { gamesPlayed: 20, pointsFor: homeFor, pointsAgainst: homeAgainst },
            { gamesPlayed: 20, pointsFor: awayFor, pointsAgainst: awayAgainst }
        ]
    },
    forms: { home: { splitCasa: { pj: 7, gf: 1.8, gc: 0.7 } }, away: { splitFuera: { pj: 7, gf: 0.8, gc: 1.6 } } },
    h2h
});

test('prematch model separates a strong favorite from a low-scoring balanced fixture', () => {
    const favorite = estimatePrematch(tableContext(52, 16, 14, 38, { total: 3, gfHome: 2, gfAway: 0.3 }));
    assert.ok(favorite.lambda_home > favorite.lambda_away);
    const balancedContext = tableContext(22, 18, 20, 19);
    balancedContext.forms = {};
    const balanced = estimatePrematch(balancedContext);
    assert.ok(Math.abs(balanced.lambda_home - balanced.lambda_away) < 0.5);
    const open = estimatePrematch(tableContext(49, 31, 44, 35));
    assert.ok(open.lambda_home + open.lambda_away > balanced.lambda_home + balanced.lambda_away);
});

test('prematch shrinkage and opening odds keep expected goals calibrated', () => {
    const context = tableContext(52, 16, 14, 38, { total: 5, gfHome: 1.6, gfAway: 0.8 });
    context.openingOdds = {
        H: 1.55,
        D: 4.2,
        A: 6.5,
        Over: 1.95,
        Under: 1.85,
        line: 2.5
    };
    const calibrated = estimatePrematch(context);
    const total = calibrated.lambda_home + calibrated.lambda_away;
    assert.ok(total > 2.2 && total <= 3.6, `unexpected expected-goals total ${total}`);
    assert.equal(calibrated.source, 'standings_form_opening');
    assert.equal(calibrated.sourceFlags.openingOdds, true);
});

test('live model adjusts for red cards, pressure, and late trailing urgency', () => {
    const prior = { lambda_home: 1.7, lambda_away: 1.2, dataQuality: 'complete' };
    const red = estimateLive({ prior, minute: 70, redCardsHome: 1, scoreHome: 0, scoreAway: 0 });
    assert.ok(red.lambda_home_remaining < red.lambda_away_remaining);
    const pressure = estimateLive({
        prior, minute: 70, scoreHome: 0, scoreAway: 0,
        stats: { shotsOnTargetHome: 6, shotsOnTargetAway: 0 },
        deltas: { delta_sot_home_10: 4, delta_dangerous_attacks_home_10: 20 },
        liveStatsAvailable: true
    });
    assert.ok(pressure.lambda_home_remaining > pressure.lambda_away_remaining);
    const urgency = estimateLive({ prior, minute: 75, scoreHome: 0, scoreAway: 1 });
    assert.ok(urgency.lambda_home_remaining > prior.lambda_home * urgency.remaining_minutes / 90);
});

test('verdict discards inadequate/no-signal data and settled trivial BTTS picks', () => {
    const missing = buildVerdict({ lambdaHome: 0.9, lambdaAway: 0.8, dataQuality: 'minimal' });
    assert.equal(missing.top_picks.length, 0);
    const strong = buildVerdict({
        lambdaHome: 3.8, lambdaAway: 0.25, dataQuality: 'complete'
    });
    assert.equal(strong.markets['1X2'].HOME.conviction, 'ALTA');
    assert.ok(strong.top_picks.every(pick => !(pick.market_key === 'OVER_UNDER' && pick.line === 0.5)));
    assert.equal(strong.markets.OVER_UNDER['0.5'].OVER.conviction, 'DESCARTAR');
    assert.equal(strong.markets.OVER_UNDER['0.5'].OVER.blocked_reason, 'prematch_line_excluded');
    const live = buildVerdict({
        mode: 'live', lambdaHome: 0.8, lambdaAway: 0.7,
        scoreHome: 1, scoreAway: 1, dataQuality: 'complete'
    });
    assert.equal(live.markets.BTTS.YES.conviction, 'DESCARTAR');
    assert.ok(live.markets.OVER_UNDER['2.5']);
    assert.ok(live.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5);
    assert.equal(
        live.markets.OVER_UNDER['2.5'].OVER.probability,
        live.markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5.OVER.probability
    );
    const balanced = buildVerdict({
        lambdaHome: 2, lambdaAway: 1.9, dataQuality: 'complete'
    });
    const groups = balanced.top_picks.map(pick => ['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5']
        .includes(pick.market_key) ? 'goal_totals' : pick.market_key);
    assert.equal(new Set(groups).size, groups.length);
    assert.ok(balanced.top_picks.some(pick => pick.market_key === 'BTTS'));
    assert.ok(balanced.top_picks.some(pick => pick.market_key === 'OVER_UNDER'));
    const decided = buildVerdict({
        mode: 'live', lambdaHome: 0.4, lambdaAway: 0.2,
        scoreHome: 3, scoreAway: 0, dataQuality: 'complete',
        match: { minute: 75 }
    });
    assert.equal(decided.top_picks.length, 0);
    assert.ok(decided.reasons.some(reason => reason.includes('se descartan nuevas entradas en vivo')));
});

test('market-specific thresholds gate conviction and low-quality data never yields ALTA', () => {
    const policy = {
        lambdaHome: 1.2,
        lambdaAway: 1.1,
        marketProbabilities: { '1x2': { home: 0.4, draw: 0.34, away: 0.3 } }
    };
    assert.equal(classify(0.62, 'complete', '1X2', 'HOME', null, policy), 'ALTA');
    assert.equal(classify(0.34, 'complete', '1X2', 'DRAW', null, policy), 'ALTA');
    assert.equal(classify(0.79, 'complete', 'DOUBLE_CHANCE', '1X', null, policy), 'MEDIA');
    assert.equal(classify(0.72, 'complete', 'DNB', 'HOME', null, policy), 'ALTA');
    assert.equal(classify(0.66, 'complete', 'BTTS', 'YES', null, policy), 'ALTA');
    assert.equal(classify(0.72, 'complete', 'OVER_UNDER', 'OVER', 1.5, policy), 'ALTA');
    assert.equal(classify(0.85, 'minimal', 'DNB', 'HOME', null, policy), 'DESCARTAR');
    const weakTwoWay = {
        lambdaHome: 1.2,
        lambdaAway: 0.9,
        marketProbabilities: { '1x2': { home: 0.55, draw: 0.25, away: 0.2 } }
    };
    assert.equal(classify(0.86, 'complete', 'DOUBLE_CHANCE', '12', null, weakTwoWay), 'MEDIA');
});

test('prematch goal-total pick prefers the qualifying line closest to expected goals', () => {
    const verdict = buildVerdict({
        lambdaHome: 1.7,
        lambdaAway: 1.3,
        dataQuality: 'complete'
    });
    const over25 = verdict.markets.OVER_UNDER['2.5'].OVER;
    const over15 = verdict.markets.OVER_UNDER['1.5'].OVER;
    assert.notEqual(over25.conviction, 'DESCARTAR');
    assert.notEqual(over15.conviction, 'DESCARTAR');
    assert.equal(verdict.top_picks.find(pick => pick.market_key === 'OVER_UNDER')?.line, 2.5);
});

test('verdict reasons use actual prematch and live evidence without mixing discard wording', () => {
    const prematch = buildVerdict({
        lambdaHome: 1.8,
        lambdaAway: 1.1,
        dataQuality: 'complete',
        match: { home: { name: 'Local FC' }, away: { name: 'Visitante FC' } },
        analysisContext: {
            standings: {
                home: { rank: 2, pointsFor: 32, pointsAgainst: 14, points: 28 },
                away: { rank: 8, pointsFor: 22, pointsAgainst: 24, points: 18 }
            },
            forms: {
                home: { matches: 8, splitCasa: { pj: 4, gf: 2, gc: 0.5 } },
                away: { matches: 7, splitFuera: { pj: 3, gf: 1, gc: 1.7 } }
            },
            h2h: { total: 4, goalsAverage: 2.5, bttsPct: 0.5, homeWins: 2, draws: 1, awayWins: 1 }
        }
    });
    assert.match(prematch.reasons[0], /Local FC.*posición 2.*32 GF.*14 GA/);
    assert.match(prematch.reasons[1], /4PJ en casa.*2\.00 GF\/0\.50 GA/);
    assert.match(prematch.reasons[2], /H2H \(4 cruces\).*Goles esperados/);
    assert.ok(!prematch.reasons.join(' ').includes('línea ya ocurrió'));

    const live = buildVerdict({
        mode: 'live',
        lambdaHome: 0.4,
        lambdaAway: 0.2,
        scoreHome: 1,
        scoreAway: 0,
        dataQuality: 'complete',
        match: { minute: 72, score: { home: 1, away: 0 } },
        analysisContext: {
            live: {
                minute: 72, scoreHome: 1, scoreAway: 0,
                redCardsHome: 0, redCardsAway: 1,
                shotsOnTargetHome: 5, shotsOnTargetAway: 2,
                dangerousAttacksHome: 31, dangerousAttacksAway: 14,
                deltas: {
                    delta_sot_home_10: 2, delta_sot_away_10: 1,
                    delta_dangerous_attacks_home_10: 9, delta_dangerous_attacks_away_10: 3
                }
            }
        }
    });
    assert.match(live.reasons[0], /72'.*marcador 1-0.*rojas local\/visita 0\/1/);
    assert.match(live.reasons[1], /tiros al arco 5-2.*ataques peligrosos 31-14/);
    assert.match(live.reasons[2], /Presión últimos 10'.*SOT 2\.00-1\.00.*λ restantes/);
});
