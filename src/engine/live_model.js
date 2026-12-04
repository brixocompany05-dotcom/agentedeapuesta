// @ts-check
'use strict';

const { estimatePrematch } = require('./prematch_model');

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;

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
    let homeRate = prior.lambda_home * remaining / 90;
    let awayRate = prior.lambda_away * remaining / 90;

    homeRate *= Math.pow(0.76, redHome) * Math.pow(1.12, redAway);
    awayRate *= Math.pow(0.76, redAway) * Math.pow(1.12, redHome);

    const stats = context.stats || {};
    const deltas = context.deltas || {};
    const pressure = (side, stat) => {
        const deltaSotValue = deltas[`delta_sot_${side}_10`];
        const deltaDangerValue = deltas[`delta_dangerous_attacks_${side}_10`];
        const deltaShotsValue = deltas[`delta_shots_${side}_10`];
        const deltaCornersValue = deltas[`delta_corners_${side}_10`];
        const deltaSot = deltaSotValue !== null && deltaSotValue !== undefined && deltaSotValue !== ''
            && Number.isFinite(Number(deltaSotValue))
            ? Number(deltaSotValue)
            : null;
        const deltaDanger = deltaDangerValue !== null && deltaDangerValue !== undefined && deltaDangerValue !== ''
            && Number.isFinite(Number(deltaDangerValue))
            ? Number(deltaDangerValue)
            : null;
        const deltaShots = deltaShotsValue !== null && deltaShotsValue !== undefined && deltaShotsValue !== ''
            && Number.isFinite(Number(deltaShotsValue))
            ? Number(deltaShotsValue)
            : null;
        const deltaCorners = deltaCornersValue !== null && deltaCornersValue !== undefined && deltaCornersValue !== ''
            && Number.isFinite(Number(deltaCornersValue))
            ? Number(deltaCornersValue)
            : null;
        const recent = (deltaSot ?? 0) * 0.65 + (deltaDanger ?? 0) * 0.015
            + (deltaShots ?? 0) * 0.04 + (deltaCorners ?? 0) * 0.06;
        const cumulative = number(stats[stat]);
        const dangerousAttacks = number(stats[`dangerousAttacks${side === 'home' ? 'Home' : 'Away'}`]);
        const totalShots = number(stats[`totalShots${side === 'home' ? 'Home' : 'Away'}`]);
        const corners = number(stats[`corners${side === 'home' ? 'Home' : 'Away'}`]);
        const possessionValue = stats[`possession${side === 'home' ? 'Home' : 'Away'}`];
        const possession = possessionValue !== null && possessionValue !== undefined && possessionValue !== ''
            && Number.isFinite(Number(possessionValue))
            ? Number(stats[`possession${side === 'home' ? 'Home' : 'Away'}`]) : null;
        const possessionFactor = possession === null ? 1 : clamp(1 + (possession - 50) * 0.001, 0.94, 1.06);
        const cumulativePressure = Math.log1p(cumulative + dangerousAttacks * 0.1
            + totalShots * 0.04 + corners * 0.2) * 0.06;
        return clamp((1 + Math.tanh(recent + cumulativePressure) * 0.16)
            * possessionFactor, 0.84, 1.18);
    };
    homeRate *= pressure('home', 'shotsOnTargetHome');
    awayRate *= pressure('away', 'shotsOnTargetAway');

    if (minute >= 65 && scoreHome < scoreAway) {
        homeRate *= 1.15;
        awayRate *= 0.96;
    } else if (minute >= 65 && scoreAway < scoreHome) {
        awayRate *= 1.15;
        homeRate *= 0.96;
    }

    return {
        ...prior,
        lambda_home_remaining: clamp(homeRate, 0, 5),
        lambda_away_remaining: clamp(awayRate, 0, 5),
        remaining_minutes: remaining,
        dataQuality: prior.dataQuality === 'minimal'
            ? 'minimal'
            : context.liveDataQuality || (context.liveStatsAvailable ? prior.dataQuality : 'partial'),
        adjustments: {
            red_cards_home: redHome,
            red_cards_away: redAway,
            pressure_home: pressure('home', 'shotsOnTargetHome'),
            pressure_away: pressure('away', 'shotsOnTargetAway'),
            trailing_team_urgency: minute >= 65 && scoreHome !== scoreAway
        }
    };
}

module.exports = { estimateLive };
