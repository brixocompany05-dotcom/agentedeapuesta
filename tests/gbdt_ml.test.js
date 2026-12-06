'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { trainGbdt, predictGbdt } = require('../src/engine/gbdt');
const ratings = require('../src/engine/ratings');
const ml = require('../src/engine/ml_calibration');
const { buildVerdict } = require('../src/engine/verdict');

function logLoss(rows, probs) {
    let sum = 0;
    for (let i = 0; i < rows.length; i++) { const p = Math.min(1 - 1e-6, Math.max(1e-6, probs[i])); sum += rows[i].y === 1 ? -Math.log(p) : -Math.log(1 - p); }
    return sum / Math.max(1, rows.length);
}

test('GBDT aprende XOR no lineal donde la base falla', () => {
    let seed = 12345;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const rows = [];
    for (let i = 0; i < 600; i++) {
        const x1 = rand() < 0.5 ? 0 : 1;
        const x2 = rand() < 0.5 ? 0 : 1;
        rows.push({ x1, x2, pBase: 0.5, y: x1 ^ x2 });
    }
    const model = trainGbdt(rows, { featureNames: ['x1', 'x2'], maxTrees: 60, learningRate: 0.3, patience: 15, seed: 42 });
    assert.equal(model.algorithm, 'gbdt-newton-v1');
    assert.ok(model.trees.length > 0);
    const probs = rows.map(row => predictGbdt(row, model));
    const baseLoss = logLoss(rows, rows.map(() => 0.5));
    const gbdtLoss = logLoss(rows, probs);
    assert.ok(gbdtLoss < baseLoss - 0.25, 'gbdt ' + gbdtLoss + ' vs base ' + baseLoss);
    assert.ok(gbdtLoss < 0.45);
});

test('GBDT: encuentra un umbral superior (~0.75) sin nulls (bin > 0)', () => {
    const rows = [];
    for (let i = 0; i < 1200; i++) {
        const x = (i * 0.6180339887498949) % 1;
        rows.push({ x, pBase: 0.5, y: x > 0.75 ? 1 : 0 });
    }
    const model = trainGbdt(rows, { featureNames: ['x'], maxTrees: 25, learningRate: 0.3, patience: 10, seed: 42 });
    const thresholds = [];
    const collect = node => { if (!node || node.w !== undefined) return; thresholds.push(node.t); collect(node.l); collect(node.r); };
    for (const tree of model.trees) collect(tree);
    assert.ok(thresholds.length > 0);
    const bestThreshold = thresholds.reduce((best, t) => Math.abs(t - 0.75) < Math.abs(best - 0.75) ? t : best, thresholds[0]);
    assert.ok(Math.abs(bestThreshold - 0.75) < 0.06, 'threshold cercano a 0.75: ' + bestThreshold + ' entre ' + thresholds.join(','));
    const probs = rows.map(row => predictGbdt(row, model));
    assert.ok(logLoss(rows, probs) < 0.35);
});

test('GBDT: nulls, determinismo con seed, early stopping y tamano compacto', () => {
    let seed = 999;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const rows = [];
    for (let i = 0; i < 500; i++) {
        const x1 = i % 7 === 0 ? null : rand();
        const x2 = rand();
        rows.push({ x1, x2, pBase: 0.45 + rand() * 0.1, y: rand() < 0.5 ? 1 : 0 });
    }
    const opts = { featureNames: ['x1', 'x2'], maxTrees: 60, learningRate: 0.2, patience: 6, seed: 7 };
    const first = trainGbdt(rows, opts);
    const second = trainGbdt(rows, opts);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    assert.ok(first.trees.length < 60, 'early stopping corto en ruido: ' + first.trees.length);
    assert.ok(JSON.stringify(first).length < 200000);
    const probs = rows.map(row => predictGbdt(row, first));
    assert.ok(probs.every(p => p > 0 && p < 1));
});

test('GBDT: predictGbdt con pBase extremo y features ausentes degrada a la base', () => {
    const model = trainGbdt([{ x1: 0, pBase: 0.9, y: 1 }, { x1: 1, pBase: 0.9, y: 0 }], { featureNames: ['x1'], maxTrees: 2 });
    const p = predictGbdt({ pBase: 0.8 }, model);
    assert.ok(p > 0 && p < 1);
    assert.equal(predictGbdt({}, { trees: [], featureNames: ['x1'] }), 0.5);
});

test('features prematch: forma reciente y descanso sin fuga temporal', () => {
    const matches = [];
    const mk = (date, home, away, hg, ag, sotH, sotA) => ratings.normalizeHistoricalMatch({
        source: 'test', sourceMatchId: date + home + away, competitionKey: 'eng.1', kickoffUtc: date,
        homeTeam: home, awayTeam: away, homeGoals: hg, awayGoals: ag, sotHome: sotH, sotAway: sotA
    });
    const pairs = [['Alpha', 'Beta'], ['Gamma', 'Delta'], ['Beta', 'Alpha'], ['Delta', 'Gamma']];
    const startMs = Date.parse('2025-01-06T15:00:00.000Z');
    for (let i = 0; i < 24; i++) {
        const [home, away] = pairs[i % pairs.length];
        matches.push(mk(new Date(startMs + i * 7 * 86400000).toISOString(), home, away, i % 3, i % 2, 3 + (i % 4), 2 + (i % 3)));
    }
    const rows = ml.buildPrematchTrainingRows(matches, { minTrain: 20, batchSize: 10 });
    assert.ok(rows.length > 0);
    const later = rows.find(row => row.kickoff === matches.at(-1).kickoffUtc && row.marketKey === '1X2');
    assert.ok(later);
    assert.equal(later.homeRestDays, 14);
    assert.ok(later.homeRecentGd5 !== null);
    assert.ok(later.awayRecentSotDiff5 !== null);
    assert.equal(later.lambdaTotal, later.lambdaHome + later.lambdaAway);
    assert.ok('homeAttack' in later && 'awayDefense' in later && 'selectionCode' in later);
});

test('integracion GBDT: predictCalibrated despacha y applyMl mantiene coherencia', () => {
    const trainRows = [];
    for (let i = 0; i < 300; i++) {
        const lambdaTotal = 1.5 + (i % 10) * 0.3;
        trainRows.push({ marketKey: '1X2', selection: i % 3 ? 'HOME' : 'DRAW', pBase: 0.4, y: i % 4 === 0 ? 1 : 0, lambdaHome: lambdaTotal * 0.6, lambdaAway: lambdaTotal * 0.4, lambdaTotal, lambdaDiff: lambdaTotal * 0.2, level: 2, eloDiff: 50, xgCoverage: 0.6 });
    }
    const model = ml.trainCalibrationModel(trainRows, { kind: 'prematch', algorithm: 'gbdt', modelVersion: 'gbdt-test', gbdt: { maxTrees: 25, learningRate: 0.2 } });
    assert.equal(model.algorithm, 'gbdt-newton-v1');
    assert.ok(model.groups['1X2'].trees);
    const verdict = buildVerdict({ mode: 'prematch', lambdaHome: 2.0, lambdaAway: 1.0, dataQuality: 'complete', match: { home: { name: 'Local FC' }, away: { name: 'Visita FC' } }, analysisContext: { standings: {}, forms: {}, h2h: { total: 0 } } });
    ml.applyMlCalibrationToVerdict(verdict, model, 'shadow');
    const pH = verdict.markets['1X2'].HOME.p_calibrated;
    const pD = verdict.markets['1X2'].DRAW.p_calibrated;
    const pA = verdict.markets['1X2'].AWAY.p_calibrated;
    assert.ok(pH !== null && pH !== undefined);
    assert.ok(Math.abs(verdict.markets.DOUBLE_CHANCE['1X'].p_calibrated - (pH + pD)) < 2e-6);
    assert.ok(Math.abs(verdict.markets.DNB.HOME.p_calibrated - pH / (pH + pA)) < 2e-6);
    assert.ok(Math.abs(pH + pD + pA - 1) < 1e-5);
});

test('GBDT: separacion prematch vs live por kind en loadMlCalibration', async () => {
    ml.clearMlCache();
    const rowFor = (kind, version, createdAt) => ({
        model_version: version, created_at: createdAt, active: 0, mode: 'shadow',
        params_json: JSON.stringify({ kind, algorithm: 'gbdt-newton-v1', modelVersion: version, groups: { '1X2': { algorithm: 'gbdt-newton-v1', featureNames: kind === 'live' ? ['minute'] : ['lambdaTotal'], trees: [], learningRate: 0.05 } } }),
        train_window_json: JSON.stringify({ kind }), metrics_json: JSON.stringify({})
    });
    const rowsDb = [rowFor('live', 'gbdt-live-1', '2026-01-02T00:00:00.000Z'), rowFor('prematch', 'gbdt-pre-1', '2026-01-01T00:00:00.000Z')];
    const fakeDb = { async openDb() { return { async close() {} }; }, async listModelVersions() { return rowsDb; } };
    const pre = await ml.loadMlCalibration({ kind: 'prematch', database: fakeDb, env: { LA_ML_MODE: 'shadow' } });
    assert.equal(pre.model.modelVersion, 'gbdt-pre-1');
    assert.deepEqual(pre.model.groups['1X2'].featureNames, ['lambdaTotal']);
    const live = await ml.loadMlCalibration({ kind: 'live', database: fakeDb, env: { LA_ML_MODE: 'shadow' } });
    assert.equal(live.model.modelVersion, 'gbdt-live-1');
    assert.deepEqual(live.model.groups['1X2'].featureNames, ['minute']);
});

test('script train_gbdt_shadow --dry-run no guarda y sale bien en BD temporal', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-gbdt-dry-'));
    const file = path.join(dir, 'gbdt.sqlite');
    const env = { ...process.env, LA_DB_PATH: file };
    delete env.LA_TURSO_URL;
    delete env.LA_TURSO_AUTH_TOKEN;
    try {
        const res = spawnSync(process.execPath, ['scripts/train_gbdt_shadow.js', '--kind', 'prematch', '--dry-run'], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env, timeout: 120000 });
        assert.equal(res.status, 0, res.stderr || res.stdout);
        assert.match(res.stdout, /ml-gbdt-prematch/);
        assert.match(res.stdout, /"persisted": false/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
