// @ts-check
'use strict';

/**
 * ratings_store.js — puente DB ↔ ratings puros (Fase 1).
 * Convierte filas de historical_matches/team_ratings/player_profiles y ofrece
 * el refresco nocturno: carga históricos, calcula con corte `asOf` y persiste.
 */

const { computeRatings, deriveRatingsPair, findTeamRating, canonicalCompetitionKey } = require('./ratings');
const { coincideNombre } = require('../providers/espn_matching');

function num(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function historicalRowToMatch(row) {
    if (!row || typeof row !== 'object') return null;
    return {
        competitionKey: row.competition_key,
        country: row.country,
        leagueSlug: row.league_slug,
        leagueName: row.league_name,
        season: row.season,
        source: row.source,
        sourceMatchId: row.source_match_id,
        kickoffUtc: row.kickoff_utc,
        homeTeamId: row.home_team_id,
        awayTeamId: row.away_team_id,
        homeTeam: row.home_team,
        awayTeam: row.away_team,
        homeGoals: num(row.home_goals),
        awayGoals: num(row.away_goals),
        xgHome: num(row.xg_home),
        xgAway: num(row.xg_away),
        xgotHome: num(row.xgot_home),
        xgotAway: num(row.xgot_away),
        shotsHome: num(row.shots_home),
        shotsAway: num(row.shots_away),
        sotHome: num(row.sot_home),
        sotAway: num(row.sot_away),
        bigChancesHome: num(row.big_chances_home),
        bigChancesAway: num(row.big_chances_away),
        openingHome: num(row.opening_home),
        openingDraw: num(row.opening_draw),
        openingAway: num(row.opening_away),
        closingHome: num(row.closing_home),
        closingDraw: num(row.closing_draw),
        closingAway: num(row.closing_away)
    };
}

function matchToHistoricalRow(match, nowIso) {
    return {
        source: match.source,
        source_match_id: match.sourceMatchId,
        competition_key: match.competitionKey,
        country: match.country || null,
        league_slug: match.leagueSlug || null,
        league_name: match.leagueName || null,
        season: match.season || null,
        kickoff_utc: match.kickoffUtc,
        home_team_id: match.homeTeamId || null,
        away_team_id: match.awayTeamId || null,
        home_team: match.homeTeam,
        away_team: match.awayTeam,
        home_goals: match.homeGoals,
        away_goals: match.awayGoals,
        xg_home: match.xgHome ?? null,
        xg_away: match.xgAway ?? null,
        xgot_home: match.xgotHome ?? null,
        xgot_away: match.xgotAway ?? null,
        shots_home: match.shotsHome ?? null,
        shots_away: match.shotsAway ?? null,
        sot_home: match.sotHome ?? null,
        sot_away: match.sotAway ?? null,
        big_chances_home: match.bigChancesHome ?? null,
        big_chances_away: match.bigChancesAway ?? null,
        opening_home: match.openingHome ?? null,
        opening_draw: match.openingDraw ?? null,
        opening_away: match.openingAway ?? null,
        closing_home: match.closingHome ?? null,
        closing_draw: match.closingDraw ?? null,
        closing_away: match.closingAway ?? null,
        raw_json: match.raw ? JSON.stringify(match.raw) : null,
        created_at: nowIso,
        updated_at: nowIso
    };
}

function ratingsToRows(computed, asOfDate) {
    if (!computed || !computed.teams) return [];
    const asOf = asOfDate || (computed.asOf ? String(computed.asOf).slice(0, 10) : new Date().toISOString().slice(0, 10));
    return Object.values(computed.teams).map(team => ({
        competition_key: computed.competitionKey,
        team_key: team.teamKey,
        team_id: team.teamId || null,
        team_name: team.teamName,
        as_of: asOf,
        attack_home: team.attackHome,
        defense_home: team.defenseHome,
        attack_away: team.attackAway,
        defense_away: team.defenseAway,
        attack_overall: team.attackOverall,
        defense_overall: team.defenseOverall,
        elo: team.elo,
        games: team.games,
        effective_games: team.effectiveGames,
        xg_coverage: team.xgCoverage,
        level: team.level,
        league_home_rate: computed.leagueHomeRate,
        league_away_rate: computed.leagueAwayRate,
        updated_at: new Date().toISOString()
    }));
}

function rowsToRatings(rows, competitionKey) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const first = rows[0];
    const teams = {};
    for (const row of rows) {
        teams[row.team_key] = {
            teamKey: row.team_key,
            teamId: row.team_id || null,
            teamName: row.team_name,
            attackHome: num(row.attack_home) ?? 1,
            defenseHome: num(row.defense_home) ?? 1,
            attackAway: num(row.attack_away) ?? 1,
            defenseAway: num(row.defense_away) ?? 1,
            attackOverall: num(row.attack_overall) ?? 1,
            defenseOverall: num(row.defense_overall) ?? 1,
            elo: num(row.elo) ?? 1500,
            games: num(row.games) ?? 0,
            effectiveGames: num(row.effective_games) ?? 0,
            xgCoverage: num(row.xg_coverage) ?? 0,
            level: num(row.level) ?? 3
        };
    }
    return {
        competitionKey: competitionKey || first.competition_key,
        asOf: first.as_of,
        matchCount: rows.reduce((sum, r) => sum + (num(r.games) || 0), 0),
        leagueHomeRate: num(first.league_home_rate) ?? 1.35,
        leagueAwayRate: num(first.league_away_rate) ?? 1.15,
        teams
    };
}

function pickTeamRating(ratings, team) {
    const direct = findTeamRating(ratings, team);
    if (direct) return direct;
    const name = typeof team === 'object' ? (team.name || team.nombre || '') : String(team || '');
    const rows = ratings ? Object.values(ratings.teams) : [];
    return rows.find(row => coincideNombre(name, row.teamName)) || null;
}

/**
 * Par de λ desde filas persistidas, resolviendo equipos por id o nombre fuzzy.
 */
function derivePairFromRows(rows, home, away, competitionKey) {
    const ratings = rowsToRatings(rows, competitionKey);
    if (!ratings) return null;
    // deriveRatingsPair usa findTeamRating exacto; complementamos con fuzzy.
    const patch = (team, fallbackName) => {
        const found = pickTeamRating(ratings, team);
        return found || { name: fallbackName };
    };
    const homeTeam = typeof home === 'object' ? home : { name: String(home || '') };
    const awayTeam = typeof away === 'object' ? away : { name: String(away || '') };
    const pair = deriveRatingsPair(
        ratings,
        patch(homeTeam, homeTeam.name),
        patch(awayTeam, awayTeam.name)
    );
    return pair ? { ...pair, ratings } : null;
}

async function refreshRatingsForCompetition(database, conn, competitionKey, options = {}) {
    const rows = await database.getHistoricalMatches(conn, competitionKey, { before: options.asOf || undefined });
    const matches = rows.map(historicalRowToMatch).filter(Boolean);
    const computed = computeRatings(matches, {
        asOf: options.asOf || new Date().toISOString(),
        halfLifeDays: options.halfLifeDays,
        competitionKey
    });
    const asOfDate = options.asOfDate || new Date(options.asOf || Date.now()).toISOString().slice(0, 10);
    const ratingRows = ratingsToRows(computed, asOfDate);
    // Reemplazo limpio del snapshot: borra primero las filas viejas de esta
    // competición/fecha (p. ej. team_key obsoletos `id:*` duplicados).
    if (typeof database.deleteTeamRatingsForCompetitionAsOf === 'function') {
        await database.deleteTeamRatingsForCompetitionAsOf(conn, competitionKey, asOfDate);
    }
    if (ratingRows.length) await database.upsertTeamRatings(conn, ratingRows);
    return { competitionKey, matches: matches.length, teams: ratingRows.length, asOf: asOfDate, computed };
}

async function refreshAllRatings(database, conn, options = {}) {
    const keys = typeof database.listHistoricalCompetitionKeys === 'function'
        ? await database.listHistoricalCompetitionKeys(conn)
        : [];
    const results = [];
    for (const key of keys) {
        results.push(await refreshRatingsForCompetition(database, conn, key, options));
    }
    return results;
}

function profileRowsToImpactProfiles(rows) {
    return (Array.isArray(rows) ? rows : []).map(row => ({
        name: row.player_name,
        position: row.position || '',
        xg: num(row.xg),
        xa: num(row.xa),
        rating: num(row.rating),
        contributionShare: num(row.contribution_share),
        importance: num(row.importance),
        expectedStarter: Boolean(Number(row.expected_starter)),
        teamId: row.team_id || null,
        teamName: row.team_name || null
    }));
}

module.exports = {
    historicalRowToMatch,
    matchToHistoricalRow,
    ratingsToRows,
    rowsToRatings,
    derivePairFromRows,
    refreshRatingsForCompetition,
    refreshAllRatings,
    profileRowsToImpactProfiles,
    canonicalCompetitionKey
};
