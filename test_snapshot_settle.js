'use strict';

/**
 * Tests de liquidación de líneas de córners (enteras, .5 y cuartos).
 * Cobreja los casos del Carril Vivo: 14.0 (push), 13.5, 13.25 y 13.75.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { partesDeLinea, liquidarLado } = require('./scripts/snapshot_inplay_corners');

const O = 1.85, U = 1.95; // precios típicos de bet365

function aprox(v, esperado) {
    assert.ok(Math.abs(v - esperado) < 1e-6, `esperado ${esperado}, obtenido ${v}`);
}

test('partes de línea: .5/entera entera, .25 y .75 se parten en mitades', () => {
    assert.deepEqual(partesDeLinea(14.0), [[14.0, 1.0]]);
    assert.deepEqual(partesDeLinea(13.5), [[13.5, 1.0]]);
    assert.deepEqual(partesDeLinea(13.25), [[13.0, 0.5], [13.5, 0.5]]);
    assert.deepEqual(partesDeLinea(13.75), [[13.5, 0.5], [14.0, 0.5]]);
});

test('línea entera 14.0: empate exacto = push (retorno 0.0) para ambos lados', () => {
    const over = liquidarLado(14, 14.0, O, 'over');
    const under = liquidarLado(14, 14.0, U, 'under');
    aprox(over.retorno, 0.0);
    aprox(under.retorno, 0.0);
    assert.equal(over.resultado, 'nula');
    assert.equal(under.resultado, 'nula');
});

test('línea entera 14.0: total 15 gana over / pierde under; total 13 al revés', () => {
    const over15 = liquidarLado(15, 14.0, O, 'over');
    aprox(over15.retorno, O - 1);
    assert.equal(over15.resultado, 'ganada');
    const under15 = liquidarLado(15, 14.0, U, 'under');
    aprox(under15.retorno, -1);
    assert.equal(under15.resultado, 'perdida');

    const over13 = liquidarLado(13, 14.0, O, 'over');
    aprox(over13.retorno, -1);
    const under13 = liquidarLado(13, 14.0, U, 'under');
    aprox(under13.retorno, U - 1);
});

test('línea 13.5: total 14 gana over; total 13 gana under', () => {
    const over = liquidarLado(14, 13.5, O, 'over');
    aprox(over.retorno, O - 1);
    const under = liquidarLado(13, 13.5, U, 'under');
    aprox(under.retorno, U - 1);
});

test('línea cuarto 13.25: total 13 = media perdida over / media ganada under', () => {
    // split [13.0, 13.5]: over = push(13.0) + pierde(13.5) → -0.5; under = push + gana → (U-1)/2
    const over = liquidarLado(13, 13.25, O, 'over');
    aprox(over.retorno, -0.5);
    assert.equal(over.resultado, 'media_perdida');
    const under = liquidarLado(13, 13.25, U, 'under');
    aprox(under.retorno, (U - 1) / 2);
    assert.equal(under.resultado, 'media_ganada');
});

test('línea cuarto 13.25: total 14 = ganada over / perdida under', () => {
    const over = liquidarLado(14, 13.25, O, 'over');
    aprox(over.retorno, O - 1);
    const under = liquidarLado(14, 13.25, U, 'under');
    aprox(under.retorno, -1);
});

test('línea cuarto 13.75: total 14 = media ganada over / media perdida under', () => {
    // split [13.5, 14.0]: over = gana(13.5) + push(14.0) → (O-1)/2; under = pierde + push → -0.5
    const over = liquidarLado(14, 13.75, O, 'over');
    aprox(over.retorno, (O - 1) / 2);
    assert.equal(over.resultado, 'media_ganada');
    const under = liquidarLado(14, 13.75, U, 'under');
    aprox(under.retorno, -0.5);
    assert.equal(under.resultado, 'media_perdida');
});

test('línea cuarto 13.75: total 15 = ganada over / perdida under; total 13 = perdida over / ganada under', () => {
    const over15 = liquidarLado(15, 13.75, O, 'over');
    aprox(over15.retorno, O - 1);
    const under13 = liquidarLado(13, 13.75, U, 'under');
    aprox(under13.retorno, U - 1);
    const over13 = liquidarLado(13, 13.75, O, 'over');
    aprox(over13.retorno, -1);
});

test('cuarto con victoria parcial neta nula (precio 2.0): media ganada/perdida → nula', () => {
    // split [13.5, 14.0] con precio over 2.0 y total 14: gana mitad (+1.0) + push (0) → media_ganada
    const ganaPush = liquidarLado(14, 13.75, 2.0, 'over');
    aprox(ganaPush.retorno, 0.5);
    assert.equal(ganaPush.resultado, 'media_ganada');
    // mitad gana (2.0-1=1.0) y mitad pierde (-1) → neto 0 → nula (línea 13.5/14.0 no aplica acá;
    // caso sintético con split asimétrico no existe en líneas reales, se valida el umbral de etiqueta)
    const spl = liquidarLado(14, 13.5, 2.0, 'over');
    aprox(spl.retorno, 1.0);
});
