'use strict';

/**
 * alerts.js — construcción, formato y entrega de alertas PAPER.
 *
 * Determinístico: no usa LLM. En F1:
 *  - dry run: persiste en SQLite e imprime el mensaje en consola.
 *  - real: usa LA_BOT_TOKEN / LA_CHAT_ID (nunca credenciales de producción).
 */

const db = require('./db');

const COOLDOWN_MS = 5 * 60 * 1000;
const MAX_ALERTS_PER_MATCH = 3;
const VALID_MS = 120 * 1000;

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
function pct(v, digits = 0) {
    return Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : 'n/d';
}
function dec(v, digits = 2) {
    return Number.isFinite(v) ? Number(v).toFixed(digits) : 'n/d';
}
function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

async function checkRateLimit(dbConn, {
    matchId,
    marketKey,
    line = null,
    selection = null,
    verdict = null,
    now = Date.now(),
    cooldownMs = COOLDOWN_MS,
    maxPerMatch = MAX_ALERTS_PER_MATCH
} = {}) {
    // Camino nuevo (collector): dedupe por apuesta, con upgrade permitido.
    if (verdict) {
        const previous = await db.getLastAlertForMarket(dbConn, matchId, marketKey, { line, selection });
        if (previous) {
            if (previous.verdict === 'ENTRAR') {
                return {
                    allowed: false,
                    reason: 'already_entrar',
                    previous_verdict: previous.verdict,
                    last_alert_at: previous.created_at
                };
            }
            if (verdict === 'ENTRAR') {
                return {
                    allowed: true,
                    reason: 'upgrade_no_entrar_a_entrar',
                    previous_verdict: previous.verdict,
                    last_alert_at: previous.created_at
                };
            }
            return {
                allowed: false,
                reason: 'duplicate_no_entrar',
                previous_verdict: previous.verdict,
                last_alert_at: previous.created_at
            };
        }
        const count = await db.countAlertsForMatch(dbConn, matchId);
        if (count >= maxPerMatch) {
            return { allowed: false, reason: 'max_alerts_per_match', count };
        }
        return { allowed: true, reason: 'new_market', count };
    }

    // Camino legacy (llamadas sin verdict): conserva cooldown y tope.
    const last = await db.getLastAlertAt(dbConn, matchId, marketKey);
    if (last) {
        const diff = now - Date.parse(last);
        if (Number.isFinite(diff) && diff < cooldownMs) {
            return { allowed: false, reason: 'cooldown', last_alert_at: last };
        }
    }
    const count = await db.countAlertsForMatch(dbConn, matchId);
    if (count >= maxPerMatch) {
        return { allowed: false, reason: 'max_alerts_per_match', count };
    }
    return { allowed: true, count };
}

function buildAlertRow({ snapshot, match, evaluation, predictionId, createdAt = nowIso() }) {
    const validUntil = new Date(Date.parse(createdAt) + VALID_MS).toISOString();
    const alertId = db.alertId(['alert', predictionId, evaluation.market_key, evaluation.selection]);
    const context = {
        ...(evaluation.context || {}),
        league_name: match?.league_name || snapshot.league_name || snapshot.league_id,
        home_team: match?.home_team || 'Local',
        away_team: match?.away_team || 'Visitante'
    };
    return {
        alert_id: alertId,
        prediction_id: predictionId,
        snapshot_id: snapshot.snapshot_id,
        match_id: snapshot.match_id,
        league_id: snapshot.league_id,
        market_key: evaluation.market_key,
        selection: evaluation.selection,
        line: evaluation.line,
        minute: snapshot.minute,
        period: snapshot.period,
        score_home: snapshot.score_home,
        score_away: snapshot.score_away,
        p_model: evaluation.p_model,
        fair_odds: evaluation.fair_odds,
        min_odds: evaluation.min_odds,
        market_odds: evaluation.market_odds,
        bookmaker: 'Bet365',
        edge_pct: evaluation.edge_pct,
        verdict: evaluation.verdict,
        confidence: evaluation.confidence,
        context_json: JSON.stringify(context),
        reason_codes: (evaluation.reason_codes || []).join(','),
        model_version: evaluation.model_version || 'baseline-v0',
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

function marketLabel(alert) {
    if (alert.market_key === 'OVER_CURRENT_PLUS_0_5') {
        return `Over ${alert.line} goles FT (al menos un gol más)`;
    }
    if (alert.market_key === 'HT_UNDER_0_5') {
        return 'Under 0.5 goles 1T';
    }
    if (alert.market_key === 'TEAM_OVER_CURRENT_PLUS_0_5') {
        const team = alert.selection === 'home' ? 'Local' : 'Visitante';
        return `${team} Over ${alert.line} goles FT (marca al menos un gol más)`;
    }
    return alert.market_key;
}

function formatAlert(alert) {
    const ctx = typeof alert.context_json === 'string'
        ? (() => { try { return JSON.parse(alert.context_json); } catch (_) { return {}; } })()
        : (alert.context_json || {});
    const isEnter = alert.verdict === 'ENTRAR';
    const pressureHome = num(ctx.pressure_home);
    const pressureAway = num(ctx.pressure_away);
    const dominance = num(ctx.dominance);
    const xgotH = num(ctx.xgot_home);
    const xgotV = num(ctx.xgot_away);
    const sibH = num(ctx.shots_in_box_home);
    const sibV = num(ctx.shots_in_box_away);
    const tbH = num(ctx.touches_box_home);
    const tbV = num(ctx.touches_box_away);
    const sotH = num(ctx.sot_home);
    const sotV = num(ctx.sot_away);
    const corH = num(ctx.corners_home);
    const corV = num(ctx.corners_away);
    const stake = isEnter
        ? `💰 Stake paper: 1u · No perseguir: si la cuota baja de ${dec(alert.min_odds, 2)}, NO ENTRAR.`
        : '⛔ No se apuesta. Predicción registrada para track record.';
    const expiry = `⏳ Válida hasta ${alert.valid_until} UTC (120 s).`;
    return [
        '<b>[PAPER] 🚨 ALERTA LIVE</b>',
        `<b>${esc(ctx.league_name || alert.league_id || 'Liga')}</b> · ${esc(ctx.home_team || 'Local')} ${alert.score_home}-${alert.score_away} ${esc(ctx.away_team || 'Visitante')} · ${alert.minute}' (${esc(alert.period)})`,
        '',
        `<b>MERCADO:</b> ${esc(marketLabel(alert))} · línea ${alert.line}`,
        "<b>CONTEXTO 10':</b>",
        `• xGOT ${dec(xgotH, 2)}-${dec(xgotV, 2)} | Tiros área ${sibH ?? 'n/d'}-${sibV ?? 'n/d'} | Toques área ${tbH ?? 'n/d'}-${tbV ?? 'n/d'}`,
        `• SOT ${sotH ?? 'n/d'}-${sotV ?? 'n/d'} | Córners ${corH ?? 'n/d'}-${corV ?? 'n/d'} | Presión ${pressureHome !== null ? pressureHome.toFixed(1) : 'n/d'}/${pressureAway !== null ? pressureAway.toFixed(1) : 'n/d'}`,
        `• Dominio ${dominance !== null ? (dominance >= 0 ? '+' : '') + dominance.toFixed(1) : 'n/d'} · Calidad ${esc(ctx.data_quality || alert.data_quality || 'n/d')} · Delta ${ctx.delta_window_min !== null && ctx.delta_window_min !== undefined ? Number(ctx.delta_window_min).toFixed(0) : 'n/d'} min`,
        '',
        `<b>PROB MODELO:</b> ${pct(alert.p_model)} (IC bootstrap n/d)`,
        `<b>CUOTA JUSTA:</b> ${dec(alert.fair_odds, 2)} · <b>MÍNIMA:</b> ${dec(alert.min_odds, 2)} · <b>ACTUAL:</b> ${dec(alert.market_odds, 2)} (${esc(alert.bookmaker || 'Bet365')})`,
        `<b>EDGE:</b> ${alert.edge_pct !== null && alert.edge_pct !== undefined ? `${(alert.edge_pct * 100).toFixed(1)}%` : 'n/d'}`,
        '',
        `<b>VEREDICTO:</b> ${esc(alert.verdict)}`,
        stake,
        expiry,
        '',
        `<i>Alert ${esc(alert.alert_id)} · Snapshot ${esc(alert.snapshot_id)} · Modelo ${esc(alert.model_version)} · Latencia n/d ms</i>`
    ].join('\n');
}

function sendNoEntrarEnabled() {
    return String(process.env.LA_SEND_NO_ENTRAR || '1') !== '0';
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
    let lastError = null;
    // 1 intento inicial + 3 reintentos (1s, 5s, 15s).
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text,
                    parse_mode: 'HTML',
                    disable_web_page_preview: true
                })
            });
            if (!res || !res.ok) throw new Error(`telegram_http_${res ? res.status : 'no_response'}`);
            const json = await res.json().catch(() => null);
            if (json && json.ok === false) throw new Error(`telegram_api_${json.description || 'not_ok'}`);
            return { ok: true, attempts: attempt + 1 };
        } catch (err) {
            lastError = err;
            if (attempt < 3) await sleepImpl(retryDelays[attempt] ?? 1000);
        }
    }
    throw lastError || new Error('telegram_send_failed');
}

/**
 * Entrega una alerta ya persistida. Idempotente: si sent_at existe, no reenvía.
 */
async function deliverAlert(dbConn, alert, opts = {}) {
    const current = await db.getAlert(dbConn, alert.alert_id);
    if (!current) return { status: 'missing' };
    if (current.sent_at) return { status: 'already_sent' };
    if (Date.parse(current.valid_until) <= Date.now()) {
        await db.markAlertError(dbConn, current.alert_id, 'expired', 0);
        return { status: 'expired' };
    }
    if (current.verdict === 'NO ENTRAR - mal precio' && !sendNoEntrarEnabled()) {
        await db.markAlertError(dbConn, current.alert_id, 'suppressed_no_entrar', 0);
        return { status: 'suppressed' };
    }

    const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : dryRunEnabled();
    const consoleImpl = opts.consoleImpl || console;
    if (dryRun) {
        consoleImpl.log(formatAlert(current));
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
            text: formatAlert(current),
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
    COOLDOWN_MS,
    MAX_ALERTS_PER_MATCH,
    VALID_MS,
    checkRateLimit,
    buildAlertRow,
    formatAlert,
    sendTelegram,
    deliverAlert,
    sendNoEntrarEnabled,
    dryRunEnabled,
    marketLabel
};
