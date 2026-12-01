'use strict';

/**
 * settlement.js — liquidación pura de alertas PAPER.
 * No conoce DB, cuotas ni Telegram. Solo mide won/lost/void.
 */

function _won() {
    return { status: 'won', profit_1u: null };
}

function _loss() {
    return { status: 'lost', profit_1u: null };
}

function _void() {
    return { status: 'void', profit_1u: null };
}

function _finite(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/** M1: al menos un gol más sobre el total actual; line = total_alerta + 0.5. */
function settleM1(line, ftHome, ftAway) {
    const total = (_finite(ftHome) ?? NaN) + (_finite(ftAway) ?? NaN);
    const l = _finite(line);
    if (!Number.isFinite(total) || l === null) return _void();
    return total > l ? _won() : _loss();
}

/** M2: primer tiempo 0-0. */
function settleM2(htHome, htAway) {
    const h = _finite(htHome);
    const a = _finite(htAway);
    if (h === null || a === null) return _void();
    return (h === 0 && a === 0) ? _won() : _loss();
}

/** M3 legacy: el equipo seleccionado marca al menos un gol más. */
function settleM3(selection, line, ftHome, ftAway) {
    const goals = selection === 'home' ? _finite(ftHome)
        : selection === 'away' ? _finite(ftAway)
            : null;
    const l = _finite(line);
    if (goals === null || l === null) return _void();
    return goals > l ? _won() : _loss();
}

function settleAbandoned() {
    return _void();
}

function settleByMarket(marketKey, selection, line, scores) {
    if (marketKey === 'OVER_CURRENT_PLUS_0_5') {
        return settleM1(line, scores?.ft90Home, scores?.ft90Away);
    }
    if (marketKey === 'HT_UNDER_0_5') {
        return settleM2(scores?.htHome, scores?.htAway);
    }
    if (marketKey === 'TEAM_OVER_CURRENT_PLUS_0_5') {
        return settleM3(selection, line, scores?.ft90Home, scores?.ft90Away);
    }
    return _void();
}

module.exports = {
    settleM1,
    settleM2,
    settleM3,
    settleAbandoned,
    settleByMarket
};
