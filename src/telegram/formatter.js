'use strict';

const { filterAvoidPicks } = require('../engine/verdict');
const { compareTopPicks } = require('../engine/service');

const MAX_MESSAGE_LENGTH = 4096;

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

function fixtureButtonLabel(fixture, {
    timeZone = process.env.LA_TIMEZONE || 'America/Lima',
    parseMinute,
    includeTime = true
} = {}) {
    const home = String(fixture?.local?.nombre || 'Local').replace(/\s+/g, ' ').trim();
    const away = String(fixture?.visitante?.nombre || 'Visitante').replace(/\s+/g, ' ').trim();
    if (!includeTime) return short(`${home} vs ${away}`, 42);

    let prefix;
    let separator = ' vs ';
    if (fixture?.esEnVivo) {
        const minute = Number(fixture.minuto)
            || Number(parseMinute?.(fixture.estado)?.minuto)
            || Number(String(fixture.estado || '').match(/\d+/)?.[0])
            || 0;
        const halftime = /half.?time|descanso|entretiempo/i.test(String(fixture.estado || ''));
        prefix = halftime ? 'MT · ' : `${minute ? `${minute}'` : '?'} · `;
        separator = ` ${fixture.local?.goles ?? 0}-${fixture.visitante?.goles ?? 0} `;
    } else {
        const date = new Date(fixture?.fecha);
        prefix = Number.isNaN(date.getTime())
            ? '— · '
            : `${new Intl.DateTimeFormat('es-ES', {
                hour: '2-digit',
                minute: '2-digit',
                hourCycle: 'h23',
                timeZone
            }).format(date)} · `;
    }

    const remaining = Math.max(2, 42 - Array.from(`${prefix}${separator}`).length);
    const homeLength = Array.from(home).length;
    const awayLength = Array.from(away).length;
    let homeLimit = Math.min(homeLength, Math.ceil(remaining / 2));
    let awayLimit = Math.min(awayLength, Math.floor(remaining / 2));
    let unused = remaining - homeLimit - awayLimit;
    if (unused && homeLength > homeLimit) {
        const extra = Math.min(unused, homeLength - homeLimit);
        homeLimit += extra;
        unused -= extra;
    }
    if (unused && awayLength > awayLimit) {
        awayLimit += Math.min(unused, awayLength - awayLimit);
    }
    return `${prefix}${short(home, homeLimit)}${separator}${short(away, awayLimit)}`;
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

function humanLeagueName(value) {
    const raw = String(value || '').trim();
    if (!raw) return 'Fútbol';
    const slug = /^\d{4}(?:-\d{2})?-.+|^[a-z0-9]+(?:-+[a-z0-9]+)*$/i.test(raw)
        && (raw.includes('-') || raw === raw.toLowerCase());
    if (!slug) return raw;
    const readable = raw
        .replace(/^\d{4}(?:-\d{2})?-/, '')
        .replace(/-{3,}/g, ' — ')
        .replace(/-/g, ' ');
    const title = readable.replace(/\b[a-z]/g, letter => letter.toUpperCase());
    return title === 'Laliga' ? 'LaLiga' : title;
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
        case 'HOME':
            return pick.market_key === 'DNB'
                ? `Gana ${teamName(match.home, 'el local')} (si empatan se devuelve)`
                : `Gana ${teamName(match.home, 'el local')}`;
        case 'DRAW': return 'Empate';
        case 'AWAY':
            return pick.market_key === 'DNB'
                ? `Gana ${teamName(match.away, 'el visitante')} (si empatan se devuelve)`
                : `Gana ${teamName(match.away, 'el visitante')}`;
        case '1X': return `${teamName(match.home, 'El local')} gana o empata`;
        case 'X2': return `${teamName(match.away, 'El visitante')} gana o empata`;
        case '12': return 'Cualquiera gana (sin empate)';
        case 'YES': return 'Ambos equipos anotan';
        case 'NO': return 'No anotan ambos equipos';
        case 'OVER':
            if (pick.market_key === 'TEAM_OVER_CURRENT_PLUS_0_5') {
                return `${teamName(match.home, 'El local')} marcará al menos un gol más`;
            }
            if (String(pick.market_key || '').toUpperCase() === 'OVER_CURRENT_PLUS_0_5') {
                return `Más de ${pick.line} goles totales (al menos 1 gol más)`;
            }
            if (String(pick.market_key || '').toUpperCase() === 'OVER_CURRENT_PLUS_1_5') {
                return `Más de ${pick.line} goles totales (al menos 2 goles más)`;
            }
            return `Más de ${pick.line} goles`;
        case 'UNDER':
            return pick.market_key === 'HT_UNDER_0_5'
                ? 'Menos de 0.5 goles antes del descanso'
                : `Menos de ${pick.line} goles`;
        default: return 'Jugada recomendada';
    }
}

function marketName(marketKey) {
    return ({
        '1X2': 'Resultado del partido',
        DOUBLE_CHANCE: 'Doble oportunidad',
        DNB: 'Sin empate',
        BTTS: 'Ambos equipos anotan',
        OVER_UNDER: 'Total de goles',
        OVER_CURRENT_PLUS_0_5: 'Goles a partir de ahora',
        OVER_CURRENT_PLUS_1_5: 'Goles a partir de ahora',
        HT_UNDER_0_5: 'Goles antes del descanso',
        TEAM_OVER_CURRENT_PLUS_0_5: 'Goles del equipo a partir de ahora'
    })[marketKey] || 'Jugada recomendada';
}

function flattenMarkets(markets = {}) {
    const picks = [];
    for (const group of Object.values(markets || {})) {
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
    const snapshotMarket = (odds.snapshotMarkets || []).find(item =>
        item.market_key === pick.market_key
        && String(item.selection || '').toUpperCase() === selection
        && Number(item.line || 0) === Number(pick.line || 0));
    if (Number(snapshotMarket?.price) > 1) return Number(snapshotMarket.price).toFixed(2);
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

function kickoffText(kickoff) {
    const date = new Date(kickoff);
    if (!kickoff || Number.isNaN(date.getTime())) return 'hora por confirmar';
    return `${new Intl.DateTimeFormat('es-ES', {
        day: 'numeric',
        month: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: process.env.LA_TIMEZONE || 'America/Lima'
    }).format(date)}`;
}

function redCardsText(stats = {}, home = 'el local', away = 'la visita') {
    const parseCards = value => value === null || value === undefined || value === ''
        ? null
        : Number.isFinite(Number(value)) ? Number(value) : null;
    const homeCards = parseCards(stats.redCardsHome);
    const awayCards = parseCards(stats.redCardsAway);
    if (!(homeCards > 0) && !(awayCards > 0)) return '';
    return ` · expulsiones: ${home} ${homeCards ?? 'sin dato'}, ${away} ${awayCards ?? 'sin dato'}`;
}

function directionalTeams(pick) {
    const market = String(pick?.market_key || '').toUpperCase();
    const selection = String(pick?.selection || '').toUpperCase();
    if (['1X2', 'DNB'].includes(market) && ['HOME', 'AWAY'].includes(selection)) {
        return [selection];
    }
    if (market === 'DOUBLE_CHANCE') {
        if (selection === '1X') return ['HOME'];
        if (selection === 'X2') return ['AWAY'];
    }
    return [];
}

function collapseDirectionalPicks(picks, { worstFirst = false } = {}) {
    const ranked = [...picks].sort(compareTopPicks);
    if (worstFirst) ranked.reverse();
    const coveredTeams = new Set();
    const result = [];
    for (const pick of ranked) {
        const teams = directionalTeams(pick);
        if (!teams.length) {
            result.push(pick);
            continue;
        }
        if (teams.some(team => !coveredTeams.has(team))) {
            result.push(pick);
            for (const team of teams) coveredTeams.add(team);
        }
    }
    return result;
}

function avoidPicks(picks, match, recommendations = [], precomputed) {
    const discarded = Array.isArray(precomputed)
        ? precomputed
        : filterAvoidPicks(picks, recommendations);
    const collapsed = collapseDirectionalPicks(discarded, { worstFirst: true });
    const seen = new Set();
    const result = [];
    for (const pick of collapsed) {
        const label = selectionName(pick, match);
        if (seen.has(label)) continue;
        seen.add(label);
        result.push(label);
        if (result.length === 2) break;
    }
    if (result.length) return result;
    return result;
}

function humanizeReason(reason) {
    const text = String(reason ?? '').trim();
    if (/\b(?:no hay datos|faltan datos|datos insuficientes|no se dispone de|estad[ií]sticas? no disponibles|sin datos(?: recientes| suficientes| disponibles)?)\b/i.test(text)) {
        return '';
    }
    let match = text.match(/^Tabla: Local (.+): posición (\d+), ([\d.,]+) GF, ([\d.,]+) GA, ([\d.,]+) puntos\. Visita (.+): posición (\d+), ([\d.,]+) GF, ([\d.,]+) GA, ([\d.,]+) puntos\.?$/i);
    if (match) {
        return `En la tabla, ${match[1]} está en el puesto ${match[2]} (${match[3]} goles a favor y ${match[4]} en contra); ${match[6]} está en el puesto ${match[7]} (${match[8]} a favor y ${match[9]} en contra).`;
    }
    match = text.match(/^Forma reciente \(\d+\/\d+ partidos\): (.+?) (\d+)PJ en casa: ([\d.,]+) GF\/([\d.,]+) GA por partido; (.+?) (\d+)PJ fuera: ([\d.,]+) GF\/([\d.,]+) GA por partido\.?$/i);
    if (match) {
        return `En sus últimos ${match[2]} partidos en casa, ${match[1]} promedió ${match[3]} goles a favor y ${match[4]} en contra; ${match[5]}, en sus últimos ${match[6]} fuera, ${match[7]} a favor y ${match[8]} en contra.`;
    }
    match = text.match(/^H2H \((\d+) cruces?\): promedio ([\d.,]+) goles, BTTS ([\d.,]+)%, local (\d+)V\/(\d+)E\/visita (\d+)V(?:\.\s*Goles esperados:.*)?\.?$/i);
    if (match) {
        return `En los últimos ${match[1]} cruces hubo ${match[2]} goles de promedio y ambos equipos anotaron en el ${match[3]}%; ganó el local ${match[4]} veces, empataron ${match[5]} y ganó la visita ${match[6]}.`;
    }
    return text
        .replace(/\s*Goles esperados:\s*λ.*$/i, '')
        .replace(/\[(?:PAPER|SIMULACIÓN|DRY-RUN)\]/gi, '')
        .replace(/\bRADAR LIVE\b/gi, '')
        .replace(/\bCONTEXTO 10'?/gi, 'señales recientes')
        .replace(/\bModelo\s+baseline-v0\b/gi, '')
        .replace(/\bVálida hasta [\dT:.-]+(?:\s*UTC)?\b/gi, '')
        .replace(/\bPresión(?: reciente)?\s*[-+]?\d+(?:[.,]\d+)?/gi, 'presión reciente')
        .replace(/\b1X2\b/gi, 'resultado del partido')
        .replace(/\bDNB\b/gi, 'sin empate')
        .replace(/\bDOUBLE_CHANCE\b/gi, 'doble oportunidad')
        .replace(/H2H/gi, 'cruces directos')
        .replace(/BTTS/gi, 'ambos equipos anotaron')
        .replace(/(\d+(?:[.,]\d+)?)\s*GF\b/gi, '$1 goles a favor')
        .replace(/(\d+(?:[.,]\d+)?)\s*GA\b/gi, '$1 goles en contra')
        .replace(/\b(\d+)PJ\b/gi, '$1 partidos')
        .replace(/SOT/gi, 'tiros al arco')
        .replace(/Delta 10 min/gi, 'cambio en los últimos 10 minutos')
        .replace(/\bxG\b/gi, 'goles esperados')
        .replace(/\bALTA\b/gi, 'fuerte')
        .replace(/\bMEDIA\b/gi, 'posible')
        .replace(/\bcomplete\b/gi, 'completos')
        .replace(/\bpartial\b/gi, 'parciales')
        .replace(/\bminimal\b/gi, 'mínimos')
        .replace(/λ/g, '')
        .replace(/\s*\b(?:Alert|Snapshot)\s+[a-f0-9-]{8,}\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function liveFacts(stats = {}, home = 'El local', away = 'El visitante', context = {}) {
    const facts = [];
    const deltas = stats.deltas || {};
    if (context.minute !== null && context.minute !== undefined
        && context.scoreHome !== null && context.scoreHome !== undefined
        && context.scoreAway !== null && context.scoreAway !== undefined) {
        facts.push(`Marcador al ${context.minute}': ${home} ${context.scoreHome}-${context.scoreAway} ${away}`);
    }
    const known = value => value !== null && value !== undefined && value !== ''
        && Number.isFinite(Number(value));
    const display = value => {
        const numeric = Number(value);
        return Number.isInteger(numeric) ? String(numeric) : numeric.toFixed(1);
    };
    const pair = (label, homeValue, awayValue, { suffix = '', separator = ' a ', round = false } = {}) => {
        if (!known(homeValue) || !known(awayValue)) return null;
        const format = value => round ? String(Math.round(Number(value))) : display(value);
        return `${label}: ${format(homeValue)}${suffix}${separator}${format(awayValue)}${suffix}`;
    };
    const totalShots = pair('Tiros', stats.totalShotsHome, stats.totalShotsAway);
    const shotsOnTarget = pair('al arco', stats.shotsOnTargetHome, stats.shotsOnTargetAway);
    if (totalShots || shotsOnTarget) {
        facts.push(totalShots
            ? `${totalShots}${shotsOnTarget ? ` (${shotsOnTarget})` : ''}`
            : `Tiros al arco: ${stats.shotsOnTargetHome} a ${stats.shotsOnTargetAway}`);
    }
    const possession = pair('Posesión', stats.possessionHome, stats.possessionAway, {
        suffix: '%',
        separator: ' vs ',
        round: true
    });
    const corners = pair('Córners', stats.cornersHome, stats.cornersAway);
    if (possession || corners) facts.push([possession, corners].filter(Boolean).join(' · '));
    const dangerousAttacks = pair('Ataques peligrosos', stats.dangerousAttacksHome, stats.dangerousAttacksAway);
    if (dangerousAttacks) facts.push(dangerousAttacks);

    const homeReds = known(stats.redCardsHome) ? Number(stats.redCardsHome) : null;
    const awayReds = known(stats.redCardsAway) ? Number(stats.redCardsAway) : null;
    if (homeReds > 0 || awayReds > 0) facts.push(`Expulsiones: ${homeReds ?? 's/d'} a ${awayReds ?? 's/d'}`);
    const homeFouls = known(stats.foulsHome) ? Number(stats.foulsHome) : null;
    const awayFouls = known(stats.foulsAway) ? Number(stats.foulsAway) : null;
    if (homeFouls !== null && awayFouls !== null
        && (Math.max(homeFouls, awayFouls) >= 25 || Math.abs(homeFouls - awayFouls) >= 15)) {
        facts.push(`Faltas: ${display(homeFouls)} a ${display(awayFouls)}`);
    }

    const trend = [
        ['Tiros al arco', 'delta_sot_home_10', 'delta_sot_away_10'],
        ['Tiros', 'delta_shots_home_10', 'delta_shots_away_10'],
        ['Ataques peligrosos', 'delta_dangerous_attacks_home_10', 'delta_dangerous_attacks_away_10'],
        ['Córners', 'delta_corners_home_10', 'delta_corners_away_10']
    ].flatMap(([label, homeKey, awayKey]) => {
        const homeValue = deltas[homeKey];
        const awayValue = deltas[awayKey];
        const homeKnown = known(homeValue);
        const awayKnown = known(awayValue);
        if (!homeKnown && !awayKnown) return [];
        if (homeKnown && awayKnown) return [`${label} ${display(homeValue)} a ${display(awayValue)}`];
        return [`${label} (${homeKnown ? home : away}: ${display(homeKnown ? homeValue : awayValue)})`];
    });
    if (trend.length) facts.push(`Últimos 10 min: ${trend.join(' · ')}`);
    return facts;
}

function qualityWarning(quality, sourceFlags = {}, missingData = [], stats = {}) {
    if (!quality || quality === 'complete') return null;
    if (Array.isArray(missingData) && missingData.length) {
        const missing = missingData.length === 2
            ? `${missingData[0]} ni ${missingData[1]}`
            : missingData.length > 2
                ? `${missingData.slice(0, -1).join(', ')} ni ${missingData.at(-1)}`
                : missingData[0];
        const available = [];
        if ([stats.shotsOnTargetHome, stats.shotsOnTargetAway, stats.totalShotsHome, stats.totalShotsAway]
            .some(value => value !== null && value !== undefined)) available.push('tiros');
        if ([stats.possessionHome, stats.possessionAway]
            .some(value => value !== null && value !== undefined)) available.push('posesión');
        if ([stats.dangerousAttacksHome, stats.dangerousAttacksAway]
            .some(value => value !== null && value !== undefined)) available.push('ataques peligrosos');
        const basis = [...available, 'marcador'];
        const readableBasis = basis.length < 2
            ? basis[0]
            : `${basis.slice(0, -1).join(', ')} y ${basis.at(-1)}`;
        return `⚠️ Sin ${missing}; análisis basado en ${readableBasis}.`;
    }
    if (sourceFlags.homeSchedule === false || sourceFlags.awaySchedule === false) {
        return '⚠️ Faltan datos recientes de uno de los equipos; tomar con cautela.';
    }
    return '⚠️ Faltan datos importantes para este análisis; tomar con cautela.';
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

function formatAiAdjustmentLine(ai) {
    if (!ai || !ai.applied) return null;
    const hDelta = Math.round(((Number(ai.home_lambda_mult) || 1) - 1) * 100);
    const aDelta = Math.round(((Number(ai.away_lambda_mult) || 1) - 1) * 100);
    const sign = n => `${n >= 0 ? '+' : ''}${n}%`;
    const tag = ai.tempo ? `ritmo ${ai.tempo}` : (ai.script ? `guion ${ai.script}` : 'ajuste táctico');
    const evidence = ai.evidence ? `: ${short(ai.evidence, 180)}` : '';
    return `Lectura táctica (${tag} · ajuste L ${sign(hDelta)} / V ${sign(aDelta)})${evidence}`;
}

function formatVerdict(verdict, { dryRun = false } = {}) {
    const match = verdict.match || {};
    const live = verdict.mode === 'live';
    const home = short(teamName(match.home, 'Local'), 100);
    const away = short(teamName(match.away, 'Visitante'), 100);
    const score = match.score || {};
    const minute = match.minute !== null && match.minute !== undefined
        && Number.isFinite(Number(match.minute)) ? Number(match.minute) : '?';
    const scoreText = score.home !== null && score.home !== undefined
        && score.away !== null && score.away !== undefined
        ? `${score.home}-${score.away}`
        : 'sin marcador';
    const status = escapeHtml(live
        ? `EN VIVO · minuto ${minute} · marcador ${scoreText}${redCardsText(match.stats, home, away)}`
        : `PREVIA · ${kickoffText(match.kickoff)}`);
    const league = humanLeagueName(match.leagueName || match.league);
    const warning = qualityWarning(verdict.data_quality, verdict.source_flags, verdict.missing_data, match.stats || {});
    const lines = [
        `${dryRun ? '<b>[Modo prueba]</b> ' : ''}<b>${escapeHtml(home)} vs ${escapeHtml(away)}</b>`,
        `<b>${escapeHtml(short(league, 100))}</b> · ${status}`,
        ...(warning ? ['', escapeHtml(warning)] : []),
        '',
        '<b>Jugadas recomendadas</b>'
    ];
    const picks = Array.isArray(verdict.top_picks) ? verdict.top_picks : [];
    const allPicks = flattenMarkets(verdict.markets);
    const supported = collapseDirectionalPicks(
        picks.filter(pick => pick.conviction === 'ALTA' || pick.conviction === 'MEDIA')
    );
    if (!supported.length) {
        lines.push('Sin jugada clara en este partido — mejor no entrar.');
    } else {
        const strong = supported.filter(pick => pick.conviction === 'ALTA');
        const possible = supported.filter(pick => pick.conviction === 'MEDIA');
        if (strong.length) {
            lines.push('', '🔥 <b>Fuerte</b>');
            for (const pick of strong.slice(0, 6)) {
                const odds = oddsForPick(pick, verdict.available_market_odds);
                lines.push(`• ${escapeHtml(selectionName(pick, match))} · ${escapeHtml(percent(pick.probability))}${odds ? ` · cuota ${escapeHtml(odds)}` : ''}`);
            }
        }
        if (possible.length) {
            lines.push('', '👍 <b>Posible</b>');
            for (const pick of possible.slice(0, 6)) {
                const odds = oddsForPick(pick, verdict.available_market_odds);
                lines.push(`• ${escapeHtml(selectionName(pick, match))} · ${escapeHtml(percent(pick.probability))}${odds ? ` · cuota ${escapeHtml(odds)}` : ''}`);
            }
        }
    }
    let reasons;
    if (live) {
        reasons = liveFacts(match.stats || {}, home, away, {
            minute: match.minute,
            scoreHome: score.home,
            scoreAway: score.away
        });
    } else {
        reasons = (Array.isArray(verdict.reasons) ? verdict.reasons : [])
            .map(humanizeReason)
            .filter(Boolean)
            .slice(0, 3);
    }
    const aiLine = formatAiAdjustmentLine(verdict.ai_adjustment);
    if (aiLine) reasons = [...reasons, aiLine];
    if (reasons.length) {
        lines.push('', '<b>Por qué</b>');
        for (const reason of (live ? reasons : reasons.slice(0, aiLine ? 4 : 3))) {
            lines.push(`• ${escapeHtml(short(reason, 450))}`);
        }
    }
    const avoid = avoidPicks(allPicks, match, picks, verdict.avoid);
    if (avoid.length) {
        lines.push('', '<b>Mejor evitar</b>');
        for (const item of avoid) lines.push(`• ${escapeHtml(short(item, 180))}`);
    }
    return capLines(lines);
}

function formatLiveAlert(alert, { dryRun = false } = {}) {
    const context = parseJson(alert.context_json, {}, 'context_json');
    const home = short(context.home_team || 'El local', 100);
    const away = short(context.away_team || 'El visitante', 100);
    const minute = alert.minute ?? context.minute ?? '?';
    const scoreHome = alert.score_home ?? context.score_home ?? '?';
    const scoreAway = alert.score_away ?? context.score_away ?? '?';
    const stats = {
        totalShotsHome: context.shots_home ?? context.total_shots_home,
        totalShotsAway: context.shots_away ?? context.total_shots_away,
        shotsOnTargetHome: context.sot_home ?? context.shots_on_target_home,
        shotsOnTargetAway: context.sot_away ?? context.shots_on_target_away,
        possessionHome: context.possession_home,
        possessionAway: context.possession_away,
        dangerousAttacksHome: context.dangerous_attacks_home,
        dangerousAttacksAway: context.dangerous_attacks_away,
        cornersHome: context.corners_home,
        cornersAway: context.corners_away,
        foulsHome: context.fouls_home,
        foulsAway: context.fouls_away,
        deltas: {
            delta_sot_home_10: context.delta_sot_home_10,
            delta_sot_away_10: context.delta_sot_away_10,
            delta_dangerous_attacks_home_10: context.delta_dangerous_attacks_home_10,
            delta_dangerous_attacks_away_10: context.delta_dangerous_attacks_away_10
        },
        redCardsHome: context.red_cards_home,
        redCardsAway: context.red_cards_away
    };
    const pick = { market_key: alert.market_key, selection: alert.selection, line: alert.line };
    const warning = qualityWarning(context.data_quality || alert.data_quality,
        {}, context.missing_data || alert.missing_data, stats);
    const lines = [
        `${dryRun ? '<b>[Modo prueba]</b> ' : ''}<b>${escapeHtml(home)} vs ${escapeHtml(away)}</b>`,
        `<b>${escapeHtml(short(humanLeagueName(context.league_name), 100))}</b> · EN VIVO · minuto ${escapeHtml(minute)} · marcador ${escapeHtml(scoreHome)}-${escapeHtml(scoreAway)}${escapeHtml(redCardsText(stats, home, away))}`,
        ...(warning ? ['', escapeHtml(warning)] : []),
        '',
        '<b>🔥 Jugada fuerte</b>',
        `• ${escapeHtml(selectionName(pick, { home, away }))} · ${escapeHtml(percent(alert.p_model))}${Number(alert.market_odds) > 1 ? ` · cuota ${escapeHtml(Number(alert.market_odds).toFixed(2))}` : ''}`
    ];
    const facts = liveFacts(stats, home, away, {
        minute,
        scoreHome,
        scoreAway
    });
    const aiAlertLine = formatAiAdjustmentLine(context.ai_applied ? {
        applied: true,
        tempo: context.ai_tempo,
        home_lambda_mult: context.ai_home_mult,
        away_lambda_mult: context.ai_away_mult,
        evidence: context.ai_evidence
    } : null);
    if (aiAlertLine) facts.push(aiAlertLine);
    if (facts.length) {
        lines.push('', '<b>Por qué</b>');
        for (const fact of facts) lines.push(`• ${escapeHtml(short(fact, 450))}`);
    }
    return capLines(lines);
}

/** Hora local del partido (America/Lima por defecto) para las tarjetas de tickets. */
function localTimeText(kickoff, timeZone = process.env.LA_TIMEZONE || 'America/Lima') {
    const date = new Date(kickoff);
    if (!kickoff || Number.isNaN(date.getTime())) return 'hora por confirmar';
    return new Intl.DateTimeFormat('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone
    }).format(date);
}

/**
 * Tickets combinados: cada tarjeta lista perfil, cuota total, probabilidad
 * combinada y sus selecciones en lenguaje claro.
 */
function formatTickets(tickets, { timeZone = process.env.LA_TIMEZONE || 'America/Lima' } = {}) {
    const list = Array.isArray(tickets) ? tickets : [];
    if (!list.length) {
        return 'Hoy no hay suficientes jugadas fuertes con cuota verificada para armar tickets seguros.';
    }
    const lines = [
        '<b>Tickets de hoy</b>',
        'Cada ticket mezcla partidos distintos y solo usa jugadas con cuota verificada.',
        ''
    ];
    for (const ticket of list) {
        const legs = Array.isArray(ticket.legs) ? ticket.legs : [];
        const ev = Number.isFinite(Number(ticket.exact_ev))
            ? Number(ticket.exact_ev)
            : Number(ticket.combined_edge);
        const evText = Number.isFinite(ev) && ev > 0.005
            ? ` · Valor +${Math.round(ev * 100)}%`
            : '';
        const stakeText = Number.isFinite(Number(ticket.kelly_pct)) && Number(ticket.kelly_pct) >= 0.25
            ? ` · Stake ${Number(ticket.kelly_pct).toFixed(1)}%`
            : '';
        lines.push(`<b>${escapeHtml(ticket.profile_name)}</b> · Cuota total ${Number(ticket.total_odds).toFixed(2)} · Probabilidad combinada ${Math.round(Number(ticket.combined_probability) * 100)}%${evText}${stakeText}`);
        for (const leg of legs) {
            const match = { home: leg.home, away: leg.away };
            const title = `${leg.home} vs ${leg.away}`;
            const probText = Number.isFinite(Number(leg.probability))
                ? ` (${Math.round(Number(leg.probability) * 100)}%)`
                : '';
            lines.push(`• ${escapeHtml(localTimeText(leg.kickoff, timeZone))} · <b>${escapeHtml(title)}</b> — ${escapeHtml(selectionName(leg, match))}${probText} · cuota ${Number(leg.odds).toFixed(2)}`);
        }
        lines.push('');
    }
    return capLines(lines);
}

module.exports = {
    escapeHtml,
    formatVerdict,
    formatLiveAlert,
    formatTickets,
    flattenMarkets,
    fixtureButtonLabel,
    humanLeagueName,
    localTimeText,
    marketName,
    percent,
    selectionName
};
