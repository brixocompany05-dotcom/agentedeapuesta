'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('./ia/paper_agent');
const C = require('./ia/paper_agent_cierre');

test('paper agent reconoce LaLiga y descarta otras ligas', () => {
    assert.equal(P.esLaliga({ ligaId: 'esp.1', ligaNombre: 'LaLiga' }), true);
    assert.equal(P.esLaliga({ ligaId: '2026-27-laliga', ligaNombre: '2026-27-laliga' }), true);
    assert.equal(P.esLaliga({ ligaId: '2026-27-laliga-2', ligaNombre: '2026-27-laliga-2' }), false);
    assert.equal(P.esLaliga({ ligaId: 'esp.2', ligaNombre: 'LaLiga 2' }), false);
    assert.equal(P.esLaliga({ ligaId: 'eng.1', ligaNombre: 'Premier League' }), false);
});

test('resumenJugada normaliza una jugada real', () => {
    const r = P.resumenJugada({
        clave: 'OVER_2.5',
        jugadaLimpia: 'Más de 2.5 goles',
        cuotaMercado: 1.95,
        prob: 0.56,
        ev: 0.092,
        tipo: 'TOTALES'
    });
    assert.deepEqual(r, {
        clave: 'OVER_2.5',
        jugada: 'Más de 2.5 goles',
        cuota: 1.95,
        prob: 0.56,
        ev: 0.092,
        tipo: 'TOTALES'
    });
    assert.equal(P.resumenJugada(null), null);
});

test('cierre evalúa correctamente los mercados principales', () => {
    assert.equal(C.evaluarMercado('OVER_2.5', 2, 1), 'GANADA');
    assert.equal(C.evaluarMercado('OVER_2.5', 1, 1), 'PERDIDA');
    assert.equal(C.evaluarMercado('UNDER_2.5', 1, 1), 'GANADA');
    assert.equal(C.evaluarMercado('BTTS_SI', 2, 1), 'GANADA');
    assert.equal(C.evaluarMercado('BTTS_NO', 2, 0), 'GANADA');
    assert.equal(C.evaluarMercado('L', 2, 0), 'GANADA');
    assert.equal(C.evaluarMercado('D', 1, 1), 'GANADA');
    assert.equal(C.evaluarMercado('V', 0, 2), 'GANADA');
    assert.equal(C.evaluarMercado('DNB_L', 1, 1), 'NULA');
    assert.equal(C.evaluarMercado('GOL_L_0.5', 0, 0), 'PERDIDA');
    assert.equal(C.evaluarMercado('AH_L_-0.5', 1, 0), null);
});

test('cierre extrae la cuota de cierre del mercado elegido', () => {
    const cuotas = { H: 1.6, D: 4.4, A: 5, Over25: 1.57, Under25: 2.4, bttsSi: 1.8, bttsNo: 2.0 };
    assert.equal(C.cuotaCierre('L', cuotas), 1.6);
    assert.equal(C.cuotaCierre('OVER_2.5', cuotas), 1.57);
    assert.equal(C.cuotaCierre('BTTS_SI', cuotas), 1.8);
    assert.equal(C.cuotaCierre('OVER_1.5', cuotas), null);
});
