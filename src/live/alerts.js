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
const { minAlertEdgePct } = require('./collector_rows');

const MAX_ALERTS_PER_MATCH = 3;
const VALID_MS = 120 * 1000;

function cleanBookmaker(value) {
    return String(value || '').trim().split(/[|@]/, 1)[0].trim() || null;
}

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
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
    if (Number.isFinite(marketOdds) && (marketOdds < 1.15 || (Number.isFinite(edgePctVal) && edgePctVal < minAlertEdgePct()))) {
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
