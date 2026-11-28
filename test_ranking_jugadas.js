'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const R = require('./ia/ranking_jugadas');

function analisisBase() {
    return {
        info: {
            partidoId: 'p1',
            ligaId: 'usa.1',
            ligaNombre: 'MLS',
            local: { nombre: 'Columbus Crew', goles: 0 },
            visitante: { nombre: 'Inter Miami', goles: 0 },
            esEnVivo: false,
            telemetriaDisponible: false,
            cuotas: {
                H: 2.30, D: 4.00, A: 2.70,
                bttsSi: 1.34, bttsNo: 2.92,
                totalesPorLinea: {
                    '1.5': { Over: 1.10, Under: 7.00 },
                    '2.5': { Over: 1.364, Under: 3.10 }
                }
            }
        },
        estado: {
            probs: {
                L: 0.403, E: 0.229, V: 0.368,
                btts: 0.694, over15: 0.874, under15: 0.126,
                over25: 0.689, under25: 0.311
            }
        },
        seleccion: {
            operar: false,
            decision: 'PREVIA SIN VALOR REAL',
            jugada: null,
            inclinacion: { clave: 'OVER_1.5', prob: 0.874 },
            candidatosTodos: [
                { clave: 'BTTS_SI', prob: 0.694, cuota: 1.34, bloqueo: 'Cuota 1.34 < 1.45.' },
                { clave: 'OVER_2.5', prob: 0.689, cuota: 1.364, bloqueo: 'Cuota 1.36 < 1.45.' }
            ]
        }
    };
}

test('ranking separa más probable, mejor valor y recomendada', () => {
    const r = R.construirRanking(analisisBase());
    assert.ok(r.total >= 6);
    assert.equal(r.masProbable.clave, 'OVER_1.5');
    assert.equal(r.mejorValor.clave, 'V', 'El mejor EV es Miami, aunque sea negativo');
    assert.ok(r.mejorValor.ev < 0);
    assert.equal(r.recomendada, null, 'El agente no aprobó ninguna jugada');
    assert.equal(r.alternativa.clave, 'L');
});

test('formatea las cuatro líneas sin porcentajes ni @', () => {
    const txt = R.formatearRanking(analisisBase());
    assert.match(txt, /Ranking de jugadas/);
    assert.match(txt, /Recomendada: <b>SIN JUGADA<\/b>/);
    assert.match(txt, /Más probable: <b>Más de 1.5 goles<\/b>/);
    assert.match(txt, /Mejor valor: <b>Gana Inter Miami<\/b>/);
    // Gate RECHAZADO: el EV se oculta del ranking (ruido sin edge demostrado)
    assert.doesNotMatch(txt, /EV [+-]/);
    assert.match(txt, /EV oculto \(Gate RECHAZADO\)/);
    assert.equal(txt.includes('%'), false);
    assert.equal(/@\d/.test(txt), false);
});

test('guarda todos los candidatos y los cierra con el resultado real', () => {
    const db = new DatabaseSync(':memory:');
    const guardados = R.guardarCandidatos(analisisBase(), { fase: 'PREVIA', dbOverride: db });
    assert.ok(guardados >= 6);
    const filas = db.prepare('SELECT * FROM candidatos_jugadas ORDER BY clave').all();
    assert.ok(filas.length >= 6);
    assert.ok(filas.every(f => f.cerrado === 0));
    assert.ok(filas.every(f => f.elegida === 0));

    const cerrados = R.cerrarCandidatosPartido({
        partidoId: 'p1',
        local: 'Columbus Crew',
        visita: 'Inter Miami',
        gL: 1,
        gV: 1,
        dbOverride: db
    });
    assert.equal(cerrados, filas.length);

    const btts = db.prepare("SELECT * FROM candidatos_jugadas WHERE clave='BTTS_SI'").get();
    assert.equal(btts.outcome, 'GANADA');
    assert.equal(btts.acierto, 1);
    assert.ok(btts.roi > 0);

    const over25 = db.prepare("SELECT * FROM candidatos_jugadas WHERE clave='OVER_2.5'").get();
    assert.equal(over25.outcome, 'PERDIDA');
    assert.equal(over25.acierto, 0);
    assert.ok(over25.roi < 0);

    const resumen = R.resumenMercados({ dbOverride: db });
    assert.equal(resumen.total, filas.length);
    assert.ok(resumen.cerrados >= 6);
    assert.ok(resumen.porMercado.some(m => m.clave === 'BTTS_SI' && m.tasaAciertoPct === 100));

    const motor = R.resumenMotor({ dbOverride: db, dias: 7 });
    assert.equal(motor.partidos, 1);
    assert.equal(motor.candidatos, filas.length);
    assert.equal(motor.cerrados, filas.length);
    assert.ok(motor.tasaAciertoPct !== null);
    assert.ok(motor.roiMedio !== null);
    assert.ok(motor.porFase.some(f => f.fase === 'PREVIA'));
    assert.ok(motor.topMercados.length > 0);
    db.close();
});
