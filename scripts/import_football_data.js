'use strict';

/**
 * Importa un CSV de Football-Data.co.uk a historical_matches.
 * Uso:
 *   node --env-file=.env scripts/import_football_data.js --division E0 --season 2425
 *   node --env-file=.env scripts/import_football_data.js --division BRA [--season 2024]
 *   node scripts/import_football_data.js --file ruta.csv --division ENG --season 2425
 * Seguridad: si el entorno apunta a Turso (LA_TURSO_*), exige --use-turso.
 */

const fs = require('node:fs');
const db = require('../src/db/db');
const { fetchFootballDataCsv, parseFootballDataCsv, isNewDivision } = require('../src/providers/football_data_cliente');
const { matchToHistoricalRow, refreshAllRatings } = require('../src/engine/ratings_store');

function argValue(name) {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar la ingesta en producción.');
    }
    const division = argValue('--division') || 'E0';
    const season = argValue('--season') || (isNewDivision(division) ? null : '2425');
    const file = argValue('--file');
    const leagueName = argValue('--league-name') || null;
    const text = file
        ? fs.readFileSync(file, 'utf8')
        : await fetchFootballDataCsv(division, season);
    const matches = parseFootballDataCsv(text, { division, season: season ? season.replace('-', '') : null, leagueName });
    const conn = await db.openDb();
    try {
        const now = new Date().toISOString();
        const rows = matches.map(match => matchToHistoricalRow(match, now));
        const result = await db.upsertHistoricalMatches(conn, rows);
        let refreshed = null;
        if (process.argv.includes('--refresh')) {
            refreshed = await refreshAllRatings(db, conn, {});
        }
        console.log(JSON.stringify({
            imported: rows.length,
            changes: result?.changes ?? null,
            competitions: [...new Set(matches.map(m => m.competitionKey))],
            refreshed: refreshed?.map(r => ({ competition: r.competitionKey, teams: r.teams, matches: r.matches })) || null
        }, null, 2));
    } finally {
        await conn.close();
    }
}

main().catch(error => {
    console.error(error.message || error);
    process.exit(1);
});
