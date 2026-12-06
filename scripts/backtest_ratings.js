'use strict';

/**
 * Backtest walk-forward ratings vs baseline simple (criterio de salida Fase 1).
 * Uso: node scripts/backtest_ratings.js [--competition eng.1] [--use-turso]
 */

const db = require('../src/db/db');
const { backtestRatingsVsBaseline } = require('../src/engine/ratings');
const { historicalRowToMatch } = require('../src/engine/ratings_store');

function argValue(name) {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar la lectura en producción.');
    }
    const competition = argValue('--competition');
    const conn = await db.openDb({ readOnly: true });
    try {
        const rows = await db.getHistoricalMatches(conn, competition, { limit: 200000 });
        const matches = rows.map(historicalRowToMatch).filter(Boolean);
        const result = backtestRatingsVsBaseline(matches, {
            folds: Number(argValue('--folds') || 5),
            minTrain: Number(argValue('--min-train') || 100)
        });
        console.log(JSON.stringify(result, null, 2));
    } finally {
        await conn.close();
    }
}

main().catch(error => {
    console.error(error.message || error);
    process.exit(1);
});
