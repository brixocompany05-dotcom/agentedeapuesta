'use strict';

/**
 * parlay.js — Combinada del dia desde pronosticos prematch ya guardados.
 * Helper puro: no consulta DB ni motor; solo selecciona y formatea filas de
 * prematch_predictions. Sin relleno: exige ALTA, prob >= 0.65, cuota
 * [1.35, 1.85] y edge [2%, 25%], maximo 1 pata por partido.
 */

const { escapeHtml, humanLeagueName, localTimeText, percent, selectionName } = require('./formatter');

const DEFAULT_TIME_ZONE = 'America/Lima';

function finite(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function round(value, digits = 4) {
    const n = finite(value);
    return n === null ? null : Number(n.toFixed(digits));
}

function localDateOf(kickoffAt, timeZone) {
    const date = kickoffAt instanceof Date ? kickoffAt : new Date(kickoffAt);
    if (!Number.isFinite(date.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || DEFAULT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return values.year && values.month && values.day ? `${values.year}-${values.month}-${values.day}` : null;
}

function legScore(probability, edgePct) {
    return probability * (1 + Math.min(edgePct, 15) / 100);
}

function normalizeLeg(row, nowMs, allowStarted) {
    if (!row || typeof row !== 'object') return null;
    const status = String(row.status || '').toLowerCase();
    if (status && status !== 'open') {
        const settledPast = allowStarted && (status === 'won' || status === 'lost');
        if (!settledPast) return null;
    }
    if (String(row.conviction || '') !== 'ALTA') return null;
    const probability = finite(row.probability);
    const odds = finite(row.odds ?? row.market_odds);
    if (probability === null || probability < 0.65 || probability >= 1) return null;
    if (odds === null || odds < 1.35 || odds > 1.85) return null;
    const edgePct = finite(row.edge_pct ?? row.edgePct) ?? (odds * probability - 1) * 100;
    if (edgePct < 2.0 || edgePct > 25.0) return null;
    const kickoffAt = row.kickoff_at || row.kickoff || row.kickoffUtc || null;
    const kickoffMs = kickoffAt ? Date.parse(kickoffAt) : NaN;
    if (!allowStarted) {
        if (!Number.isFinite(kickoffMs) || kickoffMs <= nowMs) return null;
    }
    const homeTeam = String(row.home_team || row.homeTeam || '').trim();
    const awayTeam = String(row.away_team || row.awayTeam || '').trim();
    if (!homeTeam || !awayTeam) return null;
    const matchId = String(row.match_id ?? row.matchId ?? (homeTeam + '|' + awayTeam + '|' + (kickoffAt || '')));
    return {
        ...row,
        match_id: matchId,
        matchId,
        home_team: homeTeam,
        away_team: awayTeam,
        league_slug: row.league_slug || row.leagueSlug || row.league_id || null,
        kickoff_at: kickoffAt,
        market_key: String(row.market_key || row.market || '').toUpperCase(),
        market: row.market || row.market_key || null,
        selection: String(row.selection || '').toUpperCase(),
        line: finite(row.line),
        probability,
        odds,
        edgePct: round(edgePct, 2),
        edge_pct: round(edgePct, 2),
        score: legScore(probability, edgePct)
    };
}

function combinedOf(legs) {
    const combinedOdds = legs.reduce((acc, leg) => acc * leg.odds, 1);
    const combinedProb = legs.reduce((acc, leg) => acc * leg.probability, 1);
    return {
        legs,
        combinedOdds: round(combinedOdds, 4),
        combinedProb: round(combinedProb, 6),
        combinedEdgePct: round((combinedProb * combinedOdds - 1) * 100, 2)
    };
}

/**
 * @param {any[]} rows filas de prematch_predictions de la fecha objetivo
 * @param {{ now?: any, dateStr?: string, tz?: string, timeZone?: string, allowStarted?: boolean }} [options]
 */
function selectDailyParlay(rows = [], options = {}) {
    const nowMs = options.now instanceof Date ? options.now.getTime()
        : finite(options.now) ?? Date.parse(options.now || '') ?? Date.now();
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const allowStarted = options.allowStarted === true;
    const tz = options.tz || options.timeZone || DEFAULT_TIME_ZONE;
    const dateStr = options.dateStr || null;
    const byMatch = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        const leg = normalizeLeg(row, safeNow, allowStarted);
        if (!leg) continue;
        if (dateStr && leg.kickoff_at) {
            const localDate = localDateOf(leg.kickoff_at, tz);
            if (localDate && localDate !== dateStr) continue;
        }
        const current = byMatch.get(leg.match_id);
        if (!current || leg.score > current.score
            || (leg.score === current.score && leg.probability > current.probability)) {
            byMatch.set(leg.match_id, leg);
        }
    }
    const legs = [...byMatch.values()].sort((a, b) => b.score - a.score || b.probability - a.probability);
    if (!legs.length) return { status: 'none', legs: [], reason: 'no_eligible_legs' };
    if (legs.length === 1) return { status: 'single_only', legs: [legs[0]], reason: 'only_one_strong_leg' };

    let bestDouble = null;
    for (let i = 0; i < legs.length; i++) {
        for (let j = i + 1; j < legs.length; j++) {
            const candidate = combinedOf([legs[i], legs[j]]);
            if (candidate.combinedOdds < 1.90 || candidate.combinedOdds > 3.50) continue;
            if (candidate.combinedProb < 0.42) continue;
            const score = legs[i].score + legs[j].score;
            if (!bestDouble || score > bestDouble.score
                || (score === bestDouble.score && candidate.combinedProb > bestDouble.double.combinedProb)) {
                bestDouble = { score, double: candidate };
            }
        }
    }
    if (!bestDouble) return { status: 'single_only', legs: [legs[0]], reason: 'no_valid_double' };

    const double = bestDouble.double;
    const usedMatches = new Set(double.legs.map(leg => leg.match_id));
    let optionalTriple = null;
    for (const leg of legs) {
        if (usedMatches.has(leg.match_id)) continue;
        const candidate = combinedOf([...double.legs, leg]);
        if (candidate.combinedProb < 0.30 || candidate.combinedOdds > 5.20) continue;
        optionalTriple = { ...candidate, thirdLeg: leg };
        break;
    }
    return { status: 'ready', legs: double.legs, double, optionalTriple };
}

function formatEdge(edgePct) {
    const n = finite(edgePct);
    if (n === null) return 'n/d';
    return (n >= 0 ? '+' : '') + n.toFixed(1) + '%';
}

function legLine(leg, tz) {
    const match = { home: leg.home_team, away: leg.away_team };
    const pick = { market_key: leg.market_key, selection: leg.selection, line: leg.line };
    const league = humanLeagueName(leg.league_slug || '');
    const time = leg.kickoff_at ? localTimeText(leg.kickoff_at, tz) : 'hora por confirmar';
    return escapeHtml(leg.home_team) + ' vs ' + escapeHtml(leg.away_team)
        + ' · ' + escapeHtml(league)
        + ' · ' + escapeHtml(time)
        + ' · ' + escapeHtml(selectionName(pick, match))
        + ' · Prob ' + percent(leg.probability)
        + ' · Cuota ' + Number(leg.odds).toFixed(2)
        + ' · EV ' + formatEdge(leg.edgePct);
}

function compactLeg(leg) {
    const match = { home: leg.home_team, away: leg.away_team };
    const pick = { market_key: leg.market_key, selection: leg.selection, line: leg.line };
    return escapeHtml(leg.home_team) + ' vs ' + escapeHtml(leg.away_team)
        + ' · ' + escapeHtml(selectionName(pick, match))
        + ' · cuota ' + Number(leg.odds).toFixed(2);
}

function formatParlayMessage(parlay, options = {}) {
    const dateStr = options.dateStr || '';
    const tz = options.tz || options.timeZone || DEFAULT_TIME_ZONE;
    const title = '<b>🎯 Combinada del día (doble)' + (dateStr ? ' · ' + escapeHtml(dateStr) : '') + '</b>';
    if (!parlay || parlay.status === 'none') {
        return title + '\nHoy no hay al menos 2 jugadas ALTA con valor suficiente para armar una combinada sólida. Mejor esperar.';
    }
    if (parlay.status === 'single_only') {
        const leg = (parlay.legs || [])[0];
        return title
            + '\nHoy solo hay 1 jugada ALTA con valor suficiente; no fuerces combinada (mejor simple):'
            + (leg ? '\n• ' + legLine(leg, tz) : '');
    }
    const double = parlay.double || { legs: parlay.legs || [], combinedOdds: 0, combinedProb: 0, combinedEdgePct: 0 };
    const lines = [title];
    for (const leg of double.legs || []) lines.push('• ' + legLine(leg, tz));
    lines.push('Cuota combinada: ' + Number(double.combinedOdds).toFixed(2)
        + ' · Prob. conjunta: ' + percent(double.combinedProb)
        + ' · EV: ' + formatEdge(double.combinedEdgePct));
    if (parlay.optionalTriple) {
        const triple = parlay.optionalTriple;
        const third = triple.thirdLeg || (triple.legs || []).at(-1);
        if (third) {
            lines.push('Opcional 3 patas (más riesgo): + ' + compactLeg(third)
                + ' → cuota ' + Number(triple.combinedOdds).toFixed(2)
                + ' (prob ' + percent(triple.combinedProb) + ')');
        }
    }
    return lines.join('\n');
}

module.exports = { selectDailyParlay, formatParlayMessage, normalizeLeg };
