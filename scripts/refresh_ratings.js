'use strict';

/**
 * Recalcula team_ratings desde historical_matches (job nocturno / manual).
 * Uso:
 *   node --env-file=.env scripts/refresh_ratings.js [--competition eng.1] [--use-turso]
 * Seguridad: con LA_TURSO_* en el entorno exige --use-turso.
 */

const db = require('../src/db/db');
const { refreshAllRatings, refreshRatingsForCompetition } = require('../src/engine/ratings_store');

function argValue(name) {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar el refresco en producción.');
    }
    const competition = argValue('--competition');
    const asOf = argValue('--as-of') || new Date().toISOString();
    const conn = await db.openDb();
    try {
        const results = competition
            ? [await refreshRatingsForCompetition(db, conn, competition, { asOf })]
            : await refreshAllRatings(db, conn, { asOf });
        console.log(JSON.stringify(results.map(r => ({
            competition: r.competitionKey, asOf: r.asOf, matches: r.matches, teams: r.teams
        })), null, 2));
    } finally {
        await conn.close();
    }
}

main().catch(error => {
    console.error(error.message || error);
    process.exit(1);
});
