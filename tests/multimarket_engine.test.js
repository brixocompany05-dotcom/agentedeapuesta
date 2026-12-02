'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimatePrematch } = require('../src/engine/prematch_model');
const { estimateLive } = require('../src/engine/live_model');
const { buildVerdict } = require('../src/engine/verdict');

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
        lambdaHome: 1.1, lambdaAway: 1.05, dataQuality: 'complete'
    });
    assert.ok(balanced.top_picks.length === 0 || balanced.top_picks.every(pick => pick.probability >= 0.64));
    const decided = buildVerdict({
        mode: 'live', lambdaHome: 0.4, lambdaAway: 0.2,
        scoreHome: 3, scoreAway: 0, dataQuality: 'complete',
        match: { minute: 75 }
    });
    assert.equal(decided.top_picks.length, 0);
    assert.ok(decided.reasons.some(reason => reason.includes('prácticamente decidido')));
});
