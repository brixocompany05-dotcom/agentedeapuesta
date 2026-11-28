'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const E = require('./ia/eventos_vivo');

test('categoriza penales, rojas, cambios, lesiones y VAR', () => {
    assert.equal(E.categorizarEvento('Penalty - Scored', 'Goal! from the spot', true), 'PENAL');
    assert.equal(E.categorizarEvento('Red Card', 'Second yellow', false), 'ROJA');
    assert.equal(E.categorizarEvento('Substitution', 'Player in replaces Player out', false), 'CAMBIO');
    assert.equal(E.categorizarEvento('Delay', 'Delay in match because of an injury', false), 'LESION');
    assert.equal(E.categorizarEvento('Start Delay', '', false), 'PAUSA');
    assert.equal(E.categorizarEvento('VAR', 'Video review', false), 'VAR');
    assert.equal(E.categorizarEvento('Goal', 'Goal! Left footed shot', true), 'GOL');
    assert.equal(E.categorizarEvento('Yellow Card', 'Booking', false), 'AMARILLA');
});

test('extrae eventos con minuto, texto y categoría', () => {
    const eventos = E.extraerEventos({
        eventosClave: [
            { min: "45+2'", tipo: 'Goal', equipo: 'Local', texto: 'Goal! 1-0', gol: true },
            { min: "60'", tipo: 'Penalty - Missed', equipo: 'Visita', texto: 'Penalty missed', gol: false }
        ]
    });
    assert.equal(eventos.length, 2);
    assert.equal(eventos[0].minutoTexto, "45+2'");
    assert.equal(eventos[0].categoria, 'GOL');
    assert.equal(eventos[0].gol, 1);
    assert.equal(eventos[1].categoria, 'PENAL');
    assert.equal(eventos[1].gol, 0);
});

test('guarda eventos con cuota live y deduplica por id', () => {
    const db = new DatabaseSync(':memory:');
    const info = {
        partidoId: '123',
        ligaId: 'esp.1',
        ligaNombre: 'LaLiga',
        local: { nombre: 'Local FC', goles: 1 },
        visitante: { nombre: 'Visita FC', goles: 0 },
        minuto: 35,
        cuotas: { live: { H: 1.8, D: 3.4, A: 4.2, lineaTotales: 2.5, Over: 1.9, Under: 1.9 } },
        eventosClave: [
            { min: "12'", tipo: 'Goal', equipo: 'Local FC', texto: 'Goal! Local FC 1-0', gol: true },
            { min: "30'", tipo: 'Penalty - Missed', equipo: 'Visita FC', texto: 'Penalty missed by Visita FC', gol: false }
        ]
    };
    const estado = { minuto: 35, lambdaVivoL: 1.2, lambdaVivoV: 0.8 };
    assert.equal(E.guardarDesdeInfo(info, estado, db), 2);
    assert.equal(E.guardarDesdeInfo(info, estado, db), 0, 'No debe duplicar el mismo evento');

    const filas = db.prepare('SELECT * FROM eventos_vivo ORDER BY minuto_evento').all();
    assert.equal(filas.length, 2);
    assert.equal(filas[0].categoria, 'GOL');
    assert.equal(filas[1].categoria, 'PENAL');
    assert.equal(filas[0].live_h, 1.8);
    assert.equal(filas[0].lambda_vivo_l, 1.2);
    assert.equal(filas[0].minuto_actual, 35);
    db.close();
});

test('resumen agrupa por categoría sin exigir observaciones', () => {
    const db = new DatabaseSync(':memory:');
    E.guardarDesdeInfo({
        partidoId: 'abc',
        local: { nombre: 'A', goles: 0 },
        visitante: { nombre: 'B', goles: 0 },
        eventosClave: [
            { min: "20'", tipo: 'Red Card', equipo: 'A', texto: 'Red card for A', gol: false },
            { min: "70'", tipo: 'Substitution', equipo: 'B', texto: 'B makes a substitution', gol: false }
        ]
    }, { minuto: 70 }, db);

    const r = E.resumen(db);
    assert.equal(r.totalEventos, 2);
    assert.equal(r.porCategoria.ROJA, 1);
    assert.equal(r.porCategoria.CAMBIO, 1);
    assert.equal(r.impacto.ROJA.n, 1);
    assert.equal(r.impacto.ROJA.conCuotaAntesDespues, 0);
    assert.match(r.nota, /No es calibración/);
    db.close();
});

test('probsMercado normaliza y descarta cuotas inválidas', () => {
    const p = E.probsMercado({ live_h: 2.0, live_d: 3.5, live_a: 4.0 });
    assert.ok(p);
    assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
    assert.equal(E.probsMercado({ live_h: 1.0, live_d: 3.5, live_a: 4.0 }), null);
});
