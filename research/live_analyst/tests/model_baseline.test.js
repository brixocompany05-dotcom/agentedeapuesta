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

function m1Market(price = 2.0, line = 0.5) {
    return [{
        market_key: 'OVER_CURRENT_PLUS_0_5',
        selection: 'over',
        line,
        price,
        bookmaker: 'Bet365'
    }];
}

function m2Market(price = 1.8) {
    return [{
        market_key: 'HT_UNDER_0_5',
        selection: 'under',
        line: 0.5,
        price,
        bookmaker: 'Bet365'
    }];
}

test('M1 calcula probabilidad, cuota justa y cuota mínima', () => {
    const [m1] = model.evaluateSnapshot(snapshot(), m1Market(2.0));
    assert.ok(m1);
    assert.equal(m1.market_key, 'OVER_CURRENT_PLUS_0_5');
    assert.ok(m1.p_model > 0.62);
    assert.ok(Math.abs(m1.fair_odds - 1 / m1.p_model) < 1e-12);
    assert.ok(Math.abs(m1.min_odds - m1.fair_odds * 1.05) < 1e-12);
    assert.equal(m1.passes_context, true);
    assert.equal(m1.verdict, 'ENTRAR');
});

test('M1: fuera de la ventana 15-85 no genera predicción', () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 10 }), m1Market(2.0));
    assert.equal(out.filter(x => x.market_key === 'OVER_CURRENT_PLUS_0_5').length, 0);
});

test('95/92 de descuento no generan p=0 ni fair_odds Infinity', () => {
    for (const minute of [92, 95]) {
        const out = model.evaluateSnapshot(snapshot({ minute }), m1Market(2.0));
        assert.equal(out.length, 0);
    }
});

test("45'+ no rompe M1 y no expone valores no finitos", () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 45 }), m1Market(2.0));
    const m1 = out.find(x => x.market_key === 'OVER_CURRENT_PLUS_0_5');
    assert.ok(m1);
    assert.ok(Number.isFinite(m1.p_model));
    assert.ok(m1.p_model > 0);
    assert.ok(Number.isFinite(m1.fair_odds));
    assert.ok(Number.isFinite(m1.min_odds));
});

test('M1: pico de presión insuficiente no genera alerta', () => {
    const [m1] = model.evaluateSnapshot(snapshot({
        pressure_home: 0, pressure_away: 0,
        delta_xgot_home_10: 0.05, delta_xgot_away_10: 0.02,
        delta_shots_in_box_home_10: 0, delta_shots_in_box_away_10: 1
    }), m1Market(2.0));
    assert.equal(m1.passes_context, false);
    assert.equal(m1.verdict, 'NO_ALERTA');
});

test('M1: contexto pasa pero precio por debajo del mínimo => NO ENTRAR', () => {
    const [base] = model.evaluateSnapshot(snapshot(), m1Market(2.0));
    const [m1] = model.evaluateSnapshot(snapshot(), m1Market(Number((base.min_odds - 0.01).toFixed(2))));
    assert.equal(m1.passes_context, true);
    assert.equal(m1.passes_price, false);
    assert.equal(m1.verdict, 'NO ENTRAR - mal precio');
});

test('M1: precio fuera del rango 1.10-6.00 => NO ENTRAR', () => {
    const [m1] = model.evaluateSnapshot(snapshot(), m1Market(1.05));
    assert.equal(m1.verdict, 'NO ENTRAR - mal precio');
    assert.ok(m1.reason_codes.includes('price_out_of_range'));
});

test('M1: sin cuota no hay alerta', () => {
    const [m1] = model.evaluateSnapshot(snapshot(), []);
    assert.equal(m1.verdict, 'NO_ALERTA');
    assert.ok(m1.reason_codes.includes('no_price'));
});

test('M1: reciente gol/roja bloquea', () => {
    const [m1] = model.evaluateSnapshot(snapshot({ recent_goal_or_red: true }), m1Market(2.0));
    assert.equal(m1.passes_context, false);
    assert.equal(m1.verdict, 'NO_ALERTA');
});

test('M2 calcula Under 0.5 HT y entra si el precio acompaña', () => {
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
    }), m2Market(1.8));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.ok(m2.p_model >= 0.60);
    assert.equal(m2.verdict, 'ENTRAR');
});

test('M2: contexto pasa pero precio malo => NO ENTRAR', () => {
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
    }), m2Market(1.20));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.passes_context, true);
    assert.equal(m2.verdict, 'NO ENTRAR - mal precio');
});

test('M2: línea 0.5 ausente queda diagnosticada', () => {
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
    }), [], { m2LineMissing: true });
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.ok(m2.reason_codes.includes('m2_line_missing'));
});

test('M2 no se evalúa fuera de 20-32 o con marcador distinto de 0-0', () => {
    const out = model.evaluateSnapshot(snapshot({ minute: 40 }), []);
    assert.equal(out.filter(x => x.market_key === 'HT_UNDER_0_5').length, 0);
    const out2 = model.evaluateSnapshot(snapshot({ minute: 27, score_home: 1 }), []);
    assert.equal(out2.filter(x => x.market_key === 'HT_UNDER_0_5').length, 0);
});

test('las odds no son feature: cambia el precio y no cambia p_model', () => {
    const [a] = model.evaluateSnapshot(snapshot(), m1Market(1.8));
    const [b] = model.evaluateSnapshot(snapshot(), m1Market(2.4));
    assert.equal(a.p_model, b.p_model);
    assert.notEqual(a.market_odds, b.market_odds);
});

test('M2 con stats NULL persiste diagnóstico NO_ALERTA m2_stats_missing', () => {
    const out = model.evaluateSnapshot(snapshot({
        minute: 27,
        delta_quality: 'stats_missing',
        xgot_home: null,
        xgot_away: null,
        pressure_home: null,
        pressure_away: null
    }), m2Market(1.8));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.equal(m2.passes_context, false);
    assert.ok(Number.isFinite(m2.p_model));
    assert.ok(Number.isFinite(m2.fair_odds));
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
    }), m2Market(1.8));
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.ok(m2.reason_codes.includes('m2_stats_missing'));
    assert.ok(m2.reason_codes.includes('delta_missing'));
});

test('M2 other_line no se reporta como m2_line_missing', () => {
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
    }), [], { m2LineMissing: false, m2Status: 'other_line' });
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.ok(m2.reason_codes.includes('m2_other_line'));
    assert.equal(m2.reason_codes.includes('m2_line_missing'), false);
    assert.equal(m2.context.m2_status, 'other_line');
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
