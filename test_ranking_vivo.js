'use strict';

/**
 * Tests de los arreglos del 28-11:
 * 1. Ranking en vivo: usa cuotas del feed live; jamás mezcla probabilidad live
 *    con precio pre-partido (era el origen del EV +235 pct).
 * 2. Tres preguntas previa: sin cuotas de mercado y con muestra insuficiente,
 *    la lectura direccional se degrada a "Sin señal clara" en vez de inventar.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./ia/ranking_jugadas');
const PREVIA = require('./ia/vivo/selector_previa');
const IA = require('./ia/vivo/ia_tiempo_real');

function analisisVivo() {
    return {
        info: {
            partidoId: 'v1',
            ligaId: 'esp.1',
            ligaNombre: 'LaLiga',
            esEnVivo: true,
            minuto: 52,
            telemetriaDisponible: true,
            local: { nombre: 'Real Betis', goles: 0 },
            visitante: { nombre: 'Rayo Vallecano', goles: 0 },
            // Cuotas PRE (apertura): under 1.5 = 5.50 era el precio que contaminaba el EV
            cuotas: {
                H: 1.83, D: 3.10, A: 4.60,
                lineaTotales: 2.5, Over: 1.44, Under: 2.75,
                totalesPorLinea: {
                    '1.5': { Over: 1.17, Under: 5.50 },
                    '2.5': { Over: 1.44, Under: 2.75 },
                    '3.5': { Over: 1.96, Under: 1.73 }
                },
                live: {
                    H: 1.55, D: 2.90, A: 6.50,
                    lineaTotales: 1.5, Over: 2.30, Under: 1.55,
                    totalesPorLinea: {
                        '1.5': { Over: 2.30, Under: 1.55 }
                    }
                }
            }
        },
        estado: {
            minuto: 52,
            probs: { L: 0.42, E: 0.33, V: 0.25, under15: 0.61, under25: 0.85, under35: 0.95 }
        },
        seleccion: { operar: false, decision: 'VETADO POR IA', jugada: null, inclinacion: null }
    };
}

test('vivo: el ranking usa la cuota live, no la pre-partido', () => {
    const r = R.construirRanking(analisisVivo());
    const u15 = r.candidatos.find(c => c.clave === 'UNDER_1.5');
    assert.ok(u15, 'UNDER_1.5 debe aparecer');
    assert.equal(u15.cuota, 1.55, 'debe usar el precio live 1.55, no el pre 5.50');
    assert.ok(u15.ev <= 0.5, `EV sano (${u15.ev}), nunca +235 pct`);
    const l = r.candidatos.find(c => c.clave === 'L');
    assert.equal(l.cuota, 1.55, '1X2 también sale del feed live');
});

test('vivo: sin precio live para una línea → sin cuota, jamás cae al pre', () => {
    const r = R.construirRanking(analisisVivo());
    const u35 = r.candidatos.find(c => c.clave === 'UNDER_3.5');
    assert.ok(u35, 'UNDER_3.5 debe aparecer como candidato');
    assert.equal(u35.cuota, null, 'el feed live no trae la línea 3.5 → sin cuota (no la pre 1.73)');
    assert.equal(u35.ev, null, 'sin cuota no se fabrica EV');
});

test('vivo sin feed live y avanzado el partido: no usa precios pre obsoletos', () => {
    const a = analisisVivo();
    a.info.cuotas.live = null;
    const r = R.construirRanking(a);
    const u15 = r.candidatos.find(c => c.clave === 'UNDER_1.5');
    assert.equal(u15.cuota, null, 'min 52 sin live → sin cuota, no la apertura 5.50');
});

test('vivo: feed live congelado (repite la línea pre ya con goles) se descarta', () => {
    const a = analisisVivo();
    a.info.local.goles = 1;
    a.info.visitante.goles = 1;
    a.info.cuotas.live = { H: 1.83, D: 3.10, A: 4.60 }; // idéntico al pre
    const r = R.construirRanking(a);
    const l = r.candidatos.find(c => c.clave === 'L');
    assert.equal(l.cuota, null, 'live 1X2 congelada con goles → sin cuota');
});

test('previa: el ranking sigue resolviendo con el precio pre (sin regresión)', () => {
    const a = analisisVivo();
    a.info.esEnVivo = false;
    a.info.minuto = 0;
    delete a.info.cuotas.live;
    const r = R.construirRanking(a);
    const u15 = r.candidatos.find(c => c.clave === 'UNDER_1.5');
    assert.equal(u15.cuota, 5.50, 'en previa la cuota pre es la válida');
});

test('tres preguntas: favorito con 1 PJ y sin cuotas se degrada a sin señal', () => {
    const r = PREVIA.resumenTresPreguntasPrevia({
        info: { local: { nombre: 'Charleville' }, visitante: { nombre: 'Reims' } },
        estado: {
            probs: { L: 0.46, E: 0.28, V: 0.26, btts: 0.55, over25: 0.55 },
            lambdaBaseL: 1.42, lambdaBaseV: 1.13
        },
        formaL: { pj: 1, gfMedio: 2, gcMedio: 0 },
        formaV: { pj: 10, gfMedio: 1.27, gcMedio: 1.16 }
    });
    assert.match(r.quienGana, /Sin señal clara/);
    assert.match(r.quienGana, /1 PJ/);
    assert.equal(r.marFT, '1-1');
    assert.match(r.htTexto, /Sin señal clara en 1T/);
});

test('tres preguntas: favorito anclado por cuotas reales se mantiene aunque falte forma', () => {
    const r = PREVIA.resumenTresPreguntasPrevia({
        info: {
            local: { nombre: 'Hamburg' }, visitante: { nombre: 'Bayern' },
            cuotas: { H: 7.5, D: 5.5, A: 1.364 }
        },
        estado: {
            probs: { L: 0.08, E: 0.22, V: 0.70, btts: 0.57, over25: 0.68 },
            lambdaBaseL: 1.0, lambdaBaseV: 2.14
        },
        formaL: { pj: 10, gfMedio: 1.3, gcMedio: 1.74 },
        formaV: { pj: 0, gfMedio: null, gcMedio: null, formaDesconocida: true }
    });
    assert.match(r.quienGana, /Favorito claro Bayern/);
});

test('tres preguntas: sin muestra y sin cuotas, BTTS no opina SÍ ni NO', () => {
    const r = PREVIA.resumenTresPreguntasPrevia({
        info: { local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        estado: {
            probs: { L: 0.30, E: 0.30, V: 0.40, btts: 0.80, over25: 0.70 },
            lambdaBaseL: 1.6, lambdaBaseV: 1.5
        },
        formaL: { pj: 1, gfMedio: 3, gcMedio: 1 },
        formaV: { pj: 2, gfMedio: 2, gcMedio: 1 }
    });
    assert.match(r.bttsTexto, /Sin señal clara/);
});

test('formateo previa: la inclinación ya no se presenta como JUGADA PRE-PARTIDO', () => {
    const html = PREVIA.formatearAnalisisPrevia({
        esPrevia: true,
        info: { partidoId: 'INC_1', ligaId: 'esp.1', ligaNombre: 'LaLiga', estado: 'Programado', local: { nombre: 'Club A' }, visitante: { nombre: 'Club B' } },
        estado: { probs: { L: 0.35, E: 0.30, V: 0.35 }, lambdaBaseL: 1.0, lambdaBaseV: 1.1 },
        seleccion: { operar: false, decision: 'PREVIA SIN VALOR REAL', inclinacion: { jugadaLimpia: 'Club B o Empate (X2)' } }
    });
    assert.doesNotMatch(html, /JUGADA PRE-PARTIDO/);
    assert.match(html, /Inclinación del modelo \(no recomendada\):<\/b> Club B o Empate \(X2\)/);
    assert.match(html, /Recomendada: <b>SIN JUGADA<\/b>/);
});

test('formateo previa: forma con fallo de red se muestra como no disponible, no 0 PJ', () => {
    const html = PREVIA.formatearAnalisisPrevia({
        esPrevia: true,
        info: { partidoId: 'FND_1', ligaId: 'esp.1', ligaNombre: 'LaLiga', estado: 'Programado', local: { nombre: 'Bayern' }, visitante: { nombre: 'Hamburg' } },
        estado: { probs: { L: 0.30, E: 0.30, V: 0.40 }, lambdaBaseL: 1.0, lambdaBaseV: 1.1 },
        formaL: { pj: 0, gfMedio: null, gcMedio: null, formaDesconocida: true },
        formaV: { pj: 10, gfMedio: 1.3, gcMedio: 1.74 },
        seleccion: { operar: false, decision: 'PREVIA SIN VALOR REAL' }
    });
    assert.match(html, /Bayern \(forma no disponible\)/);
    assert.doesNotMatch(html, /Bayern \(0 PJ/);
    assert.match(html, /Hamburg \(10 PJ: 1\.3 GF\/1\.74 GC\)/);
});

// ---------------------------------------------------------------------------
// Dossier IA: MiMo juzga con TODA la información
// ---------------------------------------------------------------------------

function analisisIA() {
    return {
        info: {
            partidoId: 'ia1', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            esEnVivo: true, minuto: 78, telemetriaDisponible: true,
            estado: "78'",
            local: { nombre: 'Real Betis', goles: 0 },
            visitante: { nombre: 'Rayo Vallecano', goles: 1 },
            cuotas: {
                H: 1.83, D: 3.10, A: 4.60,
                lineaTotales: 2.5, Over: 1.44, Under: 2.75,
                totalesPorLinea: { '1.5': { Over: 5.50, Under: 1.09 }, '2.5': { Over: 1.44, Under: 2.75 } },
                live: {
                    H: 6.50, D: 4.20, A: 1.55,
                    lineaTotales: 1.5, Over: 1.91, Under: 1.91,
                    totalesPorLinea: { '1.5': { Over: 1.91, Under: 1.91 } }
                }
            }
        },
        estado: { minuto: 78, golesActuales: 1, probs: { L: 0.12, E: 0.22, V: 0.66, under15: 0.66, over25: 0.40 } },
        seleccion: { operar: false, decision: 'SIN JUGADA', jugada: null, candidatosTop: [], candidatosTodos: [] }
    };
}

test('dossier IA: promueve candidatos EV+ con cuota real que el selector no aprobó', () => {
    const a = analisisIA();
    const n = IA.promoverCandidatosRanking(a, true);
    assert.equal(n, 2, 'UNDER_1.5 (EV +26 pct) y V (EV +2.3 pct) deben promoverse');
    const u15 = a.seleccion.candidatosTodos.find(c => c.clave === 'UNDER_1.5');
    assert.ok(u15, 'UNDER_1.5 promovido');
    assert.equal(u15.cuota, 1.91);
    assert.ok(u15.ev > 0.25);
    assert.equal(u15.origenRanking, true);
    assert.ok(a.seleccion.candidatosTodos.find(c => c.clave === 'V'), 'V con cuota live 1.55 promovido');
    // L (EV negativo) y OVER_2.5 (sin precio live) no deben entrar
    assert.ok(!a.seleccion.candidatosTodos.find(c => c.clave === 'L'));
    assert.ok(!a.seleccion.candidatosTodos.find(c => c.clave === 'OVER_2.5'));
    // idempotente: segunda pasada no duplica
    assert.equal(IA.promoverCandidatosRanking(a, true), 0);
});

test('dossier IA: la lista de candidatos que recibe MiMo incluye el EV+ promovido', () => {
    const a = analisisIA();
    const d = IA.construirDossierTiempoReal(a, true);
    const u15 = (d.candidatos || []).find(c => c.clave === 'UNDER_1.5');
    assert.ok(u15, 'UNDER_1.5 debe estar en dossier.candidatos');
    assert.equal(u15.cuota, 1.91);
    assert.equal(u15.aprobadoModelo, false, 'marcado como no aprobado por el modelo');
});

test('dossier IA: si MiMo veta, la jugada EV+ queda como jugadaVetada para medirse', () => {
    const a = analisisIA();
    IA.promoverCandidatosRanking(a, true);
    const ok = IA.aplicarDecisionIA(a, { id: 'ia1', operar: false, razon: 'riesgo de contra' }, true);
    assert.ok(ok);
    assert.equal(a.seleccion.decision, 'VETADO POR IA EN TIEMPO REAL');
    assert.equal(a.seleccion.jugadaVetada?.clave, 'UNDER_1.5', 'el mejor EV del pool es el promovido');
});

test('dossier IA: si MiMo aprueba y el rescate está deshabilitado, lo dice sin maquillaje', () => {
    const a = analisisIA();
    IA.promoverCandidatosRanking(a, true);
    const ok = IA.aplicarDecisionIA(a, { id: 'ia1', operar: true, claveElegida: 'UNDER_1.5', razon: 'precio mal calibrado' }, true);
    assert.ok(ok);
    assert.equal(a.seleccion.operar, false, 'el modo veto no se salta');
    assert.equal(a.seleccion.decision, 'MANTENIDO FUERA POR MODELO (RESCATE IA DESHABILITADO)');
    assert.match(a.seleccion.razonIA, /MiMo propuso UNDER_1\.5/);
});
