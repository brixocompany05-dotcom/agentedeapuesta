'use strict';

/**
 * Tests del MOTOR 3 · DOMINIO REAL DE CANCHA (paper)
 * ==================================================
 * Cubre: disparo positivo de G1/D1/X1 (subcasos A y B), rechazos por
 * minuto > 74, partido 2-0, telemetría faltante, cuota fuera de rango,
 * liquidación exacta de DNB push y Over asiático .25/.75.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const MOTOR = require('../scripts/motor3_dominio_vivo');

function estadoBase(extra = {}) {
    return {
        fixture_id: 'f1', liga: 'Liga Test', home: 'Local FC', away: 'Visita FC',
        minuto: 60, goles_home: 1, goles_away: 1,
        xg_home: 1.4, xg_away: 0.6,
        tiros_area_home: 7, tiros_area_away: 3,
        ocasiones_claras_home: 3, ocasiones_claras_away: 1,
        rojas_home: 0, rojas_away: 0,
        presion_home: true, presion_away: false,
        ...extra
    };
}

function cuotasBase(extra = {}) {
    return {
        over_asiatico: { linea: 0.5, cuota: 1.90 },
        dnb_home: 1.80, dnb_away: 2.10,
        dx1_home: 1.70, dx1_away: 2.30,
        ...extra
    };
}

// ----------------------------------------------------------------------------
// DISPAROS POSITIVOS
// ----------------------------------------------------------------------------

test('G1 dispara: minuto en ventana, marcador ajustado, xG sobra, área 10+, claras 2+, presión y cuota ok', () => {
    const estado = estadoBase({ minuto: 65, goles_home: 0, goles_away: 0, xg_home: 1.2, xg_away: 0.3, tiros_area_home: 6, tiros_area_away: 4 });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ over_asiatico: { linea: 0.5, cuota: 1.85 } }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'G1');
    assert.equal(r.cuota, 1.85);
    assert.equal(r.linea, 0.5);
});

test('G1 dispara con línea +0.75', () => {
    const estado = estadoBase({ minuto: 58, goles_home: 1, goles_away: 1, xg_home: 2.2, xg_away: 1.2, tiros_area_home: 7, tiros_area_away: 3 });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ over_asiatico: { linea: 0.75, cuota: 2.10 } }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'G1');
    assert.equal(r.linea, 0.75);
});

test('D1 dispara: empate 1-1, dominio local claro (xG +0.8, área 8 vs 2, claras +2, sin rojas)', () => {
    const estado = estadoBase({ minuto: 55, goles_home: 1, goles_away: 1, xg_home: 1.7, xg_away: 0.9, tiros_area_home: 8, tiros_area_away: 2, ocasiones_claras_home: 3, ocasiones_claras_away: 1, rojas_home: 0 });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dnb_home: 1.75 }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'D1');
    assert.equal(r.seleccion, 'DNB Local FC');
});

test('X1 subcaso A dispara: local pierde por 1, visita con roja, xG +0.45 a favor y presión', () => {
    const estado = estadoBase({ minuto: 60, goles_home: 0, goles_away: 1, xg_home: 1.0, xg_away: 0.6, tiros_area_home: 5, rojas_away: 1, presion_home: true });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dx1_home: 1.65 }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'X1');
    assert.equal(r.subcaso, 'A');
});

test('X1 subcaso B dispara: local pierde por 1 con xG +1.0, área 8, claras 3 y presión (sin roja visita)', () => {
    const estado = estadoBase({ minuto: 70, goles_home: 0, goles_away: 1, xg_home: 1.6, xg_away: 0.6, tiros_area_home: 8, ocasiones_claras_home: 3, rojas_away: 0, presion_home: true });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dx1_home: 1.85 }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'X1');
    assert.equal(r.subcaso, 'B');
});

// ----------------------------------------------------------------------------
// RECHAZOS
// ----------------------------------------------------------------------------

test('rechazo: minuto 76 > 74', () => {
    const r = MOTOR.evaluarDominioVivo(estadoBase({ minuto: 76 }), cuotasBase());
    assert.equal(r.disparo, false);
    assert.match(r.motivo, /74/);
});

test('rechazo: partido 2-0 (|diff| >= 2)', () => {
    const r = MOTOR.evaluarDominioVivo(estadoBase({ goles_home: 2, goles_away: 0 }), cuotasBase());
    assert.equal(r.disparo, false);
    assert.match(r.motivo, /diff/);
});

test('rechazo: telemetría faltante (sin xG real)', () => {
    const estado = estadoBase({ xg_home: null, xg_away: null });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase());
    assert.equal(r.disparo, false);
    assert.match(r.motivo, /telemetría faltante/);
});

test('rechazo: telemetría faltante (sin tiros al área reales)', () => {
    const estado = estadoBase({ tiros_area_home: null, tiros_area_away: null });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase());
    assert.equal(r.disparo, false);
    assert.match(r.motivo, /tiros al área/);
});

test('rechazo: cuota fuera de rango (Over 1.40 < 1.55 con resto sin cuota)', () => {
    const r1 = MOTOR.evaluarDominioVivo(estadoBase({ minuto: 65, goles_home: 0, goles_away: 0 }), cuotasBase({ over_asiatico: { linea: 0.5, cuota: 1.40 }, dnb_home: null, dnb_away: null, dx1_home: null, dx1_away: null }));
    assert.equal(r1.disparo, false);
    const r2 = MOTOR.evaluarDominioVivo(
        estadoBase({ minuto: 55, goles_home: 1, goles_away: 1, xg_home: 1.7, xg_away: 0.9, tiros_area_home: 8, tiros_area_away: 2, ocasiones_claras_home: 3, ocasiones_claras_away: 1 }),
        cuotasBase({ over_asiatico: null, dnb_home: 3.50, dnb_away: null, dx1_home: null, dx1_away: null })
    );
    assert.equal(r2.disparo, false);
});

test('rechazo: sin cuota live real para el mercado (over_asiatico ausente)', () => {
    const r = MOTOR.evaluarDominioVivo(estadoBase({ minuto: 65, goles_home: 0, goles_away: 0 }), cuotasBase({ over_asiatico: null, dnb_home: null, dnb_away: null, dx1_home: null, dx1_away: null }));
    assert.equal(r.disparo, false);
});

// ----------------------------------------------------------------------------
// LIQUIDACIÓN
// ----------------------------------------------------------------------------

function senalG1(lineaRel, disparoHome, disparoAway, cuota) {
    return {
        regla: 'G1', mercado: 'Over Asiático (goles)', seleccion: 'Over',
        linea: lineaRel, cuota,
        marcador_disparo: { home: disparoHome, away: disparoAway }
    };
}

test('liquidación G1 línea +0.5 (abs 2.5): final 3-0 → GANADA; final 1-1 → PERDIDA', () => {
    const liqG = MOTOR.liquidarSenalMotor3(senalG1(0.5, 2, 0, 1.90), { home: 3, away: 0 });
    assert.equal(liqG.resultado, 'GANADA');
    assert.equal(liqG.profit_u, 0.9);
    const liqP = MOTOR.liquidarSenalMotor3(senalG1(0.5, 2, 0, 1.90), { home: 1, away: 1 });
    assert.equal(liqP.resultado, 'PERDIDA');
    assert.equal(liqP.profit_u, -1);
});

test('liquidación DNB: empate exacto = PUSH 0.0', () => {
    const senal = { regla: 'D1', mercado: 'DNB local', seleccion: 'DNB Local', linea: null, cuota: 1.80, marcador_disparo: { home: 1, away: 1 } };
    const liq = MOTOR.liquidarSenalMotor3(senal, { home: 1, away: 1 });
    assert.equal(liq.resultado, 'PUSH');
    assert.equal(liq.profit_u, 0);
});

test('liquidación Over asiático .75 (abs 2.75): final 3 → MEDIA_GANADA (mitad 2.5 gana, mitad 3.0 push)', () => {
    // disparo 2-0 (total 2) + línea 0.75 → abs 2.75; final total 3
    const liq = MOTOR.liquidarSenalMotor3(senalG1(0.75, 2, 0, 1.90), { home: 2, away: 1 });
    assert.equal(liq.resultado, 'MEDIA_GANADA');
    assert.equal(liq.profit_u, +(0.9 / 2).toFixed(4));
});

test('liquidación Over asiático .25 (abs 2.25): final 2 → MEDIA_PERDIDA (mitad 2.0 push, mitad 2.5 pierde)', () => {
    // disparo 2-0 (total 2) + línea 0.25 → abs 2.25; final total 2
    const liq = MOTOR.liquidarSenalMotor3(senalG1(0.25, 2, 0, 1.90), { home: 2, away: 0 });
    assert.equal(liq.resultado, 'MEDIA_PERDIDA');
    assert.equal(liq.profit_u, -0.5);
});

test('liquidación línea entera de totales con emate exacto = PUSH', () => {
    // disparo 2-0 (total 2) + línea 1.0 → abs 3.0; final total 3 → push
    const liq = MOTOR.liquidarSenalMotor3(senalG1(1.0, 2, 0, 1.90), { home: 3, away: 0 });
    assert.equal(liq.resultado, 'PUSH');
    assert.equal(liq.profit_u, 0);
});

test('liquidación DNB: victoria local = GANADA; derrota local = PERDIDA', () => {
    const senal = { regla: 'D1', mercado: 'DNB local', seleccion: 'DNB Local', linea: null, cuota: 1.75, marcador_disparo: { home: 1, away: 1 } };
    const ganada = MOTOR.liquidarSenalMotor3(senal, { home: 2, away: 1 });
    assert.equal(ganada.resultado, 'GANADA');
    assert.equal(ganada.profit_u, 0.75);
    const perdida = MOTOR.liquidarSenalMotor3(senal, { home: 0, away: 1 });
    assert.equal(perdida.resultado, 'PERDIDA');
    assert.equal(perdida.profit_u, -1);
});
