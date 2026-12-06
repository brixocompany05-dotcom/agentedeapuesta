'use strict';

/**
 * Ingesta real 365Scores ($0/mes) hacia historical_matches + player_profiles.
 *
 * Endpoints verificados (webws.365scores.com):
 *  - Resultados: /web/games/results/?appTypeId=5&langId=1&competitions={compId}
 *  - Stats por juego: /web/game/stats/?appTypeId=5&langId=1&games={id} (xG/xGOT)
 *  - Perfiles por liga: /web/stats/?appTypeId=5&langId=1&competitions={compId}
 *
 * Uso:
 *   node --env-file=.env scripts/import_365scores.js --competition-id 7 --pages 5 --refresh --use-turso
 *   node --env-file=.env scripts/import_365scores.js --competition-id 17,25 --pages 3 --use-turso
 *
 * Seguridad: con LA_TURSO_* en el entorno exige --use-turso. Cada request usa
 * el timeout/cortacircuitos de scores365 (fetchJson365) y hay pausa entre
 * llamadas para no martillear al proveedor.
 */

const db = require('../src/db/db');
const SCORES365 = require('../src/providers/scores365_cliente');
const { parseGameStats365, parsePlayerProfiles365, competitionKeyFor365Id } = SCORES365;
const { matchToHistoricalRow, refreshAllRatings } = require('../src/engine/ratings_store');

const DEFAULT_PAUSE_MS = 350;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

function argValue(name) {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
}

function parseCompetitionIds(raw) {
    const list = String(raw || '7')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);
    return list.length ? list : ['7'];
}

async function fetchJson(url, opts = {}) {
    const result = await SCORES365.fetchJson365(url, {
        fetchImpl: opts.fetchImpl || null,
        signal: opts.signal || null,
        env: opts.env || process.env
    });
    return result.ok ? result.data : null;
}

async function importCompetition(conn, competitionId, opts = {}) {
    const pages = Math.max(1, Math.min(50, Math.trunc(Number(opts.pages) || 5)));
    const pauseMs = Math.max(0, Number(opts.pauseMs ?? DEFAULT_PAUSE_MS) || 0);
    const competitionKey = competitionKeyFor365Id(competitionId);
    const fetchImpl = opts.fetchImpl || null;

    const collected = [];
    for (let page = 1; page <= pages; page++) {
        const data = await fetchJson(SCORES365.results365Url(competitionId, page), { fetchImpl });
        if (!data) break;
        const parsed = SCORES365.parseFinishedGames365(data, { competitionId, competitionKey });
        collected.push(...parsed);
        if (!parsed.length) break;
        await sleep(pauseMs);
    }

    const withStats = [];
    for (const match of collected) {
        // Guardia anti-baloncesto en profundidad (el parser ya filtra sportId):
        // ningún partido de fútbol supera los 20 goles por equipo.
        if (Number(match.homeGoals) > 20 || Number(match.awayGoals) > 20) continue;
        let enriched = match;
        if (match.sourceMatchId) {
            const statsData = await fetchJson(SCORES365.gameStats365Url(match.sourceMatchId), { fetchImpl });
            if (statsData) {
                const stats = parseGameStats365(statsData, match.homeTeamId, match.awayTeamId);
                if (stats) {
                    enriched = {
                        ...match,
                        xgHome: stats.home?.xg ?? match.xgHome,
                        xgAway: stats.away?.xg ?? match.xgAway,
                        xgotHome: stats.home?.xgot ?? match.xgotHome,
                        xgotAway: stats.away?.xgot ?? match.xgotAway,
                        shotsHome: stats.home?.totalShots ?? match.shotsHome,
                        shotsAway: stats.away?.totalShots ?? match.shotsAway,
                        sotHome: stats.home?.shotsOnTarget ?? match.sotHome,
                        sotAway: stats.away?.shotsOnTarget ?? match.sotAway,
                        bigChancesHome: stats.home?.bigChances ?? match.bigChancesHome,
                        bigChancesAway: stats.away?.bigChances ?? match.bigChancesAway
                    };
                }
            }
            await sleep(pauseMs);
        }
        withStats.push(enriched);
    }

    const now = new Date().toISOString();
    const rows = withStats.map(match => matchToHistoricalRow({ ...match, source: 'scores365' }, now));
    const upserted = rows.length ? await db.upsertHistoricalMatches(conn, rows) : { changes: 0 };

    let profileRows = [];
    const compStats = await fetchJson(SCORES365.competitionStats365Url(competitionId), { fetchImpl });
    if (compStats) {
        const profiles = parsePlayerProfiles365(compStats, { competitionId, competitionKey, season: opts.season || null });
        profileRows = profiles.map(profile => ({
            competition_key: profile.competitionKey || competitionKey,
            team_key: profile.teamKey,
            team_id: profile.teamId || null,
            team_name: profile.teamName || null,
            player_key: profile.playerKey,
            player_name: profile.playerName,
            position: profile.position || null,
            xg: profile.xg ?? null,
            xa: profile.xa ?? null,
            rating: profile.rating ?? null,
            contribution_share: profile.contributionShare ?? null,
            importance: profile.importance ?? null,
            expected_starter: profile.expectedStarter ? 1 : 0,
            season: profile.season || null,
            updated_at: now
        })).filter(row => row.competition_key && row.player_key);
        if (profileRows.length) await db.upsertPlayerProfiles(conn, profileRows);
    }

    let refreshed = null;
    if (opts.refresh) {
        const results = await refreshAllRatings(db, conn, {});
        refreshed = results
            .filter(result => !competitionKey || result.competitionKey === competitionKey)
            .map(result => ({ competition: result.competitionKey, teams: result.teams, matches: result.matches }));
    }

    return {
        competitionId: String(competitionId),
        competitionKey,
        matches: withStats.length,
        changes: upserted?.changes ?? null,
        profiles: profileRows.length,
        refreshed
    };
}

async function main(argv = process.argv) {
    if (argv.includes('--help')) {
        console.log('Uso: node --env-file=.env scripts/import_365scores.js --competition-id 7 [--pages 5] [--pause-ms 350] [--refresh] [--use-turso]');
        return;
    }
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar la ingesta en producción.');
    }
    const competitionIds = parseCompetitionIds(argValue('--competition-id') || argValue('--competitions'));
    const pages = Math.max(1, Math.min(50, Math.trunc(Number(argValue('--pages') || 5))));
    const pauseMs = Math.max(0, Number(argValue('--pause-ms') || DEFAULT_PAUSE_MS) || 0);
    const refresh = argv.includes('--refresh');
    const season = argValue('--season') || null;

    const conn = await db.openDb();
    try {
        const results = [];
        for (const competitionId of competitionIds) {
            results.push(await importCompetition(conn, competitionId, { pages, pauseMs, refresh, season }));
            await sleep(pauseMs);
        }
        console.log(JSON.stringify({ results }, null, 2));
    } finally {
        await conn.close();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error(error.message || error);
        process.exit(1);
    });
}

module.exports = {
    DEFAULT_PAUSE_MS,
    sleep,
    parseCompetitionIds,
    fetchJson,
    importCompetition,
    main
};
