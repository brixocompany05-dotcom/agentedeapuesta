'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('./ia/calibracion_vivo');

test('poisson1x2 devuelve una distribución 1X2 válida', () => {
    const r = C.poisson1x2(1.4, 1.1, 0, 0);
    assert.equal(r.p.length, 3);
    assert.ok(Math.abs(r.p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    assert.ok(r.p[0] > r.p[2], 'Con mayor lambda local, debe ser más probable el local');
    assert.ok(r.over25 > 0 && r.over25 < 1);
});

test('mercado 1X2 se normaliza sin vig', () => {
    const p = C.probsMercado1x2(2.0, 3.5, 4.0);
    assert.ok(p);
    assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    assert.ok(p[0] > p[2]);
});

test('mercado Over 2.5 solo se acepta en la línea 2.5', () => {
    assert.ok(C.probsMercadoOver(1.9, 1.9, 2.5) !== null);
    assert.equal(C.probsMercadoOver(1.9, 1.9, 3.5), null);
});

test('brierBin arma bins con probabilidad media y frecuencia', () => {
    const bins = C.brierBin([0.2, 0.3, 0.7, 0.8], [0, 0, 1, 1], 2);
    assert.equal(bins.length, 2);
    assert.ok(bins[0].n >= 2);
    assert.ok(bins[1].frecuencia >= 0);
});
