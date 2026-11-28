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
const FORMATO = require('../ia/vivo/formato_telegram');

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
        over_asiatico: { linea: 0.5, cuota: 1.90, fuente_cuota: 'bet365_goal_line', libro: 'bet365' },
        dnb_home: { cuota: 1.80, fuente_cuota: 'dutching_1x2', libro: 'bet365' },
        dnb_away: { cuota: 2.10, fuente_cuota: 'dutching_1x2', libro: 'bet365' },
        dx1_home: { cuota: 1.70, fuente_cuota: 'dutching_1x2', libro: 'bet365' },
        dx1_away: { cuota: 2.30, fuente_cuota: 'dutching_1x2', libro: 'bet365' },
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
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dnb_home: { cuota: 1.75, fuente_cuota: 'bet365_ah0', libro: 'bet365' } }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'D1');
    assert.equal(r.seleccion, 'DNB Local FC');
});

test('X1 subcaso A dispara: local pierde por 1, visita con roja, xG +0.45 a favor y presión', () => {
    const estado = estadoBase({ minuto: 60, goles_home: 0, goles_away: 1, xg_home: 1.0, xg_away: 0.6, tiros_area_home: 5, rojas_away: 1, presion_home: true });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dx1_home: { cuota: 1.65, fuente_cuota: 'dutching_1x2', libro: 'bet365' } }));
    assert.equal(r.disparo, true);
    assert.equal(r.regla, 'X1');
    assert.equal(r.subcaso, 'A');
});

test('X1 subcaso B dispara: local pierde por 1 con xG +1.0, área 8, claras 3 y presión (sin roja visita)', () => {
    const estado = estadoBase({ minuto: 70, goles_home: 0, goles_away: 1, xg_home: 1.6, xg_away: 0.6, tiros_area_home: 8, ocasiones_claras_home: 3, rojas_away: 0, presion_home: true });
    const r = MOTOR.evaluarDominioVivo(estado, cuotasBase({ dx1_home: { cuota: 1.85, fuente_cuota: 'dutching_1x2', libro: 'bet365' } }));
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
        cuotasBase({ over_asiatico: null, dnb_home: { cuota: 3.50, fuente_cuota: 'bet365_ah0', libro: 'bet365' }, dnb_away: null, dx1_home: null, dx1_away: null })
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

// ----------------------------------------------------------------------------
// HOTFIX CUOTAS REALES: derivarCuotasMotor3 / enVentanaMotor3
// ----------------------------------------------------------------------------

test('derivarCuotasMotor3: D1 prioriza bet365_ah0 cuando viene en empate', () => {
    const bet365 = {
        proveedor: '5Dollar Live (bet365)',
        H: 2.10, D: 3.10, A: 2.90,
        spreadLinea: 0, spreadLocal: 1.72, spreadVisita: 2.05,
        lineaTotales: null, Over: null, totalesPorLinea: null
    };
    const mezclado = { proveedor: 'DraftKings', H: 2.20, D: 3.00, A: 3.00 };
    const c = MOTOR.derivarCuotasMotor3({ bet365, mezclado, golesHome: 1, golesAway: 1 });
    assert.equal(c.dnb_home.fuente_cuota, 'bet365_ah0');
    assert.equal(c.dnb_home.cuota, 1.72);
    assert.equal(c.dnb_home.libro, 'bet365');
    assert.equal(c.dnb_away.fuente_cuota, 'bet365_ah0');
});

test('derivarCuotasMotor3: D1 fallback dutching 1X2 H=2.80 D=2.90 A=2.80 da ~1.834 y NO 2.00 (de-vig viejo)', () => {
    const mezclado = { proveedor: 'DraftKings', H: 2.80, D: 2.90, A: 2.80 };
    const c = MOTOR.derivarCuotasMotor3({ bet365: null, mezclado, golesHome: 1, golesAway: 1 });
    assert.equal(c.dnb_home.fuente_cuota, 'dutching_1x2');
    assert.equal(c.dnb_home.cuota, 1.834);
    assert.notEqual(c.dnb_home.cuota, 2.0);
    assert.ok(Math.abs(c.dnb_home.cuota - 1.8345) < 0.001);
});

test('derivarCuotasMotor3: proveedor no-bet365 (DraftKings) NO pasa como bet365_goal_line ni bet365_ah0', () => {
    const dk = {
        proveedor: 'DraftKings',
        H: 2.20, D: 3.10, A: 3.00,
        spreadLinea: 0, spreadLocal: 1.90, spreadVisita: 1.90,
        lineaTotales: 2.5, Over: 1.85, Under: 1.95,
        totalesPorLinea: { '2.5': { Over: 1.85, Under: 1.95 } }
    };
    const c = MOTOR.derivarCuotasMotor3({ bet365: dk, mezclado: dk, golesHome: 1, golesAway: 1 });
    assert.equal(c.over_asiatico, null);
    assert.notEqual(c.dnb_home?.fuente_cuota, 'bet365_ah0');
    assert.notEqual(c.dnb_home?.fuente_cuota, 'bet365_goal_line');
});

test('enVentanaMotor3: false en 44 y 75, true en 45 y 74', () => {
    assert.equal(MOTOR.enVentanaMotor3(44), false);
    assert.equal(MOTOR.enVentanaMotor3(45), true);
    assert.equal(MOTOR.enVentanaMotor3(74), true);
    assert.equal(MOTOR.enVentanaMotor3(75), false);
});

// ----------------------------------------------------------------------------
// /vivo solo-lectura: formatearVivoLimpio integra Motor 3 sin Gate ni paper
// ----------------------------------------------------------------------------

function infoVivoBase(extra = {}) {
    return {
        partidoId: 'fx1', ligaId: 'laliga', ligaNombre: 'LaLiga', estado: `55'`, minuto: 55,
        esEnVivo: true, esFinal: false,
        local: { nombre: 'Local FC', goles: 1 }, visitante: { nombre: 'Visita FC', goles: 1 },
        statsL: { expectedGoals: 1.7, totalShots: 12, shotsOnTarget: 6, shotsInsideBox: 8, wonCorners: 5, redCards: 0 },
        statsV: { expectedGoals: 0.9, totalShots: 7, shotsOnTarget: 2, shotsInsideBox: 2, wonCorners: 2, redCards: 0 },
        contextoVivo: { ocasionClaraL: 3, ocasionClaraV: 1, tirosAreaL: 0, tirosAreaV: 0, sharePresionRec10L: 0.5, eventosRec10Total: 0, disponible: false },
        cuotas: { H: 2.80, D: 2.90, A: 2.80, live: { proveedor: 'DraftKings', H: 2.80, D: 2.90, A: 2.80 } },
        corners: { home: 5, away: 2 },
        ...extra
    };
}

test('formatearVivoLimpio: partido que dispara Motor 3 muestra MODO PRUEBA y cuota', async () => {
    const info = infoVivoBase();
    const texto = await FORMATO.formatearVivoLimpio(info, null);
    assert.match(texto, /MODO PRUEBA — NO APOSTAR/);
    assert.match(texto, /D1/);
    assert.match(texto, /1\.834/);
    assert.match(texto, /dutching_1x2/);
    assert.match(texto, /Lectura:/);
    assert.match(texto, /xG/);
    assert.doesNotMatch(texto, /Motor de señales en validación \(Gate RECHAZADO — solo datos en vivo\)/);
});

test('formatearVivoLimpio: partido descartado muestra Sin señal con motivo, no el cartel viejo', async () => {
    const info = infoVivoBase({ minuto: 30, estado: `30'` });
    const texto = await FORMATO.formatearVivoLimpio(info, null);
    assert.match(texto, /Motor 3 \(PRUEBA\): Sin señal —/);
    assert.match(texto, /fuera de ventana/);
    assert.doesNotMatch(texto, /MODO PRUEBA — NO APOSTAR/);
    assert.doesNotMatch(texto, /Motor de señales en validación \(Gate RECHAZADO — solo datos en vivo\)/);
});
