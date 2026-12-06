// @ts-check
'use strict';

/**
 * ratings.js — ratings históricos ajustados por rival (Fase 1).
 *
 * Solver iterativo regularizado sobre señal de goles esperados: mezcla goles,
 * xG y xGOT (renormalizando pesos según disponibilidad) con decaimiento
 * exponencial por antigüedad. Las fuerzas ataque/defensa son por sede
 * (local/visita) y se contraen hacia 1 según la muestra efectiva. Incluye Elo
 * propio secuencial (sin fuga: solo procesa partidos anteriores al corte).
 */

const { norm, expandirAlias, coincideNombre, esCategoriaJuvenilOReserva } = require('../providers/espn_matching');
const { scoreMatrix } = require('./score_matrix');

/** RPS local (misma definición que performance.js) para no acoplar el solver a la capa DB/Telegram. */
function rankedProbabilityScore(probs, actualIndex) {
    if (!Array.isArray(probs) || probs.length < 2) return null;
    /** @type {number[]} */
    const values = [];
    for (const p of probs) {
        const value = finite(p);
        if (value === null || value < 0) return null;
        values.push(value);
    }
    const sum = values.reduce((a, b) => a + b, 0);
    if (!(sum > 0) || sum < 0.95 || sum > 1.05) return null;
    const idx = Math.trunc(finite(actualIndex) ?? -1);
    if (idx < 0 || idx >= values.length) return null;
    const normalized = values.map(p => p / sum);
    let cumulative = 0;
    let squared = 0;
    for (let i = 0; i < values.length - 1; i++) {
        cumulative += normalized[i] - (i === idx ? 1 : 0);
        squared += cumulative ** 2;
    }
    return squared / (values.length - 1);
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const round = (value, digits = 4) => {
    const n = finite(value);
    return n === null ? null : Number(n.toFixed(digits));
};

function isWomenCategory(text) {
    const value = String(text || '');
    if (/(?:women|womens|woman|femenin[ao]|feminin[eo]|ladies)/i.test(value)) return true;
    const tokens = norm(value).split(' ').filter(Boolean);
    return tokens.some(token => token === 'w' || token === 'wsl' || token === 'nwsl');
}

/**
 * Clave canónica de competición: evita homónimos entre países/ligas y separa
 * categorías femeninas/juveniles (p. ej. `eng.1` senior vs `eng.1:women`).
 * @param {any} input
 */
function canonicalCompetitionKey(input = {}) {
    const home = input.homeTeam || input.home || input.local || '';
    const away = input.awayTeam || input.away || input.visitante || '';
    const homeName = typeof home === 'object' ? (home.nombre || home.name || '') : String(home || '');
    const awayName = typeof away === 'object' ? (away.nombre || away.name || '') : String(away || '');
    const slug = String(input.competitionKey || input.leagueSlug || input.leagueId || input.competitionId || '')
        .trim().toLowerCase();
    const leagueName = String(input.leagueName || input.competitionName || input.league_name || '').trim();
    let base;
    if (slug && /^[a-z0-9]+(?:[._-][a-z0-9.-]+)+$/i.test(slug) && !/^\d{4}/.test(slug)) {
        base = slug;
    } else if (slug && leagueName) {
        base = `${slug.toLowerCase()}|${norm(leagueName)}`;
    } else if (leagueName) {
        const country = String(input.country || input.countryCode || '').trim().toLowerCase();
        base = country ? `${country}|${norm(leagueName)}` : norm(leagueName);
    } else {
        base = slug || 'unknown';
    }
    if (/:(?:women|youth)$/.test(base)) return base;
    const categoryText = `${slug} ${leagueName} ${homeName} ${awayName}`;
    if (isWomenCategory(categoryText)) base += ':women';
    else if (esCategoriaJuvenilOReserva(slug, leagueName, homeName, awayName)) base += ':youth';
    return base || 'unknown';
}

/** @param {any} side @param {any} fallbackName */
function teamIdentity(side, fallbackName = '') {
    if (side && typeof side === 'object') {
        const id = side.id || side.teamId || side.team_id || null;
        const name = side.nombre || side.name || side.displayName || fallbackName || '';
        return { id: id === null || id === undefined || id === '' ? null : String(id), name: String(name) };
    }
    return { id: null, name: String(side || fallbackName || '') };
}

function pickValue(object, keys) {
    if (!object || typeof object !== 'object') return null;
    for (const keyPath of keys) {
        const parts = String(keyPath).split('.');
        let current = object;
        for (const part of parts) current = current?.[part];
        if (current !== null && current !== undefined && current !== '') return current;
    }
    return null;
}

function parseKickoff(input) {
    const raw = pickValue(input, ['kickoffUtc', 'kickoff_utc', 'kickoff', 'date', 'fecha', 'time', 'startTime', 'playedAt']);
    if (raw === null) return null;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const ms = raw < 1e11 ? raw * 1000 : raw;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
    const parsed = Date.parse(String(raw));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Normaliza un partido histórico desde Football-Data/365Scores/ESPN/Turso a la
 * forma interna única. Devuelve null si faltan marcador, equipos o fecha.
 * @param {any} input
 * @param {any} [defaults]
 */
function normalizeHistoricalMatch(input, defaults = {}) {
    if (!input || typeof input !== 'object') return null;
    const merged = { ...defaults, ...input };
    const homeSide = pickValue(merged, ['homeTeam', 'home', 'local', 'homeCompetitor']) || {};
    const awaySide = pickValue(merged, ['awayTeam', 'away', 'visitante', 'awayCompetitor']) || {};
    const home = teamIdentity(homeSide, pickValue(merged, ['homeTeamName', 'home_name', 'local.nombre', 'home.name']));
    const away = teamIdentity(awaySide, pickValue(merged, ['awayTeamName', 'away_name', 'visitante.nombre', 'away.name']));
    home.id = home.id || (finite(pickValue(merged, ['homeTeamId', 'home_team_id'])) !== null
        ? String(pickValue(merged, ['homeTeamId', 'home_team_id'])) : null);
    away.id = away.id || (finite(pickValue(merged, ['awayTeamId', 'away_team_id'])) !== null
        ? String(pickValue(merged, ['awayTeamId', 'away_team_id'])) : null);
    if (!home.name || !away.name) return null;

    const homeGoals = finite(pickValue(merged, [
        'homeGoals', 'home_goals', 'FTHG', 'scoreHome', 'homeScore', 'local.goles', 'home.goals', 'homeCompetitor.score'
    ]));
    const awayGoals = finite(pickValue(merged, [
        'awayGoals', 'away_goals', 'FTAG', 'scoreAway', 'awayScore', 'visitante.goles', 'away.goals', 'awayCompetitor.score'
    ]));
    const kickoffUtc = parseKickoff(merged);
    if (homeGoals === null || awayGoals === null || !kickoffUtc) return null;

    const competitionKey = canonicalCompetitionKey({
        ...merged,
        homeTeam: home.name,
        awayTeam: away.name
    });
    const numeric = keys => finite(pickValue(merged, keys));
    return {
        competitionKey,
        country: pickValue(merged, ['country', 'countryCode']) || null,
        leagueSlug: pickValue(merged, ['leagueSlug', 'league_slug', 'competitionId']) || null,
        leagueName: pickValue(merged, ['leagueName', 'league_name', 'competitionName', 'competition.name']) || null,
        season: pickValue(merged, ['season', 'Season']) ? String(pickValue(merged, ['season', 'Season'])) : null,
        source: String(pickValue(merged, ['source']) || defaults.source || 'unknown'),
        sourceMatchId: pickValue(merged, ['sourceMatchId', 'source_match_id', 'id', 'matchId', 'match_id'])
            ? String(pickValue(merged, ['sourceMatchId', 'source_match_id', 'id', 'matchId', 'match_id']))
            : `${competitionKey}|${kickoffUtc}|${norm(home.name)}|${norm(away.name)}`,
        kickoffUtc,
        homeTeamId: home.id,
        awayTeamId: away.id,
        homeTeam: home.name,
        awayTeam: away.name,
        homeGoals: Math.trunc(homeGoals),
        awayGoals: Math.trunc(awayGoals),
        xgHome: numeric(['xgHome', 'xg_home', 'homeXg', 'statsL.xg', 'home.xg']),
        xgAway: numeric(['xgAway', 'xg_away', 'awayXg', 'statsV.xg', 'away.xg']),
        xgotHome: numeric(['xgotHome', 'xgot_home', 'homeXgot', 'statsL.xgot', 'home.xgot']),
        xgotAway: numeric(['xgotAway', 'xgot_away', 'awayXgot', 'statsV.xgot', 'away.xgot']),
        shotsHome: numeric(['shotsHome', 'shots_home', 'HS', 'totalShotsHome', 'statsL.totalShots']),
        shotsAway: numeric(['shotsAway', 'shots_away', 'AS', 'totalShotsAway', 'statsV.totalShots']),
        sotHome: numeric(['sotHome', 'sot_home', 'HST', 'shotsOnTargetHome', 'statsL.shotsOnTarget']),
        sotAway: numeric(['sotAway', 'sot_away', 'AST', 'shotsOnTargetAway', 'statsV.shotsOnTarget']),
        bigChancesHome: numeric(['bigChancesHome', 'big_chances_home', 'statsL.bigChances']),
        bigChancesAway: numeric(['bigChancesAway', 'big_chances_away', 'statsV.bigChances']),
        openingHome: numeric(['openingHome', 'open_home', 'B365H', 'OH']),
        openingDraw: numeric(['openingDraw', 'open_draw', 'B365D', 'OD']),
        openingAway: numeric(['openingAway', 'open_away', 'B365A', 'OA']),
        closingHome: numeric(['closingHome', 'closing_home', 'PSH', 'PH', 'closing.home']),
        closingDraw: numeric(['closingDraw', 'closing_draw', 'PSD', 'PD', 'closing.draw']),
        closingAway: numeric(['closingAway', 'closing_away', 'PSA', 'PA', 'closing.away']),
        raw: merged.raw || null
    };
}

/**
 * Señal de "goles esperados" por lado.
 * Nivel 1 (con xG/xGOT): xg .45 + xgot .25 + goals .30 (renormalizado).
 * Nivel 2 (sin xG, p. ej. Football-Data): goals .60 + SOT*goalsPerSot .40.
 */
function signalPair(match, goalsPerSot = 0.32) {
    const side = (goals, xg, xgot, sot) => {
        const hasXg = xg !== null && xg !== undefined;
        const hasXgot = xgot !== null && xgot !== undefined;
        const components = [];
        if (hasXg || hasXgot) {
            if (hasXg) components.push({ value: xg, weight: 0.45, kind: 'xg' });
            if (hasXgot) components.push({ value: xgot, weight: 0.25, kind: 'xgot' });
            if (goals !== null && goals !== undefined) components.push({ value: goals, weight: 0.30, kind: 'goals' });
        } else {
            if (goals !== null && goals !== undefined) components.push({ value: goals, weight: 0.60, kind: 'goals' });
            if (sot !== null && sot !== undefined) components.push({ value: sot * goalsPerSot, weight: 0.40, kind: 'sot' });
        }
        const totalWeight = components.reduce((sum, c) => sum + c.weight, 0);
        if (!(totalWeight > 0)) return { value: null, quality: 'none' };
        return {
            value: components.reduce((sum, c) => sum + c.value * c.weight, 0) / totalWeight,
            quality: hasXg || hasXgot ? 'xg' : components.some(c => c.kind === 'sot') ? 'shots' : 'goals'
        };
    };
    return {
        home: side(match.homeGoals, match.xgHome, match.xgotHome, match.sotHome),
        away: side(match.awayGoals, match.xgAway, match.xgotAway, match.sotAway)
    };
}

/**
 * Clave canónica SIEMPRE por nombre normalizado (con aliases estilo ESPN),
 * para fusionar el mismo club entre Football-Data (sin id, "Man City") y
 * 365Scores/ESPN (con id, "Manchester City"). El id queda solo como metadato.
 */
function teamKeyOf(id, name) {
    void id;
    return `name:${expandirAlias(name || '')}`;
}

const EMPTY_TEAM = () => ({
    attack: 1, defense: 1,
    attackHome: 1, defenseHome: 1, attackAway: 1, defenseAway: 1,
    attackOverall: 1, defenseOverall: 1, elo: 1500,
    games: 0, homeGames: 0, awayGames: 0,
    effectiveGames: 0, effectiveHomeGames: 0, effectiveAwayGames: 0,
    xgGames: 0, xgCoverage: 0, level: 3
});

/**
 * Calcula ratings con corte `asOf` (solo partidos con kickoff < asOf).
 * @param {any[]} matches
 * @param {{ asOf?: string|number|Date, halfLifeDays?: number, priorGames?: number, iterations?: number, competitionKey?: string }} [options]
 */
function computeRatings(matches = [], options = {}) {
    const asOfRaw = options.asOf;
    const asOfMs = asOfRaw === undefined || asOfRaw === null
        ? Number.POSITIVE_INFINITY
        : (asOfRaw instanceof Date ? asOfRaw.getTime() : Date.parse(String(asOfRaw)));
    const halfLifeDays = clamp(finite(options.halfLifeDays) ?? 180, 30, 720);
    const priorGames = clamp(finite(options.priorGames) ?? 8, 0, 30);
    const iterations = clamp(Math.trunc(finite(options.iterations) ?? 35), 5, 80);

    const normalized = (Array.isArray(matches) ? matches : [])
        .map(match => match && match.homeGoals !== undefined && match.kickoffUtc
            ? match : normalizeHistoricalMatch(match))
        .filter(Boolean)
        .filter(match => Date.parse(match.kickoffUtc) < asOfMs)
        .sort((a, b) => Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc));

    if (!normalized.length) {
        return {
            competitionKey: options.competitionKey || 'unknown',
            asOf: Number.isFinite(asOfMs) ? new Date(asOfMs).toISOString() : null,
            matchCount: 0, leagueHomeRate: 1.35, leagueAwayRate: 1.15,
            leagueTotalRate: 2.5, goalsPerSot: 0.32, teams: {}
        };
    }

    const referenceMs = Number.isFinite(asOfMs) ? asOfMs : Date.parse(normalized.at(-1).kickoffUtc) + 1;
    const weightOf = match => {
        const ageDays = Math.max(0, (referenceMs - Date.parse(match.kickoffUtc)) / 86_400_000);
        return Math.pow(0.5, ageDays / halfLifeDays);
    };

    let sotGoals = 0;
    let sotShots = 0;
    for (const match of normalized) {
        if (match.sotHome !== null && match.sotAway !== null) {
            sotGoals += match.homeGoals + match.awayGoals;
            sotShots += match.sotHome + match.sotAway;
        }
    }
    const goalsPerSot = sotShots > 20 && sotGoals > 0
        ? clamp(sotGoals / sotShots, 0.18, 0.55) : 0.32;

    let wSum = 0;
    let homeSignalSum = 0;
    let awaySignalSum = 0;
    let homeGoalsSum = 0;
    let awayGoalsSum = 0;
    const prepared = normalized.map(match => {
        const w = weightOf(match);
        const signals = signalPair(match, goalsPerSot);
        const homeSignal = signals.home.value ?? match.homeGoals;
        const awaySignal = signals.away.value ?? match.awayGoals;
        wSum += w;
        homeSignalSum += homeSignal * w;
        awaySignalSum += awaySignal * w;
        homeGoalsSum += match.homeGoals * w;
        awayGoalsSum += match.awayGoals * w;
        return { ...match, weight: w, homeSignal, awaySignal, hasXg: signals.home.quality === 'xg' || signals.away.quality === 'xg' };
    });
    const leagueHomeRate = clamp(wSum > 0 ? homeSignalSum / wSum : 1.35, 0.6, 2.4);
    const leagueAwayRate = clamp(wSum > 0 ? awaySignalSum / wSum : 1.15, 0.5, 2.2);

    /** @type {Map<string, any>} */
    const teams = new Map();
    const ensure = (id, name) => {
        const key = teamKeyOf(id, name);
        if (!teams.has(key)) teams.set(key, { teamKey: key, teamId: id || null, teamName: name, ...EMPTY_TEAM() });
        const team = teams.get(key);
        if (team && !team.teamId && id) team.teamId = id;
        return team;
    };
    for (const match of prepared) {
        ensure(match.homeTeamId, match.homeTeam);
        ensure(match.awayTeamId, match.awayTeam);
    }

    // Solver global ataque/defensa (2 parámetros por equipo) con la ventaja de
    // localía absorbida por leagueHomeRate/leagueAwayRate. Normalización
    // geométrica a media 1.0 en cada iteración para fijar la escala.
    for (let iteration = 0; iteration < iterations; iteration++) {
        /** @type {Map<string, {atkObs:number,atkExp:number,defObs:number,defExp:number}>} */
        const acc = new Map();
        const bucket = key => {
            if (!acc.has(key)) acc.set(key, { atkObs: 0, atkExp: 0, defObs: 0, defExp: 0 });
            return acc.get(key);
        };
        for (const match of prepared) {
            const home = teams.get(teamKeyOf(match.homeTeamId, match.homeTeam));
            const away = teams.get(teamKeyOf(match.awayTeamId, match.awayTeam));
            const expHome = leagueHomeRate * home.attack * away.defense;
            const expAway = leagueAwayRate * away.attack * home.defense;
            const hb = /** @type {any} */ (bucket(home.teamKey));
            const ab = /** @type {any} */ (bucket(away.teamKey));
            hb.atkObs += match.homeSignal * match.weight;
            hb.atkExp += expHome * match.weight;
            hb.defObs += match.awaySignal * match.weight;
            hb.defExp += expAway * match.weight;
            ab.atkObs += match.awaySignal * match.weight;
            ab.atkExp += expAway * match.weight;
            ab.defObs += match.homeSignal * match.weight;
            ab.defExp += expHome * match.weight;
        }
        const apply = (current, obs, exp) => exp > 0
            ? clamp(current * Math.pow(Math.max(obs, 0.001) / exp, 0.55), 0.35, 2.8)
            : current;
        for (const team of teams.values()) {
            const b = acc.get(team.teamKey);
            if (!b) continue;
            team.attack = apply(team.attack, b.atkObs, b.atkExp);
            team.defense = apply(team.defense, b.defObs, b.defExp);
        }
        const geometricNormalize = field => {
            const values = [...teams.values()].map(team => Math.max(0.01, team[field]));
            if (!values.length) return;
            const meanLog = values.reduce((sum, v) => sum + Math.log(v), 0) / values.length;
            const factor = Math.exp(meanLog);
            if (!(factor > 0)) return;
            for (const team of teams.values()) team[field] = clamp(team[field] / factor, 0.35, 2.8);
        };
        geometricNormalize('attack');
        geometricNormalize('defense');
    }

    // Elo secuencial sin fuga.
    for (const match of prepared) {
        const home = teams.get(teamKeyOf(match.homeTeamId, match.homeTeam));
        const away = teams.get(teamKeyOf(match.awayTeamId, match.awayTeam));
        home.games++;
        away.games++;
        home.effectiveGames += match.weight;
        away.effectiveGames += match.weight;
        home.effectiveHomeGames += match.weight;
        away.effectiveAwayGames += match.weight;
        home.homeGames++;
        away.awayGames++;
        if (match.hasXg) { home.xgGames++; away.xgGames++; }
        const expectedHome = 1 / (1 + Math.pow(10, -((home.elo + 65) - away.elo) / 400));
        const actualHome = match.homeGoals > match.awayGoals ? 1 : match.homeGoals === match.awayGoals ? 0.5 : 0;
        const margin = Math.abs(match.homeGoals - match.awayGoals);
        const k = 24 * (margin > 1 ? 1 + 0.15 * Math.min(margin - 1, 3) : 1);
        home.elo += k * (actualHome - expectedHome);
        away.elo += k * ((1 - actualHome) - (1 - expectedHome));
    }

    const shrinkFactor = (factor, effective) => 1 + (factor - 1) * (effective / (effective + priorGames));

    // Ajuste suave de sede (±10% máx) solo con muestra efectiva suficiente en
    // casa y fuera; con pocos partidos manda la fuerza global.
    const venueAcc = new Map();
    for (const match of prepared) {
        const home = teams.get(teamKeyOf(match.homeTeamId, match.homeTeam));
        const away = teams.get(teamKeyOf(match.awayTeamId, match.awayTeam));
        const expHome = leagueHomeRate * home.attack * away.defense;
        const expAway = leagueAwayRate * away.attack * home.defense;
        if (!venueAcc.has(home.teamKey)) {
            venueAcc.set(home.teamKey, { atkHomeObs: 0, atkHomeExp: 0, defHomeObs: 0, defHomeExp: 0, atkAwayObs: 0, atkAwayExp: 0, defAwayObs: 0, defAwayExp: 0 });
        }
        if (!venueAcc.has(away.teamKey)) {
            venueAcc.set(away.teamKey, { atkHomeObs: 0, atkHomeExp: 0, defHomeObs: 0, defHomeExp: 0, atkAwayObs: 0, atkAwayExp: 0, defAwayObs: 0, defAwayExp: 0 });
        }
        const hb = venueAcc.get(home.teamKey);
        const ab = venueAcc.get(away.teamKey);
        hb.atkHomeObs += match.homeSignal * match.weight;
        hb.atkHomeExp += expHome * match.weight;
        hb.defHomeObs += match.awaySignal * match.weight;
        hb.defHomeExp += expAway * match.weight;
        ab.atkAwayObs += match.awaySignal * match.weight;
        ab.atkAwayExp += expAway * match.weight;
        ab.defAwayObs += match.homeSignal * match.weight;
        ab.defAwayExp += expHome * match.weight;
    }
    const venueAdjustment = (obs, exp, effective, allowed) => {
        if (!allowed || !(exp > 0)) return 1;
        const ratio = clamp(Math.max(obs, 0.001) / exp, 0.5, 2.0);
        const smoothed = Math.exp(Math.log(ratio) * (effective / (effective + 12)));
        return clamp(smoothed, 0.9, 1.1);
    };

    const outTeams = {};
    for (const team of teams.values()) {
        const globalAttack = shrinkFactor(team.attack, team.effectiveGames);
        const globalDefense = shrinkFactor(team.defense, team.effectiveGames);
        const venueAllowed = team.effectiveHomeGames >= 12 && team.effectiveAwayGames >= 12;
        const acc = venueAcc.get(team.teamKey);
        team.attack = globalAttack;
        team.defense = globalDefense;
        team.attackOverall = globalAttack;
        team.defenseOverall = globalDefense;
        team.attackHome = globalAttack * (acc ? venueAdjustment(acc.atkHomeObs, acc.atkHomeExp, team.effectiveHomeGames, venueAllowed) : 1);
        team.defenseHome = globalDefense * (acc ? venueAdjustment(acc.defHomeObs, acc.defHomeExp, team.effectiveHomeGames, venueAllowed) : 1);
        team.attackAway = globalAttack * (acc ? venueAdjustment(acc.atkAwayObs, acc.atkAwayExp, team.effectiveAwayGames, venueAllowed) : 1);
        team.defenseAway = globalDefense * (acc ? venueAdjustment(acc.defAwayObs, acc.defAwayExp, team.effectiveAwayGames, venueAllowed) : 1);
        team.xgCoverage = team.games > 0 ? team.xgGames / team.games : 0;
        team.level = team.games >= 8 && team.xgCoverage >= 0.5 ? 1 : team.games >= 5 ? 2 : 3;
        team.elo = round(team.elo, 1);
        for (const field of ['attack', 'defense', 'attackHome', 'defenseHome', 'attackAway', 'defenseAway', 'attackOverall', 'defenseOverall', 'effectiveGames', 'effectiveHomeGames', 'effectiveAwayGames', 'xgCoverage']) {
            team[field] = round(team[field], 4);
        }
        outTeams[team.teamKey] = team;
    }

    return {
        competitionKey: options.competitionKey || normalized[0].competitionKey,
        asOf: Number.isFinite(asOfMs) ? new Date(asOfMs).toISOString() : new Date(referenceMs).toISOString(),
        matchCount: normalized.length,
        leagueHomeRate: round(leagueHomeRate, 4),
        leagueAwayRate: round(leagueAwayRate, 4),
        leagueHomeGoalsRate: round(wSum > 0 ? homeGoalsSum / wSum : leagueHomeRate, 4),
        leagueAwayGoalsRate: round(wSum > 0 ? awayGoalsSum / wSum : leagueAwayRate, 4),
        leagueTotalRate: round(leagueHomeRate + leagueAwayRate, 4),
        goalsPerSot: round(goalsPerSot, 4),
        teams: outTeams
    };
}

function findTeamRating(ratings, team = {}) {
    if (!ratings || !ratings.teams) return null;
    const id = team.id || team.teamId || team.team_id || null;
    const name = team.name || team.nombre || team.teamName || '';
    const byCanonical = ratings.teams[teamKeyOf(id, name)];
    if (byCanonical) return byCanonical;
    const byName = ratings.teams[`name:${norm(name)}`];
    if (byName) return byName;
    if (id && ratings.teams[`id:${id}`]) return ratings.teams[`id:${id}`];
    return Object.values(ratings.teams).find(row => row.teamId && id && String(row.teamId) === String(id))
        || Object.values(ratings.teams).find(row => coincideNombre(name, row.teamName))
        || Object.values(ratings.teams).find(row => norm(row.teamName) === norm(name))
        || null;
}

/**
 * λ derivados de ratings para un cruce concreto, con nivel de cobertura del par.
 * @param {any} ratings @param {any} home @param {any} away
 */
function deriveRatingsPair(ratings, home, away) {
    if (!ratings || !ratings.teams || !Object.keys(ratings.teams).length) return null;
    const neutral = { games: 0, xgCoverage: 0, level: 3, elo: 1500, attackHome: 1, defenseHome: 1, attackAway: 1, defenseAway: 1 };
    const homeRating = findTeamRating(ratings, home) || { ...neutral, teamName: typeof home === 'object' ? (home.nombre || home.name || 'Local') : String(home || 'Local') };
    const awayRating = findTeamRating(ratings, away) || { ...neutral, teamName: typeof away === 'object' ? (away.nombre || away.name || 'Visita') : String(away || 'Visita') };
    const leagueHome = clamp(finite(ratings.leagueHomeRate) ?? 1.35, 0.6, 2.4);
    const leagueAway = clamp(finite(ratings.leagueAwayRate) ?? 1.15, 0.5, 2.2);
    const lambdaHome = clamp(leagueHome * (finite(homeRating.attackHome) ?? 1) * (finite(awayRating.defenseAway) ?? 1), 0.15, 4.5);
    const lambdaAway = clamp(leagueAway * (finite(awayRating.attackAway) ?? 1) * (finite(homeRating.defenseHome) ?? 1), 0.15, 4.5);
    const level = Math.max(homeRating.level || 3, awayRating.level || 3);
    const xgCoverage = Math.min(finite(homeRating.xgCoverage) ?? 0, finite(awayRating.xgCoverage) ?? 0);
    return {
        lambdaHome: round(lambdaHome, 4),
        lambdaAway: round(lambdaAway, 4),
        level,
        xgCoverage: round(xgCoverage, 4),
        eloDiff: round((finite(homeRating.elo) ?? 1500) - (finite(awayRating.elo) ?? 1500), 1),
        leagueHomeRate: leagueHome,
        leagueAwayRate: leagueAway,
        homeRating,
        awayRating,
        summary: `Ratings ajustados por rival (Nivel ${level}): ataque/defensa ${round(homeRating.attackHome, 2)}/${round(homeRating.defenseHome, 2)} vs ${round(awayRating.attackAway, 2)}/${round(awayRating.defenseAway, 2)}; Elo ${round(homeRating.elo, 0)}-${round(awayRating.elo, 0)}.`
    };
}

/** Baseline simple de tabla/forma en dos patas (solo para backtests). */
function simpleBaselinePair(priorMatches, match, { priorGames = 5 } = {}) {
    const list = (Array.isArray(priorMatches) ? priorMatches : []).filter(m => Date.parse(m.kickoffUtc) < Date.parse(match.kickoffUtc));
    if (list.length < 10) return null;
    const avg = (rows, get) => {
        const vals = rows.map(get).filter(v => v !== null && v !== undefined);
        return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    const leagueHome = avg(list, m => m.homeGoals) ?? 1.35;
    const leagueAway = avg(list, m => m.awayGoals) ?? 1.15;
    const shrinkAvg = (rows, get, prior) => {
        const vals = rows.map(get).filter(v => v !== null && v !== undefined);
        if (!vals.length) return prior;
        const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
        return ((mean * vals.length) + (prior * priorGames)) / (vals.length + priorGames);
    };
    const homeAsHome = list.filter(m => norm(m.homeTeam) === norm(match.homeTeam));
    const awayAsAway = list.filter(m => norm(m.awayTeam) === norm(match.awayTeam));
    const homeAttack = shrinkAvg(homeAsHome, m => m.homeGoals, leagueHome);
    const awayDefense = shrinkAvg(awayAsAway, m => m.homeGoals, leagueAway);
    const awayAttack = shrinkAvg(awayAsAway, m => m.awayGoals, leagueAway);
    const homeDefense = shrinkAvg(homeAsHome, m => m.awayGoals, leagueHome);
    return {
        lambdaHome: clamp(leagueHome * (homeAttack / leagueHome) * (awayDefense / leagueAway), 0.15, 4.5),
        lambdaAway: clamp(leagueAway * (awayAttack / leagueAway) * (homeDefense / leagueHome), 0.15, 4.5)
    };
}

function outcomeMetrics(rows) {
    let logLoss = 0;
    let rps = 0;
    let brier = 0;
    let over25Brier = 0;
    for (const row of rows) {
        const y = row.homeGoals > row.awayGoals ? 0 : row.homeGoals === row.awayGoals ? 1 : 2;
        const probs = [row.pHome, row.pDraw, row.pAway];
        const p = clamp(probs[y], 1e-6, 1 - 1e-6);
        logLoss += -Math.log(p);
        brier += probs.reduce((sum, prob, i) => sum + (prob - (i === y ? 1 : 0)) ** 2, 0);
        rps += rankedProbabilityScore(probs, y) ?? 0;
        const over = row.homeGoals + row.awayGoals > 2.5 ? 1 : 0;
        over25Brier += (row.pOver25 - over) ** 2;
    }
    const n = Math.max(1, rows.length);
    return rows.length ? {
        log_loss_1x2: round(logLoss / n, 4),
        rps_1x2: round(rps / n, 4),
        brier_1x2: round(brier / n, 4),
        brier_over25: round(over25Brier / n, 4)
    } : { log_loss_1x2: null, rps_1x2: null, brier_1x2: null, brier_over25: null };
}

/**
 * Backtest walk-forward por lotes: ratings congelados al inicio de cada lote
 * (como el job nocturno) vs baseline simple de goles por sede.
 * @param {any[]} matches @param {{ folds?: number, minTrain?: number, halfLifeDays?: number }} [options]
 */
function backtestRatingsVsBaseline(matches = [], options = {}) {
    const normalized = (Array.isArray(matches) ? matches : [])
        .map(m => (m && m.homeGoals !== undefined && m.kickoffUtc) ? m : normalizeHistoricalMatch(m))
        .filter(Boolean)
        .sort((a, b) => Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc));
    const minTrain = Math.max(20, Math.trunc(finite(options.minTrain) ?? 100));
    const folds = clamp(Math.trunc(finite(options.folds) ?? 5), 2, 10);
    if (normalized.length <= minTrain + folds) {
        return { matches: normalized.length, testMatches: 0, ratings: outcomeMetrics([]), baseline: outcomeMetrics([]), improvement: null };
    }
    const testPool = normalized.slice(minTrain);
    const batchSize = Math.max(1, Math.ceil(testPool.length / folds));
    const ratingsRows = [];
    const baselineRows = [];
    for (let start = 0; start < testPool.length; start += batchSize) {
        const batch = testPool.slice(start, start + batchSize);
        const batchStart = batch[0].kickoffUtc;
        const train = normalized.filter(m => Date.parse(m.kickoffUtc) < Date.parse(batchStart));
        const ratings = computeRatings(train, { asOf: batchStart, halfLifeDays: options.halfLifeDays });
        for (const match of batch) {
            const pair = deriveRatingsPair(ratings, { name: match.homeTeam, id: match.homeTeamId }, { name: match.awayTeam, id: match.awayTeamId });
            const baseline = simpleBaselinePair(normalized, match);
            if (pair) {
                const matrix = scoreMatrix(Number(pair.lambdaHome), Number(pair.lambdaAway)).probabilities;
                ratingsRows.push({
                    homeGoals: match.homeGoals, awayGoals: match.awayGoals,
                    pHome: matrix['1x2'].home, pDraw: matrix['1x2'].draw, pAway: matrix['1x2'].away,
                    pOver25: matrix.totals['2.5']?.over ?? 0
                });
            }
            if (baseline) {
                const matrix = scoreMatrix(baseline.lambdaHome, baseline.lambdaAway).probabilities;
                baselineRows.push({
                    homeGoals: match.homeGoals, awayGoals: match.awayGoals,
                    pHome: matrix['1x2'].home, pDraw: matrix['1x2'].draw, pAway: matrix['1x2'].away,
                    pOver25: matrix.totals['2.5']?.over ?? 0
                });
            }
        }
    }
    const ratings = outcomeMetrics(ratingsRows);
    const baseline = outcomeMetrics(baselineRows);
    const improvement = ratings.log_loss_1x2 !== null && baseline.log_loss_1x2 !== null ? {
        log_loss: round(baseline.log_loss_1x2 - ratings.log_loss_1x2, 4),
        rps: ratings.rps_1x2 !== null && baseline.rps_1x2 !== null
            ? round(baseline.rps_1x2 - ratings.rps_1x2, 4) : null,
        brier_over25: ratings.brier_over25 !== null && baseline.brier_over25 !== null
            ? round(baseline.brier_over25 - ratings.brier_over25, 4) : null
    } : null;
    return { matches: normalized.length, testMatches: ratingsRows.length, ratings, baseline, improvement };
}

module.exports = {
    canonicalCompetitionKey,
    normalizeHistoricalMatch,
    computeRatings,
    deriveRatingsPair,
    findTeamRating,
    signalPair,
    simpleBaselinePair,
    backtestRatingsVsBaseline,
    teamKeyOf,
    normTeamName: norm
};
