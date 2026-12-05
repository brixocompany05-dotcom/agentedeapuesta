'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const { scoreMatrix, effectiveDixonColesRho, bivariatePoissonGrid } = require('../src/engine/score_matrix');
const { shinDevig, powerDevig, impliedOdds } = require('../src/engine/prematch_model');
const { estimateLive, remainingGoalShare, gammaPoissonXgMultiplier } = require('../src/engine/live_model');
const collector = require('../src/live/collector');
const collectorRows = require('../src/live/collector_rows');
const alerts = require('../src/live/alerts');
const {
    computeMetrics,
    summarizeRows,
    fitTemperatureScaling,
    formatPerformanceMessage
} = require('../src/engine/performance');

function tempDb(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

test('Dixon-Coles: rho solo en 0-0; en 1-0 el empate 1-1 ya no se infla vs Bivariate Poisson puro', () => {
    assert.equal(effectiveDixonColesRho(-0.1, 1.4, 1.1, 0), -0.1);
    assert.equal(effectiveDixonColesRho(-0.1, 1.4, 1.1, 1), 0);
    assert.equal(effectiveDixonColesRho(-0.1, 1.4, 1.1, 2), 0);

    const live10 = scoreMatrix(0.8, 0.7, { scoreHome: 1, scoreAway: 0, rho: -0.1, cov: 0.04 });
    assert.equal(live10.rho_effective, 0);

    // Bivariate Poisson puro con los mismos parámetros (sin corrección tau):
    // la probabilidad de empate final debe coincidir exactamente al renormalizar.
    const maxGoals = 8;
    const grid = bivariatePoissonGrid(0.8, 0.7, 0.04 * 0.7, maxGoals);
    const total = grid.flat().reduce((sum, value) => sum + value, 0);
    let pureDraw = 0;
    for (let h = 0; h <= maxGoals; h++) {
        for (let a = 0; a <= maxGoals; a++) {
            if (1 + h === a) pureDraw += grid[h][a] / total;
        }
    }
    assert.ok(Math.abs(live10.probabilities['1x2'].draw - pureDraw) < 1e-9,
        `draw 1-0 (${live10.probabilities['1x2'].draw}) debe igualar al puro (${pureDraw})`);
});

test('shinDevig: suma 1 y corrige el favorite-longshot bias más que la división proporcional', () => {
    const odds = [1.30, 5.50, 10.00];
    const shin = shinDevig(odds);
    assert.ok(shin);
    assert.ok(Math.abs(shin.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    assert.ok(shin.every(p => p > 0 && p < 1));

    const q = odds.map(o => 1 / o);
    const S = q.reduce((a, b) => a + b, 0);
    const prop = q.map(v => v / S);
    assert.ok(shin[0] > prop[0], `favorito Shin ${shin[0]} > proporcional ${prop[0]}`);
    assert.ok(shin[2] < prop[2], `longshot Shin ${shin[2]} < proporcional ${prop[2]}`);

    // Simétrico: tercios exactos.
    const symmetric = shinDevig([2, 2, 2]);
    for (const p of symmetric) assert.ok(Math.abs(p - 1 / 3) < 1e-9);

    // impliedOdds (1X2) usa Shin y devuelve valores válidos.
    const implied = impliedOdds({ H: 1.30, D: 5.50, A: 10.00 });
    assert.ok(implied);
    assert.ok(Math.abs(implied.home - shin[0]) < 1e-12);
    assert.ok(Math.abs(implied.home + implied.draw + implied.away - 1) < 1e-9);

    // Validación y compatibilidad: powerDevig sigue exportada para binarios.
    assert.equal(shinDevig([1.0, 2.0, 3.0]), null);
    assert.equal(shinDevig([2.0]), null);
    assert.equal(shinDevig(null), null);
    const binary = powerDevig([1.90, 1.90]);
    assert.ok(Math.abs(binary[0] + binary[1] - 1) < 1e-9);
});

test('live_model: recent10Share real (min 80 > min 20), gamma sin inflación y peso xG creciente 25→75', () => {
    const recentShare = minute =>
        Math.max(0.05, remainingGoalShare(Math.max(0, minute - 10)) - remainingGoalShare(minute));
    assert.ok(recentShare(80) > recentShare(20),
        `share80 ${recentShare(80)} > share20 ${recentShare(20)}`);

    // Al min 80, con el mismo delta_xg_10, usar la share real no-lineal da un
    // multiplicador menor (sin inflación artificial) que el plano 1/9 obstinado.
    const elapsed80 = 1 - remainingGoalShare(80);
    const neutralCum = 1.5 * elapsed80;
    const withRealShare = gammaPoissonXgMultiplier(1.5, elapsed80, neutralCum, 0.6, recentShare(80));
    const withFlatShare = gammaPoissonXgMultiplier(1.5, elapsed80, neutralCum, 0.6);
    assert.ok(withRealShare < withFlatShare,
        `con share real ${withRealShare} < plano ${withFlatShare}`);
    // Retrocompatibilidad: 4 argumentos equivale al default 10/90 explícito.
    assert.equal(
        gammaPoissonXgMultiplier(1.5, elapsed80, neutralCum, 0.6),
        gammaPoissonXgMultiplier(1.5, elapsed80, neutralCum, 0.6, 10 / 90));

    // Peso dinámico 365Scores: con boxPressure = 1 (sin stats de boxscore), el
    // peso implícito (pressure−1)/(mult−1) sube del min 25 al min 75.
    const prior = { lambda_home: 1.8, lambda_away: 1.4, rho: -0.10, cov: 0.04, dataQuality: 'complete' };
    const impliedWeightAt = minute => {
        const out = estimateLive({
            prior,
            minute,
            scoreHome: 0,
            scoreAway: 0,
            liveStatsAvailable: true,
            stats: { xgHome: 2.5, xgAway: 0.5 }
        });
        assert.equal(out.adjustments.xg_source, 'scores365');
        const { xg_mult_home: mult, pressure_home: pressure } = out.adjustments;
        assert.notEqual(mult, 1);
        return (pressure - 1) / (mult - 1);
    };
    const w25 = impliedWeightAt(25);
    const w75 = impliedWeightAt(75);
    assert.ok(w25 >= 0.55 && w25 <= 0.75);
    assert.ok(w75 > w25, `peso min75 ${w75} > peso min25 ${w25}`);
});

function matchFixture(matchId) {
    return {
        match_id: matchId,
        league_id: 'eng.1',
        league_name: 'Premier League',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        home_team: 'Home FC',
        away_team: 'Away FC',
        status: 'live',
        created_at: '2026-01-01T00:00:00.000Z'
    };
}

function snapshotFixture(matchId, snapshotId) {
    return {
        snapshot_id: snapshotId,
        match_id: matchId,
        league_id: 'eng.1',
        league_name: 'Premier League',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        captured_at_utc: '2026-01-01T00:30:00.000Z',
        source_ts_utc: '2026-01-01T00:30:00.000Z',
        period: '1H',
        minute: 30,
        is_final: 0,
        status: 'live',
        score_home: 0,
        score_away: 0,
        data_quality: 'complete',
        created_at: '2026-01-01T00:30:00.000Z'
    };
}

async function persistAltaCase({ matchId, pModel, price }) {
    const { dir, file } = tempDb('la-ev-');
    const conn = await db.openDb(file);
    try {
        const evaluation = {
            market_key: '1X2',
            selection: 'HOME',
            line: 0,
            p_model: pModel,
            verdict: 'ALERTA',
            conviction: 'ALTA',
            confidence: 'ALTA',
            passes_context: 1,
            reasons: [],
            reason_codes: [],
            model_version: 'multimarket-v1',
            mode: 'live',
            context: { data_quality: 'complete' }
        };
        const markets = [{
            snapshot_id: `snap-${matchId}`,
            match_id: matchId,
            market_key: '1X2',
            selection: 'HOME',
            line: 0,
            price,
            bookmaker: 'TestBook@inplay:0',
            source_bookmaker: 'TestBook',
            market_phase: 'inplay',
            derived: 0,
            suspended: 0,
            implied_prob: 1 / price,
            source_ts_utc: '2026-01-01T00:30:00.000Z'
        }];
        const result = await collector.persist(
            conn, matchFixture(matchId), snapshotFixture(matchId, `snap-${matchId}`),
            { evaluations: [evaluation], markets });
        const alertCount = (await db.query(conn,
            'SELECT COUNT(*) AS n FROM alerts WHERE match_id = ?', [matchId])).rows[0].n;
        const pred = (await db.query(conn,
            'SELECT edge_pct, context_json FROM model_predictions WHERE match_id = ? LIMIT 1',
            [matchId])).rows[0];
        return {
            result,
            alertCount,
            edgePct: pred?.edge_pct ?? null,
            context: pred ? JSON.parse(pred.context_json) : null
        };
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('EV+: minAlertEdgePct/fractionalKelly y política de alertas en collector (persist)', async () => {
    assert.equal(collectorRows.minAlertEdgePct({}), 2.0);
    assert.equal(collectorRows.minAlertEdgePct({ LA_MIN_ALERT_EDGE_PCT: '5' }), 5);
    assert.equal(collectorRows.minAlertEdgePct({ LA_MIN_ALERT_EDGE_PCT: '0' }), 0);
    assert.equal(collectorRows.minAlertEdgePct({ LA_MIN_ALERT_EDGE_PCT: 'abc' }), 2.0);
    assert.equal(collector.minAlertEdgePct, collectorRows.minAlertEdgePct);
    assert.equal(collector.fractionalKelly, collectorRows.fractionalKelly);

    assert.equal(collectorRows.fractionalKelly(0.55, 2.0), 0.025);
    assert.equal(collectorRows.fractionalKelly(0.9, 2.0), 0.03);
    assert.equal(collectorRows.fractionalKelly(0.4, 2.0), 0);
    assert.equal(collectorRows.fractionalKelly(0.5, 2.0), 0);
    assert.equal(collectorRows.fractionalKelly(0, 2.0), null);
    assert.equal(collectorRows.fractionalKelly(1, 2.0), null);
    assert.equal(collectorRows.fractionalKelly(0.5, 1.0), null);
    assert.equal(collectorRows.fractionalKelly('x', 2.0), null);

    // edge 1.5% (2.03 × 0.50): bloqueado por defecto; kelly informativo presente.
    const low = await persistAltaCase({ matchId: 'm-ev-low', pModel: 0.5, price: 2.03 });
    assert.equal(low.edgePct, 1.5);
    assert.equal(low.alertCount, 0);
    assert.equal(low.context.kelly_quarter, 0.0036);

    // edge −3% (1.94 × 0.50): bloqueado; kelly 0.
    const neg = await persistAltaCase({ matchId: 'm-ev-neg', pModel: 0.5, price: 1.94 });
    assert.equal(neg.edgePct, -3);
    assert.equal(neg.alertCount, 0);
    assert.equal(neg.context.kelly_quarter, 0);

    // edge 10% (2.00 × 0.55): permitido.
    const good = await persistAltaCase({ matchId: 'm-ev-good', pModel: 0.55, price: 2.0 });
    assert.equal(good.edgePct, 10);
    assert.equal(good.alertCount, 1);

    // LA_MIN_ALERT_EDGE_PCT=20: el mismo edge 10% queda bloqueado.
    const prevEnv = process.env.LA_MIN_ALERT_EDGE_PCT;
    process.env.LA_MIN_ALERT_EDGE_PCT = '20';
    try {
        const blockedByEnv = await persistAltaCase({ matchId: 'm-ev-env', pModel: 0.55, price: 2.0 });
        assert.equal(blockedByEnv.alertCount, 0);
    } finally {
        if (prevEnv === undefined) delete process.env.LA_MIN_ALERT_EDGE_PCT;
        else process.env.LA_MIN_ALERT_EDGE_PCT = prevEnv;
    }
});

test('EV+: deliverAlert bloquea edge < mínimo y respeta LA_MIN_ALERT_EDGE_PCT', async () => {
    const prevEnv = process.env.LA_MIN_ALERT_EDGE_PCT;
    delete process.env.LA_MIN_ALERT_EDGE_PCT;
    const { dir, file } = tempDb('la-ev-deliver-');
    const conn = await db.openDb(file);
    try {
        const makeRow = (id, price, pModel) => alerts.buildAlertRow({
            snapshot: {
                snapshot_id: `s-${id}`, match_id: `m-${id}`, league_id: 'eng.1',
                league_name: 'Premier League', period: '2H', minute: 60,
                score_home: 0, score_away: 0, data_quality: 'complete'
            },
            match: { match_id: `m-${id}`, league_id: 'eng.1', league_name: 'Premier League', home_team: 'A', away_team: 'B' },
            evaluation: {
                market_key: 'OVER_CURRENT_PLUS_0_5', selection: 'OVER', line: 0.5,
                p_model: pModel, passes_context: true, verdict: 'ALERTA',
                confidence: 'ALTA', conviction: 'ALTA', model_version: 'multimarket-v1',
                reason_codes: [], context: {}
            },
            predictionId: `pred-${id}`,
            market: { price, bookmaker: 'Bet365' }
        });
        const low = makeRow('low15', 2.0, 0.5075); // edge 1.5%
        const neg = makeRow('neg3', 1.94, 0.5); // edge −3%
        await db.insertAlertIfAbsent(conn, low);
        await db.insertAlertIfAbsent(conn, neg);

        let sentCalls = 0;
        const opts = {
            dryRun: false,
            token: 't',
            chatId: 'c',
            sleepImpl: async () => {},
            fetchImpl: async () => { sentCalls++; return { ok: true, json: async () => ({ ok: true }) }; }
        };
        assert.equal((await alerts.deliverAlert(conn, low, opts)).status, 'low_value_or_trivial_odds');
        assert.equal((await alerts.deliverAlert(conn, neg, opts)).status, 'low_value_or_trivial_odds');
        assert.equal(sentCalls, 0);

        // Con umbral en 1%, el edge 1.5% ya se entrega.
        process.env.LA_MIN_ALERT_EDGE_PCT = '1';
        assert.equal((await alerts.deliverAlert(conn, low, opts)).status, 'sent');
        assert.equal(sentCalls, 1);
        // Y el −3% sigue bloqueado incluso con umbral 1%.
        assert.equal((await alerts.deliverAlert(conn, neg, opts)).status, 'low_value_or_trivial_odds');
        assert.equal(sentCalls, 1);
    } finally {
        if (prevEnv === undefined) delete process.env.LA_MIN_ALERT_EDGE_PCT;
        else process.env.LA_MIN_ALERT_EDGE_PCT = prevEnv;
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('performance: log_loss, ece y fitTemperatureScaling (sobreconfiado → T > 1 y menor log loss)', () => {
    const rows = [
        { market: '1X2', status: 'won', probability: 0.8 },
        { market: '1X2', status: 'lost', probability: 0.8 },
        { market: '1X2', status: 'won', probability: 0.2 }
    ];
    const summary = summarizeRows(rows);
    // −(ln0.8 + ln0.2 + ln0.2)/3 = 1.1473…
    assert.equal(summary.log_loss, 1.1473);

    const metrics = computeMetrics(rows);
    // Bucket 80%+: 1/2, est 0.8 → gap 0.3, peso 2/3. Bucket <50%: 1/1, est 0.2
    // → gap 0.8, peso 1/3. ECE = 0.2 + 0.2666… = 0.4667.
    assert.equal(metrics.log_loss, 1.1473);
    assert.equal(metrics.ece, 0.4667);

    const formatted = formatPerformanceMessage({
        days: 30,
        generated_at: new Date().toISOString(),
        overall: metrics,
        prematch: metrics,
        live: computeMetrics([]),
        open_counts: { prematch: 0, live: 0 }
    });
    assert.match(formatted, /Log Loss:/);

    // Sintéticas sobreconfiadas: estiman 90% pero aciertan 70%.
    const overconfident = [
        ...Array.from({ length: 28 }, () => ({ market: '1X2', status: 'won', probability: 0.9 })),
        ...Array.from({ length: 12 }, () => ({ market: '1X2', status: 'lost', probability: 0.9 }))
    ];
    const fit = fitTemperatureScaling(overconfident);
    assert.equal(fit.sufficient, true);
    assert.equal(fit.decided, 40);
    assert.ok(fit.temperature > 1, `temperature ${fit.temperature} debe ser > 1`);
    assert.ok(fit.log_loss_calibrated < fit.log_loss_raw,
        `calibrado ${fit.log_loss_calibrated} < crudo ${fit.log_loss_raw}`);
    assert.ok(fit.improvement_log_loss > 0);
    assert.ok(fit.brier_calibrated <= fit.brier_raw);

    // Muestra insuficiente: sufficient=false (el fit igual se reporta).
    const small = fitTemperatureScaling(overconfident.slice(0, 5));
    assert.equal(small.sufficient, false);
    assert.equal(small.decided, 5);

    // Sin filas utilizables: estructura estable con nulls.
    const empty = fitTemperatureScaling([]);
    assert.equal(empty.sufficient, false);
    assert.equal(empty.decided, 0);
    assert.equal(empty.temperature, null);
    assert.equal(empty.log_loss_raw, null);
});
