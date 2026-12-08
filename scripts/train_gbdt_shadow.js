'use strict';

/**
 * Entrena y compara GBDT (Newton) vs Logistica vs Poisson base en walk-forward
 * estricto y persiste el GBDT SIEMPRE en sombra (mode shadow, active 0).
 *
 * Uso:
 *   node --env-file=.env scripts/train_gbdt_shadow.js --kind prematch --use-turso
 *   node --env-file=.env scripts/train_gbdt_shadow.js --kind prematch --with-market-odds --dry-run --use-turso
 *   node --env-file=.env scripts/train_gbdt_shadow.js --kind live --use-turso
 *
 * Seguridad: con LA_TURSO_* exige --use-turso; la conexion de carga se cierra
 * antes del entrenamiento CPU y solo se reabre para escribir el artefacto.
 */

const db = require('../src/db/db');
const { buildPrematchTrainingRows, buildLiveTrainingRows, trainCalibrationModel, predictCalibrated, promotionGate } = require('../src/engine/ml_calibration');
const { historicalRowToMatch } = require('../src/engine/ratings_store');

function argValue(name) { const idx = process.argv.indexOf(name); return idx >= 0 ? process.argv[idx + 1] : null; }
function finite(value) { if (value === null || value === undefined || value === '') return null; const n = Number(value); return Number.isFinite(n) ? n : null; }
function clampProb(p) { const n = Number(p); if (!Number.isFinite(n)) return 0.5; return Math.max(1e-5, Math.min(1 - 1e-5, n)); }
function round(value, digits) { const n = finite(value); return n === null ? null : Number(n.toFixed(digits === undefined ? 4 : digits)); }

function binaryMetrics(samples) {
    if (!samples.length) return { n: 0, log_loss: null, brier: null };
    let logLoss = 0; let brier = 0;
    for (const s of samples) { const p = clampProb(s.p); logLoss += s.y === 1 ? -Math.log(p) : -Math.log(1 - p); brier += (p - s.y) ** 2; }
    return { n: samples.length, log_loss: round(logLoss / samples.length), brier: round(brier / samples.length) };
}

function expectedCalibrationError(samples) {
    if (!samples.length) return null;
    const bins = Array.from({ length: 10 }, () => ({ n: 0, pSum: 0, ySum: 0 }));
    for (const s of samples) { const p = clampProb(s.p); const idx = Math.min(9, Math.floor(p * 10)); bins[idx].n++; bins[idx].pSum += p; bins[idx].ySum += s.y; }
    let ece = 0;
    for (const bin of bins) { if (bin.n) ece += (bin.n / samples.length) * Math.abs(bin.pSum / bin.n - bin.ySum / bin.n); }
    return round(ece);
}

function rpsForMatch(probs, outcomeIndex) {
    const sum = probs.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) return null;
    const normalized = probs.map(p => p / sum);
    let cumulative = 0; let squared = 0;
    for (let i = 0; i < normalized.length - 1; i++) { cumulative += normalized[i] - (i === outcomeIndex ? 1 : 0); squared += cumulative ** 2; }
    return squared / Math.max(1, normalized.length - 1);
}

function rpsByModel(rows, getProb) {
    const byMatch = new Map();
    for (const row of rows) {
        if (String(row.marketKey || '').toUpperCase() !== '1X2' || !row.matchId) continue;
        if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
        byMatch.get(row.matchId).push(row);
    }
    let sum = 0; let count = 0;
    const order = { HOME: 0, DRAW: 1, AWAY: 2 };
    for (const groupRows of byMatch.values()) {
        if (groupRows.length !== 3) continue;
        const ordered = [...groupRows].sort((a, b) => (order[String(a.selection).toUpperCase()] ?? 9) - (order[String(b.selection).toUpperCase()] ?? 9));
        const outcome = finite(ordered[0].outcomeIndex) ?? 0;
        const value = rpsForMatch(ordered.map(r => Number(getProb(r))), outcome);
        if (value !== null) { sum += value; count++; }
    }
    return count ? round(sum / count) : null;
}

function candidateClv(rows, getProb) {
    const byMatch = new Map();
    for (const row of rows) {
        if (!row.matchId || finite(row.odds) === null || finite(row.closingOdds) === null) continue;
        if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
        byMatch.get(row.matchId).push(row);
    }
    let sum = 0; let count = 0;
    for (const candidates of byMatch.values()) {
        let best = null;
        for (const row of candidates) {
            const odds = Number(row.odds); const closing = Number(row.closingOdds); const p = getProb(row);
            if (!(odds >= 1.35 && odds <= 2.8 && closing > 1 && p * odds - 1 >= 0.02)) continue;
            const score = (p * odds - 1) * p;
            if (!best || score > best.score) best = { score, clvPct: (odds / closing - 1) * 100 };
        }
        if (best) { sum += best.clvPct; count++; }
    }
    return count ? { avg_clv_pct: round(sum / count, 3), count } : { avg_clv_pct: null, count: 0 };
}

function metricsFor(rows, getProb) {
    const samples = rows.map(row => ({ p: getProb(row), y: row.y ? 1 : 0 }));
    const binary = binaryMetrics(samples);
    return { n: binary.n, log_loss: binary.log_loss, brier: binary.brier, rps: rpsByModel(rows, getProb), ece: expectedCalibrationError(samples), clv: candidateClv(rows, getProb) };
}

function evaluateThreeModels(rows, kind, opts = {}) {
    const maxTrees = Number(opts.maxTrees) || 80;
    const sorted = [...(Array.isArray(rows) ? rows : [])].filter(row => row && finite(row.pBase ?? row.probability) !== null).sort((a, b) => String(a.kickoff || a.matchId || '').localeCompare(String(b.kickoff || b.matchId || '')));
    const empty = { n: 0, log_loss: null, brier: null, rps: null, ece: null, clv: { avg_clv_pct: null, count: 0 } };
    if (sorted.length < 20) return { testRows: 0, trainRows: sorted.length, folds: 0, comparison: { base: empty, logistic: empty, gbdt: empty } };
    const folds = 5;
    const firstTest = Math.floor(sorted.length * 0.5);
    const batchSize = Math.max(1, Math.ceil((sorted.length - firstTest) / folds));
    const evaluated = [];
    let foldsUsed = 0;
    for (let start = firstTest; start < sorted.length; start += batchSize) {
        const train = sorted.slice(0, start);
        const test = sorted.slice(start, start + batchSize);
        if (!train.length || !test.length) continue;
        const logisticModel = trainCalibrationModel(train, { kind });
        const gbdtModel = trainCalibrationModel(train, { kind, algorithm: 'gbdt', gbdt: { maxTrees } });
        for (const row of test) evaluated.push({ ...row, pLogistic: predictCalibrated(row, logisticModel), pGbdt: predictCalibrated(row, gbdtModel) });
        foldsUsed++;
    }
    return { testRows: evaluated.length, trainRows: sorted.length, folds: foldsUsed, comparison: { base: metricsFor(evaluated, row => row.pBase), logistic: metricsFor(evaluated, row => row.pLogistic), gbdt: metricsFor(evaluated, row => row.pGbdt) } };
}

function gateAgainst(candidate, reference, testRows) {
    return promotionGate({ testRows, base: { log_loss: reference.log_loss }, calibrated: { log_loss: candidate.log_loss }, rps: { base: reference.rps, calibrated: candidate.rps }, clv: { base: reference.clv && reference.clv.avg_clv_pct, calibrated: candidate.clv && candidate.clv.avg_clv_pct } }, { minTestRows: 500 });
}

async function main() {
    const useTurso = process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN;
    if (useTurso && !process.argv.includes('--use-turso')) throw new Error('Entorno Turso detectado: pasa --use-turso para confirmar el entrenamiento en produccion.');
    const kind = argValue('--kind') === 'live' ? 'live' : 'prematch';
    const dryRun = process.argv.includes('--dry-run');
    const withMarketOdds = process.argv.includes('--with-market-odds');
    const sinceRaw = argValue('--since') || '2023-07-01';
    const sinceIso = /^\d{4}-\d{2}-\d{2}$/.test(sinceRaw) ? sinceRaw + 'T00:00:00.000Z' : sinceRaw;
    const since = Number.isFinite(Date.parse(sinceIso)) ? sinceIso : '2023-07-01T00:00:00.000Z';
    const maxTrees = Number(argValue('--max-trees') || 80);
    const batchSize = Number(argValue('--batch-size') || 400);
    const version = argValue('--version') || ('ml-gbdt-' + kind + '-' + new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    let historical = [];
    let liveDbRows = [];
    const loadConn = await db.openDb();
    try {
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
            const competitionKeys = await db.listHistoricalCompetitionKeys(loadConn);
            for (const key of competitionKeys) historical.push(...await db.getHistoricalMatches(loadConn, key, { limit: 200000, after: since }));
        }
    } finally { await loadConn.close(); }
    const rows = kind === 'live' ? buildLiveTrainingRows(liveDbRows) : buildPrematchTrainingRows(historical.map(historicalRowToMatch).filter(Boolean), { minTrain: Number(argValue('--min-train') || 200), batchSize, withMarketOdds });
    const evaluation = evaluateThreeModels(rows, kind, { maxTrees });
    const comparison = evaluation.comparison;
    const promotionGateVsBase = gateAgainst(comparison.gbdt, comparison.base, evaluation.testRows);
    const promotionGateVsLogistic = gateAgainst(comparison.gbdt, comparison.logistic, evaluation.testRows);
    let persisted = false;
    if (!dryRun) {
        const model = trainCalibrationModel(rows, { kind, algorithm: 'gbdt', modelVersion: version, gbdt: { maxTrees } });
        const now = new Date().toISOString();
        const isTursoEnv = Boolean(process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN);
        const writeOpts = isTursoEnv ? { readOnly: true } : {};
        const modelRow = { model_version: version, created_at: now, train_n: rows.length, params_json: JSON.stringify(model), calibration_json: JSON.stringify(model), brier: comparison.gbdt.brier, bss: null, active: 0, mode: 'shadow', metrics_json: JSON.stringify(Object.assign({}, evaluation, { promotionGateVsBase, promotionGateVsLogistic })), train_window_json: JSON.stringify({ kind, algorithm: 'gbdt-newton-v1', rows: rows.length, withMarketOdds, since, maxTrees, batchSize, createdAt: now }) };
        let lastError = null;
        for (let attempt = 1; attempt <= 3 && !persisted; attempt++) {
            const conn = await db.openDb(writeOpts);
            try { await db.upsertModelVersion(conn, modelRow); persisted = true; } catch (error) { lastError = error; } finally { try { await conn.close(); } catch (_) {} }
        }
        if (!persisted) throw lastError;
    }
    console.log(JSON.stringify({ modelVersion: version, kind, mode: 'shadow', dryRun, withMarketOdds, since, maxTrees, batchSize, persisted, trainRows: rows.length, testRows: evaluation.testRows, folds: evaluation.folds, comparison, promotionGateVsBase, promotionGateVsLogistic }, null, 2));
}

main().catch(error => { console.error(error.message || error); process.exit(1); });
