'use strict';

/**
 * settlement.js — liquidación pura de los 3 mercados F0.
 * No conoce DB ni Telegram.
 */

function _odds(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 1.01 ? n : null;
}

function _win(odds) {
    const o = _odds(odds);
    if (o === null) return { status: 'void', profit_1u: 0 };
    return { status: 'won', profit_1u: Number((o - 1).toFixed(6)) };
}

function _loss() {
    return { status: 'lost', profit_1u: -1 };
}

/** M1: al menos un gol más sobre el total actual; line = total_alerta + 0.5. */
function settleM1(line, ftHome, ftAway, odds) {
    const total = Number(ftHome) + Number(ftAway);
    return total > Number(line) ? _win(odds) : _loss();
}

/** M2: primer tiempo 0-0. */
function settleM2(htHome, htAway, odds) {
    return (Number(htHome) === 0 && Number(htAway) === 0) ? _win(odds) : _loss();
}

/** M3: el equipo seleccionado marca al menos un gol más; line = team_goals + 0.5. */
function settleM3(selection, line, ftHome, ftAway, odds) {
    const goals = selection === 'home' ? Number(ftHome)
        : selection === 'away' ? Number(ftAway)
            : NaN;
    if (!Number.isFinite(goals)) return { status: 'void', profit_1u: 0 };
    return goals > Number(line) ? _win(odds) : _loss();
}

function settleAbandoned() {
    return { status: 'void', profit_1u: 0 };
}

function settleByMarket(marketKey, selection, line, scores, odds) {
    if (marketKey === 'OVER_CURRENT_PLUS_0_5') {
        return settleM1(line, scores.ft90Home, scores.ft90Away, odds);
    }
    if (marketKey === 'HT_UNDER_0_5') {
        return settleM2(scores.htHome, scores.htAway, odds);
    }
    if (marketKey === 'TEAM_OVER_CURRENT_PLUS_0_5') {
        return settleM3(selection, line, scores.ft90Home, scores.ft90Away, odds);
    }
    return { status: 'void', profit_1u: 0 };
}

module.exports = {
    settleM1,
    settleM2,
    settleM3,
    settleAbandoned,
    settleByMarket
};
