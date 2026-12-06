'use strict';

/**
 * alerts.js — construcción y entrega de alertas automáticas en vivo.
 *
 * Determinístico: no usa LLM. En F1:
 *  - dry run: persiste en SQLite e imprime el mensaje en consola.
 *  - real: usa LA_BOT_TOKEN / LA_CHAT_ID.
 */

const db = require('../db/db');
const { createTelegramClient } = require('../telegram/client');
const { formatLiveAlert } = require('../telegram/formatter');
const { liveGoalLineMetadata } = require('./settlement');
const { minAlertEdgePct, maxAlertEdgePct, minAlertMinute, minAlertOdds } = require('./collector_rows');

const MAX_ALERTS_PER_MATCH = 3;
const VALID_MS = 120 * 1000;

function cleanBookmaker(value) {
    return String(value || '').trim().split(/[|@]/, 1)[0].trim() || null;
}

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
const FT_TOTALS_MARKETS = new Set(['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5']);
const FT_RESULT_MARKETS = new Set(['1X2', 'DNB', 'DOUBLE_CHANCE']);

function alertMarketKey(value) {
    return String(value || '').trim().toUpperCase();
}

function alertSelection(value) {
    return String(value || '').trim().toLowerCase();
}

function alertFiniteLine(value) {
    if (value === null || value === undefined || value === '') return null;
    const line = Number(value);
    return Number.isFinite(line) ? line : null;
}

function totalsDirection(value) {
    const selection = alertSelection(value);
    return selection === 'over' || selection === 'under' ? selection : null;
}

/**
 * Resultados (HOME/DRAW/AWAY) que favorece un pick de resultado FT.
 * null cuando la selección no se reconoce para ese mercado.
 */
function resultOutcomeSet(marketKey, selectionValue) {
    const market = alertMarketKey(marketKey);
    const selection = alertSelection(selectionValue);
    if (market === '1X2') {
        if (selection === 'home' || selection === 'h' || selection === '1') return ['HOME'];
        if (selection === 'draw' || selection === 'd' || selection === 'x') return ['DRAW'];
        if (selection === 'away' || selection === 'a' || selection === '2') return ['AWAY'];
        return null;
    }
    if (market === 'DNB') {
        if (selection === 'home' || selection === 'h' || selection === '1') return ['HOME'];
        if (selection === 'away' || selection === 'a' || selection === '2') return ['AWAY'];
        return null;
    }
    if (market === 'DOUBLE_CHANCE') {
        if (selection === '1x') return ['HOME', 'DRAW'];
        if (selection === 'x2') return ['DRAW', 'AWAY'];
        if (selection === '12') return ['HOME', 'AWAY'];
        return null;
    }
    return null;
}

/**
 * Dedupe simple: máximo 1 alerta por (match_id, market_key, selection, line)
 * y máximo MAX_ALERTS_PER_MATCH por partido.
 */
async function checkRateLimit(dbConn, {
    matchId,
    marketKey,
    line = null,
    selection = null,
    maxPerMatch = MAX_ALERTS_PER_MATCH
} = {}) {
    const previous = await db.getLastAlertForMarket(dbConn, matchId, marketKey, { line, selection });
    if (previous) {
        return {
            allowed: false,
            reason: 'duplicate_market',
            previous_alert_id: previous.alert_id,
            last_alert_at: previous.created_at
        };
    }
    // Coherencia por familia: una sola alerta por familia de mercado por
    // partido, y nunca dos que se contradigan (ej. OVER_UNDER under 3.5 y
    // luego OVER_CURRENT over). HT_UNDER_0_5 es 1T: familia independiente.
    const existingAlerts = typeof db.getAlertsForMatch === 'function'
        ? (await db.getAlertsForMatch(dbConn, matchId) || [])
        : [];
    const candidateMarket = alertMarketKey(marketKey);
    if (FT_TOTALS_MARKETS.has(candidateMarket)) {
        const previousTotals = existingAlerts.find(row =>
            FT_TOTALS_MARKETS.has(alertMarketKey(row?.market_key)));
        if (previousTotals) {
            const previousDirection = totalsDirection(previousTotals.selection);
            const candidateDirection = totalsDirection(selection);
            if (previousDirection && candidateDirection && previousDirection !== candidateDirection) {
                return {
                    allowed: false,
                    reason: 'contradictory_alert',
                    previous_alert_id: previousTotals.alert_id
                };
            }
            const previousLine = alertFiniteLine(previousTotals.line);
            const candidateLine = alertFiniteLine(line);
            if (previousLine !== null && candidateLine !== null
                && Math.abs(previousLine - candidateLine) < 1e-6) {
                return {
                    allowed: false,
                    reason: 'equivalent_market',
                    previous_alert_id: previousTotals.alert_id
                };
            }
            return {
                allowed: false,
                reason: 'totals_family_already_alerted',
                previous_alert_id: previousTotals.alert_id
            };
        }
    } else if (FT_RESULT_MARKETS.has(candidateMarket)) {
        const previousResult = existingAlerts.find(row =>
            FT_RESULT_MARKETS.has(alertMarketKey(row?.market_key)));
        if (previousResult) {
            const previousOutcomes = resultOutcomeSet(previousResult.market_key, previousResult.selection);
            const candidateOutcomes = resultOutcomeSet(candidateMarket, selection);
            const contradictory = Boolean(previousOutcomes && candidateOutcomes
                && !candidateOutcomes.some(outcome => previousOutcomes.includes(outcome)));
            return {
                allowed: false,
                reason: contradictory ? 'contradictory_alert' : 'result_family_already_alerted',
                previous_alert_id: previousResult.alert_id
            };
        }
    } else if (candidateMarket === 'BTTS') {
        const candidateSide = alertSelection(selection);
        const previousBtts = existingAlerts.find(row => {
            if (alertMarketKey(row?.market_key) !== 'BTTS') return false;
            const previousSide = alertSelection(row.selection);
            return (previousSide === 'yes' && candidateSide === 'no')
                || (previousSide === 'no' && candidateSide === 'yes');
        });
        if (previousBtts) {
            return {
                allowed: false,
                reason: 'contradictory_alert',
                previous_alert_id: previousBtts.alert_id
            };
        }
    }
    const count = await db.countAlertsForMatch(dbConn, matchId);
    if (count >= maxPerMatch) {
        return { allowed: false, reason: 'max_alerts_per_match', count };
    }
    return { allowed: true, reason: 'new_market', count };
}

function buildAlertRow({ snapshot, match, evaluation, predictionId, createdAt = nowIso(), market = null }) {
    const validUntil = new Date(Date.parse(createdAt) + VALID_MS).toISOString();
    const alertId = db.alertId(['alert', predictionId, evaluation.market_key, evaluation.selection, evaluation.line]);
    const context = {
        ...(evaluation.context || {}),
        league_name: match?.league_name || snapshot.league_name || snapshot.league_id,
        home_team: match?.home_team || 'Local',
        away_team: match?.away_team || 'Visitante'
    };
    const initialGoals = snapshot.score_home !== null && snapshot.score_home !== undefined
        && snapshot.score_away !== null && snapshot.score_away !== undefined
        ? Number(snapshot.score_home) + Number(snapshot.score_away)
        : null;
    const goalLine = liveGoalLineMetadata(evaluation.market_key, evaluation.line, initialGoals);
    if (goalLine) Object.assign(context, goalLine);
    return {
        alert_id: alertId,
        prediction_id: predictionId,
        snapshot_id: snapshot.snapshot_id,
        match_id: snapshot.match_id,
        league_id: snapshot.league_id,
        market_key: evaluation.market_key,
        selection: evaluation.selection,
        line: goalLine?.absolute_line ?? evaluation.line,
        minute: snapshot.minute,
        period: snapshot.period,
        score_home: snapshot.score_home,
        score_away: snapshot.score_away,
        p_model: evaluation.p_model,
        market_odds: market?.price ?? null,
        bookmaker: cleanBookmaker(market?.source_bookmaker || market?.bookmaker),
        edge_pct: (market && Number.isFinite(Number(market.price)) && Number.isFinite(Number(evaluation.p_model)))
            ? Number(((Number(market.price) * Number(evaluation.p_model) - 1) * 100).toFixed(2))
            : null,
        verdict: evaluation.verdict,
        confidence: evaluation.confidence,
        conviction: evaluation.conviction || evaluation.confidence || null,
        mode: evaluation.mode || null,
        reasons_json: JSON.stringify(evaluation.reasons || []),
        context_json: JSON.stringify(context),
        reason_codes: (evaluation.reason_codes || []).join(','),
        model_version: evaluation.model_version || null,
        data_quality: snapshot.data_quality,
        created_at: createdAt,
        valid_until: validUntil,
        status: 'open',
        settled_at: null,
        settlement_basis: null,
        profit_1u: null,
        sent_at: null,
        send_attempts: 0,
        send_error: null
    };
}

function formatAlert(alert) {
    return formatLiveAlert(alert, { dryRun: dryRunEnabled() });
}

function dryRunEnabled() {
    return String(process.env.LA_DRY_RUN || '1') !== '0';
}

async function sendTelegram({
    token,
    chatId,
    text,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    retryDelays = [1000, 5000, 15000]
} = {}) {
    if (!token || !chatId) throw new Error('missing_telegram_credentials');
    const client = createTelegramClient({ token, fetchImpl, sleepImpl });
    const delays = retryDelays.slice(0, 3);
    await client.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        retryDelays: delays
    });
    return { ok: true, attempts: delays.length + 1 };
}

/**
 * Entrega una alerta ya persistida. Idempotente: si sent_at existe, no reenvía.
 */
async function deliverAlert(dbConn, alert, opts = {}) {
    const current = await db.getAlert(dbConn, alert.alert_id);
    if (!current) return { status: 'missing' };
    if (current.sent_at) return { status: 'already_sent' };
    if (current.model_version !== 'multimarket-v1') {
        if (current.send_error !== 'unsupported_model') {
            await db.markAlertError(dbConn, current.alert_id, 'unsupported_model', 0);
        }
        return { status: 'unsupported_model' };
    }
    if (current.conviction !== 'ALTA') {
        await db.markAlertError(dbConn, current.alert_id, 'not_high_conviction', 0);
        return { status: 'not_high_conviction' };
    }
    if (Date.parse(current.valid_until) <= Date.now()) {
        await db.markAlertError(dbConn, current.alert_id, 'expired', 0);
        return { status: 'expired' };
    }
    const marketOdds = current.market_odds !== null && current.market_odds !== undefined
        ? Number(current.market_odds)
        : null;
    const edgePctVal = current.edge_pct !== null && current.edge_pct !== undefined
        ? Number(current.edge_pct)
        : null;
    const pModelVal = current.p_model !== null && current.p_model !== undefined
        ? Number(current.p_model)
        : null;
    const computedEdgePct = Number.isFinite(marketOdds) && Number.isFinite(pModelVal)
        ? (marketOdds * pModelVal - 1) * 100
        : null;
    const effectiveEdgePct = Number.isFinite(edgePctVal) ? edgePctVal : computedEdgePct;
    if (effectiveEdgePct !== null && Number.isFinite(effectiveEdgePct)
        && effectiveEdgePct > maxAlertEdgePct()) {
        await db.markAlertError(dbConn, current.alert_id, 'suspicious_odds_edge', 0);
        return { status: 'suspicious_odds_edge' };
    }
    if (Number(current.minute) < minAlertMinute()) {
        await db.markAlertError(dbConn, current.alert_id, 'too_early', 0);
        return { status: 'too_early' };
    }
    if (Number.isFinite(marketOdds) && (marketOdds < minAlertOdds() || (Number.isFinite(edgePctVal) && edgePctVal < minAlertEdgePct()))) {
        await db.markAlertError(dbConn, current.alert_id, 'low_value_or_trivial_odds', 0);
        return { status: 'low_value_or_trivial_odds' };
    }

    const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : dryRunEnabled();
    const consoleImpl = opts.consoleImpl || console;
    if (dryRun) {
        consoleImpl.log(formatLiveAlert(current, { dryRun: true }));
        await db.markAlertError(dbConn, current.alert_id, 'dry_run', 0);
        return { status: 'dry_run' };
    }

    const token = opts.token || process.env.LA_BOT_TOKEN;
    const chatId = opts.chatId || process.env.LA_CHAT_ID;
    if (!token || !chatId) {
        await db.markAlertError(dbConn, current.alert_id, 'missing_telegram_credentials', 0);
        return { status: 'missing_credentials' };
    }

    try {
        const res = await sendTelegram({
            token,
            chatId,
            text: formatLiveAlert(current),
            fetchImpl: opts.fetchImpl,
            sleepImpl: opts.sleepImpl,
            retryDelays: opts.retryDelays
        });
        await db.markAlertSent(dbConn, current.alert_id, res.attempts || 1);
        return { status: 'sent', attempts: res.attempts || 1 };
    } catch (err) {
        await db.markAlertError(dbConn, current.alert_id, String(err.message || err), 4);
        return { status: 'failed', error: String(err.message || err) };
    }
}

module.exports = {
    MAX_ALERTS_PER_MATCH,
    VALID_MS,
    checkRateLimit,
    buildAlertRow,
    formatAlert,
    sendTelegram,
    deliverAlert,
    dryRunEnabled
};
