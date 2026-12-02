'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreMatrix } = require('../src/engine/score_matrix');

test('score matrix probabilities remain coherent across outcome markets', () => {
    const result = scoreMatrix(1.7, 0.9);
    const p = result.probabilities;
    assert.ok(Math.abs(p['1x2'].home + p['1x2'].draw + p['1x2'].away - 1) < 1e-12);
    assert.ok(Math.abs(p.double_chance['1x'] - p['1x2'].home - p['1x2'].draw) < 1e-12);
    assert.ok(Math.abs(p.dnb.home - p['1x2'].home / (1 - p['1x2'].draw)) < 1e-12);
    assert.ok(Math.abs(p.dnb.home + p.dnb.away - 1) < 1e-12);
});

test('already-completed BTTS and monotonic totals respect current score', () => {
    const result = scoreMatrix(1, 1, { scoreHome: 1, scoreAway: 1 });
    const p = result.probabilities;
    assert.equal(p.btts.yes, 1);
    assert.equal(p.btts.no, 0);
    assert.ok(p.totals['0.5'].over >= p.totals['1.5'].over);
    assert.ok(p.totals['1.5'].over >= p.totals['2.5'].over);
    assert.ok(p.totals['3.5'].under >= p.totals['2.5'].under);
});

test('Dixon-Coles correction is normalized after score truncation', () => {
    const result = scoreMatrix(2.4, 1.8);
    const mass = result.matrix.flat().reduce((sum, value) => sum + value, 0);
    assert.ok(Math.abs(mass - 1) < 1e-12);
    assert.equal(result.matrix.length, 9);
    assert.equal(result.matrix[0].length, 9);
});
