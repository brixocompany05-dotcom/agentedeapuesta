'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const model = require('../model_baseline');

function snapshot(overrides = {}) {
    return {
        snapshot_id: 's1',
        match_id: 'm1',
        league_id: 'esp.1',
        league_name: 'LaLiga',
        period: '1H',
        minute: 30,
        score_home: 0,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        delta_quality: 'exact',
        delta_window_min: 10,
        delta_xgot_home_10: 0.50,
        delta_xgot_away_10: 0.10,
        delta_shots_in_box_home_10: 3,
        delta_shots_in_box_away_10: 1,
        delta_big_chances_home_10: 1,
        delta_big_chances_away_10: 0,
        pressure_home: 1.2,
        pressure_away: 0.1,
        xgot_home: 0.8,
        xgot_away: 0.3,
        shots_in_box_home: 5,
        shots_in_box_away: 2,
        touches_box_home: 14,
        touches_box_away: 5,
        sot_home: 4,
        sot_away: 2,
        corners_home: 5,
        corners_away: 2,
        data_quality: 'complete',
        recent_goal_or_red: false,
        ...overrides
    };
}

test('M1 emite ALERTA cuando el contexto de presión cumple', () => {
    const [m1] = model.evaluateSnapshot(snapshot());
    assert.ok(m1);
    assert.equal(m1.market_key, 'OVER_CURRENT_PLUS_0_5');
    assert.ok(m1.p_model > 0.62);
    assert.equal(m1.passes_context, true);
    assert.equal(m1.verdict, 'ALERTA');
    assert.equal(m1.fair_odds, undefined);
    assert.equal(m1.min_odds, undefined);
    assert.equal(m1.market_odds, undefined);
    assert.equal(m1.edge_pct, undefined);
});

test('M1 fuera de la ventana 15-85 no genera predicción', () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 10 }));
    assert.equal(out.filter(x => x.market_key === 'OVER_CURRENT_PLUS_0_5').length, 0);
});

test('minutos de descuento no generan p=0 ni valores no finitos', () => {
    for (const minute of [92, 95]) {
        const out = model.evaluateSnapshot(snapshot({ minute }));
        assert.equal(out.length, 0);
    }
});

test("45' no rompe M1 y expone valores finitos", () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 45 }));
    const m1 = out.find(x => x.market_key === 'OVER_CURRENT_PLUS_0_5');
    assert.ok(m1);
    assert.ok(Number.isFinite(m1.p_model));
    assert.ok(m1.p_model > 0);
});

test('M1: presión insuficiente no genera alerta', () => {
    const [m1] = model.evaluateSnapshot(snapshot({
        pressure_home: 0, pressure_away: 0,
        delta_xgot_home_10: 0.05, delta_xgot_away_10: 0.02,
        delta_shots_in_box_home_10: 0, delta_shots_in_box_away_10: 1
    }));
    assert.equal(m1.passes_context, false);
    assert.equal(m1.verdict, 'NO_ALERTA');
});

test('M1: gol/roja reciente bloquea', () => {
    const [m1] = model.evaluateSnapshot(snapshot({ recent_goal_or_red: true }));
    assert.equal(m1.passes_context, false);
    assert.equal(m1.verdict, 'NO_ALERTA');
});

test('M2 emite ALERTA en 0-0 20-32 con presión baja', () => {
    const out = model.evaluateSnapshot(snapshot({
        minute: 27,
        delta_xgot_home_10: 0.05,
        delta_xgot_away_10: 0.02,
        delta_shots_in_box_home_10: 1,
        delta_shots_in_box_away_10: 0,
        delta_big_chances_home_10: 0,
        delta_big_chances_away_10: 0,
        pressure_home: -0.3,
        pressure_away: -0.2
    }));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.ok(m2.p_model >= 0.60);
    assert.equal(m2.verdict, 'ALERTA');
});

test('M2 no se evalúa fuera de 20-32 o con marcador distinto de 0-0', () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 40 }));
    assert.equal(out.filter(x => x.market_key === 'HT_UNDER_0_5').length, 0);
    const out2 = model.evaluateSnapshot(snapshot({ minute: 27, score_home: 1 }));
    assert.equal(out2.filter(x => x.market_key === 'HT_UNDER_0_5').length, 0);
});

test('M2 con stats NULL persiste diagnóstico NO_ALERTA', () => {
    const out = model.evaluateSnapshot(snapshot({
        minute: 27,
        delta_quality: 'stats_missing',
        xgot_home: null,
        xgot_away: null,
        pressure_home: null,
        pressure_away: null
    }));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.equal(m2.passes_context, false);
    assert.ok(Number.isFinite(m2.p_model));
    assert.ok(m2.reason_codes.includes('m2_stats_missing'));
    assert.ok(m2.reason_codes.includes('xgot_missing'));
    assert.ok(m2.reason_codes.includes('stats_missing'));
    assert.equal(m2.context.stats_missing, true);
    assert.equal(m2.context.diagnostic_p_model, true);
});

test('M2 sin baseline tampoco falla en silencio', () => {
    const out = model.evaluateSnapshot(snapshot({
        minute: 27,
        delta_quality: 'missing',
        pressure_home: null,
        pressure_away: null
    }));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.ok(m2.reason_codes.includes('m2_stats_missing'));
    assert.ok(m2.reason_codes.includes('delta_missing'));
});

test('ensureModel registra baseline-v0 una sola vez', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-model-'));
    const conn = await db.openDb(path.join(dir, 'test.sqlite'));
    try {
        await model.ensureModel(conn);
        await model.ensureModel(conn);
        const rows = (await db.query(conn, "SELECT * FROM model_registry WHERE model_version='baseline-v0'")).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].active, 1);
        assert.ok(rows[0].params_json.includes('mu_league_total'));
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
