'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const R = require('./ia/recolector_ml');

test('la observación del colector guarda cuota live y lambdas para calibrar', () => {
    const db = new DatabaseSync(':memory:');
    const info = {
        partidoId: 'p1',
        ligaId: 'esp.1',
        ligaNombre: 'LaLiga',
        esEnVivo: true,
        telemetriaDisponible: true,
        minuto: 55,
        local: { nombre: 'Local FC', goles: 1, rojas: 0 },
        visitante: { nombre: 'Visita FC', goles: 0, rojas: 0 },
        statsL: {},
        statsV: {},
        cuotas: {
            H: 2.1, D: 3.4, A: 3.2, Over: 1.9, Under: 1.9,
            live: { H: 1.8, D: 3.5, A: 4.1, lineaTotales: 2.5, Over: 1.85, Under: 1.95 }
        }
    };
    const estado = {
        minuto: 55,
        lambdaVivoL: 1.3,
        lambdaVivoV: 0.9,
        xgVivoL: 1.1,
        xgVivoV: 0.7,
        probs: { L: 0.5, E: 0.3, V: 0.2, alMenosUnGolMas: 0.6 }
    };
    const base = { lambdaBaseL: 1.4, lambdaBaseV: 1.1 };

    assert.equal(R.guardarObservacionTelemetria(info, estado, { disponible: true }, base, db), true);

    const row = db.prepare('SELECT * FROM observaciones_vivo').get();
    assert.equal(row.live_h, 1.8);
    assert.equal(row.live_d, 3.5);
    assert.equal(row.live_a, 4.1);
    assert.equal(row.live_over, 1.85);
    assert.equal(row.lambda_vivo_l, 1.3);
    assert.equal(row.lambda_vivo_v, 0.9);
    assert.equal(row.lambda_base_l, 1.4);
    assert.equal(row.lambda_base_v, 1.1);
    assert.equal(row.pre_h, 2.1);
    db.close();
});

test('no guarda observaciones fuera de la ventana o sin telemetría', () => {
    const db = new DatabaseSync(':memory:');
    const baseInfo = {
        partidoId: 'p2',
        esEnVivo: true,
        telemetriaDisponible: true,
        local: { nombre: 'A', goles: 0, rojas: 0 },
        visitante: { nombre: 'B', goles: 0, rojas: 0 },
        statsL: {},
        statsV: {}
    };
    assert.equal(R.guardarObservacionTelemetria(
        { ...baseInfo, minuto: 8 },
        { minuto: 8, probs: { L: 0.4, E: 0.3, V: 0.3 } },
        null,
        null,
        db
    ), false);
    assert.equal(R.guardarObservacionTelemetria(
        { ...baseInfo, minuto: 55, telemetriaDisponible: false },
        { minuto: 55, probs: { L: 0.4, E: 0.3, V: 0.3 } },
        null,
        null,
        db
    ), false);
    db.close();
});
