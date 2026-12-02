'use strict';

/**
 * settlement.js — liquidación pura de alertas PAPER.
 * No conoce DB, cuotas ni Telegram. Solo mide won/lost/void.
 */

function _finite(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * Devuelve { status, profit_1u }.
 * profit_1u solo se calcula con market_odds numérico > 1:
 *   won  -> (odds - 1) redondeado a 4 decimales
 *   lost -> -1
 *   void/push -> 0
 * Sin cuota válida queda NULL (comportamiento legacy).
 */
function _result(status, marketOdds) {
    const odds = _finite(marketOdds);
    if (odds === null || odds <= 1) return { status, profit_1u: null };
    if (status === 'won') return { status, profit_1u: Number((odds - 1).toFixed(4)) };
    if (status === 'lost') return { status, profit_1u: -1 };
    if (status === 'void' || status === 'push') return { status, profit_1u: 0 };
    return { status, profit_1u: null };
}

function _won(odds) {
    return _result('won', odds);
}

function _loss(odds) {
    return _result('lost', odds);
}

function _void(odds) {
    return _result('void', odds);
}

/** M1: al menos un gol más sobre el total actual; line = total_alerta + 0.5. */
function settleM1(line, ftHome, ftAway, marketOdds = null) {
    const total = (_finite(ftHome) ?? NaN) + (_finite(ftAway) ?? NaN);
    const l = _finite(line);
    if (!Number.isFinite(total) || l === null) return _void(marketOdds);
    return total > l ? _won(marketOdds) : _loss(marketOdds);
}

/** M2: primer tiempo 0-0. */
function settleM2(htHome, htAway, marketOdds = null) {
    const h = _finite(htHome);
    const a = _finite(htAway);
    if (h === null || a === null) return _void(marketOdds);
    return (h === 0 && a === 0) ? _won(marketOdds) : _loss(marketOdds);
}

/** M3 legacy: el equipo seleccionado marca al menos un gol más. */
function settleM3(selection, line, ftHome, ftAway, marketOdds = null) {
    const goals = selection === 'home' ? _finite(ftHome)
        : selection === 'away' ? _finite(ftAway)
            : null;
    const l = _finite(line);
    if (goals === null || l === null) return _void(marketOdds);
    return goals > l ? _won(marketOdds) : _loss(marketOdds);
}

function settleAbandoned(marketOdds = null) {
    return _void(marketOdds);
}

function settleByMarket(marketKey, selection, line, scores) {
    const odds = _finite(scores?.marketOdds);
    if (marketKey === 'OVER_CURRENT_PLUS_0_5') {
        return settleM1(line, scores?.ft90Home, scores?.ft90Away, odds);
    }
    if (marketKey === 'HT_UNDER_0_5') {
        return settleM2(scores?.htHome, scores?.htAway, odds);
    }
    if (marketKey === 'TEAM_OVER_CURRENT_PLUS_0_5') {
        return settleM3(selection, line, scores?.ft90Home, scores?.ft90Away, odds);
    }
    return _void(odds);
}

module.exports = {
    settleM1,
    settleM2,
    settleM3,
    settleAbandoned,
    settleByMarket
};
