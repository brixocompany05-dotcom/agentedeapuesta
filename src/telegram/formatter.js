'use strict';

const MAX_MESSAGE_LENGTH = 4096;

const MARKET_NAMES = {
    '1X2': '1X2',
    DOUBLE_CHANCE: 'Doble Oportunidad',
    DNB: 'Sin Empate (DNB)',
    BTTS: 'Ambos Marcan',
    OVER_UNDER: 'Total de Goles',
    OVER_CURRENT_PLUS_0_5: 'Total de Goles',
    OVER_CURRENT_PLUS_1_5: 'Total de Goles',
    HT_UNDER_0_5: 'Total de Goles',
    TEAM_OVER_CURRENT_PLUS_0_5: 'Total de Goles'
};

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function short(value, maxLength = 220) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function number(value, digits = 2) {
    if (value === null || value === undefined || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed.toFixed(digits) : null;
}

function percent(value) {
    if (value === null || value === undefined || value === '') return 'n/d';
    const parsed = Number(value);
    return Number.isFinite(parsed) ? `${Math.round(parsed * 100)}%` : 'n/d';
}

function teamName(value, fallback) {
    if (typeof value === 'string' && value.trim()) return value;
    if (value && typeof value === 'object') {
        return value.name || value.displayName || value.shortName || fallback;
    }
    return fallback;
}

function parseJson(value, fallback, fieldName) {
    if (typeof value !== 'string') return value || fallback;
    try {
        return JSON.parse(value);
    } catch (error) {
        console.error(JSON.stringify({
            event: 'telegram_format_invalid_json',
            field: fieldName,
            error: String(error.message || error)
        }));
        return fallback;
    }
}

function selectionName(pick, match = {}) {
    const selection = String(pick.selection || '').toUpperCase();
    switch (selection) {
        case 'HOME': return `Gana ${teamName(match.home, 'local')}`;
        case 'DRAW': return 'Empate';
        case 'AWAY': return `Gana ${teamName(match.away, 'visitante')}`;
        case '1X': return '1X (local o empate)';
        case 'X2': return 'X2 (empate o visitante)';
        case '12': return '12 (sin empate)';
        case 'YES': return 'Sí';
        case 'NO': return 'No';
        case 'OVER': return `Más de ${pick.line} goles`;
        case 'UNDER': return `Menos de ${pick.line} goles`;
        default: return selection || 'Selección n/d';
    }
}

function marketName(marketKey) {
    return MARKET_NAMES[marketKey] || String(marketKey || 'Mercado');
}

function flattenMarkets(markets = {}) {
    const picks = [];
    for (const [marketKey, group] of Object.entries(markets || {})) {
        if (!group || typeof group !== 'object') continue;
        for (const value of Object.values(group)) {
            if (value && typeof value === 'object' && 'probability' in value) {
                picks.push(value);
            } else if (value && typeof value === 'object') {
                for (const nested of Object.values(value)) {
                    if (nested && typeof nested === 'object' && 'probability' in nested) picks.push(nested);
                }
            }
        }
    }
    return picks;
}

function oddsForPick(pick, availableOdds) {
    if (Number.isFinite(Number(pick.market_odds))) return Number(pick.market_odds).toFixed(2);
    if (Number.isFinite(Number(pick.odds))) return Number(pick.odds).toFixed(2);
    if (!availableOdds || typeof availableOdds !== 'object') return null;
    const odds = availableOdds.live || availableOdds;
    const selection = String(pick.selection || '').toUpperCase();
    let value = null;
    if (pick.market_key === '1X2') {
        const key = { HOME: 'H', DRAW: 'D', AWAY: 'A' }[selection];
        value = key ? (odds[key] ?? availableOdds[key] ?? odds[selection] ?? odds[selection.toLowerCase()]) : null;
    } else if (pick.market_key === 'OVER_UNDER') {
        const line = Number(pick.line);
        const publishedLine = Number(odds.line ?? odds.lineaTotales ?? odds.lineaOverUnder);
        const lineKey = Number.isFinite(line) ? String(line) : '';
        const lineMarkets = odds.totalesPorLinea || odds.fiveDollarTotalesPorLinea || {};
        const selectionName = selection === 'OVER' ? 'Over' : 'Under';
        const exactLine = lineMarkets[lineKey] || lineMarkets[lineKey.replace('.', '_')];
        const compactLine = lineKey.replace('.', '');
        value = exactLine?.[selectionName] ?? exactLine?.[selection.toLowerCase()];
        if (value === undefined && (publishedLine === line || !Number.isFinite(publishedLine))) {
            value = odds[selectionName] ?? odds[selection.toLowerCase()];
        }
        if (value === undefined && compactLine) value = odds[`${selectionName}${compactLine}`];
    } else if (pick.market_key === 'BTTS') {
        value = selection === 'YES' ? (odds.bttsSi ?? odds.btts_yes) : (odds.bttsNo ?? odds.btts_no);
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 1 ? parsed.toFixed(2) : null;
}

function qualityName(quality) {
    return ({ complete: 'Completa', partial: 'Parcial', minimal: 'Mínima' })[quality] || 'n/d';
}

function kickoffText(kickoff) {
    const date = new Date(kickoff);
    if (!kickoff || Number.isNaN(date.getTime())) return 'horario n/d';
    return `${new Intl.DateTimeFormat('es-ES', {
        day: 'numeric',
        month: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: process.env.LA_TIMEZONE || 'America/Lima'
    }).format(date)}`;
}

function redCardsText(stats = {}) {
    const home = Number(stats.redCardsHome) || 0;
    const away = Number(stats.redCardsAway) || 0;
    return ` · Rojas ${home}-${away}`;
}

function avoidPicks(picks, match) {
    const discarded = picks.filter(pick => pick.conviction === 'DESCARTAR');
    const seen = new Set();
    const result = [];
    for (const pick of discarded) {
        const label = `${marketName(pick.market_key)}: ${selectionName(pick, match)}`;
        if (seen.has(label)) continue;
        seen.add(label);
        result.push(label);
        if (result.length === 2) break;
    }
    if (result.length) return result;
    const oneXTwo = picks.filter(pick => pick.market_key === '1X2' && pick.conviction !== 'ALTA');
    if (oneXTwo.length) result.push('1X2: resultado sin respaldo suficiente');
    const btts = picks.filter(pick => pick.market_key === 'BTTS' && pick.conviction === 'DESCARTAR');
    if (btts.length && result.length < 2) result.push('Ambos Marcan: sin base suficiente');
    return result;
}

function capLines(lines) {
    let text = lines.join('\n');
    while (text.length > MAX_MESSAGE_LENGTH && lines.length > 1) {
        lines.pop();
        text = `${lines.join('\n')}\n…`;
    }
    if (text.length > MAX_MESSAGE_LENGTH) text = text.slice(0, MAX_MESSAGE_LENGTH - 1) + '…';
    return text;
}

function formatVerdict(verdict, { dryRun = false } = {}) {
    const match = verdict.match || {};
    const live = verdict.mode === 'live';
    const home = short(teamName(match.home, 'Local'), 100);
    const away = short(teamName(match.away, 'Visitante'), 100);
    const score = match.score || {};
    const lines = [
        `${dryRun ? '<b>[SIMULACIÓN]</b> ' : ''}<b>${escapeHtml(home)} vs ${escapeHtml(away)}</b>`,
        `<b>${escapeHtml(short(match.league || match.leagueName || match.leagueSlug || 'Fútbol', 100))}</b> · ${live
            ? `EN VIVO · ${match.minute ?? '?'}′ · ${score.home ?? 0}-${score.away ?? 0}${redCardsText(match.stats)}`
            : `PREVIA · ${escapeHtml(kickoffText(match.kickoff))}`}`,
        `Datos: <b>${escapeHtml(qualityName(verdict.data_quality))}</b>`,
        '',
        '<b>Jugadas con respaldo</b>'
    ];
    const picks = Array.isArray(verdict.top_picks) ? verdict.top_picks : [];
    const allPicks = flattenMarkets(verdict.markets);
    const supported = picks.filter(pick => pick.conviction === 'ALTA' || pick.conviction === 'MEDIA');
    if (!supported.length) {
        lines.push('Sin jugada clara — mejor no tocar');
    } else {
        for (const pick of supported.slice(0, 8)) {
            const odds = oddsForPick(pick, verdict.available_market_odds);
            lines.push(`• <b>${escapeHtml(pick.conviction)}</b> · ${escapeHtml(marketName(pick.market_key))}: ${escapeHtml(selectionName(pick, match))} · ${escapeHtml(percent(pick.probability))}${odds ? ` · cuota ${escapeHtml(odds)}` : ''}`);
        }
    }
    lines.push('', '<b>Fundamentos reales</b>');
    const reasons = (Array.isArray(verdict.reasons) ? verdict.reasons : [])
        .map(reason => short(String(reason).replace(/\s*Goles esperados:\s*λ.*$/i, ''), 240))
        .filter(Boolean)
        .slice(0, 3);
    for (const reason of reasons) lines.push(`• ${escapeHtml(reason)}`);
    const expected = verdict.expected_goals || {};
    const lambdaHome = number(expected.home);
    const lambdaAway = number(expected.away);
    const lambdaTotal = expected.home === null || expected.home === undefined
        || expected.away === null || expected.away === undefined
        ? null
        : number(Number(expected.home) + Number(expected.away));
    lines.push(`• Goles esperados (λ): ${lambdaHome ?? 'n/d'}-${lambdaAway ?? 'n/d'} (total ${lambdaTotal ?? 'n/d'})`);
    if (live && match.stats) {
        const stats = match.stats;
        const shots = `${stats.shotsOnTargetHome ?? 'n/d'}-${stats.shotsOnTargetAway ?? 'n/d'}`;
        const dangerous = `${stats.dangerousAttacksHome ?? 'n/d'}-${stats.dangerousAttacksAway ?? 'n/d'}`;
        lines.push(`• Tiros al arco ${escapeHtml(shots)} · ataques peligrosos ${escapeHtml(dangerous)}`);
    }
    lines.push('', '<b>Qué evitar</b>');
    const avoid = avoidPicks(allPicks, match);
    if (avoid.length) {
        for (const item of avoid) lines.push(`• ${escapeHtml(short(item, 180))}`);
    } else {
        lines.push('• Sin descarte destacado');
    }
    return capLines(lines);
}

function formatLiveAlert(alert, { dryRun = false } = {}) {
    const context = parseJson(alert.context_json, {}, 'context_json');
    const reasons = parseJson(alert.reasons_json, [], 'reasons_json');
    const home = short(context.home_team || 'Local', 100);
    const away = short(context.away_team || 'Visitante', 100);
    const minute = alert.minute ?? '?';
    const selection = String(alert.selection || '').toLowerCase();
    const marketKey = alert.market_key;
    let pickSelection = alert.selection;
    if (marketKey === 'HT_UNDER_0_5' || marketKey === 'OVER_CURRENT_PLUS_0_5') {
        pickSelection = selection === 'under' ? 'UNDER' : 'OVER';
    }
    const pick = { market_key: marketKey, selection: pickSelection, line: alert.line };
    const redHome = Number(context.red_cards_home) || 0;
    const redAway = Number(context.red_cards_away) || 0;
    const lines = [
        `${dryRun ? '<b>[SIMULACIÓN]</b> ' : ''}<b>${escapeHtml(home)} vs ${escapeHtml(away)}</b>`,
        `<b>${escapeHtml(short(context.league_name || alert.league_id || 'Fútbol', 100))}</b> · EN VIVO · ${escapeHtml(minute)}′ · ${escapeHtml(alert.score_home ?? 0)}-${escapeHtml(alert.score_away ?? 0)} · Rojas ${redHome}-${redAway}`,
        `Datos: <b>${escapeHtml(qualityName(context.data_quality || alert.data_quality))}</b>`,
        '',
        '<b>Jugadas con respaldo</b>',
        `• <b>ALTA</b> · ${escapeHtml(marketName(marketKey))}: ${escapeHtml(selectionName(pick, { home, away }))} · ${escapeHtml(percent(alert.p_model))}${Number(alert.market_odds) > 1 ? ` · cuota ${escapeHtml(Number(alert.market_odds).toFixed(2))}` : ''}`,
        '',
        '<b>Fundamentos reales</b>'
    ];
    const facts = [];
    const sotHome = context.sot_home ?? context.shots_on_target_home;
    const sotAway = context.sot_away ?? context.shots_on_target_away;
    const dangerousHome = context.dangerous_attacks_home;
    const dangerousAway = context.dangerous_attacks_away;
    if (sotHome !== undefined || sotAway !== undefined) facts.push(`Tiros al arco ${sotHome ?? 'n/d'}-${sotAway ?? 'n/d'}`);
    if (dangerousHome !== undefined || dangerousAway !== undefined) facts.push(`Ataques peligrosos ${dangerousHome ?? 'n/d'}-${dangerousAway ?? 'n/d'}`);
    if (context.pressure_home !== undefined || context.pressure_away !== undefined) {
        facts.push(`Presión reciente ${context.pressure_home ?? 'n/d'}-${context.pressure_away ?? 'n/d'}`);
    }
    for (const reason of (Array.isArray(reasons) ? reasons : []).slice(0, 2)) {
        if (typeof reason === 'string') facts.push(short(reason, 200));
    }
    if (!facts.length) facts.push('Estadísticas en vivo no disponibles en este snapshot.');
    for (const fact of facts.slice(0, 3)) lines.push(`• ${escapeHtml(short(fact, 220))}`);
    lines.push(`• Goles esperados (λ): ${number(context.expected_goals_home) ?? 'n/d'}-${number(context.expected_goals_away) ?? 'n/d'}`);
    lines.push('', '<b>Qué evitar</b>', '• No ampliar la apuesta fuera de esta señal.');
    return capLines(lines);
}

module.exports = {
    escapeHtml,
    formatVerdict,
    formatLiveAlert,
    flattenMarkets,
    marketName,
    selectionName
};
