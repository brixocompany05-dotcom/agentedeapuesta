'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeDeltas, computePressure, DELTA_FIELDS } = require('../metrics');

function baseRow(overrides = {}) {
    const row = {
        snapshot_id: 'base',
        period: '1H',
        captured_at_utc: '2026-01-01T00:00:00.000Z',
        source_ts_utc: '2026-01-01T00:00:00.000Z'
    };
    for (const f of DELTA_FIELDS) row[f] = 0;
    return { ...row, ...overrides };
}

function currentRow(overrides = {}) {
    return baseRow({
        snapshot_id: 'current',
        captured_at_utc: '2026-01-01T00:10:00.000Z',
        source_ts_utc: '2026-01-01T00:10:00.000Z',
        ...overrides
    });
}

test('deltas exactos a 10 minutos', () => {
    const base = baseRow({ xgot_home: 0.2, touches_box_home: 2, shots_in_box_home: 1, sot_home: 1 });
    const cur = currentRow({ xgot_home: 0.6, touches_box_home: 7, shots_in_box_home: 3, sot_home: 2 });
    const d = computeDeltas(cur, base);
    assert.equal(d.delta_quality, 'exact');
    assert.equal(d.delta_window_min, 10);
    assert.equal(d.delta_xgot_home_10, 0.4);
    assert.equal(d.delta_touches_box_home_10, 5);
    assert.equal(d.delta_shots_in_box_home_10, 2);
    assert.equal(d.delta_sot_home_10, 1);
});

test('deltas escalados si la ventana real es 8 minutos', () => {
    const base = baseRow({ xgot_home: 0.2 });
    const cur = currentRow({
        captured_at_utc: '2026-01-01T00:08:00.000Z',
        source_ts_utc: '2026-01-01T00:08:00.000Z',
        xgot_home: 0.6
    });
    const d = computeDeltas(cur, base);
    assert.equal(d.delta_quality, 'scaled');
    assert.equal(d.delta_window_min, 8);
    assert.equal(d.delta_xgot_home_10, 0.5);
});

test('delta missing sin baseline', () => {
    const d = computeDeltas(currentRow({ xgot_home: 0.6 }), null);
    assert.equal(d.delta_quality, 'missing');
    assert.equal(d.delta_xgot_home_10, null);
});

test('delta missing si la ventana está fuera de 8–12 min', () => {
    const base = baseRow({ xgot_home: 0.2 });
    const cur = currentRow({
        captured_at_utc: '2026-01-01T00:20:00.000Z',
        source_ts_utc: '2026-01-01T00:20:00.000Z',
        xgot_home: 0.6
    });
    const d = computeDeltas(cur, base);
    assert.equal(d.delta_quality, 'missing');
    assert.equal(d.delta_xgot_home_10, null);
});

test('nunca cruza 1H -> 2H', () => {
    const base = baseRow({ period: '1H', xgot_home: 0.2 });
    const cur = currentRow({
        period: '2H',
        captured_at_utc: '2026-01-01T00:10:00.000Z',
        xgot_home: 0.6
    });
    const d = computeDeltas(cur, base);
    assert.equal(d.delta_quality, 'missing');
    assert.equal(d.delta_xgot_home_10, null);
});

test('stats NULL con ventana válida => stats_missing, nunca exact/scaled', () => {
    const base = baseRow({ xgot_home: 0.2 });
    const cur = currentRow({ xgot_home: null });
    const d = computeDeltas(cur, base);
    assert.equal(d.delta_window_min, 10);
    assert.equal(d.delta_quality, 'stats_missing');
    assert.equal(d.delta_xgot_home_10, null);
});

test('presión por z-scores y clip', () => {
    const d = {
        delta_xgot_home_10: 0.35,
        delta_touches_box_home_10: 5,
        delta_shots_in_box_home_10: 2,
        delta_sot_home_10: 1.5,
        delta_xgot_away_10: 0,
        delta_touches_box_away_10: 0,
        delta_shots_in_box_away_10: 0,
        delta_sot_away_10: 0
    };
    const p = computePressure(d);
    assert.equal(p.pressure_home, 1);
    assert.equal(p.pressure_away, 0);
    assert.equal(p.pressure_total, 1);
    assert.equal(p.dominance, 1);
});

test('presión null si falta un componente', () => {
    const p = computePressure({ delta_xgot_home_10: 0.35 });
    assert.equal(p.pressure_home, null);
    assert.equal(p.pressure_away, null);
    assert.equal(p.pressure_total, null);
});
