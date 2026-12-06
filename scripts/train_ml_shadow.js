'use strict';

/**
 * Entrena el calibrador ML y lo registra SIEMPRE en modo sombra (Fase 3).
 * Uso:
 *   node --env-file=.env scripts/train_ml_shadow.js --kind prematch [--use-turso]
 *   node --env-file=.env scripts/train_ml_shadow.js --kind live [--use-turso]
 * La promoción a activo es un paso manual separado con la compuerta aplicada.
 */

const db = require('../src/db/db');
const {
    buildPrematchTrainingRows,
    buildLiveTrainingRows,
    evaluateWalkForward,
    trainCalibrationModel,
    promotionGate
} = require('../src/engine/ml_calibration');
const { historicalRowToMatch } = require('../src/engine/ratings_store');

function argValue(name) {
    const idx = process.argv.indexOf(name);
    return idx >= 0 ? process.argv[idx + 1] : null;
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar el entrenamiento en producción.');
    }
    const kind = argValue('--kind') === 'live' ? 'live' : 'prematch';
    const conn = await db.openDb();
    try {
        let rows = [];
        if (kind === 'live') {
            const result = await db.query(conn, `
                SELECT * FROM model_predictions
                WHERE status IN ('won', 'lost')
                ORDER BY created_at ASC
                LIMIT 200000
            `);
            rows = buildLiveTrainingRows(result.rows || []);
        } else {
            // Carga por competición: una sola query global de miles de filas
            // puede exceder el timeout/respuesta HTTP de Turso (fetch failed).
            const competitionKeys = await db.listHistoricalCompetitionKeys(conn);
            const historical = [];
            for (const key of competitionKeys) {
                historical.push(...await db.getHistoricalMatches(conn, key, { limit: 200000 }));
            }
            rows = buildPrematchTrainingRows(
                historical.map(historicalRowToMatch).filter(Boolean),
                { minTrain: Number(argValue('--min-train') || 200), batchSize: Number(argValue('--batch-size') || 200) }
            );
        }
        const version = argValue('--version') || `ml-calibration-${kind}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
        const evaluation = evaluateWalkForward(rows, { kind });
        const gate = promotionGate(evaluation, { minTestRows: Number(argValue('--min-test-rows') || 500) });
        const model = trainCalibrationModel(rows, { kind, modelVersion: version });
        const now = new Date().toISOString();
        await db.upsertModelVersion(conn, {
            model_version: version,
            created_at: now,
            train_n: rows.length,
            params_json: JSON.stringify(model),
            calibration_json: JSON.stringify(model),
            brier: evaluation.calibrated?.brier ?? null,
            bss: null,
            active: 0,
            mode: 'shadow',
            metrics_json: JSON.stringify({ ...evaluation, gate }),
            train_window_json: JSON.stringify({ kind, rows: rows.length, createdAt: now })
        });
        console.log(JSON.stringify({
            modelVersion: version, kind, mode: 'shadow',
            trainRows: rows.length, evaluation, promotionGate: gate
        }, null, 2));
    } finally {
        await conn.close();
    }
}

main().catch(error => {
    console.error(error.message || error);
    process.exit(1);
});
