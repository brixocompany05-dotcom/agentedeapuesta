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

function debugStage(stage) {
    if (process.env.LA_TRAIN_DEBUG) console.error(`[train] ${stage} ${new Date().toISOString()}`);
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) {
        throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar el entrenamiento en producción.');
    }
    const kind = argValue('--kind') === 'live' ? 'live' : 'prematch';
    // Carga y cierre ANTES del entrenamiento CPU (minutos): mantener abierta la
    // conexión HTTP de Turso durante el cálculo hace expirar el stream y el
    // upsert final falla con "fetch failed". Se reabre solo para escribir.
    let rows;
    let historical;
    let liveDbRows;
    const loadConn = await db.openDb();
    try {
        debugStage('load:start');
        if (kind === 'live') {
            const result = await db.query(loadConn, `
                SELECT mp.*,
                       s.delta_sot_home_10 AS snap_delta_sot_home_10,
                       s.delta_sot_away_10 AS snap_delta_sot_away_10,
                       s.delta_dangerous_attacks_home_10 AS snap_delta_dangerous_attacks_home_10,
                       s.delta_dangerous_attacks_away_10 AS snap_delta_dangerous_attacks_away_10
                FROM model_predictions mp
                LEFT JOIN snapshots s ON s.snapshot_id = mp.snapshot_id
                WHERE mp.status IN ('won', 'lost')
                ORDER BY mp.created_at ASC
                LIMIT 200000
            `);
            liveDbRows = result.rows || [];
        } else {
            // Carga por competición: una sola query global de miles de filas
            // puede exceder el timeout/respuesta HTTP de Turso (fetch failed).
            const competitionKeys = await db.listHistoricalCompetitionKeys(loadConn);
            historical = [];
            for (const key of competitionKeys) {
                historical.push(...await db.getHistoricalMatches(loadConn, key, { limit: 200000 }));
                debugStage(`load:${key}`);
            }
        }
    } finally {
        await loadConn.close();
    }
    debugStage('load:closed');
    rows = kind === 'live'
        ? buildLiveTrainingRows(liveDbRows)
        : buildPrematchTrainingRows(
            historical.map(historicalRowToMatch).filter(Boolean),
            { minTrain: Number(argValue('--min-train') || 200), batchSize: Number(argValue('--batch-size') || 200) }
        );
    debugStage('rows:built');
    const version = argValue('--version') || `ml-calibration-${kind}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
    const evaluation = evaluateWalkForward(rows, { kind });
    debugStage('evaluate:done');
    const gate = promotionGate(evaluation, { minTestRows: Number(argValue('--min-test-rows') || 500) });
    const model = trainCalibrationModel(rows, { kind, modelVersion: version });
    debugStage('train:done');
    const now = new Date().toISOString();
    // En Turso se reabre liviano (sin re-migrar el esquema, ya hecho al cargar):
    // la segunda migración completa tras minutos de CPU disparaba fetch failed.
    const isTursoEnv = Boolean(process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN);
    const writeOpts = isTursoEnv ? { readOnly: true } : {};
    const modelRow = {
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
    };
    let lastWriteError = null;
    let written = false;
    for (let attempt = 1; attempt <= 3 && !written; attempt++) {
        const conn = await db.openDb(writeOpts);
        debugStage(`write:open:${attempt}`);
        try {
            await db.upsertModelVersion(conn, modelRow);
            written = true;
            console.log(JSON.stringify({
                modelVersion: version, kind, mode: 'shadow',
                trainRows: rows.length, evaluation, promotionGate: gate
            }, null, 2));
        } catch (error) {
            lastWriteError = error;
            debugStage(`write:retry:${attempt}`);
        } finally {
            try { await conn.close(); } catch (_) {}
        }
    }
    if (!written) throw lastWriteError;
}

main().catch(error => {
    console.error(error.message || error);
    process.exit(1);
});
