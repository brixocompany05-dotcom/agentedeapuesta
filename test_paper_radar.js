'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./ia/paper_radar_cierre');

test('cierre live evalúa 1X2, empate, DNB y totales', () => {
    assert.equal(R.evaluarMercadoLive('L', 2, 1), 'GANADA');
    assert.equal(R.evaluarMercadoLive('V', 2, 1), 'PERDIDA');
    assert.equal(R.evaluarMercadoLive('E', 1, 1), 'GANADA');
    assert.equal(R.evaluarMercadoLive('DNB_L', 1, 1), 'NULA');
    assert.equal(R.evaluarMercadoLive('OVER_2.5', 2, 1), 'GANADA');
    assert.equal(R.evaluarMercadoLive('UNDER_2.5', 1, 1), 'GANADA');
    assert.equal(R.evaluarMercadoLive('OVER_2.5', 1, 1), 'PERDIDA');
});

test('cierre live evalúa BTTS, goles por equipo y hándicap .5', () => {
    assert.equal(R.evaluarMercadoLive('BTTS_SI', 1, 1), 'GANADA');
    assert.equal(R.evaluarMercadoLive('BTTS_NO', 1, 0), 'GANADA');
    assert.equal(R.evaluarMercadoLive('GOL_L_0.5', 1, 0), 'GANADA');
    assert.equal(R.evaluarMercadoLive('AH_L_-0.5', 1, 0), 'GANADA');
    assert.equal(R.evaluarMercadoLive('AH_L_-0.5', 0, 1), 'PERDIDA');
    assert.equal(R.evaluarMercadoLive('AH_L_+0.5', 0, 0), 'GANADA');
    assert.equal(R.evaluarMercadoLive('AH_L_0', 0, 0), 'NULA');
});

test('cierre live no inventa mercados que necesitan más datos', () => {
    assert.equal(R.evaluarMercadoLive('OVER_2.25', 1, 1), null);
    assert.equal(R.evaluarMercadoLive('PROX_GOL_L', 1, 0), null);
    assert.equal(R.evaluarMercadoLive('HT_OVER_0.5', 1, 0), null);
});
