'use strict';

// La suite prueba la lógica pura de tickets; el bloqueo por gate se testea aparte.
process.env.PERMITIR_APUESTAS_SIN_GATE = '1';
process.env.IA_PERMITIR_CAMBIOS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
// Ledger aislado: evita carreras con el archivo real y entre archivos de test.
process.env.MIMO_LEDGER_PATH = path.join(os.tmpdir(), `agente-test-ledger-${process.pid}.json`);

const VIVO = require('./ia/vivo_global');
const ODDS = require('./ia/odds_feed');
const CON = require('./ia/conocimiento_vivo');
const MC = require('./ia/memoria_casos');
const AF = require('./analitica_futbol');
const CENT = require('./centinela_quant');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');

test('todos los módulos cargan sin referencias rotas a ticket_system o bankroll_engine', () => {
    assert.equal(typeof VIVO.resolverConsultaEnVivo, 'function');
    assert.equal(typeof CON.evaluarJugadaReal, 'function');
    assert.equal(typeof AF.procesarConsulta, 'function');
    assert.equal(typeof CENT.responderEnVivo, 'function');
    assert.doesNotThrow(() => require('./ia/llm_cliente'));
    assert.doesNotThrow(() => require('./ia/vivo/banca_kelly'));
    assert.doesNotThrow(() => require('./ia/vivo/armador_tickets'));
    assert.doesNotThrow(() => require('./ia/mercados'));
});

test('rechaza partidos que NO están en vivo', () => {
    const sel = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: '1', ligaNombre: 'Test', minuto: 0, estado: '15:00',
            esEnVivo: false, esFinal: false, telemetriaDisponible: false,
            local: { nombre: 'Barca', goles: 0, rojas: 0 },
            visitante: { nombre: 'Madrid', goles: 0, rojas: 0 }
        },
        estado: VIVO.calcularEstadoEnVivo({
            minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
            lambdaBaseL: 1.5, lambdaBaseV: 1.2, rho: -0.05
        })
    });
    assert.equal(sel.operar, false);
    assert.match(sel.decision, /NO ESTÁ EN VIVO/);
});

test('rechaza partidos en vivo sin telemetría a partir del min 10 (no adivina a ciegas)', () => {
    const info = {
        partidoId: '2', ligaNombre: 'Liga Amistosa', minuto: 35, estado: "35'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: false,
        local: { nombre: 'Equipo A', goles: 0, rojas: 0 },
        visitante: { nombre: 'Equipo B', goles: 0, rojas: 0 }
    };
    const estado = VIVO.calcularEstadoEnVivo({
        minuto: 35, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.4, lambdaBaseV: 1.1, rho: 0
    });
    const sel = VIVO.seleccionarJugadaEnVivo({ info, estado });
    assert.equal(sel.operar, false);
    assert.match(sel.decision, /SIN ESTADÍSTICAS/);
});

test('veto por tarjeta roja y posesión estéril, más bloqueo en descuento (>=84)', () => {
    const baseInfo = {
        partidoId: '3', ligaNombre: 'Liga Test', minuto: 55, estado: "55'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Rojo FC', goles: 0, rojas: 1 },
        visitante: { nombre: 'Azul FC', goles: 0, rojas: 0 }
    };
    // Local tiene roja pero tuvo posesión estéril (68% con 1 tiro al arco)
    const estado = VIVO.calcularEstadoEnVivo({
        minuto: 55, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 7, corners: 3, possessionPct: 68, saves: 1, redCards: 1 },
        statsV: { shotsOnTarget: 1, totalShots: 4, corners: 2, possessionPct: 32, saves: 1, redCards: 0 },
        rojasLocal: 1, rojasVisita: 0, telemetriaDisponible: true,
        lambdaBaseL: 1.5, lambdaBaseV: 1.1, rho: -0.05
    });
    assert.equal(estado.posesionEsterilL, true);
    const sel = VIVO.seleccionarJugadaEnVivo({ info: baseInfo, estado });
    if (sel.operar && sel.jugada) {
        assert.notEqual(sel.jugada.clave, 'L');
        assert.notEqual(sel.jugada.clave, 'PROX_GOL_L');
    }

    // Minuto 85 bloquea entrada nueva
    const selTarde = VIVO.seleccionarJugadaEnVivo({
        info: { ...baseInfo, minuto: 85, estado: "85'", local: { nombre: 'Rojo FC', goles: 1, rojas: 0 } },
        estado: { ...estado, minuto: 85 }
    });
    assert.equal(selTarde.operar, false);
});

test('produce probabilidades y lambdas distintas según forma y presión real (no estático 42.8/26.6/30.6)', () => {
    const fFuerte = { pj: 10, gfMedio: 2.3, gcMedio: 0.7 };
    const fDebil = { pj: 10, gfMedio: 0.6, gcMedio: 2.1 };
    const base1 = VIVO.estimarFuerzaBase({ ligaId: 'liga.cualquiera', local: 'A', visita: 'B', formaL: fFuerte, formaV: fDebil });
    const base2 = VIVO.estimarFuerzaBase({ ligaId: 'liga.cualquiera', local: 'C', visita: 'D', formaL: fDebil, formaV: fFuerte });
    assert.ok(base1.lambdaBaseL > base2.lambdaBaseL);
    assert.ok(base2.lambdaBaseV > base1.lambdaBaseV);

    const est = VIVO.calcularEstadoEnVivo({
        minuto: 38, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 7, totalShots: 14, corners: 6, possessionPct: 60, saves: 0, redCards: 0 },
        statsV: { shotsOnTarget: 0, totalShots: 2, corners: 1, possessionPct: 40, saves: 6, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: base1.lambdaBaseL, lambdaBaseV: base1.lambdaBaseV, rho: base1.rho
    });
    const info = {
        partidoId: '999', ligaNombre: 'Primera Division', minuto: 38, estado: "38'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Equipo Dominante', goles: 0, rojas: 0 },
        visitante: { nombre: 'Equipo Encerrado', goles: 0, rojas: 0 }
    };
    const sel = VIVO.seleccionarJugadaEnVivo({ info, estado: est, formaL: fFuerte, formaV: fDebil });
    assert.equal(sel.operar, true);
    assert.ok(sel.jugada);

    const salida = VIVO.formatearAnalisisEnVivo({ info, estado: est, seleccion: sel });
    assert.equal(/%/.test(salida), false, 'No debe mostrar porcentajes');
    assert.equal(/@\d/.test(salida), false, 'No debe inventar cuotas');
    assert.equal(/\/anotar|\/confirmar|bankroll|monto|capital|ticket_borrador/i.test(salida), false, 'No debe mencionar tickets ni montos');
});

test('conocimiento_vivo evalúa Próximo Gol, 1X2, DNB, Over/Under y eventos ESPN correctamente', () => {
    // Caso 1: Próximo Gol Local cuando iban 1-0 y termina 2-0 -> GANADA
    assert.equal(CON.evaluarJugadaReal({
        clave: 'PROX_GOL_L', mercado: 'Próximo Gol: Barca', local: 'Barca', visita: 'Madrid',
        gL: 2, gV: 0, golesAlMomento: { local: 1, visita: 0 }
    }), 'GANADA');

    // Caso 2: Ambos anotan después (1-0 -> 2-1); usar summary mock para resolver quién marcó el 2do gol
    const scorer = CON.extraerProximoGolScorerDeSummary({
        header: {
            competitions: [{
                details: [
                    { scoringPlay: true, clock: { value: 600 }, team: { id: 'L1' } },
                    { scoringPlay: true, clock: { value: 2400 }, team: { id: 'V1' } },
                    { scoringPlay: true, clock: { value: 3600 }, team: { id: 'L1' } }
                ]
            }]
        }
    }, 'L1', 'V1', { local: 1, visita: 0 });
    assert.equal(scorer, 'visitante');
    assert.equal(CON.evaluarJugadaReal({
        clave: 'PROX_GOL_L', mercado: 'Próximo Gol: Barca', local: 'Barca', visita: 'Madrid',
        gL: 2, gV: 1, golesAlMomento: { local: 1, visita: 0 }, proximoGolScorer: scorer
    }), 'PERDIDA');

    // Caso 3: Over / Under / DNB
    assert.equal(CON.evaluarJugadaReal({ clave: 'OVER_2.5', mercado: 'Más de 2.5 Goles', gL: 2, gV: 1 }), 'GANADA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'UNDER_2.5', mercado: 'Menos de 2.5 Goles', gL: 1, gV: 1 }), 'GANADA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'DNB_L', mercado: 'Barca (DNB)', local: 'Barca', visita: 'Madrid', gL: 1, gV: 1 }), 'PUSH');

    const resumen = CON.formatearResumenAprendizaje();
    assert.match(resumen, /APRENDIZAJE/i);
});

test('coincideNombre empareja alias, abreviaciones y typos sin ReferenceError', () => {
    assert.equal(VIVO.coincideNombre('Barca', 'Barcelona'), true);
    assert.equal(VIVO.coincideNombre('Mozambique', 'Mozambique'), true);
    assert.equal(VIVO.coincideNombre('Real Madrd', 'Real Madrid'), true);
    assert.equal(VIVO.coincideNombre('Arsenal', 'Chelsea'), false);
    assert.equal(VIVO.esPreguntaConversacionalSinEquipo(VIVO.norm('que partido hay hoy en vivo')), true);
    assert.equal(VIVO.esPreguntaConversacionalSinEquipo(VIVO.norm('por que dices eso?')), true);
    assert.equal(VIVO.esPreguntaConversacionalSinEquipo(VIVO.norm('barca vs madrid')), false);
});

test('procesarConsulta responde /start con el panel de 3 comandos sin tickets ni montos', async () => {
    const rStart = await AF.procesarConsulta('/start', []);
    assert.equal(/\/anotar|\/confirmar|\/tickets|\/bankroll|\/monto/i.test(rStart), false);
    assert.match(rStart, /\/partidos/);
    assert.match(rStart, /\/vivo/);
    assert.match(rStart, /\/historial/);
    assert.doesNotMatch(rStart, /\/paper|\/ticket|\/banca/);
});

test('memoria_casos calcula deltas recientes (wonCorners), cierra casos, recupera similares (RAG) y valida walk-forward en SQLite en memoria', () => {
    const dbMem = new DatabaseSync(':memory:');
    MC.asegurarTablaObservaciones(dbMem);

    // 1. Delta reciente con wonCorners
    MC.guardarObservacionVivo({
        partidoId: 'P_DELTA', ligaId: 'test', ligaNombre: 'Test', local: 'L', visita: 'V',
        minuto: 30, golesL: 0, golesV: 0,
        statsL: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 50, saves: 1, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 50, saves: 1, redCards: 0 }
    }, dbMem);

    const delta = MC.calcularDeltaReciente('P_DELTA', 45,
        { shotsOnTarget: 5, totalShots: 9, wonCorners: 4 },
        { shotsOnTarget: 1, totalShots: 3, wonCorners: 1 },
        dbMem
    );
    assert.equal(delta.disponible, true);
    assert.equal(delta.deltaMin, 15);
    assert.equal(delta.deltaSotL, 4);
    assert.equal(delta.deltaCorL, 3);

    // 2. Poblar 32 partidos cerrados para RAG + walk-forward (con señal real en sot/deltas)
    const existiaModelo = fs.existsSync(MC.RUTA_MODELO_VIVO);
    const backupModelo = existiaModelo ? fs.readFileSync(MC.RUTA_MODELO_VIVO, 'utf8') : null;
    try {
        for (let i = 0; i < 32; i++) {
            const pid = `HIST_${i}`;
            const hayGol = i % 2 === 0;
            for (const min of [35, 58]) {
                MC.guardarObservacionVivo({
                    partidoId: pid, ligaId: 'test', ligaNombre: 'Test', local: 'A', visita: 'B',
                    fecha: new Date(Date.UTC(2026, 0, 1 + i, 12, min)).toISOString(),
                    minuto: min, golesL: 0, golesV: 0,
                    statsL: { shotsOnTarget: hayGol ? 6 : 1, totalShots: hayGol ? 12 : 3, wonCorners: hayGol ? 5 : 1, possessionPct: 55, saves: 1, redCards: 0 },
                    statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 45, saves: 2, redCards: 0 },
                    delta: { deltaMin: 15, deltaSotL: hayGol ? 3 : 0, deltaSotV: 0, deltaShotsL: 5, deltaShotsV: 1, deltaCorL: 2, deltaCorV: 0 },
                    lambdaBaseL: 1.5, lambdaBaseV: 1.0, lambdaVivoL: hayGol ? 2.2 : 0.7, lambdaVivoV: 0.8,
                    jugadaClave: hayGol ? 'PROX_GOL_L' : 'UNDER_1.5',
                    jugadaMercado: hayGol ? 'Próximo Gol: A' : 'Menos de 1.5 Goles'
                }, dbMem);
            }
            const cRes = MC.cerrarObservacionesPartido({
                partidoId: pid, local: 'A', visita: 'B',
                gL: hayGol ? 1 : 0, gV: 0, dbOverride: dbMem
            });
            assert.equal(cRes.cerradas, 2);
        }

        const sim = MC.buscarCasosSimilares({
            minuto: 56, gL: 0, gV: 0, sotL: 5, sotV: 1, corL: 5, corV: 1, rojasL: 0, rojasV: 0, deltaSotL: 3, deltaSotV: 0
        }, 10, dbMem);
        assert.ok(sim.totalSimilares >= 5);
        assert.match(sim.resumenTexto, /Experiencia previa/);

        const wf = MC.entrenarWalkForward(dbMem);
        assert.equal(wf.entrenado, true);
        assert.equal(wf.validadoWalkForward, true);
        assert.ok(wf.logLossOutOfSample < wf.logLossBaseline);
    } finally {
        if (existiaModelo) fs.writeFileSync(MC.RUTA_MODELO_VIVO, backupModelo, 'utf8');
        else if (fs.existsSync(MC.RUTA_MODELO_VIVO)) fs.unlinkSync(MC.RUTA_MODELO_VIVO);
    }
});

test('firebase_sync sanitiza documentos, protege IDs y se desactiva automáticamente en node --test', () => {
    const FB = require('./ia/firebase_sync');
    assert.equal(FB.syncDeshabilitado(), true);
    assert.equal(FB.docIdSeguro('a/b\\c'), 'a_b_c');
    assert.equal(FB.docIdSeguro('..'), 'item');
    const clean = FB.sanitizarDoc({
        a: 1,
        b: Number.NaN,
        c: undefined,
        d: Infinity,
        'con.punto': { nested: [1, undefined, 2] }
    });
    assert.equal(clean.a, 1);
    assert.equal(clean.b, null);
    assert.equal('c' in clean, false);
    assert.equal(clean.d, null);
    assert.deepEqual(clean.con_punto, { nested: [1, null, 2] });

    const prevJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    try {
        process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: 'demo-render', client_email: 'a@b.iam.gserviceaccount.com' });
        const cred = FB.cargarCredencial();
        assert.equal(cred.credJson.project_id, 'demo-render');
        assert.equal(cred.origen, 'env:FIREBASE_SERVICE_ACCOUNT_JSON');
    } finally {
        if (prevJson === undefined) delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
        else process.env.FIREBASE_SERVICE_ACCOUNT_JSON = prevJson;
    }
});

test('ancla fuerza base a cuotas reales, frena falsas señales 0-0 tempranas y veta equipos bajo asedio', () => {
    // 1. Forma inflada sin cuotas está acotada y con cuotas reales sigue al mercado
    const baseConCuotas = VIVO.estimarFuerzaBase({
        ligaId: 'friendly',
        local: 'Local',
        visita: 'Visita',
        formaL: { pj: 10, gfMedio: 3.6, gcMedio: 0.5 },
        formaV: { pj: 10, gfMedio: 2.9, gcMedio: 1.5 },
        cuotas: { H: 1.541, D: 4.1, A: 6.0 }
    });
    const baseSinCuotas = VIVO.estimarFuerzaBase({
        ligaId: 'friendly',
        local: 'Local',
        visita: 'Visita',
        formaL: { pj: 10, gfMedio: 3.6, gcMedio: 0.5 },
        formaV: { pj: 10, gfMedio: 2.9, gcMedio: 1.5 }
    });
    assert.match(baseConCuotas.origenFuerza, /cuotas reales ESPN/);
    assert.ok(baseConCuotas.lambdaBaseL > baseConCuotas.lambdaBaseV, 'Favorito local en cuotas debe tener lambdaBaseL > lambdaBaseV');
    const baseVisitaFav = VIVO.estimarFuerzaBase({
        ligaId: 'friendly',
        local: 'Local',
        visita: 'Visita',
        formaL: { pj: 10, gfMedio: 2.5, gcMedio: 0.8 },
        formaV: { pj: 10, gfMedio: 1.4, gcMedio: 1.4 },
        cuotas: { H: 6.5, D: 4.5, A: 1.40 }
    });
    assert.ok(baseVisitaFav.lambdaBaseV > baseVisitaFav.lambdaBaseL, 'Favorito visitante en cuotas debe tener lambdaBaseV > lambdaBaseL');
    assert.ok(baseSinCuotas.lambdaBaseL <= 2.55);

    // 2. Minuto 14 en 0-0 con 1 tiro vs 0 no dispara jugada prematura
    const estArg = VIVO.calcularEstadoEnVivo({
        minuto: 14, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 55, saves: 0, redCards: 0 },
        statsV: { shotsOnTarget: 0, totalShots: 0, wonCorners: 0, possessionPct: 45, saves: 1, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: baseConCuotas.lambdaBaseL,
        lambdaBaseV: baseConCuotas.lambdaBaseV,
        rho: baseConCuotas.rho
    });
    const selArg = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'ARG_14', ligaNombre: 'Friendly', minuto: 14, estado: "14'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 1.541, D: 4.1, A: 6.0 },
            local: { nombre: 'Argentina', goles: 0, rojas: 0 },
            visitante: { nombre: 'Uruguay', goles: 0, rojas: 0 }
        },
        estado: estArg
    });
    assert.equal(selArg.operar, false);

    // 3. Equipo que gana 0-1 bajo asedio (13 tiros vs 1) queda vetado
    const estAsedio = VIVO.calcularEstadoEnVivo({
        minuto: 42, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 2, totalShots: 13, wonCorners: 5, possessionPct: 68, saves: 0, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 1, wonCorners: 0, possessionPct: 32, saves: 2, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.5, lambdaBaseV: 0.9, rho: -0.04
    });
    const selAsedio = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'ASEDIO_42', ligaNombre: 'CAF', minuto: 42, estado: "42'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Mali', goles: 0, rojas: 0 },
            visitante: { nombre: 'Rwanda', goles: 1, rojas: 0 }
        },
        estado: estAsedio
    });
    if (selAsedio.operar && selAsedio.jugada) {
        assert.notEqual(selAsedio.jugada.clave, 'V');
        assert.notEqual(selAsedio.jugada.clave, 'X2');
    }

    // 4. Doble oportunidad en 0-0 con dominio claro (4-1 al arco) se permite por probabilidad real (sin veto por cuota baja)
    const estMoz = VIVO.calcularEstadoEnVivo({
        minuto: 53, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 12, wonCorners: 7, possessionPct: 70, saves: 1, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 1, possessionPct: 30, saves: 4, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.8, lambdaBaseV: 0.55, rho: -0.04
    });
    const selMoz = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'MOZ_53', ligaNombre: 'CAF', minuto: 53, estado: "53'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 1.513, D: 3.75, A: 6.5 },
            local: { nombre: 'Mozambique', goles: 0, rojas: 0 },
            visitante: { nombre: 'Ethiopia', goles: 0, rojas: 0 }
        },
        estado: estMoz
    });
    assert.equal(selMoz.operar, true, 'Dominio 4-1 al arco en 0-0 debe poder emitir pronóstico por probabilidad real');
    assert.match(selMoz.jugada.clave, /^(1X|DNB_L|L|OVER_0\.5)$/);
});

test('odds_feed separa DraftKings pre-partido de DraftKings - Live Odds y calcula probImplicitaMercado', () => {
    const summarySim = {
        odds: [
            {
                provider: { name: 'DraftKings' },
                homeTeamOdds: { moneyLine: '-140' },
                drawOdds: { moneyLine: '+260' },
                awayTeamOdds: { moneyLine: '+350' },
                overUnder: 2.5,
                overOdds: '-120',
                underOdds: '+100'
            },
            {
                provider: { name: 'DraftKings - Live Odds' },
                homeTeamOdds: { moneyLine: '+130' },
                drawOdds: { moneyLine: '+190' },
                awayTeamOdds: { moneyLine: '+240' },
                overUnder: 1.5,
                overOdds: '+165',
                underOdds: '-220'
            }
        ]
    };

    const c = ODDS.extraerCuotas(summarySim, { eventId: 'SIM1' });
    assert.ok(c);
    assert.equal(c.proveedor, 'DraftKings');
    assert.equal(c.lineaTotales, 2.5);
    assert.equal(c.esPrecioEnVivoVerificado, true);
    assert.ok(c.live);
    assert.equal(c.live.proveedor, 'DraftKings - Live Odds');
    assert.equal(c.live.lineaTotales, 1.5);
    assert.ok(c.live.H > c.H, 'Cuota live en 0-0 debe diferir del cierre pre-partido');

    const imp = ODDS.probImplicitaMercado(c.live);
    assert.ok(imp && Math.abs((imp.pH + imp.pD + imp.pA) - 1) < 0.002);
    assert.ok(imp.pUnder > imp.pOver, 'Under -220 debe tener mayor probabilidad implícita que Over +165');
});

test('Motor Real V2 aplica muro defensivo, respeta veto de Live Odds y no usa frases enlatadas', () => {
    const CONOCIMIENTO = require('./ia/conocimiento_vivo');
    const infoMuro = {
        partidoId: 'MURO_60',
        ligaId: 'eng.w.1',
        ligaNombre: "English Women's Super League",
        minuto: 60,
        estado: "60'",
        esEnVivo: true,
        esFinal: false,
        telemetriaDisponible: true,
        cuotas: {
            H: 1.75, D: 3.6, A: 4.5, completo1X2: true,
            live: {
                proveedor: 'DraftKings - Live Odds',
                H: 2.35, D: 2.55, A: 4.1, completo1X2: true,
                lineaTotales: 0.5, Over: 2.1, Under: 1.65, completosTotales: true
            }
        },
        tabla: {
            local: { rank: 6, points: 18, gamesPlayed: 12 },
            visita: { rank: 9, points: 12, gamesPlayed: 12 }
        },
        ultimos5: {
            local: { racha: 'G-E-P', lista: [{ rival: 'Arsenal', score: '2-1', res: 'G' }] },
            visita: { racha: 'E-P-G', lista: [{ rival: 'Chelsea', score: '0-2', res: 'P' }] }
        },
        eventosClave: [{ min: "34'", tipo: 'Yellow Card', equipo: 'Everton', gol: false }],
        local: { nombre: 'Tottenham Hotspur', goles: 0, rojas: 0 },
        visitante: { nombre: 'Everton', goles: 0, rojas: 0 }
    };

    // A) Al descanso (HT / min 45) con muro defensivo rival: bloquea Gana Local, Over 0.5 y 1X -> no opera
    const estMuroHT = VIVO.calcularEstadoEnVivo({
        minuto: 45, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 11, wonCorners: 7, possessionPct: 60, blockedShots: 5, effectiveClearance: 6, yellowCards: 1, accurateCrosses: 2, totalCrosses: 15 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 1, possessionPct: 40, blockedShots: 5, effectiveClearance: 21, yellowCards: 2, accurateCrosses: 1, totalCrosses: 5 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.45, lambdaBaseV: 0.75, rho: -0.04,
        cuotasLive: infoMuro.cuotas.live
    });

    assert.equal(estMuroHT.muroDefensivoContraL, true, '21 despejes y 5 bloqueos vs 1 al arco debe activar muro defensivo');
    const selMuroHT = VIVO.seleccionarJugadaEnVivo({ info: { ...infoMuro, minuto: 45, estado: 'HT' }, estado: estMuroHT });
    assert.equal(selMuroHT.operar, false, 'En HT con muro defensivo y 1-1 al arco no debe forzar Over ni Ganador');

    // B) Minuto 60 cerrado con muro defensivo: nunca recomienda L, PROX_GOL_L, OVER_0.5 ni 1X; solo Under si aplica
    const estMuro60 = VIVO.calcularEstadoEnVivo({
        minuto: 60, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 11, wonCorners: 7, possessionPct: 60, blockedShots: 5, effectiveClearance: 6, yellowCards: 1, accurateCrosses: 2, totalCrosses: 15 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 1, possessionPct: 40, blockedShots: 5, effectiveClearance: 21, yellowCards: 2, accurateCrosses: 1, totalCrosses: 5 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.45, lambdaBaseV: 0.75, rho: -0.04,
        cuotasLive: infoMuro.cuotas.live
    });
    const selMuro60 = VIVO.seleccionarJugadaEnVivo({ info: infoMuro, estado: estMuro60 });
    if (selMuro60.operar && selMuro60.jugada) {
        assert.match(selMuro60.jugada.clave, /^UNDER_/, 'En 0-0 cerrado con muro defensivo no puede disparar Over ni Ganador');
    }

    // Verificar motivos tácticos reales sin FRASES_* ni % ni @ en un escenario operable sin ventaja previa (0-0 con asedio real)
    const estClaro = VIVO.calcularEstadoEnVivo({
        minuto: 40, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 7, totalShots: 15, wonCorners: 6, possessionPct: 62, blockedShots: 2, effectiveClearance: 6, yellowCards: 1, accurateCrosses: 5, totalCrosses: 12 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 1, possessionPct: 38, blockedShots: 2, effectiveClearance: 8, yellowCards: 2, accurateCrosses: 0, totalCrosses: 4 },
        telemetriaDisponible: true,
        lambdaBaseL: 2.35, lambdaBaseV: 0.55, rho: -0.04,
        cuotasLive: { proveedor: 'DraftKings - Live Odds', H: 1.32, D: 4.8, A: 10.5, Over: 1.35, Under: 3.1, lineaTotales: 0.5, completo1X2: true, completosTotales: true }
    });
    const infoClaro = { ...infoMuro, partidoId: 'CLARO_40', minuto: 40, estado: "40'", local: { nombre: 'Tottenham Hotspur', goles: 0, rojas: 0 } };
    const selClaro = VIVO.seleccionarJugadaEnVivo({ info: infoClaro, estado: estClaro });
    assert.equal(selClaro.operar, true);
    const texto = VIVO.formatearAnalisisEnVivo({ info: infoClaro, estado: estClaro, seleccion: selClaro });
    assert.equal(/%/.test(texto), false, 'No debe incluir %');
    assert.equal(/@\d/.test(texto), false, 'No debe incluir @cuota');
    assert.match(texto, /Femenino/);
    assert.match(texto, /PRONÓSTICO:/);
    assert.match(texto, /despejes/);
    const todasFrases = [
        ...CONOCIMIENTO.FRASES_ASEDIO,
        ...CONOCIMIENTO.FRASES_RITMO_ABIERTO,
        ...CONOCIMIENTO.FRASES_CERRADO
    ];
    for (const f of todasFrases) {
        assert.equal(texto.includes(f), false, `No debe incluir frase enlatada: ${f}`);
    }
});

test('Fase 2: LLM recibe telemetría profunda completa, parsea veto contextual JSON y guarda despejes/bloqueos en SQLite', () => {
    const CONOCIMIENTO = require('./ia/conocimiento_vivo');
    const MC = require('./ia/memoria_casos');
    const { DatabaseSync } = require('node:sqlite');

    const analisisSim = {
        info: {
            partidoId: 'F2_1',
            ligaId: 'esp.1',
            ligaNombre: 'LaLiga',
            estado: "58'",
            minuto: 58,
            telemetriaDisponible: true,
            local: { nombre: 'Sevilla', goles: 1, rojas: 0 },
            visitante: { nombre: 'Valencia', goles: 0, rojas: 0 },
            cuotas: {
                H: 1.9, D: 3.4, A: 4.2, completo1X2: true,
                live: { proveedor: 'DraftKings - Live Odds', H: 1.45, D: 3.9, A: 7.5, lineaTotales: 1.5, Over: 1.55, Under: 2.35, completo1X2: true, completosTotales: true }
            },
            tabla: {
                local: { rank: 7, points: 30, diff: '+4' },
                visita: { rank: 14, points: 19, diff: '-6' }
            },
            ultimos5: {
                local: { racha: 'G-E-G', lista: [{ res: 'G', score: '2-0', rival: 'Betis' }] },
                visita: { racha: 'P-P-E', lista: [{ res: 'P', score: '0-1', rival: 'Getafe' }] }
            },
            eventosClave: [{ min: "31'", tipo: 'Goal', equipo: 'Sevilla', gol: true }]
        },
        estado: {
            minuto: 58,
            sotL: 5, sotV: 2, shotsL: 12, shotsV: 6, corL: 5, corV: 2,
            blkL: 2, blkV: 4, clrL: 9, clrV: 16, ycL: 1, ycV: 3, rojasL: 0, rojasV: 0,
            acrL: 4, crsL: 11, acrV: 1, crsV: 5,
            muroDefensivoContraL: false, muroDefensivoContraV: false,
            posesionEsterilL: false, posesionEsterilV: false
        },
        seleccion: { operar: true, jugada: { jugadaLimpia: 'Gana Sevilla' }, motivos: ['Sevilla domina 5-2 al arco'] }
    };

    const dossier = CONOCIMIENTO.construirBloqueContextoProfundo(analisisSim);
    assert.match(dossier, /DraftKings - Live Odds/);
    assert.match(dossier, /Sevilla \(L\) 1\.45/);
    assert.match(dossier, /16 despejes/);
    assert.match(dossier, /4 bloqueados por rival/);
    assert.match(dossier, /Tabla: Sevilla #7/);
    assert.match(dossier, /vs Betis/);
    assert.match(dossier, /Eventos recientes: 31' Goal \(Sevilla\)/);

    const dossierSinTel = CONOCIMIENTO.construirBloqueContextoProfundo({
        ...analisisSim,
        info: { ...analisisSim.info, telemetriaDisponible: false },
        estado: { ...analisisSim.estado, sotL: 0, sotV: 0, shotsL: 0, shotsV: 0 }
    });
    assert.match(dossierSinTel, /SIN estadísticas en vivo/);
    assert.equal(dossierSinTel.includes('0 al arco'), false);

    const vetoOk = CONOCIMIENTO.parsearRespuestaCriticaLLM('```json\n{"veto_contextual": true, "razon_veto": "Sevilla acumuló 3 amarillas y bajó el ritmo", "respuesta": "Mejor <b>esperar</b>, el ritmo cayó en la segunda parte."}\n```');
    assert.equal(vetoOk.okJson, true);
    assert.equal(vetoOk.vetoContextual, true);
    assert.match(vetoOk.razonVeto, /amarillas/);
    assert.match(vetoOk.respuesta, /esperar/);

    const fallback = CONOCIMIENTO.parsearRespuestaCriticaLLM('Respuesta directa sin JSON');
    assert.equal(fallback.okJson, false);
    assert.equal(fallback.vetoContextual, false);
    assert.equal(fallback.respuesta, 'Respuesta directa sin JSON');

    assert.equal(VIVO.esLigaUniversitaria('usa.ncaa.1', 'NCAA Men'), true);
    assert.equal(VIVO.esLigaUniversitaria('eng.1', 'Premier League'), false);

    const dbMem = new DatabaseSync(':memory:');
    MC.guardarObservacionVivo({
        partidoId: 'OBS_F2', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: 'Sevilla', visita: 'Valencia',
        minuto: 58, golesL: 1, golesV: 0,
        statsL: { shotsOnTarget: 5, totalShots: 12, wonCorners: 5, possessionPct: 58, effectiveClearance: 9, blockedShots: 2 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 2, possessionPct: 42, effectiveClearance: 16, blockedShots: 4 },
        lambdaBaseL: 1.6, lambdaBaseV: 0.9, lambdaVivoL: 1.7, lambdaVivoV: 0.8
    }, dbMem);
    const row = dbMem.prepare('SELECT clr_l, clr_v, blk_l, blk_v FROM observaciones_vivo WHERE partido_id = ?').get('OBS_F2');
    assert.equal(row.clr_l, 9);
    assert.equal(row.clr_v, 16);
    assert.equal(row.blk_l, 2);
    assert.equal(row.blk_v, 4);
});

test('Machine Learning real (GBDT binario + GBDT 1X2 multiclase + captura cuotas live) entrena, valida out-of-sample y predice', () => {
    const fs = require('fs');
    const { DatabaseSync } = require('node:sqlite');
    const GBM = require('./ia/ml_gbm');
    const MC = require('./ia/memoria_casos');

    // 1. GBDT binario captura patrones no lineales y mejora log-loss sobre la tasa base
    const X = [], y = [];
    for (let i = 0; i < 80; i++) {
        const alto = (i % 2 === 0);
        X.push([1, 0.55, alto ? 0.6 : -0.6, alto ? 0.8 : -0.8, 0.5]);
        y.push(alto ? 1 : 0);
    }
    const modBin = GBM.entrenarBinario({ X, y, nArboles: 20, maxDepth: 2, minHojas: 6, lr: 0.12 });
    assert.ok(modBin && modBin.arboles.length === 20);
    assert.ok(GBM.predecirBinario(modBin, [1, 0.55, 0.6, 0.8, 0.5]) > 0.8);
    assert.ok(GBM.predecirBinario(modBin, [1, 0.55, -0.6, -0.8, 0.5]) < 0.2);

    // 2. GBDT multiclase 1X2 produce distribución normalizada coherente con clases [L, E, V]
    const Xm = [], ym = [];
    for (let i = 0; i < 90; i++) {
        const c = i % 3;
        Xm.push([1, 0.6, c === 0 ? 1 : (c === 2 ? -1 : 0), c === 0 ? 0.7 : (c === 2 ? -0.7 : 0)]);
        ym.push(c);
    }
    const mod1X2 = GBM.entrenarMulticlase({ X: Xm, y: ym, clases: 3, nArboles: 10, maxDepth: 2, minHojas: 6 });
    const pL = GBM.predecirMulticlase(mod1X2, [1, 0.6, 1, 0.7]);
    const pV = GBM.predecirMulticlase(mod1X2, [1, 0.6, -1, -0.7]);
    assert.equal(pL.length, 3);
    assert.ok(Math.abs(pL[0] + pL[1] + pL[2] - 1) < 1e-6);
    assert.ok(pL[0] > pL[1] && pL[0] > pL[2], 'Clase local dominante debe liderar 1X2');
    assert.ok(pV[2] > pV[0] && pV[2] > pV[1], 'Clase visita dominante debe liderar 1X2');

    // 3. memoria_casos guarda cuotas live y entrenarWalkForward promueve GBDT + 1X2
    const dbMem = new DatabaseSync(':memory:');
    const existiaModelo = fs.existsSync(MC.RUTA_MODELO_VIVO);
    const backupModelo = existiaModelo ? fs.readFileSync(MC.RUTA_MODELO_VIVO, 'utf8') : null;
    try {
        for (let i = 0; i < 36; i++) {
            const pid = `GBM_${i}`;
            const escenario = i % 3; // 0: domina L y gana/anota; 1: empate cerrado sin gol; 2: domina V y gana/anota
            const hayGol = escenario !== 1;
            for (const min of [32, 60]) {
                MC.guardarObservacionVivo({
                    partidoId: pid, ligaId: 'eng.1', ligaNombre: 'Premier', local: 'L', visita: 'V',
                    fecha: new Date(Date.UTC(2026, 1, 1 + i, 15, min)).toISOString(),
                    minuto: min,
                    golesL: escenario === 0 ? 1 : 0,
                    golesV: escenario === 2 ? 1 : 0,
                    statsL: { shotsOnTarget: escenario === 0 ? 7 : 1, totalShots: escenario === 0 ? 14 : 3, wonCorners: escenario === 0 ? 6 : 1, possessionPct: escenario === 0 ? 64 : 38, effectiveClearance: 6, blockedShots: 2 },
                    statsV: { shotsOnTarget: escenario === 2 ? 7 : 1, totalShots: escenario === 2 ? 14 : 3, wonCorners: escenario === 2 ? 6 : 1, possessionPct: escenario === 2 ? 64 : 38, effectiveClearance: 6, blockedShots: 2 },
                    delta: { deltaMin: 15, deltaSotL: escenario === 0 ? 3 : 0, deltaSotV: escenario === 2 ? 3 : 0 },
                    lambdaBaseL: 1.5, lambdaBaseV: 1.2,
                    lambdaVivoL: escenario === 0 ? 2.3 : 0.7,
                    lambdaVivoV: escenario === 2 ? 2.3 : 0.7,
                    cuotas: { live: { H: 1.85, D: 3.5, A: 4.4, lineaTotales: 2.5, Over: 1.9, Under: 1.9 } }
                }, dbMem);
            }
            MC.cerrarObservacionesPartido({
                partidoId: pid, local: 'L', visita: 'V',
                gL: escenario === 0 ? 2 : 0,
                gV: escenario === 2 ? 2 : 0,
                dbOverride: dbMem
            });
        }
        const filaLive = dbMem.prepare('SELECT live_h, live_d, live_a, live_linea, live_over, live_under FROM observaciones_vivo LIMIT 1').get();
        assert.equal(filaLive.live_h, 1.85);
        assert.equal(filaLive.live_linea, 2.5);

        const wf = MC.entrenarWalkForward(dbMem);
        assert.equal(wf.entrenado, true);
        assert.equal(wf.validadoWalkForward, true);
        assert.ok(['LOGREG', 'GBDT', 'ENSEMBLE'].includes(wf.tipoGolGanador));
        assert.ok(wf.logLossOutOfSample < wf.logLossBaseline);
        assert.equal(wf.validado1X2, true);
        assert.ok(wf.logLoss1X2OutOfSample < wf.logLoss1X2Baseline);

        const probGol = MC.predecirProbGolAdicionalML({ minuto: 55, goles_l: 1, goles_v: 0, sot_l: 7, sot_v: 1, shots_l: 14, shots_v: 3, cor_l: 6, cor_v: 1, pos_l: 64, pos_v: 36, delta_sot_l: 3, delta_sot_v: 0, lambda_vivo_l: 2.3, lambda_vivo_v: 0.7 });
        assert.ok(Number.isFinite(probGol) && probGol > 0.5);
        const prob1X2 = MC.predecir1X2ML({ minuto: 55, goles_l: 1, goles_v: 0, sot_l: 7, sot_v: 1, shots_l: 14, shots_v: 3, cor_l: 6, cor_v: 1, pos_l: 64, pos_v: 36, delta_sot_l: 3, delta_sot_v: 0, lambda_vivo_l: 2.3, lambda_vivo_v: 0.7 });
        assert.ok(Array.isArray(prob1X2) && prob1X2.length === 3 && prob1X2[0] > prob1X2[2]);
    } finally {
        if (existiaModelo) fs.writeFileSync(MC.RUTA_MODELO_VIVO, backupModelo, 'utf8');
        else if (fs.existsSync(MC.RUTA_MODELO_VIVO)) fs.unlinkSync(MC.RUTA_MODELO_VIVO);
    }
});

test('backtest_roi audita Brier out-of-sample, deduplica Paper Trading y features ML suman 26 (incluye xG y tiros en área)', () => {
    const fs = require('fs');
    const { DatabaseSync } = require('node:sqlite');
    const BT = require('./ia/backtest_roi');

    // 1. Vector de 26 features con cuotas pre-partido, tabla, forma, cambios tácticos, presión 10', xG y tiros dentro del área
    const vFav = MC.extraerVectorML({ minuto: 45, goles_l: 0, goles_v: 0, pre_h: 1.45, pre_d: 4.5, pre_a: 7.0, rank_diff: 10, form_gf_diff: 1.2, cambios_of_l: 1, presion_rec10_l: 5.0, xg_l: 1.85, xg_v: 0.30, inside_box_l: 8, inside_box_v: 1 });
    const vDog = MC.extraerVectorML({ minuto: 45, goles_l: 0, goles_v: 0, pre_h: 6.5, pre_d: 4.2, pre_a: 1.5, rank_diff: -8, form_gf_diff: -1.0, cambios_of_v: 1, presion_rec10_v: 5.0, xg_l: 0.25, xg_v: 1.70, inside_box_l: 1, inside_box_v: 7 });
    assert.equal(vFav.length, 26);
    assert.ok(vFav[15] > vDog[15] && vFav[16] > vDog[16] && vFav[17] > vDog[17]);
    assert.ok(vFav[18] > vDog[18] && vFav[20] > vDog[20]);
    assert.ok(vFav[23] > vDog[23] && vFav[25] > vDog[25], 'xG diff y tiros en área diff deben reflejar dominio real');

    // 2. Paper trading deduplicado por partido + calibración en SQLite en memoria
    const dbMem = new DatabaseSync(':memory:');
    MC.asegurarTablaObservaciones(dbMem);
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, aprobado INTEGER, y_real INTEGER, acierto INTEGER,
            minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT
        );
    `);
    // Dos snapshots del mismo partido ganador -> debe contar UNA sola entrada (+1.0u, no +2.0u)
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P1_30', 'M1', 'eng.1', 'E0', '2026-11-14', 'TeamA', 'TeamB', 0.65, 0.20, 0.15,
        'TeamA (Ganador Directo 1X2)', 2.0, 1, 0, 1, 30, '{"claveJugada":"L"}', '2026-11-14T10:00:00Z'
    );
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P1_45', 'M1', 'eng.1', 'E0', '2026-11-14', 'TeamA', 'TeamB', 0.68, 0.18, 0.14,
        'TeamA (Ganador Directo 1X2)', 2.0, 1, 0, 1, 45, '{"claveJugada":"L"}', '2026-11-14T10:15:00Z'
    );
    // Un partido perdedor -> -1.0u => balance neto 0.0u en n=2
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P2_50', 'M2', 'eng.1', 'E0', '2026-11-14', 'TeamC', 'TeamD', 0.50, 0.25, 0.25,
        'TeamC (Ganador Directo 1X2)', 1.9, 1, 2, 0, 50, '{"claveJugada":"L"}', '2026-11-14T10:20:00Z'
    );

    const existiaModelo = fs.existsSync(MC.RUTA_MODELO_VIVO);
    const backupModelo = existiaModelo ? fs.readFileSync(MC.RUTA_MODELO_VIVO, 'utf8') : null;
    try {
        for (let i = 0; i < 32; i++) {
            const pid = `CAL_${i}`;
            const hayGol = i % 2 === 0;
            for (const min of [28, 56]) {
                MC.guardarObservacionVivo({
                    partidoId: pid, ligaId: 'eng.1', ligaNombre: 'Premier', local: 'A', visita: 'B',
                    fecha: new Date(Date.UTC(2026, 2, 1 + i, 12, min)).toISOString(),
                    minuto: min, golesL: 0, golesV: 0,
                    statsL: { shotsOnTarget: hayGol ? 6 : 1, totalShots: hayGol ? 13 : 3, wonCorners: hayGol ? 5 : 1, possessionPct: 58 },
                    statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 42 },
                    cuotas: { H: hayGol ? 1.55 : 2.8, D: 3.6, A: 4.5 },
                    tabla: { local: { rank: 3, points: 45 }, visita: { rank: 14, points: 20 } },
                    formaL: { gfMedio: 2.1 }, formaV: { gfMedio: 0.9 },
                    lambdaBaseL: 1.5, lambdaBaseV: 1.0, lambdaVivoL: hayGol ? 2.2 : 0.7, lambdaVivoV: 0.8
                }, dbMem);
            }
            MC.cerrarObservacionesPartido({ partidoId: pid, local: 'A', visita: 'B', gL: hayGol ? 1 : 0, gV: 0, dbOverride: dbMem });
        }

        const wf = MC.entrenarWalkForward(dbMem);
        assert.equal(wf.numFeatures, 26);

        // Verificar persistencia de xG real y que una captura ESPN posterior en el mismo minuto no sobreescribe es_xg_real=1
        MC.guardarObservacionVivo({
            partidoId: 'XG_KEEP', ligaId: 'eng.1', ligaNombre: 'Premier', local: 'A', visita: 'B',
            minuto: 50, golesL: 1, golesV: 0,
            statsL: { shotsOnTarget: 4, totalShots: 9, expectedGoals: 1.62, shotsInsideBox: 7 },
            statsV: { shotsOnTarget: 1, totalShots: 3, expectedGoals: 0.28, shotsInsideBox: 2 },
            xgRealL: 1.62, xgRealV: 0.28, insideBoxL: 7, insideBoxV: 2, esXgReal: true
        }, dbMem);
        MC.guardarObservacionVivo({
            partidoId: 'XG_KEEP', ligaId: 'eng.1', ligaNombre: 'Premier', local: 'A', visita: 'B',
            minuto: 50, golesL: 1, golesV: 0,
            statsL: { shotsOnTarget: 4, totalShots: 9 },
            statsV: { shotsOnTarget: 1, totalShots: 3 },
            xgL: 0.90, xgV: 0.50, insideBoxL: 0, insideBoxV: 0, esXgReal: false
        }, dbMem);
        const rowXG = dbMem.prepare(`SELECT xg_l, xg_v, inside_box_l, inside_box_v, es_xg_real FROM observaciones_vivo WHERE id = 'XG_KEEP_m50'`).get();
        assert.equal(rowXG.xg_l, 1.62);
        assert.equal(rowXG.inside_box_l, 7);
        assert.equal(rowXG.es_xg_real, 1);
        const aud = BT.auditarSistemaCompleto(dbMem, wf);
        assert.equal(aud.calibracion.disponible, true);
        assert.ok(aud.calibracion.brierGolModelo < aud.calibracion.brierGolBaseline);
        assert.equal(aud.paperTrading.aprobados.n, 2);
        assert.equal(aud.paperTrading.aprobados.profitUnidades, 0);
        assert.equal(aud.paperTrading.aprobados.maxDrawdownUnidades, 1);

        const txt = BT.formatearAuditoriaTexto(aud);
        assert.match(txt, /Calibración/);
        assert.match(txt, /Paper Trading/);
        assert.equal(txt.includes('%'), false);
    } finally {
        if (existiaModelo) fs.writeFileSync(MC.RUTA_MODELO_VIVO, backupModelo, 'utf8');
        else if (fs.existsSync(MC.RUTA_MODELO_VIVO)) fs.unlinkSync(MC.RUTA_MODELO_VIVO);
    }
});

test('Predictor puro prioriza cuotas.live solo como referencia, NO veta por EV ni cuota baja y Platt recalibra sobreconfianza', () => {
    const GBM = require('./ia/ml_gbm');

    // 1. resolverCuotaRealParaMercado prioriza cuotas.live y resuelve OVER/UNDER exactos
    const cuotasMix = {
        H: 1.90, D: 3.40, A: 4.10, lineaTotales: 2.5, Over: 1.95, Under: 1.85,
        live: { H: 1.45, D: 4.00, A: 7.50, lineaTotales: 1.5, Over: 1.72, Under: 2.05 }
    };
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'L' }, cuotasMix), 1.45);
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'OVER_1.5' }, cuotasMix), 1.72);
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'UNDER_1.5' }, cuotasMix), 2.05);
    // Si ya hay feed Live Odds (linea 1.5), nunca devolver la cuota pre-partido obsoleta (OVER_2.5 @ 1.95)
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'OVER_2.5' }, cuotasMix), null);
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'OVER_2.5' }, { H: 1.9, D: 3.4, A: 4.1, lineaTotales: 2.5, Over: 1.95, Under: 1.85 }, { minuto: 45, golesActuales: 2 }), null);

    // 2. seleccionarJugadaEnVivo filtra cuotas live bajas (< 1.45) y opera con cuotas de valor (>= 1.45)
    const estFuerte = {
        minuto: 62, golesActuales: 0,
        sotL: 5, sotV: 3, shotsL: 12, shotsV: 6, corL: 6, corV: 3, posL: 60, posV: 40,
        clrL: 5, clrV: 10, blkL: 1, blkV: 2, ycL: 1, ycV: 2, acrL: 3, crsL: 9, acrV: 1, crsV: 5,
        rojasL: 0, rojasV: 0, xgVivoL: 1.5, xgVivoV: 0.9,
        muroDefensivoContraL: false, muroDefensivoContraV: false,
        posesionEsterilL: false, posesionEsterilV: false,
        mercadoLive: null,
        probs: {
            L: 0.78, E: 0.16, V: 0.06, '1X': 0.94, X2: 0.22,
            dnbL: 0.92, dnbV: 0.08, alMenosUnGolMas: 0.76, sinMasGoles: 0.24,
            proxGolL: 0.44, proxGolV: 0.28, over25: 0.28, under25: 0.72
        }
    };
    const infoBase = {
        partidoId: 'EV_TEST', ligaNombre: 'Premier', minuto: 62, estado: "62'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Arsenal', goles: 0, rojas: 0 },
        visitante: { nombre: 'Wolves', goles: 0, rojas: 0 }
    };

    // Caso A: cuotas live comprimidas (H=1.23, Over=1.24 < 1.45) -> debe descartar cuotas basura
    const selComprimida = VIVO.seleccionarJugadaEnVivo({
        info: {
            ...infoBase,
            cuotas: { H: 1.5, D: 4.0, A: 6.5, live: { H: 1.23, D: 5.5, A: 14.0, lineaTotales: 0.5, Over: 1.24, Under: 3.8 } }
        },
        estado: estFuerte
    });
    assert.equal(
        selComprimida.operar && selComprimida.jugada?.cuotaEsLive && selComprimida.jugada?.cuotaMercado < 1.45,
        false,
        'Nunca debe emitir una jugada live con cuota real < 1.45'
    );

    // Caso B: cuota live de valor (>= 1.45) -> opera normalmente conservando referencia live
    const selPos = VIVO.seleccionarJugadaEnVivo({
        info: {
            ...infoBase,
            cuotas: { H: 1.5, D: 4.0, A: 6.5, live: { H: 1.62, D: 3.8, A: 6.0, lineaTotales: 0.5, Over: 1.55, Under: 2.35 } }
        },
        estado: estFuerte
    });
    assert.equal(selPos.operar, true);
    assert.equal(selPos.jugada.clave, 'L');
    assert.equal(selPos.jugada.cuotaEsLive, true);
    assert.ok(selPos.jugada.cuotaMercado >= 1.45);

    // 3. Platt scaling ajusta probabilidades sobreconfiadas hacia la tasa empírica
    const pSobre = [], yEmp = [];
    for (let i = 0; i < 60; i++) {
        pSobre.push(0.82);
        yEmp.push(i < 33 ? 1 : 0); // tasa real ~0.55 vs predicho 0.82
    }
    const platt = GBM.ajustarPlatt(pSobre, yEmp);
    assert.ok(platt && Number.isFinite(platt.a) && Number.isFinite(platt.b));
    const pCal = GBM.aplicarPlatt(0.82, platt);
    assert.ok(pCal < 0.75 && pCal > 0.45);
});

test('separa proyección del algoritmo vs decisión operativa aún cuando no recomienda apostar (sin %)', () => {
    const CONOCIMIENTO = require('./ia/conocimiento_vivo');
    const analisisWait = {
        info: {
            partidoId: 'PROJ_1', ligaId: 'eng.1', ligaNombre: 'Premier League',
            estado: "78'", minuto: 78, telemetriaDisponible: true,
            local: { nombre: 'Tottenham', goles: 0, rojas: 0 },
            visitante: { nombre: 'Everton', goles: 0, rojas: 0 }
        },
        estado: {
            minuto: 78, sotL: 3, sotV: 2, shotsL: 12, shotsV: 6, corL: 7, corV: 1,
            clrL: 3, clrV: 25, blkL: 1, blkV: 3, ycL: 1, ycV: 1, rojasL: 0, rojasV: 0,
            acrL: 3, crsL: 10, acrV: 0, crsV: 3,
            marcadorMasProbable: '0-0',
            probs: {
                L: 0.22, E: 0.65, V: 0.13, '1X': 0.87, X2: 0.78,
                alMenosUnGolMas: 0.34, sinMasGoles: 0.66, proxGolL: 0.23, proxGolV: 0.11
            }
        },
        seleccion: {
            operar: false,
            decision: 'ESPERAR SEÑAL CLARA',
            jugada: null,
            motivos: ['Partido trabado sin ventaja frente a la cuota en vivo.']
        }
    };

    const tend = VIVO.describirTendenciaModelo(analisisWait);
    assert.match(tend, /empate/i);
    assert.match(tend, /no caigan más goles/i);
    assert.match(tend, /0-0/);
    assert.equal(tend.includes('%'), false);

    const htmlWait = VIVO.formatearAnalisisEnVivo(analisisWait);
    assert.match(htmlWait, /Lectura del modelo \(no es apuesta\):/);
    assert.match(htmlWait, /empate/i);
    assert.equal(htmlWait.includes('%'), false);

    const dossier = CONOCIMIENTO.construirBloqueContextoProfundo(analisisWait);
    assert.match(dossier, /Proyección numérica del algoritmo/);
    assert.equal(dossier.includes('%'), false);
});

test('19. Historial de pronósticos (todas las jugadas ✅/❌), comandos mínimos y sanitización LLM tolerante', async () => {
    const BT = require('./ia/backtest_roi');
    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, aprobado INTEGER, marcador_final TEXT,
            y_real INTEGER, acierto INTEGER, minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT
        );
    `);
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P1_25', 'M1', 'eng.1', 'E0', '2026-11-13', 'Arsenal', 'Chelsea', 0.65, 0.20, 0.15,
        'Arsenal (1X2)', 1.85, 1, '2-0', 0, 1, 25, '{}', '2026-11-13T15:00:00Z'
    );
    // Snapshot duplicado del mismo M1 (debe quedar 1 solo registro)
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P1_60', 'M1', 'eng.1', 'E0', '2026-11-13', 'Arsenal', 'Chelsea', 0.80, 0.12, 0.08,
        'Arsenal (1X2)', 1.25, 1, '2-0', 0, 1, 60, '{}', '2026-11-13T15:35:00Z'
    );
    // Partido M2 con jugada aprobada fallada
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P2_40', 'M2', 'esp.1', 'SP1', '2026-11-14', 'Sevilla', 'Betis', 0.52, 0.28, 0.20,
        'Sevilla @ Casa (1X2)', 2.10, 1, '1-1', 1, 0, 40, '{}', '2026-11-14T18:00:00Z'
    );
    // Partido M3 sin apuesta aprobada (solo proyección 1X2: empate acertado)
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P3_55', 'M3', 'ita.1', 'I1', '2026-11-14', 'Inter', 'Milan', 0.22, 0.56, 0.22,
        null, null, 0, '1-1', 1, 1, 55, '{}', '2026-11-14T20:00:00Z'
    );

    const hist = BT.obtenerHistorialReciente(10, dbMem);
    assert.equal(hist.totalUnicos, 3);
    assert.equal(hist.acertados, 2);
    assert.equal(hist.fallados, 1);
    assert.equal(hist.picks.length, 3);
    // Más reciente primero (M3 -> M2 -> M1) y sin duplicar M1
    assert.equal(hist.picks[0].partidoId, 'M3');
    assert.match(hist.picks[0].mercado, /Proyección 1X2: Empate/);
    assert.equal(hist.picks[1].partidoId, 'M2');
    assert.equal(hist.picks[2].partidoId, 'M1');
    assert.equal(hist.picks[2].cuota, 1.85);
    assert.equal(hist.resumen.ganados, 1);
    assert.equal(hist.resumen.perdidos, 1);
    assert.equal(hist.resumen.profitUnidades, -0.15);

    const html = BT.formatearHistorialTexto(hist);
    assert.match(html, /HISTORIAL DE PRONÓSTICOS/);
    assert.match(html, /✅ <b>Acertados:<\/b> 1\s+\|\s+❌ <b>Fallados:<\/b> 1\s+\(2 jugadas recomendadas\)/);
    assert.match(html, /Proyecciones 1X2 \(sin apuesta\):<\/b> ✅ 1 \/ ❌ 0/);
    assert.match(html, /Sevilla vs Betis<\/b> \(1-1\)/);
    assert.match(html, /Arsenal vs Chelsea<\/b> \(2-0\)/);
    assert.match(html, /Sevilla en Casa \(1X2\)/);
    assert.equal(html.includes('%'), false);
    assert.equal(html.includes('@'), false);

    // Enrutamiento en AF.procesarConsulta: /historial usa el historial separado y /start el panel de 3 comandos
    const rHist = await AF.procesarConsulta('/historial', []);
    assert.match(rHist, /HISTORIAL EN VIVO/);
    assert.match(rHist, /HISTORIAL PRE-PARTIDO/);
    assert.equal(rHist.includes('%'), false);
    const rStart = await AF.procesarConsulta('/start', []);
    assert.match(rStart, /\/historial/);
    assert.match(rStart, /\/partidos/);
    assert.match(rStart, /\/vivo/);
    assert.equal(/\/ratings|\/alineaciones|\/paper|\/ticket/i.test(rStart), false);

    // Rescate de JSON con salto de línea sin escapar + limpieza de ** y %
    const jsonRoto = `{"veto_contextual": false, "razon_veto": "", "respuesta": "**Buen momento** del local (68%)\nLlega con 65% de control en campo rival."}`;
    const parsed = CON.parsearRespuestaCriticaLLM(jsonRoto);
    assert.equal(parsed.okJson, true);
    assert.equal(parsed.vetoContextual, false);
    const limpia = CON.sanitizarTextoTelegram(parsed.respuesta);
    assert.match(limpia, /<b>Buen momento<\/b>/);
    assert.match(limpia, /65 pct de control/);
    assert.equal(limpia.includes('%'), false);
    assert.equal(limpia.includes('**'), false);

    // JSON irrecuperable no debe filtrarse como texto crudo
    const jsonBasura = `{"veto_contextual": true, "razon_veto": "algo"`;
    const parsedBasura = CON.parsearRespuestaCriticaLLM(jsonBasura);
    assert.equal(parsedBasura.respuesta, '');

    // Bloqueo explícito de menciones de bankroll
    assert.equal(CON.sanitizarTextoTelegram('Cuida tu bankroll siempre.'), '');
});

test('20. Filtros anti-fallos: veto <22 min con ventaja mínima, cuota <1.25, asedio contragolpe y Over/Under estricto', () => {
    // 1. Trampa 0-1 al min 17 (tipo Melbourne Victory vs Adelaide United) sin actividad abrumadora -> esperar
    const estMin17 = VIVO.calcularEstadoEnVivo({
        minuto: 17, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 0, wonCorners: 1, possessionPct: 56.5, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 4, wonCorners: 1, possessionPct: 43.5, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.7, lambdaBaseV: 0.9, rho: -0.04
    });
    const selMin17 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'TRAP_17', ligaNombre: 'AUS', minuto: 17, estado: "17'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 1.67, D: 3.85, A: 4.6, live: { H: 3.1, D: 3.4, A: 2.15 } },
            local: { nombre: 'Melbourne Victory', goles: 0, rojas: 0 },
            visitante: { nombre: 'Adelaide United', goles: 1, rojas: 0 }
        },
        estado: estMin17
    });
    assert.equal(selMin17.operar, false);

    // 2. Contragolpe bajo asedio con 0 al arco rival pero 8 tiros y 71% posesión (tipo Mali vs Rwanda) -> veta visita
    const estAsedioCero = VIVO.calcularEstadoEnVivo({
        minuto: 34, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 8, wonCorners: 1, possessionPct: 71.4, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 1, wonCorners: 0, possessionPct: 28.6, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 0.7, rho: -0.04
    });
    const selAsedioCero = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'MALI_34', ligaNombre: 'CAF', minuto: 34, estado: "34'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Mali', goles: 0, rojas: 0 },
            visitante: { nombre: 'Rwanda', goles: 1, rojas: 0 }
        },
        estado: estAsedioCero
    });
    if (selAsedioCero.operar && selAsedioCero.jugada) {
        assert.notEqual(selAsedioCero.jugada.clave, 'V');
        assert.notEqual(selAsedioCero.jugada.clave, 'X2');
    }

    // 3. Tiros desviados (tipo Kosovo 0-0 min 32 con 1-1 al arco y 9 tiros) nunca dispara Over 0.5
    const estKosovo = VIVO.calcularEstadoEnVivo({
        minuto: 32, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 9, wonCorners: 2, possessionPct: 58.6, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 1, wonCorners: 2, possessionPct: 41.4, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 0.9, rho: -0.04
    });
    const selKosovo = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'KOS_32', ligaNombre: 'UEFA', minuto: 32, estado: "32'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Kosovo', goles: 0, rojas: 0 },
            visitante: { nombre: 'Israel', goles: 0, rojas: 0 }
        },
        estado: estKosovo
    });
    assert.equal(selKosovo.operar, false);

    // 4. Partido abierto (tipo Zambia 0-0 min 61 con 9 tiros y 2 al arco sin muro defensivo) no dispara Under
    const estZambia = VIVO.calcularEstadoEnVivo({
        minuto: 61, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 0, totalShots: 2, wonCorners: 2, possessionPct: 53.6, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 7, wonCorners: 1, possessionPct: 46.4, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.2, lambdaBaseV: 0.9, rho: -0.04
    });
    const selZambia = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'ZAM_61', ligaNombre: 'CAF', minuto: 61, estado: "61'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Zambia', goles: 0, rojas: 0 },
            visitante: { nombre: 'Burundi', goles: 0, rojas: 0 }
        },
        estado: estZambia
    });
    assert.equal(selZambia.operar, false);

    // 5. Cuota live extrema baja (1.19/1.22 < 1.45) queda bloqueada en modo valor
    const selCuotaBaja = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'LOW_ODDS', ligaNombre: 'CAF', minuto: 45, estado: "45'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 1.19, D: 6.2, A: 15.0, lineaTotales: 1.5, Over: 1.22, Under: 3.9 } },
            local: { nombre: 'Local', goles: 1, rojas: 0 },
            visitante: { nombre: 'Visita', goles: 0, rojas: 0 }
        },
        estado: VIVO.calcularEstadoEnVivo({
            minuto: 45, golesLocal: 1, golesVisita: 0,
            statsL: { shotsOnTarget: 5, totalShots: 11, wonCorners: 5, possessionPct: 62, redCards: 0 },
            statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 38, redCards: 0 },
            telemetriaDisponible: true, lambdaBaseL: 1.9, lambdaBaseV: 0.9, rho: -0.04,
            cuotasLive: { H: 1.19, D: 6.2, A: 15.0, lineaTotales: 1.5, Over: 1.22, Under: 3.9 }
        })
    });
    assert.equal(
        selCuotaBaja.operar && selCuotaBaja.jugada?.cuotaEsLive && selCuotaBaja.jugada?.cuotaMercado < 1.45,
        false,
        'Debe bloquear cuotas live < 1.45 (como 1.19 / 1.22)'
    );
});

test('21. Bloquea goleadas ya decididas (2-0) en 1X2/1X, permite 1-0 real por probabilidad pura sin filtro de cuota', () => {
    // 1. Ganando 2-0 al min 68: nunca recomienda L ni 1X (partido ya resuelto por 2+ goles)
    const est20 = VIVO.calcularEstadoEnVivo({
        minuto: 68, golesLocal: 2, golesVisita: 0,
        statsL: { shotsOnTarget: 6, totalShots: 14, wonCorners: 5, possessionPct: 62, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 2, possessionPct: 38, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.9, lambdaBaseV: 0.6, rho: -0.04,
        cuotasLive: { H: 1.05, D: 11.0, A: 26.0, lineaTotales: 2.5, Over: 1.95, Under: 1.85 }
    });
    const sel20 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'OBVIO_20', ligaNombre: 'ENG', minuto: 68, estado: "68'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 1.05, D: 11.0, A: 26.0, lineaTotales: 2.5, Over: 1.95, Under: 1.85 } },
            local: { nombre: 'Arsenal', goles: 2, rojas: 0 },
            visitante: { nombre: 'Leeds', goles: 0, rojas: 0 }
        },
        estado: est20
    });
    if (sel20.operar && sel20.jugada) {
        assert.notEqual(sel20.jugada.clave, 'L');
        assert.notEqual(sel20.jugada.clave, '1X');
    }

    // 2. Ganando 1-0 al min 60: sigue prohibido 1X/DNB_L sobre ventaja previa, pero L sí es válido si supera umbral de probabilidad
    const est10Tardio = VIVO.calcularEstadoEnVivo({
        minuto: 60, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 58, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 3, possessionPct: 42, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.6, lambdaBaseV: 0.9, rho: -0.04
    });
    const sel10Tardio = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'OBVIO_10', ligaNombre: 'ESP', minuto: 60, estado: "60'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Sevilla', goles: 1, rojas: 0 },
            visitante: { nombre: 'Getafe', goles: 0, rojas: 0 }
        },
        estado: est10Tardio
    });
    if (sel10Tardio.operar && sel10Tardio.jugada) {
        assert.notEqual(sel10Tardio.jugada.clave, '1X');
        assert.notEqual(sel10Tardio.jugada.clave, 'DNB_L');
    }

    // 3. Partido empatado 0-0 con cuota live >= 1.40 sí opera normalmente
    const estEmpate = VIVO.calcularEstadoEnVivo({
        minuto: 50, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 6, totalShots: 13, wonCorners: 6, possessionPct: 64, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 36, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 0.65, rho: -0.04,
        cuotasLive: { H: 1.52, D: 3.9, A: 7.0, lineaTotales: 0.5, Over: 1.45, Under: 2.65 }
    });
    const selEmpate = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'REAL_00', ligaNombre: 'GER', minuto: 50, estado: "50'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 1.52, D: 3.9, A: 7.0, lineaTotales: 0.5, Over: 1.45, Under: 2.65 } },
            local: { nombre: 'Leverkusen', goles: 0, rojas: 0 },
            visitante: { nombre: 'Bochum', goles: 0, rojas: 0 }
        },
        estado: estEmpate
    });
    assert.equal(selEmpate.operar, true);
});

test('22. Reinicio limpio de /historial desde FECHA_REINICIO_HISTORIAL sin borrar entrenamiento ML', () => {
    const BT = require('./ia/backtest_roi');
    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, aprobado INTEGER, marcador_final TEXT,
            y_real INTEGER, acierto INTEGER, minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT
        );
    `);
    // Registro viejo antes del reinicio -> debe excluirse cuando se aplica `desde`
    const tsCorte = Date.parse(BT.FECHA_REINICIO_HISTORIAL);
    const fechaAntes = new Date(tsCorte - 24 * 3600 * 1000).toISOString();
    const fechaDespues = new Date(tsCorte + 24 * 3600 * 1000).toISOString();
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'OLD_1', 'M_OLD', 'eng.1', 'E0', fechaAntes.slice(0, 10), 'OldA', 'OldB', 0.70, 0.20, 0.10,
        'OldA (1X2)', 1.50, 1, '2-0', 0, 1, 30, '{}', fechaAntes
    );
    // Registro nuevo posterior al reinicio -> sí debe aparecer
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'NEW_1', 'M_NEW', 'esp.1', 'SP1', fechaDespues.slice(0, 10), 'RealA', 'RealB', 0.55, 0.25, 0.20,
        'Más de 0.5 Goles', 1.55, 1, '1-0', 0, 1, 48, '{}', fechaDespues
    );

    const histPost = BT.obtenerHistorialReciente(15, dbMem, { desde: BT.FECHA_REINICIO_HISTORIAL });
    assert.equal(histPost.totalUnicos, 1);
    assert.equal(histPost.picks[0].partidoId, 'M_NEW');
    assert.equal(histPost.acertados, 1);
    assert.equal(histPost.fallados, 0);

    const ptPost = BT.auditarPaperTrading(dbMem, { desde: BT.FECHA_REINICIO_HISTORIAL });
    assert.equal(ptPost.aprobados.n, 1);
    assert.equal(ptPost.aprobados.profitUnidades, 0.55);

    const textoVacio = BT.formatearHistorialTexto({ picks: [] });
    assert.match(textoVacio, /Acertados:<\/b> 0/);
    assert.match(textoVacio, /reiniciado/);
});

test('23. Arranque: bloquea min <15 sin ritmo y desde min 16 con llegadas reales proyecta 1T (HT) y Final (FT)', () => {
    const formaL = { pj: 10, gfMedio: 2.3, gcMedio: 0.7 };
    const formaV = { pj: 10, gfMedio: 0.8, gcMedio: 1.9 };
    const est9 = VIVO.calcularEstadoEnVivo({
        minuto: 9, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 58, redCards: 0 },
        statsV: { shotsOnTarget: 0, totalShots: 0, wonCorners: 0, possessionPct: 42, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 2.05, lambdaBaseV: 0.65, rho: -0.04,
        formaL, formaV
    });
    assert.ok(est9.ht, 'Debe calcular proyección del 1er Tiempo (HT) antes del min 45');
    assert.ok(est9.ht.pGolAntesDescanso > 0 && est9.ht.pGolAntesDescanso < 1);

    const info9 = {
        partidoId: 'EARLY_9', ligaNombre: 'Serie A', minuto: 9, estado: "9'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        cuotas: { H: 1.78, D: 3.7, A: 4.9, lineaTotales: 2.5, Over: 1.95, Under: 1.85 },
        tabla: { local: { rank: 2, points: 28 }, visita: { rank: 16, points: 10 } },
        local: { nombre: 'Inter', goles: 0, rojas: 0 },
        visitante: { nombre: 'Lecce', goles: 0, rojas: 0 }
    };
    const sel9 = VIVO.seleccionarJugadaEnVivo({ info: info9, estado: est9, formaL, formaV });
    assert.equal(sel9.operar, false, 'Antes del min 24 nunca debe disparar pronóstico en vivo prematuro');

    const est19 = VIVO.calcularEstadoEnVivo({
        minuto: 19, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 5, wonCorners: 2, possessionPct: 60, redCards: 0 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 40, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 2.15, lambdaBaseV: 0.65, rho: -0.04,
        formaL, formaV
    });
    const info19 = { ...info9, partidoId: 'EARLY_19', minuto: 19, estado: "19'" };
    const sel19 = VIVO.seleccionarJugadaEnVivo({ info: info19, estado: est19, formaL, formaV });
    assert.equal(sel19.operar, false, 'En min 19 sin roja no debe disparar pronóstico prematuro basado en cuota previa');

    const est26 = VIVO.calcularEstadoEnVivo({
        minuto: 26, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 8, wonCorners: 4, possessionPct: 62, redCards: 0 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 38, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 2.15, lambdaBaseV: 0.65, rho: -0.04,
        formaL, formaV
    });
    const info26 = { ...info9, partidoId: 'LIVE_26', minuto: 26, estado: "26'" };
    const sel26 = VIVO.seleccionarJugadaEnVivo({ info: info26, estado: est26, formaL, formaV });
    assert.equal(sel26.operar, true, 'Desde el min 24+ con dominio real confirmado sí debe emitir pronóstico');
    assert.match(sel26.jugada.clave, /^(L|DNB_L|1X|OVER_1\.5|OVER_2\.5|HT_OVER_0\.5|PROX_GOL_L)$/);

    const html16 = VIVO.formatearAnalisisEnVivo({ info: info26, estado: est26, formaL, formaV, seleccion: sel26 });
    assert.match(html16, /Lectura del modelo \(no es apuesta\):/);
    assert.match(html16, /Al descanso \(1T\):/);
    assert.match(html16, /PRONÓSTICO:/);
    assert.equal(/Cuota min\./.test(html16), false, 'No debe inventar Cuota min.');
    assert.match(html16, /Riesgo: (BAJO|MEDIO|ALTO)/);
    assert.equal(html16.includes('%'), false);
    assert.equal(/@\d/.test(html16), false);
});

test('24. Min 45+2 no bloquea como fin de partido, desde min 25 predice alta prob y NO caza Over de baja prob en min 85', () => {
    const formaOfensiva = { pj: 8, gfMedio: 2.0, gcMedio: 1.1 };
    const est26 = VIVO.calcularEstadoEnVivo({
        minuto: 26, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 8, wonCorners: 4, possessionPct: 62, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 0, possessionPct: 38, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.95, lambdaBaseV: 0.95, rho: -0.04,
        formaL: formaOfensiva, formaV: { pj: 8, gfMedio: 1.1, gcMedio: 1.5 }
    });
    const selHaiti = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'HAITI_26', ligaNombre: 'Amistoso', minuto: 26, estado: "26'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 1.85, D: 3.5, A: 4.1, lineaTotales: 2.5, Over: 1.75, Under: 1.95 },
            local: { nombre: 'Haití', goles: 0, rojas: 0 },
            visitante: { nombre: 'Rival FC', goles: 0, rojas: 0 }
        },
        estado: est26, formaL: formaOfensiva, formaV: { pj: 8, gfMedio: 1.1, gcMedio: 1.5 }
    });
    assert.equal(selHaiti.operar, true, 'Desde min 24+ con tiros reales y estudio previo sólido debe ofrecer pronóstico');
    assert.match(selHaiti.jugada.clave, /^(1X|DNB_L|OVER_1\.5|HT_OVER_0\.5|OVER_0\.5|PROX_GOL_L|L|OVER_2\.5)$/);

    // Tramo final (min 85) con prob real ~18%: JAMÁS debe cazar OVER_2.5 solo porque la cuota es 4.10
    const est85 = VIVO.calcularEstadoEnVivo({
        minuto: 85, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 6, totalShots: 15, wonCorners: 7, possessionPct: 62, redCards: 0 },
        statsV: { shotsOnTarget: 3, totalShots: 8, wonCorners: 3, possessionPct: 38, redCards: 0 },
        telemetriaDisponible: true,
        lambdaBaseL: 3.1, lambdaBaseV: 1.8, rho: -0.05
    });
    const selParis = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'PARIS_85', ligaNombre: 'Ligue 1', minuto: 85, estado: "85'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 2.35, D: 1.95, A: 5.5, lineaTotales: 2.5, Over: 4.10, Under: 1.24 } },
            local: { nombre: 'París', goles: 1, rojas: 0 },
            visitante: { nombre: 'Visitante FC', goles: 1, rojas: 0 }
        },
        estado: est85
    });
    assert.notEqual(selParis.jugada?.clave, 'OVER_2.5', 'Jamás debe disparar OVER_2.5 al min 85 con <20% de probabilidad solo por cuota alta');
});

test('25. Mercados de 1.er Tiempo (1T): analiza empate 1T, otro gol antes del descanso y evaluación HT', () => {
    const { evaluarJugadaReal } = require('./ia/conocimiento_vivo.js');
    const est32Empate = VIVO.calcularEstadoEnVivo({
        minuto: 32, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 50 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 50 },
        telemetriaDisponible: true,
        lambdaBaseL: 0.75, lambdaBaseV: 0.75, rho: -0.04
    });
    assert.ok(est32Empate.ht && est32Empate.ht.pE >= 0.66, 'Partido cerrado al 32 debe proyectar empate 1T sólido');
    const selHT = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'HT_32', ligaNombre: 'Serie A', minuto: 32, estado: "32'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Genoa', goles: 0, rojas: 0 },
            visitante: { nombre: 'Cagliari', goles: 0, rojas: 0 }
        },
        estado: est32Empate
    });
    assert.equal(selHT.operar, true);
    assert.match(selHT.jugada.clave, /^(HT_E|HT_UNDER_0\.5)$/);

    assert.equal(evaluarJugadaReal({ clave: 'HT_E', mercado: 'Empate 1.er Tiempo (1T)', gL: 2, gV: 1, gL_HT: 0, gV_HT: 0 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'HT_OVER_0.5', mercado: 'Más de 0.5 Goles (1.er Tiempo)', gL: 2, gV: 1, gL_HT: 1, gV_HT: 0 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'HT_E', mercado: 'Empate 1.er Tiempo (1T)', gL: 1, gV: 1, gL_HT: null, gV_HT: null }), 'PUSH');
});

test('26. Corrección fallos historial: evita OVER/UNDER/PROX_GOL prematuro al min 10 sin tiros y OVER_0.5 al 45 con 3 tiros', () => {
    const est10SinTiros = VIVO.calcularEstadoEnVivo({
        minuto: 10, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 50 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 50 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.5, lambdaBaseV: 1.4, rho: -0.04,
        formaL: { pj: 5, gfMedio: 1.6, gcMedio: 1.4 }, formaV: { pj: 5, gfMedio: 1.5, gcMedio: 1.3 }
    });
    const sel10 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'HIST_10', ligaNombre: 'Liga MX', minuto: 10, estado: "10'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 2.5, D: 3.3, A: 2.8, lineaTotales: 2.5, Over: 1.97, Under: 1.85 },
            local: { nombre: 'Querétaro', goles: 0, rojas: 0 },
            visitante: { nombre: 'Monterrey', goles: 0, rojas: 0 }
        },
        estado: est10SinTiros,
        formaL: { pj: 5, gfMedio: 1.6, gcMedio: 1.4 }, formaV: { pj: 5, gfMedio: 1.5, gcMedio: 1.3 }
    });
    assert.equal(sel10.operar, false, 'Al min 10 sin tiros al arco no debe lanzar OVER_2.5/UNDER_2.5/PROX_GOL prematuro');

    const est45Bajo = VIVO.calcularEstadoEnVivo({
        minuto: 45, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 51 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 2, possessionPct: 49 },
        telemetriaDisponible: true,
        lambdaBaseL: 1.15, lambdaBaseV: 1.05, rho: -0.04
    });
    const sel45 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'HIST_45', ligaNombre: 'UEFA', minuto: 45, estado: 'HT',
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Latvia', goles: 0, rojas: 0 },
            visitante: { nombre: 'Armenia', goles: 0, rojas: 0 }
        },
        estado: est45Bajo
    });
    assert.equal(sel45.operar, false, 'Al min 45 (0-0) con solo 3 remates al arco sin cuota live no debe disparar OVER_0.5');
});

test('27. Empate (E) solo con alta prob real (>=70%) en tramo final apagado y bloquea UNDER_2.5 en arranque (<22)', () => {
    const estEmpate75 = VIVO.calcularEstadoEnVivo({
        minuto: 75, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 4, wonCorners: 2, possessionPct: 50 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 0.95, lambdaBaseV: 0.9, rho: -0.04
    });
    const selE = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'CAF_75', ligaNombre: 'CAF', minuto: 75, estado: "75'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'CAR', goles: 0, rojas: 0 },
            visitante: { nombre: 'Benin', goles: 0, rojas: 0 }
        },
        estado: estEmpate75
    });
    assert.equal(selE.operar, true, '0-0 al min 75 con 1-1 al arco y prob >=70% sí puede predecir Empate o Under por probabilidad pura');
    assert.match(selE.jugada.clave, /^(E|UNDER_0\.5)$/);

    const estUnder15 = VIVO.calcularEstadoEnVivo({
        minuto: 15, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 52 },
        statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 48 },
        telemetriaDisponible: true, lambdaBaseL: 0.95, lambdaBaseV: 0.9, rho: -0.04
    });
    const selU15 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NWSL_15', ligaNombre: 'NWSL', minuto: 15, estado: "15'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { H: 2.4, D: 3.1, A: 2.9, lineaTotales: 2.5, Over: 2.15, Under: 1.71 },
            local: { nombre: 'Gotham FC', goles: 0, rojas: 0 },
            visitante: { nombre: 'Kansas City', goles: 0, rojas: 0 }
        },
        estado: estUnder15
    });
    if (selU15.operar && selU15.jugada) {
        assert.notEqual(selU15.jugada.clave, 'UNDER_2.5', 'No debe recomendar UNDER_2.5 antes del min 22');
    }
});

test('28. Medición real de riesgo (BAJO/MEDIO/ALTO) y sugerencia de si arriesgar en formatearAnalisisEnVivo', () => {
    const estNoOp = VIVO.calcularEstadoEnVivo({
        minuto: 25, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 5, wonCorners: 2, possessionPct: 55 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 45 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.2, rho: -0.04
    });
    const infoNoOp = {
        partidoId: 'RISK_25', ligaNombre: 'Serie A', minuto: 25, estado: "25'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Roma', goles: 0, rojas: 0 },
        visitante: { nombre: 'Lazio', goles: 0, rojas: 0 }
    };
    const selNoOp = VIVO.seleccionarJugadaEnVivo({ info: infoNoOp, estado: estNoOp });
    const htmlNoOp = VIVO.formatearAnalisisEnVivo({ info: infoNoOp, estado: estNoOp, seleccion: selNoOp });
    assert.match(htmlNoOp, /Riesgo: (BAJO|MEDIO|ALTO)/);
    assert.match(htmlNoOp, /SIN JUGADA/);
    assert.equal(/JUGADA:/.test(htmlNoOp), false);

    const htmlVeto = VIVO.formatearAnalisisEnVivo({
        info: infoNoOp,
        estado: estNoOp,
        seleccion: {
            operar: false,
            decision: 'VETADO POR IA EN TIEMPO REAL',
            razonIA: 'Sin candidatos válidos.',
            inclinacion: { jugadaLimpia: 'Más de 3.5 Goles' },
            jugadaVetada: { clave: 'OVER_3.5', mercado: 'Más de 3.5 Goles', cuotaMercado: 2.1 }
        }
    });
    assert.match(htmlVeto, /VETADO POR IA EN TIEMPO REAL/);
    assert.match(htmlVeto, /SIN JUGADA/);
    assert.match(htmlVeto, /el veto es sobre apostar, no sobre quién gana/i);
    assert.match(htmlVeto, /quedó guardado en el historial/i);
    assert.equal(htmlVeto.includes('3.5 Goles'), false);
    assert.equal(htmlNoOp.includes('%'), false);
    assert.equal(/@\d/.test(htmlNoOp), false);
});

test('29. Armador de ticket (/ticket) evalúa cuotas, calcula combinada y pagos sin % ni @', async () => {
    const res = await VIVO.armarTicketEnVivo('/ticket', {
        radarOverride: {
            totalEnVivo: 2,
            oportunidades: [
                {
                    info: { partidoId: 'T1', estado: "38'", minuto: 38, telemetriaDisponible: true, local: { nombre: 'Arsenal', goles: 1 }, visitante: { nombre: 'Chelsea', goles: 1 } },
                    estado: { minuto: 38, golesActuales: 2, sotL: 4, sotV: 3, probs: { alMenosUnGolMas: 0.8 } },
                    seleccion: { operar: true, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5 Goles', cuotaMercado: 1.65, ev: 0.12 } }
                },
                {
                    info: { partidoId: 'T2', estado: "55'", minuto: 55, telemetriaDisponible: true, local: { nombre: 'Inter', goles: 0 }, visitante: { nombre: 'Milan', goles: 0 } },
                    estado: { minuto: 55, golesActuales: 0, sotL: 5, sotV: 1, probs: { L: 0.68 } },
                    seleccion: { operar: true, jugada: { clave: 'L', jugadaLimpia: 'Gana Inter', cuotaMercado: 1.80, ev: 0.14 } }
                }
            ]
        }
    });
    assert.equal(res.tipo, 'ticket');
    assert.match(res.texto, /TICKET SUGERIDO EN VIVO/);
    assert.match(res.texto, /Cuota combinada:\<\/b> 2\.97/);
    assert.match(res.texto, /S\/ 29\.70/);
    assert.equal(res.texto.includes('%'), false);
    assert.equal(/@\d/.test(res.texto), false);
});

test('30. Coherencia 1T (1-1 con gol HT), bloqueo fallos reales (Niger/Congo/Croatia) y memoria de seguimiento', async () => {
    VIVO.limpiarTesisActivas();

    // 1. Coherencia 1T: en 1-1 con pGolAntesDescanso >= 0.56 nunca debe decir "empate al descanso, marcador HT 1-1"
    const est11 = VIVO.calcularEstadoEnVivo({
        minuto: 19, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 3, possessionPct: 55 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 45 },
        telemetriaDisponible: true, lambdaBaseL: 2.3, lambdaBaseV: 1.9, rho: -0.04
    });
    assert.ok(est11.ht && est11.ht.pGolAntesDescanso >= 0.56);
    assert.notEqual(est11.ht.marcadorHT, '1-1');
    const desc11 = VIVO.describirTendenciaModelo({
        info: { local: { nombre: 'Arsenal', goles: 1 }, visitante: { nombre: 'London City', goles: 1 }, telemetriaDisponible: true, minuto: 19 },
        estado: est11
    });
    assert.equal(/empate al descanso.*marcador HT 1-1/i.test(desc11), false);

    // 2. Bloquea fallos reales observados: Niger 0-1 Morocco (perdedor con 0 tiros y cuota null) y Congo 0-0 min 18 (E)
    const estNiger = VIVO.calcularEstadoEnVivo({
        minuto: 35, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 0, wonCorners: 0, possessionPct: 26 },
        statsV: { shotsOnTarget: 4, totalShots: 6, wonCorners: 8, possessionPct: 74 },
        telemetriaDisponible: true, lambdaBaseL: 0.4, lambdaBaseV: 1.85, rho: -0.04
    });
    const selNiger = VIVO.seleccionarJugadaEnVivo({
        info: { partidoId: 'NIGER_35', ligaNombre: 'CAF', minuto: 35, estado: "35'", esEnVivo: true, esFinal: false, telemetriaDisponible: true, local: { nombre: 'Niger', goles: 0, rojas: 0 }, visitante: { nombre: 'Morocco', goles: 1, rojas: 0 } },
        estado: estNiger
    });
    if (selNiger.operar && selNiger.jugada) {
        assert.notEqual(selNiger.jugada.clave, 'OVER_1.5', 'Con perdedor en 0 tiros y sin cuota live no debe disparar OVER_1.5');
    }

    const estCongo = VIVO.calcularEstadoEnVivo({
        minuto: 18, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 55 },
        statsV: { shotsOnTarget: 0, totalShots: 2, wonCorners: 1, possessionPct: 45 },
        telemetriaDisponible: true, lambdaBaseL: 0.9, lambdaBaseV: 0.9, rho: -0.04
    });
    const selCongo = VIVO.seleccionarJugadaEnVivo({
        info: { partidoId: 'CONGO_18', ligaNombre: 'CAF', minuto: 18, estado: "18'", esEnVivo: true, esFinal: false, telemetriaDisponible: true, cuotas: { H: 2.55, D: 2.90, A: 2.85 }, local: { nombre: 'Congo', goles: 0, rojas: 0 }, visitante: { nombre: 'Comoros', goles: 0, rojas: 0 } },
        estado: estCongo
    });
    if (selCongo.operar && selCongo.jugada) {
        assert.notEqual(selCongo.jugada.clave, 'E', 'No debe recomendar Empate (1X2) al minuto 18');
    }

    // 3. Coherencia de tesis activa y pregunta de seguimiento sin repetir nombre de partido
    const aInicial = {
        info: { partidoId: 'SEG_1', estado: "28'", minuto: 28, telemetriaDisponible: true, local: { nombre: 'Arsenal', goles: 1 }, visitante: { nombre: 'London City', goles: 1 } },
        estado: { ...est11, minuto: 28, sotL: 4, sotV: 3, shotsL: 9, shotsV: 6, corL: 4, corV: 2, clrL: 3, clrV: 6 },
        seleccion: { operar: true, decision: 'JUGADA DETECTADA', jugada: { clave: 'OVER_2.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 2.5 Goles (al menos 1 gol más)', cuotaMercado: 1.65, ev: 0.11 }, motivos: ['Presión ofensiva alta'] }
    };
    VIVO.aplicarCoherenciaTesisActiva(aInicial);
    VIVO.ultimoContextoVivo.partidoId = 'SEG_1';
    VIVO.ultimoContextoVivo.partidoNombre = 'Arsenal vs London City';
    VIVO.ultimoContextoVivo.ultimoAnalisis = aInicial;
    VIVO.ultimoContextoVivo.actualizadoMs = Date.now();

    const aSeguimiento = {
        info: { partidoId: 'SEG_1', estado: "35'", minuto: 35, telemetriaDisponible: true, local: { nombre: 'Arsenal', goles: 1 }, visitante: { nombre: 'London City', goles: 1 } },
        estado: { ...est11, minuto: 35, sotL: 4, sotV: 3, shotsL: 10, shotsV: 6, corL: 4, corV: 2, clrL: 4, clrV: 7 },
        seleccion: { operar: false, decision: 'ESPERAR SEÑAL CLARA', jugada: null, motivos: ['Trámite equilibrado'] }
    };
    const rSeg = await VIVO.resolverConsultaEnVivo('le apuesto habra otro gol o no?', {
        vivosOverride: [{ partidoId: 'SEG_1', local: { nombre: 'Arsenal', goles: 1 }, visitante: { nombre: 'London City', goles: 1 }, estado: "35'" }],
        analisisOverride: aSeguimiento
    });
    assert.equal(rSeg.tipo, 'seguimiento');
    assert.match(rSeg.texto, /Arsenal.*London City/);
    assert.match(rSeg.texto, /Jugada:.*Más de 2\.5 Goles/);
    assert.equal(rSeg.texto.includes('%'), false);
    assert.equal(/@\d/.test(rSeg.texto), false);
    VIVO.limpiarTesisActivas();
});

test('31. Filtro volumen falso de tiros, mercado BTTS_SI y cuota mínima rentable en Apuesta Total', () => {
    const { evaluarJugadaReal } = require('./ia/conocimiento_vivo.js');

    // 1. Equipo con 8 tiros totales pero 1 solo al arco y 4 bloqueados -> volumen falso, no recomienda Gana Local ni 1X
    const estFalsoDom = VIVO.calcularEstadoEnVivo({
        minuto: 52, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 8, blockedShots: 1, wonCorners: 5, possessionPct: 58 },
        statsV: { shotsOnTarget: 1, totalShots: 3, blockedShots: 4, effectiveClearance: 10, wonCorners: 1, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 0.9, rho: -0.04
    });
    assert.equal(estFalsoDom.tirosSinPunteriaL, true, '8 tiros con 1 al arco y 4 bloqueados debe marcar tirosSinPunteriaL');
    const selFalso = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'FALSO_52', ligaNombre: 'Liga Test', minuto: 52, estado: "52'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Volumen FC', goles: 0, rojas: 0 },
            visitante: { nombre: 'Orden FC', goles: 0, rojas: 0 }
        },
        estado: estFalsoDom
    });
    if (selFalso.operar && selFalso.jugada) {
        assert.notEqual(selFalso.jugada.clave, 'L');
        assert.notEqual(selFalso.jugada.clave, '1X');
        assert.notEqual(selFalso.jugada.clave, 'DNB_L');
    }

    // 2. Partido abierto 1-0 al min 34 con el visitante presionando (4 al arco, 7 tiros, 4 córners) -> BTTS_SI habilitado y cuotaMinima >= 1.35
    const estBtts = VIVO.calcularEstadoEnVivo({
        minuto: 34, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 6, wonCorners: 3, possessionPct: 50 },
        statsV: { shotsOnTarget: 4, totalShots: 7, wonCorners: 4, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 1.65, lambdaBaseV: 1.85, rho: -0.04
    });
    assert.ok(estBtts.probs.btts >= 0.64, 'Partido 1-0 abierto con visitante presionando debe tener prob btts >= 0.64');
    const infoBtts = {
        partidoId: 'BTTS_34', ligaNombre: 'Bundesliga', minuto: 34, estado: "34'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Dortmund', goles: 1, rojas: 0 },
        visitante: { nombre: 'Leipzig', goles: 0, rojas: 0 }
    };
    const selBtts = VIVO.seleccionarJugadaEnVivo({ info: infoBtts, estado: estBtts });
    assert.equal(selBtts.operar, true);
    assert.ok(
        selBtts.jugada.clave === 'BTTS_SI' || selBtts.alternativa?.clave === 'BTTS_SI' || selBtts.jugada.clave === 'OVER_1.5',
        'Debe habilitar BTTS_SI u OVER_1.5 cuando 1-0 tiene al rival presionando con llegada real'
    );

    const htmlBtts = VIVO.formatearAnalisisEnVivo({ info: infoBtts, estado: estBtts, seleccion: selBtts });
    assert.equal(/Cuota min\./.test(htmlBtts), false, 'No debe imprimir Cuota min.');
    assert.equal(htmlBtts.includes('%'), false);
    assert.equal(/@\d/.test(htmlBtts), false);

    assert.equal(evaluarJugadaReal({ clave: 'BTTS_SI', mercado: 'Ambos Equipos Anotan (Sí)', gL: 1, gV: 1 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'BTTS_SI', mercado: 'Ambos Equipos Anotan (Sí)', gL: 2, gV: 0 }), 'PERDIDA');
});

test('32. Pronóstico pre-partido real (/hoy y previa): quién gana FT, ambos marcan BTTS, 1.ª mitad 1T y cuota mínima Apuesta Total', async () => {
    const formaL = { pj: 10, victorias: 8, empates: 1, derrotas: 1, gfMedio: 2.4, gcMedio: 1.1 };
    const formaV = { pj: 10, victorias: 7, empates: 2, derrotas: 1, gfMedio: 2.0, gcMedio: 1.2 };
    const cuotas = { H: 2.05, D: 3.60, A: 3.40, lineaTotales: 2.5, Over: 1.68, Under: 2.15, proveedor: 'DraftKings' };
    const baseCal = VIVO.calibrarLambdasPreviaConTotales({ lambdaBaseL: 1.70, lambdaBaseV: 1.40, rho: -0.04, origenFuerza: 'forma ESPN + cuotas' }, cuotas);
    assert.ok(baseCal.lambdaBaseL > 1.3 && baseCal.lambdaBaseV > 1.0);

    const estadoPrev = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: baseCal.lambdaBaseL, lambdaBaseV: baseCal.lambdaBaseV, rho: baseCal.rho,
        formaL, formaV
    });
    estadoPrev.lambdaBaseL = baseCal.lambdaBaseL;
    estadoPrev.lambdaBaseV = baseCal.lambdaBaseV;

    const infoPrev = {
        partidoId: 'PREV_CLASICO', ligaId: 'esp.1', ligaNombre: 'LALIGA',
        estado: 'Previa antes del partido', esEnVivo: false, esFinal: false, esPrevia: true,
        minuto: 0, telemetriaDisponible: false,
        local: { id: '83', nombre: 'Barcelona', goles: 0, rojas: 0 },
        visitante: { id: '86', nombre: 'Real Madrid', goles: 0, rojas: 0 },
        cuotas
    };

    const selPrev = VIVO.seleccionarJugadaPrevia({ info: infoPrev, estado: estadoPrev, formaL, formaV });
    assert.equal(selPrev.operar, true, 'Con forma real + cuotas previas claras debe emitir jugada pre-partido');
    assert.ok(selPrev.jugada && selPrev.jugada.prob >= 0.50);
    assert.ok(!selPrev.jugada.cuotaMercado || selPrev.jugada.cuotaMercado >= 1.45);

    const htmlPrev = VIVO.formatearAnalisisPrevia({ esPrevia: true, info: infoPrev, formaL, formaV, estado: estadoPrev, seleccion: selPrev });
    assert.match(htmlPrev, /PRONÓSTICO PRE-PARTIDO/);
    assert.match(htmlPrev, /1\. ¿Quién gana\? \(Final FT\):/);
    assert.match(htmlPrev, /2\. ¿Ambos equipos marcan\? \(BTTS\):/);
    assert.match(htmlPrev, /3\. ¿Cómo queda la 1\.ª mitad\? \(1T\):/);
    assert.match(htmlPrev, /JUGADA PRE-PARTIDO:/);
    assert.equal(htmlPrev.includes('%'), false);
    assert.equal(/@\d/.test(htmlPrev), false);

    // Sin cuotas ni suficiente historial previo (< 4 PJ) debe abstenerse en previa
    const sinDatos = VIVO.seleccionarJugadaPrevia({
        info: { ...infoPrev, cuotas: null },
        estado: estadoPrev,
        formaL: { pj: 1 },
        formaV: { pj: 1 }
    });
    assert.equal(sinDatos.operar, false);
    assert.match(sinDatos.decision, /SIN DATOS PREVIOS/);

    const rStart = await AF.procesarConsulta('/start', []);
    assert.match(rStart, /\/partidos/);
    assert.match(rStart, /\/vivo/);
});

test('33. Coherencia FT vs marcador y respaldo por estudio previo en copas sin cuotas/telemetría ESPN (Levante vs Eibar)', () => {
    const formaL = { pj: 2, gfMedio: 4.32, gcMedio: 1.0 };
    const formaV = { pj: 10, gfMedio: 1.07, gcMedio: 1.62 };
    const base = VIVO.estimarFuerzaBase({
        ligaId: 'esp.copa_de_la_reina',
        local: 'Levante',
        visita: 'Eibar',
        formaL,
        formaV,
        cuotas: null
    });

    for (const min of [17, 25]) {
        const estado = VIVO.calcularEstadoEnVivo({
            minuto: min,
            golesLocal: 0,
            golesVisita: 0,
            telemetriaDisponible: false,
            lambdaBaseL: base.lambdaBaseL,
            lambdaBaseV: base.lambdaBaseV,
            rho: base.rho,
            formaL,
            formaV
        });
        const info = {
            partidoId: `LEV_${min}`,
            ligaId: 'esp.copa_de_la_reina',
            ligaNombre: 'Spanish Copa de la Reina',
            minuto: min,
            estado: `${min}'`,
            esEnVivo: true,
            esFinal: false,
            telemetriaDisponible: false,
            local: { nombre: 'Levante', goles: 0, rojas: 0 },
            visitante: { nombre: 'Eibar', goles: 0, rojas: 0 },
            cuotas: null
        };
        const sel = VIVO.seleccionarJugadaEnVivo({ info, estado, formaL, formaV });
        assert.equal(sel.operar, true, `En min ${min} con ventaja previa clara de Levante no debe cerrarse sin pronóstico`);
        assert.notEqual(sel.jugada?.clave, 'OVER_0.5', 'No debe proponer OVER_0.5 partido completo en 1.er tiempo 0-0');
        assert.match(sel.jugada?.clave || '', /^(L|DNB_L|OVER_1\.5|HT_OVER_0\.5)$/);

        const html = VIVO.formatearAnalisisEnVivo({ info, estado, formaL, formaV, seleccion: sel });
        assert.equal(/triunfo de Levante.*marcador final proyectado 1-1/i.test(html), false, 'No debe contradecir triunfo con marcador 1-1');
        assert.equal(/No arriesgar en 1T todav/i.test(html), false, 'No debe contradecir proyección 1T con No arriesgar en 1T');
        assert.equal(html.includes('%'), false);
        assert.equal(/@\d/.test(html), false);
    }

    // 2. Alianza Atlético 0-1 Melgar (6 al arco en 23 tiros, 0 despejes) no debe marcar sin puntería ni muro con 0 despejes
    const estMelgar = VIVO.calcularEstadoEnVivo({
        minuto: 73, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 6, totalShots: 23, wonCorners: 8, possessionPct: 69, blockedShots: 9, effectiveClearance: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 7, wonCorners: 2, possessionPct: 31, blockedShots: 0, effectiveClearance: 0, redCards: 1 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.1, rho: -0.04
    });
    assert.equal(estMelgar.tirosSinPunteriaL, false, 'Con 6 tiros al arco no es volumen falso sin puntería');
    assert.equal(estMelgar.muroDefensivoContraV, false, 'Con 0 despejes no sostiene muro defensivo');
});

test('34. turso_sync normaliza URL libsql->https, codifica/decodifica argumentos y se desactiva en node --test', () => {
    const TURSO = require('./ia/turso_sync');
    assert.equal(TURSO.syncDeshabilitado(), true);
    assert.equal(TURSO.tursoConfigurado(), false);
    assert.equal(
        TURSO.normalizarUrlPipeline('libsql://agente-demo-user.turso.io'),
        'https://agente-demo-user.turso.io/v2/pipeline'
    );
    assert.equal(
        TURSO.normalizarUrlPipeline('https://agente-demo-user.turso.io/'),
        'https://agente-demo-user.turso.io/v2/pipeline'
    );
    assert.deepEqual(TURSO.codificarArg(null), { type: 'null' });
    assert.deepEqual(TURSO.codificarArg(42), { type: 'integer', value: '42' });
    assert.deepEqual(TURSO.codificarArg(1.75), { type: 'float', value: 1.75 });
    assert.deepEqual(TURSO.codificarArg('ok'), { type: 'text', value: 'ok' });
    assert.equal(TURSO.decodificarValor({ type: 'integer', value: '1862' }), 1862);
    assert.equal(TURSO.decodificarValor({ type: 'float', value: 0.50264 }), 0.50264);
    assert.equal(TURSO.decodificarValor({ type: 'null' }), null);
});

test('35. Cero "ESPERAR SEÑAL CLARA": siempre entrega mejor lectura con Riesgo ALTO, bloquea Empate min 66 y OVER_2.5 en 2-0 cómodo', () => {
    // 1. Min 73 0-0 cerrado (tipo Chelsea vs PSG): nunca "ESPERAR SEÑAL CLARA", siempre inclinación real
    const est73 = VIVO.calcularEstadoEnVivo({
        minuto: 73, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 7, wonCorners: 4, possessionPct: 51, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 3, possessionPct: 49, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.25, lambdaBaseV: 1.15, rho: -0.04
    });
    const info73 = {
        partidoId: 'CHE_PSG_73', ligaNombre: 'UEFA', minuto: 73, estado: "73'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Chelsea', goles: 0, rojas: 0 },
        visitante: { nombre: 'PSG', goles: 0, rojas: 0 },
        cuotas: null
    };
    const sel73 = VIVO.seleccionarJugadaEnVivo({ info: info73, estado: est73 });
    assert.equal(/ESPERAR SEÑAL CLARA/i.test(sel73.decision), false);
    if (!sel73.operar) {
        assert.ok(sel73.inclinacion && sel73.inclinacion.jugadaLimpia, 'Debe entregar mejor lectura concreta');
    }
    const html73 = VIVO.formatearAnalisisEnVivo({ info: info73, estado: est73, seleccion: sel73 });
    assert.equal(/ESPERAR SEÑAL CLARA/i.test(html73), false);
    assert.equal(html73.includes('%'), false);
    assert.equal(/@\d/.test(html73), false);

    // 2. Min 66 0-0 (tipo Coritiba vs Santos) no debe recomendar Empate (1X2) todavía
    const est66 = VIVO.calcularEstadoEnVivo({
        minuto: 66, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 6, wonCorners: 3, possessionPct: 48, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 7, wonCorners: 4, possessionPct: 52, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.15, lambdaBaseV: 1.25, rho: -0.04
    });
    const sel66 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'COR_SAN_66', ligaNombre: 'BRA', minuto: 66, estado: "66'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Coritiba', goles: 0, rojas: 0 },
            visitante: { nombre: 'Santos', goles: 0, rojas: 0 },
            cuotas: { live: { H: 3.1, D: 1.91, A: 2.9 } }
        },
        estado: est66
    });
    assert.notEqual(sel66.jugada?.clave, 'E', 'No debe recomendar Empate (1X2) en min 66');

    // 3. Min 25 2-0 cómodo (tipo Remo vs Chapecoense) sin cuotas live y visita con <2 SOT no debe disparar OVER_2.5
    const est25 = VIVO.calcularEstadoEnVivo({
        minuto: 25, golesLocal: 2, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 6, wonCorners: 2, possessionPct: 58, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 42, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.0, rho: -0.04
    });
    const sel25 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'REM_CHA_25', ligaNombre: 'BRA', minuto: 25, estado: "25'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Remo', goles: 2, rojas: 0 },
            visitante: { nombre: 'Chapecoense', goles: 0, rojas: 0 },
            cuotas: null
        },
        estado: est25
    });
    assert.notEqual(sel25.jugada?.clave, 'OVER_2.5', 'No debe exigir 3er gol temprano en 2-0 cómodo sin respuesta rival');
});

test('36. Auditor?a y auto-calibraci?n pre-partido (/hoy), rotaci?n en alineaciones', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const PREV = require('./ia/previa_aprendizaje');

    const dbMem = new DatabaseSync(':memory:');
    PREV.asegurarTablaPrevia(dbMem);

    // Registrar y cerrar 8 partidos BTTS_SI (6 ganados, 2 perdidos -> bono positivo)
    for (let i = 1; i <= 8; i++) {
        PREV.registrarPronosticoPrevia({
            info: {
                partidoId: `PREV_AUD_${i}`, ligaId: 'bra.1', ligaNombre: 'Serie A',
                local: { nombre: `Local${i}` }, visitante: { nombre: `Visita${i}` },
                fecha: new Date('2026-11-19T18:00:00Z')
            },
            estado: { probs: { L: 0.45, E: 0.25, V: 0.30, btts: 0.68 }, ht: { pL: 0.40, pE: 0.35, pV: 0.25 } },
            seleccion: { operar: true, jugada: { clave: 'BTTS_SI', mercado: 'Ambos Equipos Anotan (Sí)', cuotaMercado: 1.80, prob: 0.68 } }
        }, dbMem);
        const gana = i <= 6;
        const cerr = PREV.cerrarPronosticoPrevia(`PREV_AUD_${i}`, { gL: gana ? 2 : 1, gV: gana ? 1 : 0, gL_HT: 1, gV_HT: 0 }, dbMem);
        assert.equal(cerr.cerrado, 1);
        assert.equal(cerr.acierto_jugada, gana ? 1 : 0);
        assert.equal(cerr.acierto_btts, gana ? 1 : 0);
        assert.equal(cerr.acierto_ht, 1);
    }

    const bonos = PREV.obtenerBonosMercadoPrevia(dbMem);
    assert.ok(bonos.BTTS_SI > 0, `Con 6/8 (75%) debe otorgar bono positivo, obtuvo ${bonos.BTTS_SI}`);
    const res = PREV.resumenPreviaAuditoria(5, dbMem);
    assert.equal(res.cerrados, 8);
    assert.equal(res.jugadaG, 6);
    assert.equal(res.jugadaP, 2);

    // Rotación fuerte confirmada aparece limpia en formatearAnalisisPrevia
    const htmlRot = VIVO.formatearAnalisisPrevia({
        info: {
            partidoId: 'ROT_1', ligaId: 'esp.copa', ligaNombre: 'Copa', estado: 'Programado',
            local: { nombre: 'Club A' }, visitante: { nombre: 'Club B' },
            cuotas: null,
            alineaciones: { disponible: true, cambiosL: 6, cambiosV: 1, rotacionFuerteL: true, rotacionFuerteV: false }
        },
        estado: { probs: { L: 0.35, E: 0.30, V: 0.35, btts: 0.50 }, ht: { pL: 0.30, pE: 0.40, pV: 0.30, pGolAntesDescanso: 0.55, marcadorHT: '0-0' }, lambdaBaseL: 1.0, lambdaBaseV: 1.1 },
        seleccion: { operar: false, decision: 'PREVIA CERRADA · RIESGO ALTO', inclinacion: { jugadaLimpia: 'Club B o Empate (X2)', cuotaMinima: 1.55 } }
    });
    assert.match(htmlRot, /Alineación \(rotación\): Club A 6 cambios/);
    assert.equal(htmlRot.includes('%'), false);
    assert.equal(/@\d/.test(htmlRot), false);
});

test('37. Regla inmutable 1 partido = 1 jugada oficial: jamás guarda una 2.ª apuesta distinta ni oculta un fallo inicial', () => {
    const { DatabaseSync } = require('node:sqlite');
    const AA = require('./ia/auto_alimentacion');
    const BT = require('./ia/backtest_roi');

    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT,
            prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, aprobado INTEGER, motivo TEXT,
            marcador_final TEXT, y_real INTEGER, acierto INTEGER,
            minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT
        );
    `);

    // 1. Primera jugada oficial en min 20 (FALLA porque el partido termina 1-0)
    dbMem.prepare(`
        INSERT INTO predicciones_ia (id, partido_id, liga, fecha, local, visitante, mercado, cuota, aprobado, marcador_final, y_real, acierto, minuto, metadata_json, fecha_analisis)
        VALUES ('PRED_IMM_20', 'IMM_1', 'bra.1', '2026-11-20', 'Local A', 'Visita B', 'Más de 2.5 Goles', 1.80, 1, '1 - 0', 0, 0, 20, '{"claveJugada":"OVER_2.5"}', '2026-11-20T14:20:00Z')
    `).run();

    // 2. Segunda jugada posterior en min 65 (GANARÍA, pero jamás debe reemplazar a la primera)
    dbMem.prepare(`
        INSERT INTO predicciones_ia (id, partido_id, liga, fecha, local, visitante, mercado, cuota, aprobado, marcador_final, y_real, acierto, minuto, metadata_json, fecha_analisis)
        VALUES ('PRED_IMM_65', 'IMM_1', 'bra.1', '2026-11-20', 'Local A', 'Visita B', 'Menos de 2.5 Goles', 1.50, 1, '1 - 0', 0, 1, 65, '{"claveJugada":"UNDER_2.5"}', '2026-11-20T15:05:00Z')
    `).run();

    const oficial = AA.obtenerJugadaOficialPartido('IMM_1', dbMem);
    assert.equal(oficial.id, 'PRED_IMM_20', 'Debe devolver estrictamente la PRIMERA jugada oficial emitida');
    assert.equal(oficial.mercado, 'Más de 2.5 Goles');

    const hist = BT.obtenerHistorialReciente(10, dbMem);
    assert.equal(hist.totalUnicos, 1);
    assert.equal(hist.fallados, 1, 'Si la primera jugada falló, /historial debe marcarla FALLADA, nunca taparla con la segunda');
    assert.equal(hist.acertados, 0);
    assert.equal(hist.picks[0].mercado, 'Más de 2.5 Goles');
});

test('38. Jugadas bloqueadas ya cumplidas (3-0 Over 1.5 o HT 2-0 Over 0.5 1T) no se ofrecen activas, cero Cuota 0.00 y cero link 1.er', () => {
    assert.equal(
        VIVO.estadoJugadaBloqueadaEnVivo('OVER_1.5', 'Más de 1.5 Goles', { local: { goles: 3 }, visitante: { goles: 0 }, estado: "74'" }, { minuto: 74 }),
        'YA_GANADA'
    );
    assert.equal(
        VIVO.estadoJugadaBloqueadaEnVivo('HT_OVER_0.5', 'Más de 0.5 Goles (1er Tiempo)', { local: { goles: 2 }, visitante: { goles: 0 }, estado: 'HT' }, { minuto: 45 }),
        'YA_GANADA'
    );
    assert.equal(
        VIVO.estadoJugadaBloqueadaEnVivo('OVER_1.5', 'Más de 1.5 Goles', { local: { goles: 0 }, visitante: { goles: 0 }, estado: "20'" }, { minuto: 20 }),
        'ACTIVA'
    );
    assert.equal(
        VIVO.estadoJugadaBloqueadaEnVivo('UNDER_1.5', 'Menos de 1.5 Goles', { local: { goles: 2 }, visitante: { goles: 0 }, estado: "60'" }, { minuto: 60 }),
        'YA_PERDIDA'
    );

    const htmlSinCero = VIVO.formatearAnalisisEnVivo({
        info: {
            partidoId: 'NO_ZERO', ligaId: 'fifa.world.u17', ligaNombre: 'U17', estado: "15'", minuto: 15,
            telemetriaDisponible: false, local: { nombre: 'Italy U17', goles: 0 }, visitante: { nombre: 'Jamaica U17', goles: 0 }
        },
        estado: { probs: { L: 0.6, E: 0.2, V: 0.2, alMenosUnGolMas: 0.85, proxGolL: 0.65, proxGolV: 0.2 }, minuto: 15, sotL: 0, sotV: 0, shotsL: 0, shotsV: 0, corL: 0, corV: 0, clrL: 0, clrV: 0 },
        seleccion: {
            operar: true,
            jugada: { clave: 'HT_OVER_0.5', jugadaLimpia: 'Más de 0.5 Goles en 1er Tiempo (1T)', cuotaMercado: null, cuotaMinima: 1.55 }
        }
    });
    assert.equal(/Cuota 0\.00/.test(htmlSinCero), false, 'Nunca debe imprimir Cuota 0.00');
    assert.equal(/1\.er/.test(htmlSinCero), false, 'Nunca debe imprimir 1.er que Telegram convierte en link');
    assert.equal(/Cuota min\./.test(htmlSinCero), false, 'Nunca debe imprimir Cuota min. 1.55 inventada');
    assert.match(htmlSinCero, /PRONÓSTICO:/);
});

test('39. Auditoría limpia: descarta cuotas pre-partido/congeladas tras gol, califica 1T y Próximo Gol por snapshots y prohíbe cuota ficticia 1.65', () => {
    const { DatabaseSync } = require('node:sqlite');
    const CON = require('./ia/conocimiento_vivo');
    const BT = require('./ia/backtest_roi');

    // 1. Cuota live idéntica a pre-partido cuando ya hubo un gol -> bloqueada por congelada
    const cuotasCongeladas = {
        H: 3.45, D: 2.95, A: 2.20, lineaTotales: 1.5, Over: 1.53, Under: 2.30,
        live: { H: 3.45, D: 2.95, A: 2.20, lineaTotales: 1.5, Over: 1.53, Under: 2.30 }
    };
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'V' }, cuotasCongeladas, { minuto: 18, golesActuales: 1 }), null);
    assert.equal(VIVO.resolverCuotaRealParaMercado({ clave: 'OVER_1.5' }, cuotasCongeladas, { minuto: 10, golesActuales: 1 }), null);

    // 2. esJugadaYaResueltaAlEmitir detecta Over 1.5 emitido en 1-1
    assert.equal(CON.esJugadaYaResueltaAlEmitir('OVER_1.5', 'Más de 1.5 Goles', { local: 1, visita: 1 }), true);
    assert.equal(CON.esJugadaYaResueltaAlEmitir('OVER_1.5', 'Más de 1.5 Goles', { local: 1, visita: 0 }), false);

    // 3. Inferencia de marcador HT (1T) y Próximo Gol desde secuencia de snapshots en BD
    const dbMem = new DatabaseSync(':memory:');
    MC.asegurarTablaObservaciones(dbMem);
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, cuotas_json TEXT, aprobado INTEGER, marcador_final TEXT,
            y_real INTEGER, acierto INTEGER, minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT
        );
    `);

    for (const [m, gl, gv] of [[20, 0, 0], [44, 0, 1], [48, 0, 1], [70, 1, 1]]) {
        MC.guardarObservacionVivo({
            partidoId: 'M_HT_PROX', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: 'Loc', visita: 'Vis',
            minuto: m, golesL: gl, golesV: gv,
            statsL: { shotsOnTarget: 2, totalShots: 5 }, statsV: { shotsOnTarget: 2, totalShots: 5 },
            cuotas: { H: 2.10, D: 3.30, A: 3.50 }
        }, dbMem);
    }
    const htInf = CON.inferirMarcadorHTDeSnapshots(dbMem, 'M_HT_PROX', 1, 1);
    assert.deepEqual(htInf, { gL_HT: 0, gV_HT: 1 });
    const proxInf = CON.inferirProximoGolDeSnapshots(dbMem, 'M_HT_PROX', { local: 0, visita: 0 });
    assert.equal(proxInf, 'visitante');

    // 4. auditarPaperTrading respeta el 1er pick oficial aunque no tenga cuota (no salta al min 70) y descarta cuotas pre-partido obsoletas
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P_A_20', 'M_A', 'esp.1', 'SP1', '2026-11-16', 'TeamA', 'TeamB', 0.5, 0.3, 0.2,
        'Más de 1.5 Goles', null, '{"H":2.0,"D":3.2,"A":3.8}', 1, '2-1', 0, 1, 20, '{"claveJugada":"OVER_1.5","golesAlMomento":{"local":0,"visita":0}}', '2026-11-16T12:20:00Z'
    );
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P_A_70', 'M_A', 'esp.1', 'SP1', '2026-11-16', 'TeamA', 'TeamB', 0.7, 0.2, 0.1,
        'TeamA (1X2)', 2.10, '{"H":2.0,"D":3.2,"A":3.8}', 1, '2-1', 0, 1, 70, '{"claveJugada":"L","cuotaEsLive":true,"golesAlMomento":{"local":1,"visita":1}}', '2026-11-16T13:10:00Z'
    );
    // Partido M_B con cuota pre-partido obsoleta (4.90 cuando ya iban 3-1 al min 65)
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P_B_65', 'M_B', 'esp.1', 'SP1', '2026-11-16', 'Saudi', 'Korea', 0.8, 0.1, 0.1,
        'Saudi (1X2)', 4.90, '{"H":4.9,"D":3.5,"A":1.74}', 1, '3-1', 0, 1, 65, '{"claveJugada":"L","golesAlMomento":{"local":3,"visita":1}}', '2026-11-16T14:00:00Z'
    );

    const pt = BT.auditarPaperTrading(dbMem);
    assert.equal(pt.aprobados.n, 0, 'No debe saltar al 2do snapshot de M_A ni contar la cuota pre-partido 4.90 de M_B');
    assert.equal(pt.descartadasPorCuotaPrePartido, 1);
});

test('40. /historial muestra pendientes en curso, separa [Radar]/[Auto], corrige recorte de Últimos 15 y promueve origen sin romper 1 pick/partido', () => {
    const { DatabaseSync } = require('node:sqlite');
    const AA = require('./ia/auto_alimentacion');
    const BT = require('./ia/backtest_roi');

    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, cuotas_json TEXT, aprobado INTEGER, motivo TEXT,
            marcador_final TEXT, y_real INTEGER, acierto INTEGER, minuto INTEGER,
            metadata_json TEXT, fecha_analisis TEXT
        );
    `);

    // 1. Insertar 15 jugadas operadas cerradas + 6 proyecciones sin apuesta más recientes (antes el bug mostraba solo 9)
    for (let i = 1; i <= 15; i++) {
        const esRadar = i <= 3;
        dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            `OP_${i}`, `P_OP_${i}`, 'fra.2', 'F2', '2026-11-20', `Loc${i}`, `Vis${i}`, 0.5, 0.3, 0.2,
            'Más de 1.5 Goles', null, null, 1, 'JUGADA', '2 - 1', 0, 1, 30,
            JSON.stringify({ claveJugada: 'OVER_1.5', origen: esRadar ? 'RADAR' : 'CENTINELA', mostradoAlUsuario: esRadar, origenUsuario: esRadar ? 'RADAR' : null }),
            `2026-11-20T10:${String(i).padStart(2, '0')}:00Z`
        );
    }
    for (let j = 1; j <= 6; j++) {
        dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            `PR_${j}`, `P_PR_${j}`, 'fra.2', 'F2', '2026-11-20', `SoloL${j}`, `SoloV${j}`, 0.5, 0.3, 0.2,
            null, null, null, 0, 'SOLO PROY', '1 - 0', 0, 1, 40, '{}',
            `2026-11-20T11:${String(j).padStart(2, '0')}:00Z`
        );
    }

    // 2. Insertar 2 partidos EN CURSO / pendientes de cierre (y_real IS NULL): uno de CENTINELA que luego se muestra en /radar
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'PEND_METZ_35', 'METZ_1', 'fra.2', 'F2', '2026-11-20', 'Metz', 'Boulogne', 0.45, 0.30, 0.25,
        'Más de 2.5 Goles', null, null, 1, 'JUGADA', null, null, null, 35,
        JSON.stringify({ claveJugada: 'OVER_2.5', origen: 'CENTINELA', mostradoAlUsuario: false }),
        '2026-11-20T14:35:00Z'
    );
    const promovido = AA.marcarJugadaMostradaAlUsuario('METZ_1', 'RADAR', dbMem);
    assert.equal(promovido, true);

    const hist = BT.obtenerHistorialReciente(15, dbMem);
    assert.equal(hist.picksOperadas.length, 15, 'Debe devolver las 15 jugadas recomendadas completas, no 9');
    assert.equal(hist.usuario.total, 3);
    assert.equal(hist.centinelaBg.total, 12);
    assert.equal(hist.pendientes.length, 1);
    assert.equal(hist.pendientes[0].local, 'Metz');
    assert.equal(hist.pendientes[0].mostradoAlUsuario, true);
    assert.equal(hist.pendientes[0].origen, 'RADAR');

    const html = BT.formatearHistorialTexto(hist);
    assert.match(html, /Últimos 15 pronósticos cerrados:/);
    assert.match(html, /En curso \/ pendientes de cierre \(1\):/);
    assert.match(html, /Metz vs Boulogne<\/b> \[Radar\]/);
    assert.match(html, /Mostradas en \/radar o chat:/);
    assert.equal(html.includes('%'), false);
    assert.equal(html.includes('@'), false);
});

test('41. Cero caza de cuotas: 1-0 min 30 NO se fuerza a OVER_2.5 y min 82 NO caza Over de baja prob por cuota alta', () => {
    // 1. 1-0 al min 30 abierto (tipo Bournemouth vs Man City): nunca debe forzar OVER_2.5 saltándose OVER_1.5
    const est10m30 = VIVO.calcularEstadoEnVivo({
        minuto: 30, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 52, redCards: 0 },
        statsV: { shotsOnTarget: 3, totalShots: 7, wonCorners: 3, possessionPct: 48, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.4, rho: -0.04
    });
    const sel10m30 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_FORCE_OVER25', ligaNombre: 'Premier', minuto: 30, estado: "30'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Bournemouth', goles: 1, rojas: 0 },
            visitante: { nombre: 'Man City', goles: 0, rojas: 0 }
        },
        estado: est10m30
    });
    assert.equal(sel10m30.operar, true);
    assert.notEqual(sel10m30.jugada.clave, 'OVER_2.5', 'En 1-0 al min 30 no debe saltar OVER_1.5 para cazar cuota en OVER_2.5');
    assert.equal(sel10m30.jugada.clave, 'OVER_1.5');

    // 2. Min 82 en 1-1 con cuota Over 2.5 jugosa (3.80): jamás debe disparar OVER_2.5 con baja probabilidad
    const est82 = VIVO.calcularEstadoEnVivo({
        minuto: 82, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 5, totalShots: 14, wonCorners: 6, possessionPct: 55, redCards: 0 },
        statsV: { shotsOnTarget: 4, totalShots: 11, wonCorners: 5, possessionPct: 45, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 1.5, rho: -0.04
    });
    const sel82 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_CHASE_MIN82', ligaNombre: 'Championship', minuto: 82, estado: "82'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 2.9, D: 1.7, A: 4.5, lineaTotales: 2.5, Over: 3.80, Under: 1.25 } },
            local: { nombre: 'Millwall', goles: 1, rojas: 0 },
            visitante: { nombre: 'Sabadell', goles: 1, rojas: 0 }
        },
        estado: est82
    });
    assert.notEqual(sel82.jugada?.clave, 'OVER_2.5', 'Jamás debe cazar OVER_2.5 al min 82 por cuota alta');
});

test('42. Contexto real en vivo: lesiones (arquero/atacante), calidad de remates (palos/área vs lejos) y rotación en vivo', () => {
    const payloadSim = {
        rosters: [
            {
                homeAway: 'home',
                roster: [
                    { starter: true, subbedOut: false, athlete: { displayName: 'Nick Pope' }, position: { abbreviation: 'G' } },
                    { starter: true, subbedOut: false, athlete: { displayName: 'Harvey Barnes' }, position: { abbreviation: 'F' } }
                ]
            },
            {
                homeAway: 'away',
                roster: [
                    { starter: true, subbedOut: true, athlete: { displayName: 'David Raya' }, position: { abbreviation: 'G' } },
                    { starter: true, subbedOut: false, athlete: { displayName: 'Bukayo Saka' }, position: { abbreviation: 'RW' } }
                ]
            }
        ],
        keyEvents: [
            { clock: { displayValue: "47'" }, type: { text: 'Start Delay' }, team: { displayName: 'Arsenal' }, text: 'Delay in match because of an injury David Raya (Arsenal).' },
            { clock: { displayValue: "48'" }, type: { text: 'Substitution' }, team: { displayName: 'Arsenal' }, text: 'Substitution, Arsenal. Neto replaces David Raya because of an injury.' }
        ],
        commentary: [
            { time: { displayValue: "20'" }, text: 'Attempt missed. Harvey Barnes (Newcastle United) right footed shot from very close range hits the left post.' },
            { time: { displayValue: "35'" }, text: 'Attempt saved. Harvey Barnes (Newcastle United) header from the centre of the box is saved.' },
            { time: { displayValue: "40'" }, text: 'Attempt missed. Bukayo Saka (Arsenal) left footed shot from outside the box is high and wide.' },
            { time: { displayValue: "42'" }, text: 'Attempt missed. Bukayo Saka (Arsenal) left footed shot from outside the box is high and wide.' }
        ]
    };

    const ctx = VIVO.extraerContextoVivoESPN(payloadSim, 'Newcastle United', 'Arsenal');
    assert.equal(ctx.disponible, true);
    assert.equal(ctx.lesionPorteroV, true, 'Debe detectar lesión del arquero visitante David Raya');
    assert.equal(ctx.porteroSalioV, true, 'Debe detectar salida del arquero titular visitante');
    assert.equal(ctx.palosL, 1, 'Debe detectar tiro al palo del local');
    assert.equal(ctx.tirosAreaL, 1, 'Debe detectar tiro dentro del área del local');
    assert.equal(ctx.tirosFueraAreaV, 2, 'Debe detectar tiros lejanos fuera del área de la visita');

    // Con el mismo boxscore bruto, el contexto real (arquero rival lesionado + ocasiones dentro del área/palo) debe elevar lambdaVivoL
    const baseArgs = {
        minuto: 50, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 3, totalShots: 6, wonCorners: 3, possessionPct: 50 },
        statsV: { shotsOnTarget: 3, totalShots: 6, wonCorners: 3, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 1.4, rho: -0.04
    };
    const estSinCtx = VIVO.calcularEstadoEnVivo(baseArgs);
    const estConCtx = VIVO.calcularEstadoEnVivo({ ...baseArgs, contextoVivo: ctx });
    assert.ok(estConCtx.lambdaVivoL > estSinCtx.lambdaVivoL, 'Lesión de arquero rival + ocasiones claras en área debe subir lambdaVivoL');

    // Rotación fuerte confirmada en alineaciones también ajusta en vivo
    const estConRot = VIVO.calcularEstadoEnVivo({
        ...baseArgs,
        alineaciones: { disponible: true, cambiosL: 6, cambiosV: 1, rotacionFuerteL: true, rotacionFuerteV: false }
    });
    assert.ok(estConRot.lambdaVivoL < estSinCtx.lambdaVivoL, 'Rotación fuerte (>=5 cambios) debe bajar lambdaVivoL también en vivo');

    const incTxt = VIVO.resumirIncidenciasVivas({
        local: { nombre: 'Newcastle United' },
        visitante: { nombre: 'Arsenal' },
        contextoVivo: ctx,
        alineaciones: { disponible: true, cambiosL: 0, cambiosV: 6, rotacionFuerteL: false, rotacionFuerteV: true }
    });
    assert.match(incTxt, /lesión David Raya/i);
    assert.match(incTxt, /tiros al palo/i);
    assert.match(incTxt, /rotación fuerte Arsenal/i);
});

test('43. /radar entrega tandas de 3 pronósticos claros, omite ya entregados en la siguiente tanda y chat jamás cubre un fallo con otro pronóstico', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const AA = require('./ia/auto_alimentacion');
    VIVO.limpiarRadarEntregados();
    VIVO.limpiarTesisActivas();

    // 1. Crear 6 partidos en vivo (5 con pronóstico claro + 1 sin señal)
    const mkPartido = (id, loc, vis, opera, score) => ({
        id: String(id),
        partidoId: String(id),
        ligaId: 'eng.1',
        ligaNombre: 'Premier League',
        estado: "35'",
        minuto: 35,
        local: { nombre: loc, goles: 1 },
        visitante: { nombre: vis, goles: 0 },
        _mock: {
            info: {
                partidoId: String(id), ligaId: 'eng.1', ligaNombre: 'Premier League',
                estado: "35'", minuto: 35, esEnVivo: true, telemetriaDisponible: true,
                local: { nombre: loc, goles: 1, rojas: 0 },
                visitante: { nombre: vis, goles: 0, rojas: 0 }
            },
            estado: { minuto: 35, golesActuales: 1, sotL: 5, sotV: 2, shotsL: 10, shotsV: 5, corL: 4, corV: 2, clrL: 4, clrV: 8, probs: { L: 0.78, alMenosUnGolMas: 0.85 } },
            seleccion: opera
                ? { operar: true, decision: 'JUGADA DETECTADA', scoreInterno: score, jugada: { clave: 'OVER_1.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 1.5 Goles (al menos 1 gol más)', mercado: 'Más de 1.5 Goles', cuotaMercado: null, cuotaEsLive: false } }
                : { operar: false, decision: 'PARTIDO CERRADO', scoreInterno: 0, jugada: null, inclinacion: { clave: 'OVER_1.5', jugadaLimpia: 'Más de 1.5 Goles' } }
        }
    });

    const vivosSim = [
        mkPartido('R1', 'Equipo A1', 'Rival B1', true, 0.90),
        mkPartido('R2', 'Equipo A2', 'Rival B2', true, 0.86),
        mkPartido('R3', 'Equipo A3', 'Rival B3', true, 0.82),
        mkPartido('R4', 'Equipo A4', 'Rival B4', true, 0.79),
        mkPartido('R5', 'Equipo A5', 'Rival B5', true, 0.76),
        mkPartido('R6', 'SinSenal L', 'SinSenal V', false, 0)
    ];

    const optsBase = {
        tanda: 3,
        vivosOverride: vivosSim,
        analizarOverride: p => p._mock
    };

    // Tanda 1: devuelve exactamente 3 pronósticos claros (R1, R2, R3) y NO incluye "Otros en juego" ni "SinSenal"
    const t1 = await VIVO.escanearRadarEnVivo(40, optsBase);
    assert.equal(t1.oportunidades.length, 3);
    assert.deepEqual(t1.oportunidades.map(x => x.info.partidoId), ['R1', 'R2', 'R3']);
    assert.equal(/Otros en juego/i.test(t1.texto), false, 'No debe imprimir lista de Otros en juego (Riesgo ALTO)');
    assert.equal(/SinSenal/.test(t1.texto), false, 'No debe incluir partidos sin señal clara');
    assert.equal(t1.texto.includes('%'), false);
    assert.equal(/@\d/.test(t1.texto), false);

    // Tanda 2: al pedir /radar otra vez, omite R1, R2, R3 y entrega R4, R5
    const t2 = await VIVO.escanearRadarEnVivo(40, optsBase);
    assert.equal(t2.oportunidades.length, 2);
    assert.deepEqual(t2.oportunidades.map(x => x.info.partidoId), ['R4', 'R5']);
    assert.equal(t2.omitidosCount, 3);
    assert.equal(/Equipo A1/.test(t2.texto), false, 'No debe repetir partidos ya entregados en la tanda 1');

    // Tanda 3: ya no quedan partidos nuevos claros -> responde limpio sin forzar R6 (sin señal)
    const t3 = await VIVO.escanearRadarEnVivo(40, optsBase);
    assert.equal(t3.oportunidades.length, 0);
    assert.match(t3.texto, /No hay partidos nuevos con pronóstico claro/i);

    // 2. obtenerPartidosMostradosAlUsuario en SQLite devuelve solo los mostrados al usuario
    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`CREATE TABLE predicciones_ia (id TEXT PRIMARY KEY, partido_id TEXT, aprobado INTEGER, metadata_json TEXT, fecha_analisis TEXT, fecha TEXT);`);
    const ahora = new Date().toISOString();
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?)`).run('P1', 'M_USER', 1, JSON.stringify({ mostradoAlUsuario: true }), ahora, ahora);
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?)`).run('P2', 'M_AUTO', 1, JSON.stringify({ mostradoAlUsuario: false }), ahora, ahora);
    const mostrados = AA.obtenerPartidosMostradosAlUsuario(dbMem, 24);
    assert.equal(mostrados.has('M_USER'), true);
    assert.equal(mostrados.has('M_AUTO'), false);

    // 3. Coherencia estricta: tras 20 min sin remates, jamás cambia OVER_1.5 por UNDER_1.5 para "cubrir" el pronóstico original
    const a1 = {
        info: { partidoId: 'COH_1', minuto: 30, local: { nombre: 'Loc', goles: 1 }, visitante: { nombre: 'Vis', goles: 0 } },
        estado: { minuto: 30, sotL: 3, sotV: 2, rojasL: 0, rojasV: 0, probs: { alMenosUnGolMas: 0.80, sinMasGoles: 0.20 } },
        seleccion: { operar: true, jugada: { clave: 'OVER_1.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 1.5 Goles' }, motivos: [] }
    };
    VIVO.aplicarCoherenciaTesisActiva(a1);
    const a2 = {
        info: { partidoId: 'COH_1', minuto: 55, local: { nombre: 'Loc', goles: 1 }, visitante: { nombre: 'Vis', goles: 0 } },
        estado: { minuto: 55, sotL: 3, sotV: 2, rojasL: 0, rojasV: 0, probs: { alMenosUnGolMas: 0.45, sinMasGoles: 0.72 } },
        seleccion: { operar: true, jugada: { clave: 'UNDER_1.5', tipo: 'TOTALES', jugadaLimpia: 'Menos de 1.5 Goles' }, motivos: [] }
    };
    VIVO.aplicarCoherenciaTesisActiva(a2);
    assert.equal(a2.seleccion.jugada.clave, 'OVER_1.5', 'Jamás debe voltear el pronóstico oficial a UNDER_1.5 para tapar un posible fallo');
    assert.match(a2.seleccion.cambioTesisNota || '', /no se emite otro pronóstico/i);

    VIVO.limpiarRadarEntregados();
    VIVO.limpiarTesisActivas();
});

test('44. Eliminatorias ida/vuelta, rigor por calidadDatos y calibrador estadístico walk-forward', () => {
    const CAL = require('./ia/calibrador_vivo');

    // 1. Eliminatoria vuelta con global decidido (3-0 en el global al min 65)
    const dataVuelta = {
        header: {
            league: { name: 'UEFA Champions League', slug: 'uefa.champions' },
            competitions: [{
                leg: 2,
                notes: [{ headline: '2nd Leg - Real Madrid leads 3-0 on aggregate' }]
            }]
        }
    };
    const elim = VIVO.extraerContextoEliminatoriaESPN(dataVuelta, 'Real Madrid', 'RB Leipzig', 65);
    assert.equal(elim.esVuelta, true);
    assert.equal(elim.globalLocal, 3);
    assert.equal(elim.globalVisita, 0);
    assert.equal(elim.ventajaGlobalDecidida, true);

    // Con eliminatoria ya decidida, las lambdas vivas deben reducirse respecto a un partido normal
    const baseCtx = {
        minuto: 65, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 3, possessionPct: 54 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 2, possessionPct: 46 },
        telemetriaDisponible: true, lambdaBaseL: 1.6, lambdaBaseV: 1.1, rho: -0.04
    };
    const estNorm = VIVO.calcularEstadoEnVivo(baseCtx);
    const estElim = VIVO.calcularEstadoEnVivo({ ...baseCtx, eliminatoria: elim });
    assert.ok(estElim.lambdaVivoL < estNorm.lambdaVivoL && estElim.lambdaVivoV < estNorm.lambdaVivoV);

    // 2. Rigor proporcional a calidadDatos: un Over justo en 0.59 opera en ALTA pero se frena en MEDIA (sin comentario/rosters)
    const estBorder = {
        minuto: 50, golesActuales: 1, sotL: 4, sotV: 2, shotsL: 9, shotsV: 5, corL: 4, corV: 2,
        posL: 55, posV: 45, clrL: 4, clrV: 6, blkL: 1, blkV: 1, ycL: 1, ycV: 1, acrL: 2, crsL: 6, acrV: 1, crsV: 4,
        rojasL: 0, rojasV: 0, xgVivoL: 1.1, xgVivoV: 0.7,
        muroDefensivoContraL: false, muroDefensivoContraV: false, posesionEsterilL: false, posesionEsterilV: false,
        tirosSinPunteriaL: false, tirosSinPunteriaV: false,
        probs: { L: 0.45, E: 0.30, V: 0.25, '1X': 0.75, X2: 0.55, dnbL: 0.54, dnbV: 0.46, alMenosUnGolMas: 0.59, sinMasGoles: 0.41, proxGolL: 0.35, proxGolV: 0.24, over15: 0.59, over25: 0.32 }
    };
    const infoBorder = {
        partidoId: 'QUAL_1', ligaNombre: 'Liga Menor', minuto: 50, estado: "50'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Club X', goles: 1, rojas: 0 },
        visitante: { nombre: 'Club Y', goles: 0, rojas: 0 }
    };
    const selAlta = VIVO.seleccionarJugadaEnVivo({ info: { ...infoBorder, calidadDatos: 'ALTA' }, estado: estBorder });
    const selMedia = VIVO.seleccionarJugadaEnVivo({ info: { ...infoBorder, calidadDatos: 'MEDIA' }, estado: estBorder });
    assert.equal(selAlta.operar, true, 'En calidad ALTA un Over con 59% de prob sí opera');
    assert.equal(selMedia.operar, false, 'En calidad MEDIA (sin comentario/alineaciones) exige +3% extra y frena el 59%');

    // 3. Calibrador walk-forward: rechaza muestra insuficiente y respeta gate anti-sobreajuste sin escribir a disco
    const calInsuf = CAL.calibrarPesosWalkForward(null, { muestrasOverride: [], minMuestras: 150, guardarArchivo: false });
    assert.equal(calInsuf.validadoWalkForward, false);
    assert.equal(calInsuf.pesos.pesoSot, CAL.PESOS_DEFAULT.pesoSot);

    const muestrasSim = [];
    for (let i = 0; i < 180; i++) {
        const min = 20 + (i % 55);
        const sotL = 2 + (i % 5);
        const sotV = 1 + (i % 4);
        muestrasSim.push({
            partidoId: `SIM_${i}`, liga: 'eng.1', min, gL: i % 2, gV: 0,
            sotL, sotV, shotsL: sotL * 2 + 2, shotsV: sotV * 2 + 1, corL: 3, corV: 2,
            lamBaseL: 1.5, lamBaseV: 1.1, tieneLamBaseReal: true,
            golesRestReal: (i % 4 === 0) ? 0 : 1,
            yMasGol: (i % 4 === 0) ? 0 : 1,
            y1X2: (i % 3 === 0) ? 1 : 0
        });
    }
    const calSim = CAL.calibrarPesosWalkForward(null, { muestrasOverride: muestrasSim, minMuestras: 150, guardarArchivo: false });
    assert.equal(calSim.nTotal, 180);
    assert.equal(calSim.nTrain, 126);
    assert.equal(calSim.nTest, 54);
    assert.ok(calSim.metricasOutOfSample && Number.isFinite(calSim.metricasOutOfSample.base.scoreCompuesto));
});

test('45. Cero maquillaje: bloquea L/V sobre 1-0, bloquea 1X/DNB en súper-favorito, bloquea min <15, cierra DNB NULA y lee marcador.visitante', () => {
    const { DatabaseSync } = require('node:sqlite');
    const BT = require('./ia/backtest_roi');
    const CON = require('./ia/conocimiento_vivo');
    const CAL = require('./ia/calibrador_vivo');

    // 1. 1-0 al min 80 (tipo Sporting Jax vs Carolina): JAMÁS debe emitir Gana Local (L) sobre ventaja previa
    const est80 = VIVO.calcularEstadoEnVivo({
        minuto: 80, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 11, wonCorners: 5, possessionPct: 60 },
        statsV: { shotsOnTarget: 0, totalShots: 5, wonCorners: 2, possessionPct: 40 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.5, rho: -0.04
    });
    const sel80 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_PAD_80', ligaNombre: 'USL', minuto: 80, estado: "80'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Sporting Jax', goles: 1, rojas: 0 },
            visitante: { nombre: 'Carolina', goles: 0, rojas: 0 }
        },
        estado: est80
    });
    assert.notEqual(sel80.jugada?.clave, 'L', 'Jamás debe inflar aciertos eligiendo Ganador L cuando ya va ganando 1-0 al min 80');

    // 2. Súper-favorito en 0-0 (tipo Real Madrid vs Celta min 4 o min 30 con p.L=0.75): NO debe emitir 1X ni DNB_L trivial
    const estFav30 = VIVO.calcularEstadoEnVivo({
        minuto: 30, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 5, totalShots: 11, wonCorners: 5, possessionPct: 68 },
        statsV: { shotsOnTarget: 0, totalShots: 2, wonCorners: 0, possessionPct: 32 },
        telemetriaDisponible: true, lambdaBaseL: 2.55, lambdaBaseV: 0.55, rho: -0.04
    });
    const selFav30 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_1X_FAV', ligaNombre: 'LaLiga', minuto: 30, estado: "30'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Real Madrid', goles: 0, rojas: 0 },
            visitante: { nombre: 'Celta Vigo', goles: 0, rojas: 0 }
        },
        estado: estFav30
    });
    assert.notEqual(selFav30.jugada?.clave, '1X', 'No debe maquillar con 1X en un súper-favorito (p.L >= 0.65)');
    assert.notEqual(selFav30.jugada?.clave, 'DNB_L', 'No debe maquillar con DNB_L en un súper-favorito (p.L >= 0.65)');

    // 3. Min 10 en 0-0 sin tiros (tipo Tenerife vs Mallorca) y min 10 sin telemetría (Morelia vs La Paz) -> bloqueados
    const estMin10 = VIVO.calcularEstadoEnVivo({
        minuto: 10, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 0, totalShots: 0, wonCorners: 0, possessionPct: 50 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 1.65, lambdaBaseV: 1.80, rho: -0.04
    });
    const selMin10 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_MIN10', ligaNombre: 'ESP2', minuto: 10, estado: "10'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Tenerife', goles: 0, rojas: 0 },
            visitante: { nombre: 'Mallorca', goles: 0, rojas: 0 }
        },
        estado: estMin10,
        formaL: { pj: 10, gfMedio: 1.6, gcMedio: 1.4 },
        formaV: { pj: 10, gfMedio: 1.5, gcMedio: 1.3 }
    });
    assert.equal(selMin10.operar, false, 'Nunca debe emitir pronóstico en vivo antes del min 15');

    // 4. DNB empatado (1-1, y_real=1, acierto=NULL): se clasifica como NULA (reembolso), NO como fallo ni pendiente
    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT, prob_local REAL, prob_empate REAL, prob_visita REAL,
            mercado TEXT, cuota REAL, cuotas_json TEXT, aprobado INTEGER, motivo TEXT,
            marcador_final TEXT, y_real INTEGER, acierto INTEGER, minuto INTEGER,
            metadata_json TEXT, fecha_analisis TEXT
        );
    `);
    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P_MONACO', 'MON_1', 'fra.1', 'F1', '2026-11-21', 'AS Monaco', 'AJ Auxerre', 0.65, 0.22, 0.13,
        'AS Monaco (Apuesta Sin Empate - DNB)', 1.40, null, 1, 'JUGADA', '1 - 1', 1, null, 25,
        JSON.stringify({ claveJugada: 'DNB_L', marcador: { local: 0, visitante: 0 }, statsL: { shotsOnTarget: 2, totalShots: 2, wonCorners: 1 }, statsV: { shotsOnTarget: 0, totalShots: 0, wonCorners: 0 } }),
        '2026-11-21T20:10:00Z'
    );
    const hist = BT.obtenerHistorialReciente(10, dbMem);
    assert.equal(hist.fallados, 0, 'DNB empatado (1-1) JAMÁS debe contarse como fallo');
    assert.equal(hist.nulas, 1, 'DNB empatado (1-1) debe contarse como 1 nula/reembolso');
    assert.equal(hist.pendientes.length, 0, 'DNB empatado ya cerrado NO debe quedar en pendientes');
    const htmlHist = BT.formatearHistorialTexto(hist);
    assert.match(htmlHist, /Reembolso \(Nula\)/);

    // 5. Bug marcador.visitante vs visita: PROX_GOL y calibrador_vivo leen visitante correctamente
    const resProx = CON.evaluarJugadaReal({
        clave: 'PROX_GOL_L',
        mercado: 'Próximo Gol Local',
        gL: 1, gV: 1,
        golesAlMomento: { local: 0, visitante: 1 }
    });
    assert.equal(resProx, 'GANADA', 'evaluarJugadaReal debe leer golesAlMomento.visitante (0-1 -> 1-1 = gol local)');

    dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'P_CAL_VIS', 'VIS_1', 'mex.1', 'MX1', '2026-11-21', 'Santos', 'Leon', 0.25, 0.30, 0.45,
        'Más de 1.5 Goles', null, null, 1, 'JUGADA', '1 - 2', 2, 1, 49,
        JSON.stringify({ claveJugada: 'OVER_1.5', marcador: { local: 0, visitante: 1 }, lambdaBaseL: 1.5, lambdaBaseV: 1.4, statsL: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1 }, statsV: { shotsOnTarget: 3, totalShots: 6, wonCorners: 2 } }),
        '2026-11-21T21:00:00Z'
    );
    const mCal = CAL.extraerMuestrasCalibracion(dbMem);
    const sLeon = mCal.find(x => x.partidoId === 'VIS_1');
    assert.ok(sLeon);
    assert.equal(sLeon.gV, 1, 'calibrador_vivo debe leer marcador.visitante=1 (no 0)');
    assert.equal(sLeon.golesRestReal, 2, 'De 0-1 a 1-2 cayeron 2 goles restantes, no 3');
});

test('46. Dirección táctica de cambios, presión relativa últimos 10 min y riesgo matemático continuo (sin reglas fijas)', () => {
    // 1. Cambios ofensivos (entra delantero por defensa) vs defensivos + presión en los últimos 10 min
    const payloadTac = {
        rosters: [
            {
                homeAway: 'home',
                roster: [
                    { starter: true, athlete: { displayName: 'Def Local' }, position: { abbreviation: 'CB' } },
                    { starter: false, athlete: { displayName: 'Delantero Local' }, position: { abbreviation: 'ST' } }
                ]
            },
            {
                homeAway: 'away',
                roster: [
                    { starter: true, athlete: { displayName: 'Delantero Visita' }, position: { abbreviation: 'CF' } },
                    { starter: false, athlete: { displayName: 'Central Visita' }, position: { abbreviation: 'CB' } }
                ]
            }
        ],
        keyEvents: [
            { clock: { displayValue: "70'" }, type: { text: 'Substitution' }, team: { displayName: 'Tigres' }, text: 'Substitution, Tigres. Delantero Local replaces Def Local.' },
            { clock: { displayValue: "72'" }, type: { text: 'Substitution' }, team: { displayName: 'America' }, text: 'Substitution, America. Central Visita replaces Delantero Visita.' }
        ],
        commentary: [
            { time: { displayValue: "71'" }, text: 'Corner, Tigres. Conceded by Central Visita.' },
            { time: { displayValue: "74'" }, text: 'Attempt saved. Delantero Local (Tigres) header from the centre of the box is saved.' },
            { time: { displayValue: "77'" }, text: 'Delantero Local (Tigres) wins a free kick in the attacking half.' },
            { time: { displayValue: "79'" }, text: 'Attempt missed. Delantero Local (Tigres) right footed shot from the centre of the box.' }
        ]
    };

    const cv = VIVO.extraerContextoVivoESPN(payloadTac, 'Tigres', 'America', 79);
    assert.equal(cv.balanceCambiosL, 1, 'Debe detectar +1 cambio ofensivo del local');
    assert.equal(cv.balanceCambiosV, -1, 'Debe detectar -1 cambio defensivo de la visita');
    assert.ok(cv.eventosRec10Total >= 4 && cv.sharePresionRec10L > 0.75, 'Debe capturar presión relativa dominante del local en los últimos 10 min');

    // 2. Riesgo matemático continuo:
    //    Caso A: 1 tiro propio vs 10 del rival -> contraPresionRelativa alta -> riesgo MAYOR que cuando nosotros dominamos 10 vs 1
    const estContra = VIVO.calcularEstadoEnVivo({
        minuto: 55, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 1, wonCorners: 0, possessionPct: 35 },
        statsV: { shotsOnTarget: 6, totalShots: 10, wonCorners: 6, possessionPct: 65 },
        telemetriaDisponible: true, lambdaBaseL: 1.2, lambdaBaseV: 1.5, rho: -0.04
    });
    const estFavor = VIVO.calcularEstadoEnVivo({
        minuto: 55, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 6, totalShots: 10, wonCorners: 6, possessionPct: 65 },
        statsV: { shotsOnTarget: 1, totalShots: 1, wonCorners: 0, possessionPct: 35 },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 0.7, rho: -0.04
    });
    const infoBase = {
        partidoId: 'R_CMP', telemetriaDisponible: true, calidadDatos: 'ALTA',
        local: { nombre: 'Loc', goles: 0 }, visitante: { nombre: 'Vis', goles: 0 }
    };
    const rContra = VIVO.evaluarRiesgoYSugerencia({ info: infoBase, estado: estContra, seleccion: { operar: true, jugada: { clave: '1X', jugadaLimpia: 'Loc o Empate' } } });
    const rFavor = VIVO.evaluarRiesgoYSugerencia({ info: infoBase, estado: estFavor, seleccion: { operar: true, jugada: { clave: '1X', jugadaLimpia: 'Loc o Empate' } } });
    assert.ok(rContra.indiceRiesgo > rFavor.indiceRiesgo + 0.15, 'Riesgo debe subir matemáticamente cuando el rival patea 10 vs 1');

    //    Caso B: 0-0 al min 79 con Tigres apretando en los últimos 10 min + América con desgaste -> X2 sale MEDIO/ALTO por cálculo matemático (sin if fijo)
    const estTigres79 = VIVO.calcularEstadoEnVivo({
        minuto: 79, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 8, wonCorners: 3, possessionPct: 52, effectiveClearance: 10, yellowCards: 1, totalCrosses: 16 },
        statsV: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 48, effectiveClearance: 21, yellowCards: 3, totalCrosses: 11 },
        telemetriaDisponible: true, lambdaBaseL: 1.53, lambdaBaseV: 1.94, rho: -0.04,
        contextoVivo: cv
    });
    const rTigres = VIVO.evaluarRiesgoYSugerencia({
        info: { ...infoBase, local: { nombre: 'Tigres', goles: 0 }, visitante: { nombre: 'America', goles: 0 }, contextoVivo: cv },
        estado: estTigres79,
        seleccion: { operar: true, jugada: { clave: 'X2', jugadaLimpia: 'America o Empate (X2)' } }
    });
    assert.notEqual(rTigres.nivel, 'BAJO', 'Por cálculo continuo de fragilidad + presión rival reciente + desgaste, X2 al min 79 NO debe salir Riesgo BAJO');
});

test('47. Fatiga real de calendario (días de descanso y congestión 14d) ajusta 2do tiempo sin parches fijos', () => {
    const baseCtx = {
        minuto: 70, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 8, wonCorners: 3, possessionPct: 50 },
        statsV: { shotsOnTarget: 3, totalShots: 8, wonCorners: 3, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 1.4, rho: -0.04
    };
    const estNeutro = VIVO.calcularEstadoEnVivo(baseCtx);
    const estFatigaL = VIVO.calcularEstadoEnVivo({
        ...baseCtx,
        formaL: { pj: 10, diasDescanso: 2.5, partidos14d: 4, fatigado: true },
        formaV: { pj: 10, diasDescanso: 7.0, partidos14d: 2, fatigado: false }
    });
    assert.ok(estFatigaL.lambdaVivoL < estNeutro.lambdaVivoL, 'Equipo fatigado (2.5 días descanso) debe bajar rendimiento en 2T');
    assert.ok(estFatigaL.lambdaVivoV > estNeutro.lambdaVivoV, 'Rival descansado (7 días) debe subir ligeramente en 2T frente a rival fatigado');
});

test('48. Capas estratégicas sobre Dixon-Coles: Markov (Efecto Guion), Hawkes (Ráfagas y filtro <22) y Weibull (Tramo final 65+)', () => {
    // 1. CAPA MARKOV: Favorito abajo 0-1 con presión real (FAVORITO_REMONTANDO) vs 0-1 sin respuesta del perdedor (VENTAJA_CONGELADA)
    const estFavRemontando = VIVO.calcularEstadoEnVivo({
        minuto: 38, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 4, totalShots: 10, wonCorners: 5, possessionPct: 64 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 36 },
        telemetriaDisponible: true, lambdaBaseL: 2.05, lambdaBaseV: 0.95, rho: -0.04
    });
    assert.equal(estFavRemontando.guionMarkov, 'FAVORITO_REMONTANDO');

    const estCongelado = VIVO.calcularEstadoEnVivo({
        minuto: 45, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 48 },
        statsV: { shotsOnTarget: 3, totalShots: 6, wonCorners: 2, possessionPct: 52 },
        telemetriaDisponible: true, lambdaBaseL: 1.35, lambdaBaseV: 1.45, rho: -0.04
    });
    assert.equal(estCongelado.guionMarkov, 'VENTAJA_CONGELADA');
    const selCongelado = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'ROD_LOK_45', ligaNombre: 'RUS1', minuto: 45, estado: "45'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Rodina', goles: 0, rojas: 0 },
            visitante: { nombre: 'Lokomotiv', goles: 1, rojas: 0 }
        },
        estado: estCongelado
    });
    assert.notEqual(selCongelado.jugada?.clave, 'OVER_1.5', 'En 0-1 congelado al min 45 sin ataque del perdedor no debe disparar OVER_1.5');

    // 2. CAPA HAWKES: ráfaga auto-excitada sube intensidad y filtro temprano (<22' en 0-0 sin ráfaga) bloquea OVER_1.5 frío
    const estFrio18 = VIVO.calcularEstadoEnVivo({
        minuto: 18, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 51 },
        statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 0, possessionPct: 49 },
        telemetriaDisponible: true, lambdaBaseL: 1.45, lambdaBaseV: 1.30, rho: -0.04
    });
    const selFrio18 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'KAR_OSN_18', ligaNombre: 'GER2', minuto: 18, estado: "18'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Karlsruher', goles: 0, rojas: 0 },
            visitante: { nombre: 'Osnabruck', goles: 0, rojas: 0 }
        },
        estado: estFrio18,
        formaL: { pj: 10, gfMedio: 1.3, gcMedio: 1.2 },
        formaV: { pj: 10, gfMedio: 1.2, gcMedio: 1.3 }
    });
    assert.notEqual(selFrio18.jugada?.clave, 'OVER_1.5', 'En min 18 (0-0) con solo 2 tiros al arco y 4 tiros totales sin ráfaga Hawkes no debe forzar OVER_1.5');

    const estRafaga = VIVO.calcularEstadoEnVivo({
        minuto: 32, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 5, possessionPct: 61 },
        statsV: { shotsOnTarget: 1, totalShots: 2, wonCorners: 1, possessionPct: 39 },
        delta: { disponible: true, deltaMin: 8, deltaSotL: 3, deltaSotV: 0, deltaCornersL: 2, deltaCornersV: 0 },
        contextoVivo: { disponible: true, tieneComentario: true, palosL: 1, ocasionClaraL: 1, presionRec10L: 4, presionRec10V: 0, eventosRec10Total: 4, sharePresionRec10L: 1 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.1, rho: -0.04
    });
    assert.ok(estRafaga.hawkesL >= 0.60, 'Ráfaga reciente de tiros al arco, córners y palo debe activar excitación de Hawkes');

    // 3. CAPA WEIBULL TARDÍA: bloquea X2 inflado solo por p.E en min 82 (Anderlecht vs OH Leuven) y bloquea Under en festival de goles (5-0 min 70)
    const estAnd82 = VIVO.calcularEstadoEnVivo({
        minuto: 82, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 1, totalShots: 7, wonCorners: 4, possessionPct: 58 },
        statsV: { shotsOnTarget: 3, totalShots: 5, wonCorners: 2, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.75, lambdaBaseV: 0.90, rho: -0.04
    });
    const selAnd82 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'AND_OHL_82', ligaNombre: 'BEL1', minuto: 82, estado: "82'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Anderlecht', goles: 0, rojas: 0 },
            visitante: { nombre: 'OH Leuven', goles: 0, rojas: 0 }
        },
        estado: estAnd82
    });
    assert.notEqual(selAnd82.jugada?.clave, 'X2', 'No debe recomendar X2 al min 82 solo porque p.E es alta cuando el local tiene mayor o similar prob de ganar');

    const estFest70 = VIVO.calcularEstadoEnVivo({
        minuto: 70, golesLocal: 4, golesVisita: 1,
        statsL: { shotsOnTarget: 5, totalShots: 7, wonCorners: 2, possessionPct: 54 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 46 },
        telemetriaDisponible: true, lambdaBaseL: 1.1, lambdaBaseV: 0.8, rho: -0.04
    });
    const selFest70 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'SHE_DUR_70', ligaNombre: 'CUP', minuto: 70, estado: "70'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Sheffield', goles: 4, rojas: 0 },
            visitante: { nombre: 'Durham', goles: 1, rojas: 0 }
        },
        estado: estFest70
    });
    assert.equal(/^UNDER_/.test(selFest70.jugada?.clave || ''), false, 'En un partido con 5 goles ya anotados no debe recomendar Under al min 70');
});

test('49. Arquitectura Cuantitativa Robusta: Offset Boosting 1X2 + Pesos 1/N_p, Auto-Gating Beta-Binomial, Lift Táctico y Fuerza Winsorizada/SoS', () => {
    const { DatabaseSync } = require('node:sqlite');
    const GBM = require('./ia/ml_gbm');
    const CAL = require('./ia/calibrador_vivo');

    // 1. Offset Boosting 1X2 + Cluster Weighting en ml_gbm
    const X = [[0.2, 1], [0.3, 1.2], [0.7, -1], [0.8, -1.2], [0.5, 0], [0.5, 0.1]];
    const y = [0, 0, 2, 2, 1, 1];
    const pesos = [0.5, 0.5, 1.5, 1.5, 1.0, 1.0];
    const priors = [
        [0.65, 0.22, 0.13], [0.68, 0.20, 0.12],
        [0.12, 0.20, 0.68], [0.10, 0.20, 0.70],
        [0.25, 0.50, 0.25], [0.24, 0.52, 0.24]
    ];
    const initLogits = priors.map(p => p.map(v => Math.log(v)));
    const mod1X2 = GBM.entrenarMulticlase({ X, y, pesos, initLogits, nArboles: 6, maxDepth: 2, lr: 0.05, minHojas: 1, l2: 2.0 });
    assert.equal(mod1X2.usaOffset, true);
    const pred0 = GBM.predecirMulticlase(mod1X2, [0.25, 1.1], [0.66, 0.21, 0.13]);
    assert.ok(pred0[0] > 0.65, 'Offset Boosting 1X2 debe preservar y afinar el prior de Poisson');

    // 2. Auto-Gating Beta-Binomial por [Mercado x Franja de Minuto]
    const dbMem = new DatabaseSync(':memory:');
    dbMem.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, minuto INTEGER, mercado TEXT,
            aprobado INTEGER, y_real INTEGER, acierto INTEGER, metadata_json TEXT,
            fecha TEXT, fecha_analisis TEXT
        );
    `);
    for (let i = 0; i < 10; i++) {
        dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
            `AG_FAIL_${i}`, `PID_F_${i}`, 62, 'Equipo (Apuesta Sin Empate - DNB)',
            1, 2, i < 2 ? 1 : 0, JSON.stringify({ claveJugada: 'DNB_L' }),
            '2026-11-22', '2026-11-22T12:00:00Z'
        );
        dbMem.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
            `AG_WIN_${i}`, `PID_W_${i}`, 28, 'Más de 1.5 Goles',
            1, 2, 1, JSON.stringify({ claveJugada: 'OVER_1.5' }),
            '2026-11-22', '2026-11-22T12:00:00Z'
        );
    }
    const ag = CAL.obtenerAutoGatingMercadoMinuto(dbMem);
    const evFail = ag.evaluar('DNB_L', 62);
    const evWin = ag.evaluar('OVER_1.5', 28);
    assert.equal(evFail.vetado, true, 'Celda DNB en F50_69 con 2/10 aciertos debe quedar auto-vetada por Beta-Binomial');
    assert.ok(evWin.bonoScore > 0, 'Celda OVER en F22_34 con 10/10 aciertos debe recibir bono positivo');

    // 3. Fuerza Base Winsorizada + Strength of Schedule (posición en tabla)
    const fTop = VIVO.estimarFuerzaBase({
        ligaId: 'copa.test', local: 'EqA', visita: 'EqB',
        formaL: { pj: 8, gfMedio: 3.8, gcMedio: 0.9 },
        formaV: { pj: 8, gfMedio: 1.4, gcMedio: 1.4 },
        tabla: { local: { rank: 2 }, visita: { rank: 16 } }
    });
    const fBot = VIVO.estimarFuerzaBase({
        ligaId: 'copa.test', local: 'EqA', visita: 'EqB',
        formaL: { pj: 8, gfMedio: 3.8, gcMedio: 0.9 },
        formaV: { pj: 8, gfMedio: 1.4, gcMedio: 1.4 },
        tabla: { local: { rank: 16 }, visita: { rank: 2 } }
    });
    assert.ok(fTop.lambdaBaseL > fBot.lambdaBaseL + 0.15, 'Strength of Schedule por tabla debe premiar al 2.º de la tabla frente al 16.º con mismo gfMedio');
});

test('50. Razonamiento conversacional: repreguntas sin pérdida de contexto (Previa/Vivo), cruce "entre X y Y" y prioridad de ligas reales en /hoy', async () => {
    // 1. Parseo de "entre X y Y" y detección de repreguntas puras de mercado/seguimiento
    const parInter = VIVO.separarEquiposConsulta('Quien gana hoy entre Inter y Milan?');
    assert.equal(parInter.esPar, true);
    assert.equal(parInter.equipoA, 'inter');
    assert.equal(parInter.equipoB, 'milan');

    for (const qSeg of [
        'Por que recomiendas esa jugada?',
        'Y ambos marcan?',
        'Y en el primer tiempo como queda?',
        'Quien mete el proximo gol?',
        'Vale la pena entrar o mucho riesgo?'
    ]) {
        assert.equal(VIVO.esConsultaSoloMercadoOSeguimiento(qSeg), true, `Debe reconocer "${qSeg}" como repregunta sin equipo`);
        const b = await VIVO.buscarPartidoEnVivoGlobal(qSeg);
        assert.equal(b.encontrado, false, `No debe buscar "${qSeg}" en ESPN como si fuera un club`);
    }
    assert.equal(VIVO.esConsultaSoloMercadoOSeguimiento('Arsenal ambos marcan?'), false, 'Si incluye nombre de club real sí debe buscarlo');

    // 2. Prioridad de ligas en /hoy y bloqueo de previa cuando un equipo tiene 0 PJ sin cuotas
    assert.equal(VIVO.prioridadLigaPrevia('eng.1', 'Premier League'), 1);
    assert.equal(VIVO.prioridadLigaPrevia('ita.1', 'Serie A'), 1);
    assert.equal(VIVO.prioridadLigaPrevia('fifa.world.u17', 'FIFA Under-17 World Cup'), 3);
    assert.equal(VIVO.prioridadLigaPrevia('usa.ncaa.m.1', 'NCAA Men'), 4);

    const estU17 = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.5, lambdaBaseV: 0.9, rho: -0.04
    });
    const selFijiSinDatos = VIVO.seleccionarJugadaPrevia({
        info: { partidoId: 'U17_1', local: { nombre: 'Belgium U17' }, visitante: { nombre: 'Fiji U17' }, cuotas: null },
        estado: estU17,
        formaL: { pj: 6, gfMedio: 2.0, gcMedio: 1.0 },
        formaV: { pj: 0, gfMedio: null, gcMedio: null }
    });
    assert.equal(selFijiSinDatos.operar, false, 'Si un equipo tiene 0 PJ y no hay cuotas reales, no debe inventar jugada pre-partido');
    assert.match(selFijiSinDatos.decision, /SIN DATOS PREVIOS/);

    // 3. Seguimiento inteligente en Pre-partido y En Vivo responde específicamente cada repregunta
    const formaL = { pj: 10, gfMedio: 1.85, gcMedio: 0.80 };
    const formaV = { pj: 10, gfMedio: 1.35, gcMedio: 1.55 };
    const estPrev = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.75, lambdaBaseV: 1.05, rho: -0.04, formaL, formaV
    });
    estPrev.lambdaBaseL = 1.75;
    estPrev.lambdaBaseV = 1.05;
    const infoPrev = {
        partidoId: 'PREV_ARS_CHE', ligaId: 'eng.1', ligaNombre: 'Premier League',
        estado: 'Previa antes del partido', esEnVivo: false, esFinal: false, esPrevia: true,
        local: { nombre: 'Arsenal', goles: 0 }, visitante: { nombre: 'Chelsea', goles: 0 },
        cuotas: { H: 1.75, D: 3.70, A: 4.50 }
    };
    const selPrev = VIVO.seleccionarJugadaPrevia({ info: infoPrev, estado: estPrev, formaL, formaV });
    const analisisPrev = { esPrevia: true, info: infoPrev, formaL, formaV, estado: estPrev, seleccion: selPrev };

    const respPrevPorQue = VIVO.formatearSeguimientoPartido('Por que recomiendas esa jugada?', analisisPrev);
    const respPrevBtts = VIVO.formatearSeguimientoPartido('Y ambos marcan?', analisisPrev);
    const respPrev1T = VIVO.formatearSeguimientoPartido('Y en el primer tiempo como queda?', analisisPrev);
    assert.match(respPrevPorQue, /Por qué:/);
    assert.match(respPrevBtts, /Sobre Ambos Marcan \(BTTS\):/);
    assert.match(respPrev1T, /Sobre el 1er Tiempo \(1T\):/);
    assert.notEqual(respPrevPorQue, respPrevBtts, 'No debe repetir la misma tarjeta en repreguntas distintas');

    const estVivo = VIVO.calcularEstadoEnVivo({
        minuto: 34, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 5, possessionPct: 61, effectiveClearance: 5 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 39, effectiveClearance: 11 },
        telemetriaDisponible: true, lambdaBaseL: 1.85, lambdaBaseV: 0.90, rho: -0.04
    });
    const infoVivo = {
        partidoId: 'VIVO_LIV_EVE', ligaId: 'eng.1', ligaNombre: 'Premier League',
        minuto: 34, estado: "34'", esEnVivo: true, esFinal: false, telemetriaDisponible: true,
        local: { nombre: 'Liverpool', goles: 0 }, visitante: { nombre: 'Everton', goles: 0 }
    };
    const selVivo = VIVO.seleccionarJugadaEnVivo({ info: infoVivo, estado: estVivo });
    const analisisVivo = { info: infoVivo, estado: estVivo, seleccion: selVivo };

    const respVivoPorQue = VIVO.formatearSeguimientoPartido('Por que recomiendas esa jugada?', analisisVivo);
    const respVivoBtts = VIVO.formatearSeguimientoPartido('Y ambos marcan?', analisisVivo);
    const respVivo1T = VIVO.formatearSeguimientoPartido('Y en el primer tiempo como queda?', analisisVivo);
    const respVivoGol = VIVO.formatearSeguimientoPartido('Quien mete el proximo gol?', analisisVivo);
    const respVivoRiesgo = VIVO.formatearSeguimientoPartido('Vale la pena entrar o mucho riesgo?', analisisVivo);

    assert.match(respVivoPorQue, /Por qué:/);
    assert.match(respVivoBtts, /Sobre Ambos Marcan \(BTTS\):/);
    assert.match(respVivo1T, /Sobre el 1er Tiempo \(1T\):/);
    assert.match(respVivoGol, /Sobre Goles \/ Próximo Gol:/);
    assert.match(respVivoRiesgo, /Riesgo y Decisión:/);
    for (const txt of [respPrevPorQue, respPrevBtts, respPrev1T, respVivoPorQue, respVivoBtts, respVivo1T, respVivoGol, respVivoRiesgo]) {
        assert.equal(txt.includes('%'), false);
        assert.equal(/@\d/.test(txt), false);
        assert.equal(/1\.er/i.test(txt), false);
    }

    // 4. Bloqueo duro anti-cuota basura (<1.35) en previa y en vivo + H2H y split Casa/Visita
    const estSuperFav = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 2.55, lambdaBaseV: 0.70, rho: -0.04, formaL, formaV
    });
    estSuperFav.lambdaBaseL = 2.55;
    estSuperFav.lambdaBaseV = 0.70;
    const selSuperFavPrev = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'PREV_NO_104', local: { nombre: 'Hammarby' }, visitante: { nombre: 'Goteborg' },
            cuotas: { H: 1.18, D: 6.50, A: 12.00, lineaTotales: 2.5, Over: 1.62, Under: 2.25 }
        },
        estado: estSuperFav, formaL, formaV
    });
    assert.equal(selSuperFavPrev.operar, true);
    assert.notEqual(selSuperFavPrev.jugada.clave, '1X', 'Jamás debe recomendar 1X de cuota 1.02-1.05 en un favorito');
    assert.notEqual(selSuperFavPrev.jugada.clave, 'L', 'Jamás debe recomendar L cuando la cuota pre-partido es 1.18 (<1.35)');
    assert.match(selSuperFavPrev.jugada.clave, /^(OVER_2\.5|HT_L)$/, 'Debe derivar a Más de 2.5 Goles o Gana 1er Tiempo (1T)');

    const selVivoConCuotas = VIVO.seleccionarJugadaEnVivo({
        info: {
            ...infoVivo,
            cuotas: { H: 1.55, D: 4.10, A: 5.80, live: { H: 1.88, D: 3.40, A: 4.60, lineaTotales: 1.5, Over: 1.52, Under: 2.45 } }
        },
        estado: estVivo
    });
    assert.equal(selVivoConCuotas.operar, true);
    assert.equal(selVivoConCuotas.jugada.clave, 'L', 'Con dominio 4-1 al arco y cuota live con valor debe elegir Gana Liverpool en vez de 1X (1.14) o DNB (1.21)');

    const h2h = VIVO.calcularH2HDesdeFormas(
        { partidosTemporada: [{ id: 'H1', fechaMs: 1000, localId: '1', visitaId: '2', localNombre: 'Arsenal', visitaNombre: 'Chelsea', gL: 2, gV: 1 }] },
        { partidosTemporada: [] },
        '1', '2', 'Arsenal', 'Chelsea'
    );
    assert.equal(h2h.total, 1);
    assert.equal(h2h.victoriasL, 1);
    assert.match(h2h.resumen, /Arsenal 2-1 Chelsea/);
});

test('51. Blindaje de acierto puro en /radar: SOT incompleto (Leicester/Sheffield), Over 1.5 frío en 0-0 <22 y corte 1X/X2/Empate tardío (>=75)', () => {
    const BT = require('./ia/backtest_roi');
    const GBM = require('./ia/ml_gbm');

    // 1. SOT incompleto: 1-1 con 25 tiros totales y sot=0-0 (caso Leicester vs Wolves) JAMÁS emite Empate ni Under
    const estSotRotoEmpate = VIVO.calcularEstadoEnVivo({
        minuto: 77, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 13, wonCorners: 9, possessionPct: 52 },
        statsV: { shotsOnTarget: 0, totalShots: 12, wonCorners: 4, possessionPct: 48 },
        telemetriaDisponible: true, lambdaBaseL: 1.0, lambdaBaseV: 1.0, rho: -0.04
    });
    const selSotRotoEmpate = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'LEI_WOL_77', ligaNombre: 'ENG1', minuto: 77, estado: "77'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Leicester', goles: 1, rojas: 0 },
            visitante: { nombre: 'Wolves', goles: 1, rojas: 0 }
        },
        estado: estSotRotoEmpate
    });
    assert.notEqual(selSotRotoEmpate.jugada?.clave, 'E', 'Con SOT incompleto (1-1, 25 tiros, 0 SOT) no debe disparar Empate');
    assert.equal(/^UNDER_/.test(selSotRotoEmpate.jugada?.clave || ''), false, 'Con SOT incompleto no debe disparar Under');

    // 2. 0-0 temprano (<22) con ataque unilateral (caso Karlsruher 2-0 SOT / Francia U17 3-0 SOT) NO dispara OVER_1.5
    const estUni19 = VIVO.calcularEstadoEnVivo({
        minuto: 19, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 5, possessionPct: 63 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 37 },
        telemetriaDisponible: true, lambdaBaseL: 1.70, lambdaBaseV: 1.05, rho: -0.04
    });
    const selUni19 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'FRA_SAU_19', ligaNombre: 'U17', minuto: 19, estado: "19'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'France U17', goles: 0, rojas: 0 },
            visitante: { nombre: 'Saudi Arabia U17', goles: 0, rojas: 0 }
        },
        estado: estUni19,
        formaL: { pj: 8, gfMedio: 1.7, gcMedio: 0.9 },
        formaV: { pj: 8, gfMedio: 1.0, gcMedio: 1.4 }
    });
    assert.notEqual(selUni19.jugada?.clave, 'OVER_1.5', 'En 0-0 al min 19 con un solo equipo rematando (<4 SOT) no debe forzar OVER_1.5');

    // 3. Sin telemetría en 0-0 (caso Real Sociedad / Estrela min 15-25) jamás dispara OVER_1.5 a ciegas
    const estSinTel00 = VIVO.calcularEstadoEnVivo({
        minuto: 22, golesLocal: 0, golesVisita: 0,
        statsL: {}, statsV: {}, telemetriaDisponible: false,
        lambdaBaseL: 2.1, lambdaBaseV: 1.4, rho: -0.04
    });
    const selSinTel00 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'NO_TEL_00', ligaNombre: 'POR1', minuto: 22, estado: "22'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: false,
            local: { nombre: 'Estrela', goles: 0, rojas: 0 },
            visitante: { nombre: 'Portimonense', goles: 0, rojas: 0 }
        },
        estado: estSinTel00,
        formaL: { pj: 10, gfMedio: 2.0, gcMedio: 1.2 },
        formaV: { pj: 10, gfMedio: 1.6, gcMedio: 1.5 }
    });
    assert.notEqual(selSinTel00.jugada?.clave, 'OVER_1.5', 'Sin telemetría en vivo en 0-0 nunca debe recomendar OVER_1.5');

    // 4. Tramo final >=75: corta 1X/X2/DNB (caso Tigres vs América min 79 / Anderlecht vs Leuven min 82) y Empate con >2 SOT (Asteras vs Aris min 80)
    const estTigres79 = VIVO.calcularEstadoEnVivo({
        minuto: 79, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 8, wonCorners: 3, possessionPct: 49 },
        statsV: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 51 },
        telemetriaDisponible: true, lambdaBaseL: 1.05, lambdaBaseV: 1.55, rho: -0.04
    });
    const selTigres79 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'TIG_AME_79', ligaNombre: 'MEX1', minuto: 79, estado: "79'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Tigres', goles: 0, rojas: 0 },
            visitante: { nombre: 'América', goles: 0, rojas: 0 }
        },
        estado: estTigres79
    });
    assert.notEqual(selTigres79.jugada?.clave, 'X2', 'Pasado el min 74 no debe lanzar 1X/X2 frágiles ante un gol tardío');
    assert.notEqual(selTigres79.jugada?.clave, 'DNB_V', 'Pasado el min 74 no debe lanzar DNB tardío');

    const estAsteras80 = VIVO.calcularEstadoEnVivo({
        minuto: 80, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 7, wonCorners: 2, possessionPct: 50 },
        statsV: { shotsOnTarget: 2, totalShots: 4, wonCorners: 1, possessionPct: 50 },
        telemetriaDisponible: true, lambdaBaseL: 0.95, lambdaBaseV: 0.95, rho: -0.04
    });
    const selAsteras80 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'AST_ARI_80', ligaNombre: 'GRE1', minuto: 80, estado: "80'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Asteras', goles: 0, rojas: 0 },
            visitante: { nombre: 'Aris', goles: 0, rojas: 0 }
        },
        estado: estAsteras80
    });
    assert.notEqual(selAsteras80.jugada?.clave, 'E', 'Con 4 tiros al arco y 11 tiros totales al min 80 no debe recomendar Empate');

    // 5. Auditoría de calibración 1X2 con Offset Boosting en backtest_roi pasa el prior3 real (sin sesgo artificial)
    const dbMem = new DatabaseSync(':memory:');
    MC.asegurarTablaObservaciones(dbMem);
    for (let i = 0; i < 65; i++) {
        const gL = i % 3 === 0 ? 1 : 0;
        const gV = i % 3 === 2 ? 1 : 0;
        const finL = gL + (i % 3 === 0 ? 1 : 0);
        const finV = gV + (i % 3 === 2 ? 1 : 0);
        dbMem.prepare(`
            INSERT INTO observaciones_vivo (
                id, partido_id, fecha, liga_id, minuto, goles_l, goles_v,
                sot_l, sot_v, shots_l, shots_v, cor_l, cor_v, pos_l, pos_v,
                rojas_l, rojas_v, lambda_vivo_l, lambda_vivo_v,
                cerrado, final_l, final_v, goles_restantes_l, goles_restantes_v
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
            `OBS_${i}`, `P_${i}`, `2026-11-${String(1 + (i % 20)).padStart(2, '0')}T12:00:00Z`, 'eng.1',
            55, gL, gV, gL * 4 + 1, gV * 4 + 1, gL * 8 + 3, gV * 8 + 3, 4, 3, 55, 45,
            0, 0, gL ? 1.9 : 0.9, gV ? 1.9 : 0.9,
            1, finL, finV, finL - gL, finV - gV
        );
    }
    const X = [[0.5, 0.2, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.5, 0.5, 0, 0, 0.5, 0.5, 0.5, 0.5, 0, 0, 0, 0, 0]];
    const modOffset = GBM.entrenarMulticlase({
        X: [X[0], X[0], X[0]], y: [0, 1, 2],
        initLogits: [[0, -1, -1], [-1, 0, -1], [-1, -1, 0]],
        nArboles: 2, maxDepth: 1, lr: 0.01, minHojas: 1, l2: 5
    });
    const evalCal = BT.evaluarCalibracionWalkForward(dbMem, { validado1X2: true, gbm1X2: modOffset });
    assert.equal(evalCal.disponible, true);
    assert.ok(evalCal.brier1X2Modelo < 0.55, `Auditoría con offset prior3 debe mantener Brier 1X2 coherente (fue ${evalCal.brier1X2Modelo})`);

    // 6. Auto-Gating respeta el corte limpio `desde` para que fallos viejos no contaminen el motor nuevo
    const CAL = require('./ia/calibrador_vivo');
    const dbCut = new DatabaseSync(':memory:');
    dbCut.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, minuto INTEGER, mercado TEXT,
            aprobado INTEGER, y_real INTEGER, acierto INTEGER, metadata_json TEXT,
            fecha TEXT, fecha_analisis TEXT
        );
    `);
    for (let i = 0; i < 10; i++) {
        dbCut.prepare(`INSERT INTO predicciones_ia VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
            `OLD_${i}`, `P_OLD_${i}`, 60, 'Equipo (Apuesta Sin Empate - DNB)',
            1, 2, 0, JSON.stringify({ claveJugada: 'DNB_L' }),
            '2026-11-20', '2026-11-20T10:00:00Z'
        );
    }
    const agSinCorte = CAL.obtenerAutoGatingMercadoMinuto(dbCut, { desde: null });
    const agConCorte = CAL.obtenerAutoGatingMercadoMinuto(dbCut, { desde: BT.FECHA_REINICIO_HISTORIAL });
    assert.equal(agSinCorte.evaluar('DNB_L', 60).vetado, true, 'Sin corte debe vetar por los 10 fallos viejos');
    assert.equal(agConCorte.evaluar('DNB_L', 60).vetado, false, 'Con corte limpio desde FECHA_REINICIO_HISTORIAL no debe heredar vetos viejos');
    assert.equal(agConCorte.evaluar('DNB_L', 60).n, 0);
});

test('52. Motor xG/insidebox en vivo: peso real en Dixon-Coles y veto por contradicción con mercado live', () => {
    // 1. calcularEstadoEnVivo usa xG real y tiros dentro del área (misma cantidad de tiros totales, distinto peligro)
    const estArea = VIVO.calcularEstadoEnVivo({
        minuto: 38, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 7, shotsInsideBox: 6, shotsOutsideBox: 1, wonCorners: 4, possessionPct: 60 },
        statsV: { shotsOnTarget: 3, totalShots: 7, shotsInsideBox: 0, shotsOutsideBox: 7, wonCorners: 1, possessionPct: 40 },
        telemetriaDisponible: true, lambdaBaseL: 1.35, lambdaBaseV: 1.35, rho: -0.04
    });
    assert.ok(estArea.xgVivoL > estArea.xgVivoV + 0.4, '6 tiros dentro del área deben generar mucho más xG que 7 tiros fuera del área');
    assert.ok(estArea.probs.L > estArea.probs.V + 0.08, 'La ventaja de tiros dentro del área debe reflejarse en probabilidad 1X2');

    const estXGReal = VIVO.calcularEstadoEnVivo({
        minuto: 40, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, shotsInsideBox: 6, shotsOutsideBox: 3, wonCorners: 5, expectedGoals: 1.85 },
        statsV: { shotsOnTarget: 1, totalShots: 3, shotsInsideBox: 0, shotsOutsideBox: 3, wonCorners: 1, expectedGoals: 0.10 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 1.2, rho: -0.04
    });
    assert.equal(estXGReal.usaXGReal, true);
    assert.equal(estXGReal.xgRealL, 1.85);
    assert.ok(estXGReal.xgVivoL > 1.4, 'xG real alto (1.85) debe dominar xgVivoL');

    // 4. resolverCuotaRealParaMercado soporta totalesPorLinea y HT multi-línea
    const parsedOdds = {
        completo1X2: true, completosTotales: true,
        H: 1.65, D: 3.60, A: 5.50, lineaTotales: 1.5, Over: 1.28, Under: 3.50,
        Over25: 1.9, Under25: 1.9,
        totalesPorLinea: { '1.5': { Over: 1.28, Under: 3.50 }, '2.5': { Over: 1.9, Under: 1.9 } },
        htTotalesPorLinea: { '0.5': { Over: 1.8, Under: 1.95 } },
        bttsSi: 1.75, bttsNo: 2.05
    };
    const cOver25 = VIVO.resolverCuotaRealParaMercado({ clave: 'OVER_2.5' }, { live: parsedOdds }, { minuto: 35, golesActuales: 1 });
    const cHt05 = VIVO.resolverCuotaRealParaMercado({ clave: 'HT_OVER_0.5' }, { live: parsedOdds }, { minuto: 25, golesActuales: 0 });
    const cBtts = VIVO.resolverCuotaRealParaMercado({ clave: 'BTTS_SI' }, { live: parsedOdds }, { minuto: 35, golesActuales: 1 });
    assert.equal(cOver25, 1.9);
    assert.equal(cHt05, 1.8);
    assert.equal(cBtts, 1.75);

    // 5. Veto por contradicción fuerte con el mercado live (modelo >=72% pero mercado live dice <45%)
    const estTrap = VIVO.calcularEstadoEnVivo({
        minuto: 35, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 5, possessionPct: 58 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 3, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.7, lambdaBaseV: 1.3, rho: -0.04
    });
    const selContrad = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'CONTRAD_AF', ligaNombre: 'TEST', minuto: 35, estado: "35'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: {
                live: {
                    proveedor: 'Cuotas live',
                    lineaTotales: 1.5, Over: 2.85, Under: 1.38,
                    totalesPorLinea: { '1.5': { Over: 2.85, Under: 1.38 } },
                    completosTotales: true
                }
            },
            local: { nombre: 'Local FC', goles: 1, rojas: 0 },
            visitante: { nombre: 'Visita FC', goles: 0, rojas: 0 }
        },
        estado: estTrap
    });
    assert.notEqual(selContrad.jugada?.clave, 'OVER_1.5', 'Si el mercado live cotiza Over 1.5 a 2.85 (prob <35%), debe vetar la trampa');

    // 6. Formateo muestra xG real y tiros en área sin % ni @
    const htmlAF = VIVO.formatearAnalisisEnVivo({
        info: {
            partidoId: 'FMT_AF', ligaId: 'bol.1', ligaNombre: 'Primera División',
            minuto: 40, estado: "40'", esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Univ. Vinto', goles: 0, rojas: 0 },
            visitante: { nombre: 'GV San Jose', goles: 0, rojas: 0 }
        },
        estado: estXGReal,
        seleccion: { operar: false, decision: 'PARTIDO CERRADO', jugada: null, motivos: ['Lectura de prueba'] }
    });
    assert.match(htmlAF, /xG real 1\.85-0\.1/);
    assert.match(htmlAF, /tiros área 6-0/);
    assert.equal(htmlAF.includes('%'), false);
    assert.equal(/@\d/.test(htmlAF), false);
});

test('53. Modo francotirador en /hoy: bloquea Over 1.5 tibio (<0.85) y HT_OVER_0.5, habilita Equipo +0.5 goles y califica GOL_L_0.5 / BTTS_NO', () => {
    const { evaluarJugadaReal } = require('./ia/conocimiento_vivo');

    // 1. Partido tibio sin cuota (prob over15 ~0.79, 1X ~0.72) NO debe emitir Over 1.5 ni HT_OVER_0.5
    const estTibio = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.50, lambdaBaseV: 1.25, rho: -0.04
    });
    estTibio.lambdaBaseL = 1.50;
    estTibio.lambdaBaseV = 1.25;
    const selTibio = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'PREV_TIBIO', ligaId: 'ned.1', ligaNombre: 'Eredivisie',
            local: { nombre: 'Go Ahead' }, visitante: { nombre: 'Fortuna' }, cuotas: null
        },
        estado: estTibio,
        formaL: { pj: 8, gfMedio: 1.5, gcMedio: 1.3, tasaOver15: 0.72 },
        formaV: { pj: 8, gfMedio: 1.2, gcMedio: 1.4, tasaOver15: 0.70 }
    });
    assert.equal(selTibio.operar, false, 'En previa tibia (over15 <0.85 sin cuotas) el modo francotirador debe abstenerse');
    assert.notEqual(selTibio.jugada?.clave, 'HT_OVER_0.5');

    // 2. Equipo con ataque fuerte (lamL=2.10, lamV=1.30, p.L ~0.55) habilita Equipo +0.5 goles o mercado sólido
    const estAtaque = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 2.15, lambdaBaseV: 1.35, rho: -0.04
    });
    estAtaque.lambdaBaseL = 2.15;
    estAtaque.lambdaBaseV = 1.35;
    const selAtaque = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'PREV_GOL_EQ', ligaId: 'eng.1', ligaNombre: 'Premier League',
            local: { nombre: 'Liverpool' }, visitante: { nombre: 'Fulham' },
            cuotas: { H: 1.28, D: 5.5, A: 9.0, lineaTotales: 2.5, Over: 1.72, Under: 2.10 }
        },
        estado: estAtaque,
        formaL: { pj: 10, gfMedio: 2.3, gcMedio: 1.1, tasaOver15: 0.90, tasaOver25: 0.55 },
        formaV: { pj: 10, gfMedio: 1.3, gcMedio: 1.6, tasaOver15: 0.85, tasaOver25: 0.50 }
    });
    assert.equal(selAtaque.operar, true);
    assert.match(selAtaque.jugada.clave, /^(GOL_L_0\.5|OVER_1\.5|OVER_2\.5|HT_L)$/);

    // 3. Evaluación real de GOL_L_0.5, GOL_V_0.5 y BTTS_NO
    assert.equal(evaluarJugadaReal({ clave: 'GOL_L_0.5', mercado: 'Liverpool anota Más de 0.5 Goles', local: 'Liverpool', visita: 'Fulham', gL: 1, gV: 2 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'GOL_L_0.5', mercado: 'Liverpool anota Más de 0.5 Goles', local: 'Liverpool', visita: 'Fulham', gL: 0, gV: 2 }), 'PERDIDA');
    assert.equal(evaluarJugadaReal({ clave: 'GOL_V_0.5', mercado: 'Fulham anota Más de 0.5 Goles', local: 'Liverpool', visita: 'Fulham', gL: 2, gV: 1 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'BTTS_NO', mercado: 'Ambos Equipos Anotan (No)', local: 'A', visita: 'B', gL: 2, gV: 0 }), 'GANADA');
    assert.equal(evaluarJugadaReal({ clave: 'BTTS_NO', mercado: 'Ambos Equipos Anotan (No)', local: 'A', visita: 'B', gL: 1, gV: 1 }), 'PERDIDA');

    // 4. Formateo de previa ambigua avisa "Sin señal clara" en BTTS y 1T
    const htmlTibio = VIVO.formatearAnalisisPrevia({
        esPrevia: true,
        info: {
            partidoId: 'PREV_TIBIO', ligaId: 'ned.1', ligaNombre: 'Eredivisie',
            estado: 'Programado', local: { nombre: 'Go Ahead' }, visitante: { nombre: 'Fortuna' }
        },
        estado: estTibio,
        seleccion: selTibio
    });
    assert.match(htmlTibio, /Sin señal clara \(no operar BTTS/);
    assert.match(htmlTibio, /Sin señal clara en 1T/);
});

test('55. Tickets de /hoy por valor y cuota alta (3-4.5 y 4.5-7): rechaza <1.45, muestra cuota por pata y sin relleno', () => {
    const mkOp = (id, loc, vis, clave, jugada, prob, cuota = null, ev = null, ligaId = 'eng.1') => ({
        info: {
            partidoId: id, ligaId, ligaNombre: ligaId, estado: '15:00',
            local: { nombre: loc }, visitante: { nombre: vis }
        },
        seleccion: {
            operar: true,
            scoreInterno: +(0.60 + (ev ?? 0.06)).toFixed(4),
            jugada: { clave, jugadaLimpia: jugada, prob, cuotaMercado: cuota, ev }
        }
    });

    // 1. 0 partidos -> 0 tickets y mensaje anti-basura/relleno
    assert.equal(VIVO.construirTicketsPrevia([]).length, 0);
    const txt0 = VIVO.formatearTicketsPrevia([], 12, 12);
    assert.match(txt0, /No armo tickets con cuotas basura ni relleno/i);

    // 2. Cuotas bajas (<1.45) son descartadas en tickets
    assert.equal(VIVO.construirTicketsPrevia([mkOp('LOW', 'Arsenal', 'Chelsea', '1X', '1X', 0.85, 1.16)]).length, 0);

    // 3. 1 partido válido >= 1.45 -> Selección única (jamás inventa una 2.ª pata)
    const t1Solo = VIVO.construirTicketsPrevia([mkOp('P1', 'Arsenal', 'Chelsea', 'L', 'Gana Arsenal', 0.62, 1.75, 0.085)]);
    assert.equal(t1Solo.length, 1);
    assert.equal(t1Solo[0].patas.length, 1);
    assert.equal(t1Solo[0].probSobre100, 62);
    assert.equal(t1Solo[0].cuotaTotal, 1.75);

    // 4. 3 partidos de valor -> Ticket 1 entre 3.00-4.50 con cuota combinada real
    const ops3 = [
        mkOp('P1', 'Arsenal', 'Chelsea', 'L', 'Gana Arsenal', 0.62, 1.75, 0.085, 'eng.1'),
        mkOp('P2', 'Liverpool', 'Fulham', 'OVER_2.5', 'Más de 2.5 Goles', 0.60, 1.80, 0.08, 'esp.1'),
        mkOp('P3', 'Inter', 'Atalanta', 'BTTS_SI', 'Ambos Equipos Anotan (Sí)', 0.58, 1.85, 0.073, 'ita.1')
    ];
    const t3 = VIVO.construirTicketsPrevia(ops3);
    assert.ok(t3.length >= 1);
    assert.ok(t3[0].cuotaTotal >= 3.00 && t3[0].cuotaTotal <= 4.50, `Ticket 1 debe caer en 3.00-4.50, dio ${t3[0].cuotaTotal}`);

    // 5. 6 partidos -> Ticket 1 Valor (3-4.5) + Ticket 2 Combinado Alto (4.5-7) sin repetir ningún partido
    const ops6 = [
        ...ops3,
        mkOp('P4', 'Milan', 'Lazio', 'L', 'Gana Milan', 0.59, 1.82, 0.074, 'ita.1'),
        mkOp('P5', 'Napoli', 'Torino', 'OVER_2.5', 'Más de 2.5 Goles', 0.57, 1.88, 0.072, 'ita.1'),
        mkOp('P6', 'Sevilla', 'Betis', 'BTTS_SI', 'Ambos Equipos Anotan (Sí)', 0.56, 1.90, 0.064, 'esp.1')
    ];
    const t6 = VIVO.construirTicketsPrevia(ops6);
    assert.equal(t6.length, 2);
    assert.ok(t6[0].cuotaTotal >= 3.00 && t6[0].cuotaTotal <= 4.60, `Ticket 1 debe estar cerca de 3.00-4.50, dio ${t6[0].cuotaTotal}`);
    assert.ok(t6[1].cuotaTotal >= 4.50 && t6[1].cuotaTotal <= 7.50, `Ticket 2 debe estar entre 4.50 y 7.50, dio ${t6[1].cuotaTotal}`);
    const idsT1 = new Set(t6[0].patas.map(x => x.info.partidoId));
    for (const p of t6[1].patas) {
        assert.equal(idsT1.has(p.info.partidoId), false, 'Ticket 2 no debe repetir partidos del Ticket 1');
    }

    const html6 = VIVO.formatearTicketsPrevia(t6, 25, 25);
    assert.match(html6, /TICKETS DE HOY/);
    assert.match(html6, /TICKET 1 · VALOR/);
    assert.match(html6, /TICKET 2 · COMBINADO ALTO/);
    assert.equal(html6.includes('<pre>'), false, 'No debe usar tabla <pre> confusa en /hoy');
    assert.match(html6, /Probabilidad del ticket:/);
    assert.match(html6, /Cuota total:/);
    assert.match(html6, /Cuota <b>1\./);
    assert.equal(html6.includes('%'), false);
    assert.equal(/@\d/.test(html6), false);

    // 6. Plan B separado en su propia lista limpia con Prob y Riesgo independientes (sin repetir jugada ni tipo de Plan A)
    const conPlanB = mkOp('PB1', 'RB Leipzig', 'Lens', 'OVER_2.5', 'Más de 2.5 Goles', 0.60, 1.80, 0.08);
    conPlanB.seleccion.jugada.tipo = 'TOTALES';
    conPlanB.seleccion.alternativa = { clave: 'BTTS_SI', tipo: 'BTTS', jugadaLimpia: 'Ambos Equipos Anotan (Sí)', prob: 0.58, cuotaMercado: 1.75 };
    const mismoTipoNoRep = mkOp('PB3', 'Inter', 'Atalanta', 'OVER_2.5', 'Más de 2.5 Goles', 0.59, 1.82, 0.07);
    mismoTipoNoRep.seleccion.jugada.tipo = 'TOTALES';
    mismoTipoNoRep.seleccion.alternativa = { clave: 'UNDER_2.5', tipo: 'TOTALES', jugadaLimpia: 'Menos de 2.5 Goles', prob: 0.55 };
    const sinPlanBDebil = mkOp('PB2', 'Milan', 'Lazio', 'DNB_L', 'Milan DNB', 0.61, 1.68, 0.05);
    sinPlanBDebil.seleccion.alternativa = { clave: 'L', tipo: '1X2', jugadaLimpia: 'Gana Milan', prob: 0.41 };
    const htmlPB = VIVO.formatearTicketsPrevia(VIVO.construirTicketsPrevia([conPlanB, mismoTipoNoRep, sinPlanBDebil]), 10, 10);
    assert.match(htmlPB, /Plan A/);
    assert.match(htmlPB, /Plan B \(Alternativa\)/);
    assert.match(htmlPB, /RB Leipzig vs Lens/);
    assert.match(htmlPB, /Ambos Equipos Anotan \(Sí\)/);
    assert.match(htmlPB, /58\/100/);
    assert.equal(/Menos de 2\.5 Goles/.test(htmlPB), false, 'Jamás debe repetir mismo tipo de jugada entre Plan A y Plan B');
    assert.equal(/Gana Milan/.test(htmlPB), false, 'Jamás debe mostrar un Plan B con prob < 0.48');
    assert.equal(htmlPB.includes('%'), false);
    assert.equal(/@\d/.test(htmlPB), false);
});

test('56. Filtros pre-partido gratis: movimiento de cuota, copa cercana, clima Open-Meteo y bajas masivas', () => {
    const CLIMA = require('./ia/vivo/clima_estadio');

    const baseEstado = {
        lambdaBaseL: 2.15,
        lambdaBaseV: 0.90,
        probs: {
            L: 0.64, E: 0.21, V: 0.15,
            '1X': 0.85, X2: 0.36, dnbL: 0.81, dnbV: 0.19,
            btts: 0.55, over15: 0.85, over25: 0.61, under25: 0.39
        },
        ht: { pL: 0.48, pE: 0.36, pV: 0.16, pGolAntesDescanso: 0.72 }
    };
    const formaOk = { pj: 8, gfMedio: 2.0, gcMedio: 0.9, tasaOver15: 0.85, tasaOver25: 0.65, tasaBtts: 0.55 };

    // 1. Movimiento de cuota apertura -> actual EN CONTRA
    const movContra = VIVO.detectarMovimientoCuotaContra('L', { H: 2.00, apertura: { H: 1.65 } });
    assert.equal(movContra.contra, true, 'Caída de prob implícita >= 6.5 pp debe marcar movimiento en contra');
    const movNormal = VIVO.detectarMovimientoCuotaContra('L', { H: 1.80, apertura: { H: 1.75 } });
    assert.equal(movNormal.contra, false, 'Variación leve no debe vetar');

    const selBase = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FILT_BASE', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.65, D: 3.80, A: 5.20, lineaTotales: 2.5, Over: 1.85, Under: 1.95 }
        },
        estado: baseEstado, formaL: formaOk, formaV: formaOk
    });
    assert.equal(selBase.operar, true);

    const selMovContra = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FILT_MOV', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 2.05, D: 3.40, A: 3.80, apertura: { H: 1.62, D: 3.80, A: 5.40 } }
        },
        estado: baseEstado, formaL: formaOk, formaV: formaOk
    });
    assert.notEqual(selMovContra.jugada?.clave, 'L', 'Movimiento fuerte de cuota contra Local debe vetar Gana Local');
    assert.notEqual(selMovContra.jugada?.clave, 'GOL_L_0.5', 'Movimiento fuerte de cuota contra Local debe vetar GOL_L_0.5');

    // 2. Copa / Champions cercana (<= 3.0 días) veta L / HT_L en liga doméstica
    const selCopa = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FILT_COPA', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.65, D: 3.80, A: 5.20 }
        },
        estado: { ...baseEstado, probs: { ...baseEstado.probs, over15: 0.70, over25: 0.45 } },
        formaL: { ...formaOk, proximoTorneoImportante: { liga: 'UEFA Champions League', dias: 2.5 } },
        formaV: formaOk
    });
    assert.notEqual(selCopa.jugada?.clave, 'L', 'Partido de Champions en 2.5 días debe vetar Gana Local por rotación');
    assert.notEqual(selCopa.jugada?.clave, 'HT_L', 'Partido de Champions en 2.5 días debe vetar HT_L');

    // 3. Clima adverso (Open-Meteo): lluvia intensa / tormenta / viento veta mercados de goles
    const cLluvia = CLIMA.evaluarClimaEstadio({ precipitacionMm: 5.5, vientoKmh: 20, weatherCode: 65 });
    assert.equal(cLluvia.penalizaOver, true);
    const cViento = CLIMA.evaluarClimaEstadio({ precipitacionMm: 0, vientoKmh: 42, weatherCode: 3 });
    assert.equal(cViento.penalizaOver, true);
    const cNormal = CLIMA.evaluarClimaEstadio({ precipitacionMm: 0.2, vientoKmh: 12, weatherCode: 2 });
    assert.equal(cNormal.penalizaOver, false);

    const selClima = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FILT_CLIMA', ligaId: 'eng.1', ligaNombre: 'Premier League',
            local: { nombre: 'Liverpool' }, visitante: { nombre: 'Brighton' },
            cuotas: { H: 2.10, D: 3.50, A: 3.30, lineaTotales: 2.5, Over: 1.65, Under: 2.20 },
            clima: cLluvia
        },
        estado: {
            lambdaBaseL: 2.1, lambdaBaseV: 1.6,
            probs: { L: 0.46, E: 0.26, V: 0.28, '1X': 0.72, X2: 0.54, dnbL: 0.62, dnbV: 0.38, btts: 0.72, over15: 0.89, over25: 0.68, under25: 0.32 }
        },
        formaL: formaOk, formaV: formaOk
    });
    assert.equal(selClima.operar, false, 'Clima severo debe vetar Over 1.5, Over 2.5, BTTS Sí y GOL_0.5');

    // 4. Bajas masivas (>=3) vetan apostar a favor
    const parsedInj = {
        bajasL: [
            { nombre: 'Vinicius', razon: 'Hamstring' },
            { nombre: 'Bellingham', razon: 'Suspended' },
            { nombre: 'Carvajal', razon: 'Knee' }
        ],
        bajasV: [{ nombre: 'Rival 1', razon: 'Ankle' }],
        dudasL: [{ nombre: 'Rodrygo', razon: 'Knock' }],
        dudasV: [],
        bajasMasivasL: true,
        bajasMasivasV: false
    };

    const selLesiones = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FILT_LES', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.65, D: 3.80, A: 5.20 },
            lesionesPrevia: parsedInj
        },
        estado: { ...baseEstado, probs: { ...baseEstado.probs, over15: 0.70, over25: 0.45 } },
        formaL: formaOk, formaV: formaOk
    });
    assert.equal(selLesiones.operar, false, 'Con 3 bajas confirmadas en el local no debe recomendar L, DNB_L ni GOL_L_0.5');
});

test('57. Blindaje total: calibración honesta /hoy, pisos duros de ticket, veto juveniles/amistosos y vetos en vivo xG real + 2T muerto', () => {
    // 1. Calibración honesta pre-partido (encoge sobreconfianza medida en goles)
    const pOver15Cal = VIVO.calibrarProbPreviaHonesta('OVER_1.5', 0.86);
    assert.ok(pOver15Cal < 0.83 && pOver15Cal > 0.79, `OVER_1.5 0.86 debe encogerse honestamente (~0.818), dio ${pOver15Cal}`);
    const pOver25Cal = VIVO.calibrarProbPreviaHonesta('OVER_2.5', 0.72);
    assert.ok(pOver25Cal < 0.68, `OVER_2.5 0.72 debe encogerse honestamente, dio ${pOver25Cal}`);
    const p1XCal = VIVO.calibrarProbPreviaHonesta('1X', 0.86);
    assert.ok(p1XCal >= 0.83 && p1XCal <= 0.86, `1X 0.86 debe mantenerse fiel (~0.844), dio ${p1XCal}`);

    // 2. Filtros de tickets por valor: rechaza cuotas bajas (<1.45) y HT, y SÍ incluye L / OVER_2.5 con EV positivo
    const mk = (id, clave, jugada, prob, cuota = null, ev = null) => ({
        info: { partidoId: id, ligaId: 'eng.1', ligaNombre: 'Premier League', local: { nombre: `Loc${id}` }, visitante: { nombre: `Vis${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + (ev ?? 0)).toFixed(4), jugada: { clave, jugadaLimpia: jugada, prob, cuotaMercado: cuota, ev } }
    });
    const mix = [
        mk('VALOR_1', 'L', 'Gana Local', 0.61, 1.82, 0.11),
        mk('VALOR_2', 'OVER_2.5', 'Más de 2.5 Goles', 0.61, 1.78, 0.086),
        mk('DEBO_SALIR_HT', 'HT_L', 'Gana 1T', 0.65, 2.10, 0.12),
        mk('DEBO_SALIR_BAJA', '1X', 'Local o Empate (1X)', 0.79, 1.25, -0.01),
        mk('DEBO_SALIR_SIN_CUOTA_ALTA', 'OVER_1.5', 'Más de 1.5 Goles', 0.86, null, null)
    ];
    const tks = VIVO.construirTicketsPrevia(mix);
    assert.equal(tks.length, 1);
    assert.deepEqual(tks[0].patas.map(x => x.info.partidoId), ['VALOR_1', 'VALOR_2'], 'Debe armar ticket solo con jugadas de valor >= 1.45 y descartar HT / cuotas bajas');

    // 3. Exclusión de juveniles, reservas, universitarios y amistosos de /hoy
    assert.equal(VIVO.esPartidoAptoParaTicketPrevia({ ligaId: 'fifa.world.u17', ligaNombre: 'FIFA U17 World Cup' }), false);
    assert.equal(VIVO.esPartidoAptoParaTicketPrevia({ ligaId: 'club.friendly', ligaNombre: 'Club Friendly' }), false);
    assert.equal(VIVO.esPartidoAptoParaTicketPrevia({ ligaId: 'eng.pl2', ligaNombre: 'Premier League 2 Reserves' }), false);
    assert.equal(VIVO.esPartidoAptoParaTicketPrevia({ ligaId: 'eng.1', ligaNombre: 'Premier League' }), true);
    assert.equal(VIVO.esPartidoAptoParaTicketPrevia({ ligaId: 'bra.1', ligaNombre: 'Brasileirão' }), true);

    // 4. En vivo: falso peligro verificado con xG real bajo o tiros solo fuera del área veta OVER
    const estBaseVivo = {
        minuto: 55, golesActuales: 1, sotL: 4, sotV: 3, shotsL: 8, shotsV: 6, corL: 4, corV: 3,
        posL: 54, posV: 46, clrL: 4, clrV: 5, blkL: 1, blkV: 1, ycL: 1, ycV: 1, acrL: 2, crsL: 5, acrV: 1, crsV: 4,
        rojasL: 0, rojasV: 0, xgVivoL: 0.9, xgVivoV: 0.7,
        muroDefensivoContraL: false, muroDefensivoContraV: false, posesionEsterilL: false, posesionEsterilV: false,
        tirosSinPunteriaL: false, tirosSinPunteriaV: false,
        probs: { L: 0.62, E: 0.24, V: 0.14, '1X': 0.86, X2: 0.38, dnbL: 0.81, dnbV: 0.19, alMenosUnGolMas: 0.80, sinMasGoles: 0.20, proxGolL: 0.45, proxGolV: 0.35, over15: 0.80, btts: 0.72 }
    };
    const infoVivo = {
        partidoId: 'VIVO_AF_VETO', ligaNombre: 'Premier', minuto: 55, estado: "55'",
        esEnVivo: true, esFinal: false, telemetriaDisponible: true, calidadDatos: 'ALTA',
        local: { nombre: 'Club A', goles: 1, rojas: 0 }, visitante: { nombre: 'Club B', goles: 0, rojas: 0 }
    };
    const selXGRealBajo = VIVO.seleccionarJugadaEnVivo({
        info: infoVivo,
        estado: { ...estBaseVivo, usaXGReal: true, xgRealL: 0.24, xgRealV: 0.21 }
    });
    assert.equal(selXGRealBajo.operar, false, 'xG real total 0.45 al min 55 debe vetar OVER y BTTS_SI');

    const selSoloLejos = VIVO.seleccionarJugadaEnVivo({
        info: infoVivo,
        estado: { ...estBaseVivo, shotsInsideBoxL: 1, shotsInsideBoxV: 1, shotsOutsideBoxL: 5, shotsOutsideBoxV: 4 }
    });
    assert.equal(selSoloLejos.operar, false, 'Solo 2 tiros dentro del área y 9 fuera debe vetar OVER y BTTS_SI');

    // 5. En vivo: 2do tiempo muerto (acumulado del 1T pero 0 ataques en los últimos 10 min según comentario ESPN)
    const sel2TMuerto = VIVO.seleccionarJugadaEnVivo({
        info: { ...infoVivo, minuto: 62, estado: "62'", contextoVivo: { tieneComentario: true } },
        estado: { ...estBaseVivo, minuto: 62, eventosRec10Total: 0 }
    });
    assert.equal(sel2TMuerto.operar, false, '0 eventos de ataque en los últimos 10 min al min 62 debe vetar OVER');

    // 6. modoTicket=true en /hoy: en partido muy goleador prefiere OVER_2.5 de valor (>= 1.45) en vez de cuota 1.32 o OVER_1.5 basura
    const selTicketGoles = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'TK_UCL', ligaId: 'uefa.champions', ligaNombre: 'UEFA Champions League',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'PSV Eindhoven' },
            cuotas: { H: 1.32, D: 5.50, A: 8.50, lineaTotales: 2.5, Over: 1.58, Under: 2.35 }
        },
        estado: {
            lambdaBaseL: 2.55, lambdaBaseV: 1.05,
            probs: { L: 0.74, E: 0.16, V: 0.10, '1X': 0.90, X2: 0.26, dnbL: 0.88, dnbV: 0.12, over15: 0.91, over25: 0.74, under25: 0.26, btts: 0.56 }
        },
        formaL: { pj: 8, gfMedio: 2.3, gcMedio: 1.0, tasaOver15: 0.90, tasaOver25: 0.75 },
        formaV: { pj: 8, gfMedio: 1.8, gcMedio: 1.4, tasaOver15: 0.85, tasaOver25: 0.70 },
        modoTicket: true
    });
    assert.equal(selTicketGoles.operar, true);
    assert.equal(selTicketGoles.jugada.clave, 'OVER_2.5', 'En modoTicket debe elegir OVER_2.5 con cuota >= 1.45 y valor positivo');
    assert.ok(selTicketGoles.jugada.cuotaMercado >= 1.45);

    // 7. Partido abierto goleador elige OVER_2.5 sobre cuotas 1.40; contra rival sin gol busca OVER_2.5 o L >= 1.45; limpiarNombreCiudad corrige "Bodø/Glimt" -> "Bodø"
    const CLIMA_MOD = require('./ia/vivo/clima_estadio');
    assert.equal(CLIMA_MOD.limpiarNombreCiudad('Bodø/Glimt'), 'Bodø');
    const selAbierto = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'TK_OPEN', ligaId: 'uefa.champions', ligaNombre: 'UEFA Champions League',
            local: { nombre: 'Bodo/Glimt' }, visitante: { nombre: 'LASK Linz' },
            cuotas: { H: 1.40, D: 5.50, A: 6.50, lineaTotales: 2.5, Over: 1.65, Under: 2.25 }
        },
        estado: {
            lambdaBaseL: 2.65, lambdaBaseV: 1.20,
            probs: { L: 0.68, E: 0.17, V: 0.15, '1X': 0.85, X2: 0.32, dnbL: 0.82, dnbV: 0.18, over15: 0.89, over25: 0.73, under25: 0.27, btts: 0.64 }
        },
        formaL: { pj: 10, gfMedio: 2.0, gcMedio: 1.2, tasaOver15: 0.80, tasaOver25: 0.60 },
        formaV: { pj: 10, gfMedio: 2.2, gcMedio: 1.6, tasaOver15: 1.00, tasaOver25: 0.90 },
        modoTicket: true
    });
    assert.equal(selAbierto.jugada.clave, 'OVER_2.5', 'En partido abierto con H=1.40 (<1.45) debe elegir OVER_2.5 @ 1.65');

    const selRivalSinGol = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'TK_ONE_SIDE', ligaId: 'eng.2', ligaNombre: 'Championship',
            local: { nombre: 'Cardiff City' }, visitante: { nombre: 'Preston' },
            cuotas: { H: 1.55, D: 4.50, A: 5.75, lineaTotales: 2.5, Over: 2.05, Under: 1.74 }
        },
        estado: {
            lambdaBaseL: 2.36, lambdaBaseV: 1.13,
            probs: { L: 0.64, E: 0.19, V: 0.17, '1X': 0.83, X2: 0.36, dnbL: 0.80, dnbV: 0.20, over15: 0.84, over25: 0.65, under25: 0.35, btts: 0.61 }
        },
        formaL: { pj: 10, gfMedio: 2.0, gcMedio: 2.0, tasaOver15: 0.80, tasaOver25: 0.80 },
        formaV: { pj: 10, gfMedio: 0.83, gcMedio: 1.85, tasaOver15: 0.70, tasaOver25: 0.40 },
        modoTicket: true
    });
    assert.ok(selRivalSinGol.operar && selRivalSinGol.jugada.cuotaMercado >= 1.45);
});

test('58. xG histórico pre-partido (ESPN roster $0) + peso real de lesionados (estrella/arquero vs suplentes)', () => {
    const PXG = require('./ia/vivo/plantilla_xg');

    // 1. Parseo de plantilla ESPN: calcula xGF, xGA, tasa de atajadas GK y clasifica ESTRELLA / ARQUERO_TITULAR / SUPLENTE
    const rosterSim = {
        team: { displayName: 'Real Madrid', recordSummary: '11-0-2' },
        athletes: [
            {
                id: '1', displayName: 'Kylian Mbappé', position: { abbreviation: 'F' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 13 }, { name: 'subIns', value: 0 }] }, { name: 'offensive', stats: [{ name: 'totalGoals', value: 13 }, { name: 'goalAssists', value: 3 }, { name: 'shotsOnTarget', value: 34 }, { name: 'totalShots', value: 68 }] }] } }
            },
            {
                id: '2', displayName: 'Jude Bellingham', position: { abbreviation: 'M' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 12 }, { name: 'subIns', value: 1 }] }, { name: 'offensive', stats: [{ name: 'totalGoals', value: 5 }, { name: 'goalAssists', value: 3 }, { name: 'shotsOnTarget', value: 14 }, { name: 'totalShots', value: 30 }] }] } }
            },
            {
                id: '3', displayName: 'Thibaut Courtois', position: { abbreviation: 'G' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 12 }, { name: 'subIns', value: 0 }] }, { name: 'goalKeeping', stats: [{ name: 'saves', value: 35 }, { name: 'goalsConceded', value: 10 }] }] } }
            },
            {
                id: '4', displayName: 'Suplente Uno', position: { abbreviation: 'M' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 1 }, { name: 'subIns', value: 1 }] }, { name: 'offensive', stats: [{ name: 'totalGoals', value: 0 }, { name: 'goalAssists', value: 0 }, { name: 'shotsOnTarget', value: 1 }, { name: 'totalShots', value: 2 }] }] } }
            },
            {
                id: '5', displayName: 'Suplente Dos', position: { abbreviation: 'D' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 0 }, { name: 'subIns', value: 0 }] }] } }
            },
            {
                id: '6', displayName: 'Suplente Tres', position: { abbreviation: 'F' },
                statistics: { splits: { categories: [{ name: 'general', stats: [{ name: 'appearances', value: 2 }, { name: 'subIns', value: 2 }] }] } }
            }
        ]
    };

    const parsed = PXG.parsearPlantillaXGESPN(rosterSim);
    assert.ok(parsed && parsed.pj === 13);
    assert.ok(parsed.xGF > 1.1 && parsed.xGA > 1.0, `Debe calcular xGF (${parsed.xGF}) y xGA (${parsed.xGA})`);
    const mbappe = parsed.jugadores.find(j => j.nombre === 'Kylian Mbappé');
    const courtois = parsed.jugadores.find(j => j.nombre === 'Thibaut Courtois');
    const sup1 = parsed.jugadores.find(j => j.nombre === 'Suplente Uno');
    assert.equal(mbappe.rol, 'ESTRELLA');
    assert.equal(courtois.rol, 'ARQUERO_TITULAR');
    assert.equal(sup1.rol, 'SUPLENTE');

    // 2. estimarFuerzaBase incorpora xG histórico real: equipo inflado por suerte (xGF=0.95 vs gfMedio=2.2) baja lambdaBaseL
    const formaInflada = { pj: 10, gfMedio: 2.2, gcMedio: 1.0 };
    const formaNormal = { pj: 10, gfMedio: 1.3, gcMedio: 1.3 };
    const fSinXG = VIVO.estimarFuerzaBase({ ligaId: 'bra.1', local: 'Equipo Suerte', visita: 'Rival', formaL: formaInflada, formaV: formaNormal });
    const fConXGBajo = VIVO.estimarFuerzaBase({
        ligaId: 'bra.1', local: 'Equipo Suerte', visita: 'Rival', formaL: formaInflada, formaV: formaNormal,
        xgL: { pj: 14, xGF: 0.95, xGA: 1.70 }, xgV: { pj: 14, xGF: 1.35, xGA: 1.25 }
    });
    assert.ok(fConXGBajo.lambdaBaseL < fSinXG.lambdaBaseL - 0.10, 'xGF histórico bajo debe desinflar equipo con suerte en goles');
    assert.match(fConXGBajo.origenFuerza, /xG histórico ESPN/);

    // 3. Cruce lesiones vs plantilla:
    //    Caso A: 3 suplentes lesionados -> soloSuplentesL = true -> NO veta falsamente al equipo
    const impSuplentes = PXG.evaluarImpactoLesiones({
        bajasL: [{ nombre: 'Suplente Uno' }, { nombre: 'Suplente Dos' }, { nombre: 'Suplente Tres' }],
        bajasV: []
    }, parsed, null);
    assert.equal(impSuplentes.soloSuplentesL, true);
    assert.equal(impSuplentes.bajaCriticaL, false);

    //    Caso B: SOLO 1 baja (K. Mbappe) -> bajaCriticaL = true y factorAtaque < 0.88 -> veta L/GOL_L_0.5
    const impEstrella = PXG.evaluarImpactoLesiones({
        bajasL: [{ nombre: 'K. Mbappe' }],
        bajasV: []
    }, parsed, null);
    assert.equal(impEstrella.bajaCriticaL, true, 'La baja de 1 sola estrella (Mbappé) debe disparar bajaCriticaL');
    assert.ok(impEstrella.L.factorAtaque < 0.88, `Debe penalizar factorAtaque, dio ${impEstrella.L.factorAtaque}`);

    //    Caso C: Arquero titular (T. Courtois) fuera -> faltaArqueroL = true y veta UNDER_2.5
    const impGK = PXG.evaluarImpactoLesiones({
        bajasL: [{ nombre: 'T. Courtois' }],
        bajasV: []
    }, parsed, null);
    assert.equal(impGK.faltaArqueroL, true);
    assert.ok(impGK.L.factorDefensaRival >= 1.10);

    //    Verificar comportamiento en seleccionarJugadaPrevia:
    const estadoTest = {
        lambdaBaseL: 2.2, lambdaBaseV: 0.9,
        probs: { L: 0.64, E: 0.21, V: 0.15, '1X': 0.85, X2: 0.36, dnbL: 0.81, dnbV: 0.19, over15: 0.72, over25: 0.45, under25: 0.72, btts: 0.45 }
    };
    const formaOk = { pj: 8, gfMedio: 2.0, gcMedio: 0.9 };
    const selConSuplentes = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'LES_SUP', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.65, D: 3.80, A: 5.20 },
            lesionesPrevia: { bajasMasivasL: true, bajasL: [{}, {}, {}], bajasV: [] },
            impactoLesiones: impSuplentes
        },
        estado: estadoTest, formaL: formaOk, formaV: formaOk
    });
    assert.equal(selConSuplentes.operar, true, '3 suplentes irrelevantes NO deben bloquear un partido sólido');

    const selSinMbappe = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'LES_STAR', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Real Madrid' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.65, D: 3.80, A: 5.20 },
            lesionesPrevia: { bajasMasivasL: false, bajasL: [{ nombre: 'K. Mbappe' }], bajasV: [] },
            impactoLesiones: impEstrella
        },
        estado: { ...estadoTest, probs: { ...estadoTest.probs, under25: 0.40 } }, formaL: formaOk, formaV: formaOk
    });
    assert.equal(selSinMbappe.operar, false, 'La baja de Mbappé debe vetar L / DNB_L / GOL_L_0.5 aunque sea solo 1 baja');
});

test('59. Auto-gating Beta-Binomial de ligas en /hoy + aviso automático 45 min antes de tickets (rotación/estrella/tormenta)', () => {
    const { DatabaseSync } = require('node:sqlite');
    const PREV = require('./ia/previa_aprendizaje');
    const CENT = require('./centinela_quant');

    const dbMem = new DatabaseSync(':memory:');
    PREV.asegurarTablaPrevia(dbMem);

    const insCerr = (id, liga, gana) => {
        dbMem.prepare(`
            INSERT INTO predicciones_previa (partido_id, liga_id, liga_nombre, local, visitante, fecha, clave_jugada, mercado, cerrado, acierto_jugada, creado_el)
            VALUES (?, ?, ?, 'Loc', 'Vis', '2026-11-24T12:00:00Z', 'OVER_1.5', 'Más de 1.5 Goles', 1, ?, '2026-11-24T10:00:00Z')
        `).run(id, liga, liga, gana ? 1 : 0);
    };

    // bel.1: 3/10 (pPost = 6/14 = 0.428 < 0.60) -> BLOQUEADA
    for (let i = 1; i <= 10; i++) insCerr(`BEL_${i}`, 'bel.1', i <= 3);
    // eng.1: 8/10 (pPost = 11/14 = 0.786 >= 0.60) -> PERMITIDA
    for (let i = 1; i <= 10; i++) insCerr(`ENG_${i}`, 'eng.1', i <= 8);
    // den.1: 0/4 (muestra insuficiente < 10) -> NO se bloquea por muestra chica
    for (let i = 1; i <= 4; i++) insCerr(`DEN_${i}`, 'den.1', false);

    const gate = PREV.obtenerAutoGatingLigasPrevia(dbMem);
    assert.equal(gate.ligasBloqueadas.has('bel.1'), true, 'Liga con 3/10 debe quedar bloqueada por auto-gating');
    assert.equal(gate.ligasBloqueadas.has('eng.1'), false, 'Liga con 8/10 debe seguir permitida');
    assert.equal(gate.ligasBloqueadas.has('den.1'), false, 'Liga con n=4 (<10) no debe bloquearse prematuramente');

    // Ventana 25-70 min antes del pitazo
    const ahora = Date.parse('2026-11-24T19:00:00Z');
    const insPend = (id, iso) => {
        dbMem.prepare(`
            INSERT INTO predicciones_previa (partido_id, liga_id, liga_nombre, local, visitante, fecha, clave_jugada, mercado, cerrado, creado_el)
            VALUES (?, 'uefa.champions', 'UCL', 'Real Madrid', 'PSV', ?, 'GOL_L_0.5', 'Real Madrid anota +0.5', 0, '2026-11-24T12:00:00Z')
        `).run(id, iso);
    };
    insPend('PROX_10', '2026-11-24T19:10:00Z');  // muy cerca (10 min)
    insPend('PROX_45', '2026-11-24T19:45:00Z');  // justo en ventana (45 min)
    insPend('PROX_180', '2026-11-24T22:00:00Z'); // muy lejos (180 min)

    const prox = PREV.obtenerPendientesPreviaProximos(25, 70, dbMem, ahora);
    assert.equal(prox.length, 1);
    assert.equal(prox[0].partido_id, 'PROX_45');
    assert.equal(prox[0].minsParaInicio, 45);

    // Verificar que se eliminó el radar y los avisos en segundo plano
    assert.equal(CENT.cicloCentinela, undefined, 'No debe existir cicloCentinela en segundo plano');
    assert.equal(CENT.evaluarAlertaPreviaTicket, undefined, 'No debe existir evaluador automático en segundo plano');
});

test('60. Algoritmo inteligente: causa raíz (error real vs mala suerte/roja), calibración walk-forward /hoy y diversificación de tickets', () => {
    const { DatabaseSync } = require('node:sqlite');
    const PREV = require('./ia/previa_aprendizaje');

    // 1. Clasificación de causa raíz de fallos
    const cRoja = PREV.clasificarCausaFallo({ clave: 'OVER_1.5', acierto: 0, gL: 1, gV: 0, rojasL: 1 });
    assert.equal(cRoja.tipo, 'RUIDO_ROJA');
    assert.equal(cRoja.pesoAprendizaje, 0.25);

    const cMalaSuerte = PREV.clasificarCausaFallo({
        clave: 'OVER_1.5', acierto: 0, gL: 1, gV: 0,
        statsL: { shotsOnTarget: 7, totalShots: 16 }, statsV: { shotsOnTarget: 5, totalShots: 10 },
        xgL: 1.85, xgV: 0.95
    });
    assert.equal(cMalaSuerte.tipo, 'MALA_SUERTE_XG');
    assert.equal(cMalaSuerte.pesoAprendizaje, 0.35);

    const cErrorReal = PREV.clasificarCausaFallo({
        clave: 'OVER_1.5', acierto: 0, gL: 0, gV: 0,
        statsL: { shotsOnTarget: 1, totalShots: 4 }, statsV: { shotsOnTarget: 2, totalShots: 5 },
        xgL: 0.25, xgV: 0.35
    });
    assert.equal(cErrorReal.tipo, 'ERROR_REAL_LECTURA');
    assert.equal(cErrorReal.pesoAprendizaje, 1.0);

    // Verificar en SQLite: fallos por roja (peso 0.25) no bloquean injustamente una liga 4/10, mientras errores reales (peso 1.0) sí
    const dbMem = new DatabaseSync(':memory:');
    PREV.asegurarTablaPrevia(dbMem);
    for (let i = 1; i <= 10; i++) {
        PREV.registrarPronosticoPrevia({
            info: { partidoId: `ROJ_${i}`, ligaId: 'liga.rojas', ligaNombre: 'L1', local: { nombre: 'A' }, visitante: { nombre: 'B' }, fecha: '2026-11-24T12:00:00Z' },
            estado: { probs: { L: 0.5, E: 0.25, V: 0.25 } },
            seleccion: { operar: true, jugada: { clave: 'OVER_1.5', mercado: 'Más de 1.5 Goles', prob: 0.85 } }
        }, dbMem);
        PREV.cerrarPronosticoPrevia(`ROJ_${i}`, { gL: i <= 4 ? 2 : 0, gV: 0, rojasL: i <= 4 ? 0 : 1 }, dbMem);

        PREV.registrarPronosticoPrevia({
            info: { partidoId: `ERR_${i}`, ligaId: 'liga.errores', ligaNombre: 'L2', local: { nombre: 'C' }, visitante: { nombre: 'D' }, fecha: '2026-11-24T12:00:00Z' },
            estado: { probs: { L: 0.5, E: 0.25, V: 0.25 } },
            seleccion: { operar: true, jugada: { clave: 'OVER_1.5', mercado: 'Más de 1.5 Goles', prob: 0.85 } }
        }, dbMem);
        PREV.cerrarPronosticoPrevia(`ERR_${i}`, {
            gL: i <= 4 ? 2 : 0, gV: 0,
            statsL: { shotsOnTarget: 1, totalShots: 3 }, statsV: { shotsOnTarget: 1, totalShots: 3 }
        }, dbMem);
    }
    const gate = PREV.obtenerAutoGatingLigasPrevia(dbMem);
    assert.equal(gate.ligasBloqueadas.has('liga.errores'), true, 'Liga con 6/10 errores reales de lectura debe quedar bloqueada');
    assert.equal(gate.ligasBloqueadas.has('liga.rojas'), false, 'Liga cuyos fallos fueron rojas (peso 0.25) no debe bloquearse injustamente');

    // 2. Calibración walk-forward Platt pre-partido (90 partidos sobreconfiados cronológicos: modelo dice 0.85-0.90, realidad ~60%)
    const dbCal = new DatabaseSync(':memory:');
    PREV.asegurarTablaPrevia(dbCal);
    for (let i = 1; i <= 90; i++) {
        const gana = (i % 5 !== 0 && i % 5 !== 2); // 60% acierto real uniforme en train y test vs 0.86-0.90 predicho
        const pMod = 0.85 + (i % 3) * 0.025;
        const iso = new Date(Date.UTC(2026, 9, 1, i)).toISOString();
        dbCal.prepare(`
            INSERT INTO predicciones_previa (partido_id, liga_id, local, visitante, fecha, clave_jugada, mercado, prob_modelo, cerrado, acierto_jugada, peso_aprendizaje, creado_el)
            VALUES (?, 'eng.1', 'L', 'V', ?, 'OVER_1.5', 'Más de 1.5 Goles', ?, 1, ?, 1.0, ?)
        `).run(`WF_${i}`, iso, pMod, gana ? 1 : 0, iso);
    }
    const wfPrev = PREV.calibrarPreviaWalkForward(dbCal, { minMuestra: 80 });
    assert.equal(wfPrev.validado, true, `Debe validar calibración Platt OOS (bruto ${wfPrev.brierBruto} vs cal ${wfPrev.brierCalibrado})`);
    assert.ok(wfPrev.brierCalibrado < wfPrev.brierBruto - 0.003);
    const pCalWf = VIVO.calibrarProbPreviaHonesta('OVER_1.5', 0.88, { calibracionOverride: wfPrev });
    assert.ok(pCalWf < 0.78, `Con Platt validado sobre sobreconfianza real, 0.88 debe bajar significativamente, dio ${pCalWf}`);

    // 3. Diversificación anti-correlación en tickets: entre 5 patas de valor (~1.75-1.85), Ticket 1 mezcla ligas y mercados
    const mkDiv = (id, liga, clave, jugada, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `Loc${id}` }, visitante: { nombre: `Vis${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: jugada, prob, cuotaMercado: cuota, ev } }
    });
    const poolDiv = [
        mkDiv('U1', 'uefa.champions', 'OVER_2.5', 'Más de 2.5 Goles', 0.60, 1.80, 0.08),
        mkDiv('U2', 'uefa.champions', 'OVER_2.5', 'Más de 2.5 Goles', 0.60, 1.80, 0.08),
        mkDiv('U3', 'uefa.champions', 'OVER_2.5', 'Más de 2.5 Goles', 0.60, 1.80, 0.08),
        mkDiv('C1', 'eng.2', 'L', 'Gana Local', 0.59, 1.82, 0.075),
        mkDiv('I1', 'ita.1', 'BTTS_SI', 'Ambos Anotan', 0.58, 1.84, 0.07)
    ];
    const tksDiv = VIVO.construirTicketsPrevia(poolDiv);
    const ligasT1 = new Set(tksDiv[0].patas.map(p => p.info.ligaId));
    assert.ok(ligasT1.size >= 2, 'Ticket 1 Valor debe diversificar ligas/mercados distintos en vez de repetir la misma liga');
});

test('61. Blindaje /radar y ML: null!=0 en xG, veto estricto cuota live <1.15, bloqueo juveniles U17/U21 y tabla ASCII', async () => {
    const MEM = require('./ia/memoria_casos');
    const { DatabaseSync } = require('node:sqlite');

    // 1. Bug Number(null)===0 corregido en memoria_casos.js: xgRealL=null nunca guarda xg_l=0 ni es_xg_real=1
    const dbMem = new DatabaseSync(':memory:');
    MEM.asegurarTablaObservaciones(dbMem);
    MEM.guardarObservacionVivo({
        partidoId: 'XG_NULL_TEST',
        ligaId: 'eng.1',
        ligaNombre: 'Premier League',
        local: 'Arsenal',
        visita: 'Brighton',
        minuto: 38,
        golesL: 1,
        golesV: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 58 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 1, possessionPct: 42 },
        xgRealL: null,
        xgRealV: null,
        xgL: 1.48,
        xgV: 0.42,
        insideBoxL: 5,
        insideBoxV: 2,
        esXgReal: false,
        lambdaBaseL: 1.8,
        lambdaBaseV: 1.0,
        lambdaVivoL: 2.1,
        lambdaVivoV: 0.7
    }, dbMem);
    const rowObs = dbMem.prepare(`SELECT xg_l, xg_v, es_xg_real, inside_box_l, inside_box_v FROM observaciones_vivo WHERE partido_id = 'XG_NULL_TEST'`).get();
    assert.equal(rowObs.es_xg_real, 0, 'Con xgRealL=null debe guardar es_xg_real=0, nunca 1');
    assert.ok(Math.abs(rowObs.xg_l - 1.48) < 0.01, `Debe conservar xgL calculado (1.48), dio ${rowObs.xg_l}`);
    assert.ok(Math.abs(rowObs.xg_v - 0.42) < 0.01, `Debe conservar xgV calculado (0.42), dio ${rowObs.xg_v}`);

    // 2. modelo_estado.js con expectedGoals:null y shotsInsideBox:null no activa usaXGReal ni insideBox=0
    const estNull = VIVO.calcularEstadoEnVivo({
        minuto: 40, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 5, totalShots: 10, wonCorners: 4, possessionPct: 60, expectedGoals: null, shotsInsideBox: null },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 40, expectedGoals: null, shotsInsideBox: null },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 0.9, rho: -0.04
    });
    assert.equal(estNull.usaXGReal, false);
    assert.equal(estNull.shotsInsideBoxL, null);

    // 3. Cuota live extrema < 1.15 (ej. 1.06 en 1X tardío) queda vetada de forma absoluta sin fallback
    const est106 = VIVO.calcularEstadoEnVivo({
        minuto: 68, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 5, totalShots: 12, wonCorners: 5, possessionPct: 58, redCards: 0 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 42, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 1.9, lambdaBaseV: 0.8, rho: -0.04
    });
    const sel106 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'CUOTA_106', ligaId: 'chi.1', ligaNombre: 'Chile', minuto: 68, estado: "68'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 1.55, D: 2.80, A: 9.50, m1X: 1.06, lineaTotales: 2.5, Over: 1.10, Under: 5.50 } },
            local: { nombre: 'Coquimbo Unido', goles: 1, rojas: 0 },
            visitante: { nombre: 'Union La Calera', goles: 1, rojas: 0 }
        },
        estado: est106
    });
    if (sel106.operar && sel106.jugada && sel106.jugada.cuotaEsLive) {
        assert.ok(sel106.jugada.cuotaMercado >= 1.15, `Jamás debe emitir cuota live < 1.15, salió ${sel106.jugada.cuotaMercado}`);
    }

    // 4. escanearRadarEnVivo bloquea U17/U21/Youth/NCAA y su tabla de cancha es ASCII puro
    assert.equal(VIVO.esCategoriaJuvenilOReserva('fifa.world.u17', 'FIFA World Cup', 'Vietnam U17', 'Mali U17'), true);
    assert.equal(VIVO.esCategoriaJuvenilOReserva('eng.trophy', 'EFL Trophy', 'Fleetwood Town', 'Leeds United U21'), true);
    assert.equal(VIVO.esCategoriaJuvenilOReserva('eng.1', 'Premier League', 'Arsenal', 'Chelsea'), false);

    VIVO.limpiarRadarEntregados();
    const mkLive = (id, ligaId, ligaNombre, loc, vis) => ({
        id, partidoId: id, ligaId, ligaNombre, estado: "38'",
        local: { nombre: loc, goles: 1 }, visitante: { nombre: vis, goles: 0 },
        _mock: {
            info: {
                partidoId: id, ligaId, ligaNombre, estado: "38'", minuto: 38,
                esEnVivo: true, telemetriaDisponible: true,
                local: { nombre: loc, goles: 1, rojas: 0 },
                visitante: { nombre: vis, goles: 0, rojas: 0 }
            },
            estado: { minuto: 38, golesActuales: 1, sotL: 5, sotV: 2, shotsL: 10, shotsV: 5, corL: 4, corV: 2, clrL: 4, clrV: 8, probs: { L: 0.78, alMenosUnGolMas: 0.85 } },
            seleccion: { operar: true, decision: 'JUGADA DETECTADA', scoreInterno: 0.85, jugada: { clave: 'OVER_1.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 1.5 Goles', mercado: 'Más de 1.5 Goles', cuotaMercado: null, cuotaEsLive: false } }
        }
    });
    const resRadar = await VIVO.escanearRadarEnVivo(40, {
        tanda: 3,
        vivosOverride: [
            mkLive('JUV1', 'fifa.world.u17', 'FIFA U17 World Cup', 'Vietnam U17', 'Mali U17'),
            mkLive('JUV2', 'eng.trophy', 'EFL Trophy', 'Fleetwood Town', 'Leeds United U21'),
            mkLive('PRO1', 'esp.1', 'LaLiga', 'Real Betis', 'Sevilla')
        ],
        analizarOverride: p => p._mock
    });
    assert.deepEqual(resRadar.oportunidades.map(x => x.info.partidoId), ['PRO1'], 'Solo debe dejar pasar el partido profesional senior');
    assert.equal(/[│─┼]/.test(resRadar.texto), false, 'La tabla de /radar debe ser ASCII puro sin caracteres Unicode de caja');
    assert.match(resRadar.texto, /Metrica \| Local \| Visita/);
});

test('62. Explotacion total ESPN HTTP ($0): xG tiro-a-tiro, tiros en area, veto falso peligro, saves/offsides/intercepciones y Nivel Oro $0', () => {
    // 1. extraerContextoVivoESPN calcula xG tiro-a-tiro realista (zona + cabeza + bloqueo + contraataque + penal + palo)
    const dataCom = {
        commentary: [
            { time: { displayValue: "12'" }, text: 'Attempt saved. Striker (Arsenal) right footed shot from very close range is saved. Assisted by Saka with a through ball.' },
            { time: { displayValue: "20'" }, text: 'Attempt missed. Odegaard (Arsenal) left footed shot from the centre of the box misses to the right.' },
            { time: { displayValue: "26'" }, text: 'Havertz (Arsenal) hits the bar with a header from the centre of the box.' },
            { time: { displayValue: "31'" }, text: 'Attempt blocked. Midfielder (Wolves) right footed shot from outside the box is blocked.' },
            { time: { displayValue: "35'" }, text: 'Attempt missed. Winger (Wolves) right footed shot from outside the box is high and wide.' },
            { time: { displayValue: "38'" }, text: 'Attempt missed. Forward (Wolves) right footed shot from outside the box misses to the left.' }
        ]
    };
    const cv = VIVO.extraerContextoVivoESPN(dataCom, 'Arsenal', 'Wolves', 40);
    assert.equal(cv.rematesParsedL, 3);
    assert.equal(cv.rematesParsedV, 3);
    assert.ok(cv.xgShotL > 0.70, `3 ocasiones en área/muy claras/palo deben sumar xG alto (>0.70), dio ${cv.xgShotL}`);
    assert.ok(cv.xgShotV < 0.15, `3 tiros lejanos fuera del área (1 bloqueado) deben sumar xG muy bajo (<0.15), dio ${cv.xgShotV}`);
    assert.ok(cv.xgShotL > cv.xgShotV * 5, 'El xG tiro-a-tiro debe distinguir radicalmente peligro real en área vs tiros lejanos');

    // 2. calcularEstadoEnVivo promueve shotsInsideBox/OutsideBox y usaXGComentario ($0)
    const estEspnPro = VIVO.calcularEstadoEnVivo({
        minuto: 40, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 8, wonCorners: 4, possessionPct: 60, offsides: 4, saves: 1 },
        statsV: { shotsOnTarget: 1, totalShots: 4, wonCorners: 1, possessionPct: 40, saves: 6, interceptions: 5 },
        telemetriaDisponible: true, lambdaBaseL: 1.8, lambdaBaseV: 0.9, rho: -0.04,
        contextoVivo: cv
    });
    assert.equal(estEspnPro.usaXGComentario, true);
    assert.equal(estEspnPro.shotsInsideBoxL, 3);
    assert.equal(estEspnPro.shotsOutsideBoxV, 3);
    assert.ok(estEspnPro.xgVivoL > estEspnPro.xgVivoV * 2.5);

    // 3. construirTablaCanchaVivo y clasificarNivelJugada ($0 Nivel Oro + tabla ASCII con En area y xG zona)
    const tablaTxt = VIVO.construirTablaCanchaVivo(estEspnPro);
    assert.match(tablaTxt, /En area \|\s*3 \|\s*0/);
    assert.match(tablaTxt, /xG zona \|/);
    const nivEspnOro = VIVO.clasificarNivelJugada({
        info: { minuto: 40 },
        estado: estEspnPro,
        seleccion: { operar: true, scoreInterno: 0.82, jugada: { clave: 'OVER_1.5', jugadaLimpia: 'Más de 1.5 Goles' } }
    });
    assert.equal(nivEspnOro.esOro, true, 'Con telemetría de zona + xG tiro-a-tiro de ESPN debe habilitar Nivel Oro a $0');

    // 4. Veto falso peligro ahora funciona a $0 solo con ESPN commentary (todos tiros fuera del área)
    const cvLejano = VIVO.extraerContextoVivoESPN({
        commentary: [
            { time: { displayValue: "10'" }, text: 'Attempt saved. P1 (Local) right footed shot from outside the box is saved.' },
            { time: { displayValue: "15'" }, text: 'Attempt saved. P2 (Local) right footed shot from outside the box is saved.' },
            { time: { displayValue: "22'" }, text: 'Attempt saved. P3 (Local) right footed shot from outside the box is saved.' },
            { time: { displayValue: "28'" }, text: 'Attempt saved. P4 (Visita) right footed shot from outside the box is saved.' },
            { time: { displayValue: "34'" }, text: 'Attempt saved. P5 (Visita) right footed shot from outside the box is saved.' },
            { time: { displayValue: "39'" }, text: 'Attempt saved. P6 (Local) right footed shot from outside the box is saved.' }
        ]
    }, 'Local', 'Visita', 40);
    const estLejano = VIVO.calcularEstadoEnVivo({
        minuto: 40, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 8, wonCorners: 2, possessionPct: 54 },
        statsV: { shotsOnTarget: 2, totalShots: 6, wonCorners: 2, possessionPct: 46 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.3, rho: -0.04,
        contextoVivo: cvLejano
    });
    const selLejano = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'LEJANO_ESPN', ligaId: 'ita.1', ligaNombre: 'Serie A', minuto: 40, estado: "40'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Local', goles: 0, rojas: 0 },
            visitante: { nombre: 'Visita', goles: 0, rojas: 0 }
        },
        estado: estLejano
    });
    assert.equal(estLejano.shotsInsideBoxL, 0);
    assert.equal(estLejano.shotsOutsideBoxL + estLejano.shotsOutsideBoxV, 6);
    assert.equal(selLejano.operar && /^OVER_/.test(selLejano.jugada?.clave || ''), false, '6 tiros lejanos con 0 dentro del área debe vetar OVER a $0');
});

test('63. ?ltimas 2 mejoras $0: baja de estrella/arquero en XI confirmado y xG 10-min en Hawkes/2T muerto', () => {
    const PX = VIVO.plantillaXG;

    // 2. Detección de estrella/arquero fuera del XI confirmado de ESPN ($0)
    const plantillaMock = {
        jugadores: [
            { nombre: 'Erling Haaland', pos: 'F', esEstrella: true, esArqueroTitular: false, rol: 'ESTRELLA', peso: 1.0, contribGol: 0.42 },
            { nombre: 'Ederson Moraes', pos: 'G', esEstrella: false, esArqueroTitular: true, rol: 'ARQUERO_TITULAR', peso: 0.9, contribGol: 0 }
        ]
    };
    const xiConEstrellas = {
        disponible: true,
        nombresTitularesL: [
            { nombre: 'Ederson Moraes' }, { nombre: 'Erling Haaland' },
            { nombre: 'J3' }, { nombre: 'J4' }, { nombre: 'J5' }, { nombre: 'J6' }, { nombre: 'J7' }, { nombre: 'J8' }, { nombre: 'J9' }
        ],
        nombresTitularesV: []
    };
    assert.equal(PX.detectarAusenciasClaveEnXI(xiConEstrellas, plantillaMock, null), null);

    const xiSinHaalandNiEderson = {
        disponible: true,
        nombresTitularesL: [
            { nombre: 'Stefan Ortega' }, { nombre: 'Julian Alvarez' },
            { nombre: 'J3' }, { nombre: 'J4' }, { nombre: 'J5' }, { nombre: 'J6' }, { nombre: 'J7' }, { nombre: 'J8' }, { nombre: 'J9' }
        ],
        nombresTitularesV: []
    };
    const impXI = PX.detectarAusenciasClaveEnXI(xiSinHaalandNiEderson, plantillaMock, null);
    assert.ok(impXI && impXI.bajaCriticaL === true && impXI.faltaArqueroL === true);
    assert.ok(impXI.L.factorAtaque < 0.90, `Sin Haaland el factorAtaque debe caer (<0.90), dio ${impXI.L.factorAtaque}`);
    assert.ok(impXI.L.factorDefensaRival >= 1.10, `Sin arquero titular debe subir peligro rival (>=1.10), dio ${impXI.L.factorDefensaRival}`);

    // 3. peligroRec10XG alimenta Hawkes y veta 2do tiempo muerto (<0.04 xG en últimos 10 min) aunque haya córners sueltos
    const estBurst = VIVO.calcularEstadoEnVivo({
        minuto: 58, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 10, wonCorners: 5, possessionPct: 58 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.6, lambdaBaseV: 1.1, rho: -0.04,
        contextoVivo: { disponible: true, tieneComentario: true, presionRec10L: 4, presionRec10V: 1, peligroRec10XGL: 0.62, peligroRec10XGV: 0.05, eventosRec10Total: 4, sharePresionRec10L: 0.72 }
    });
    const estDormido = VIVO.calcularEstadoEnVivo({
        minuto: 58, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 10, wonCorners: 5, possessionPct: 58 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.6, lambdaBaseV: 1.1, rho: -0.04,
        contextoVivo: { disponible: true, tieneComentario: true, presionRec10L: 2.1, presionRec10V: 0.9, peligroRec10XGL: 0.0, peligroRec10XGV: 0.0, eventosRec10Total: 3, sharePresionRec10L: 0.60 }
    });
    assert.ok(estBurst.hawkesL > estDormido.hawkesL + 0.35, `Ráfaga 0.62 xG reciente debe disparar Hawkes (${estBurst.hawkesL} vs ${estDormido.hawkesL})`);
    const selDormido = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'DORMIDO_2T', ligaId: 'eng.1', ligaNombre: 'Premier', minuto: 58, estado: "58'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            contextoVivo: { tieneComentario: true },
            local: { nombre: 'Local', goles: 1, rojas: 0 },
            visitante: { nombre: 'Visita', goles: 0, rojas: 0 }
        },
        estado: estDormido
    });
    assert.equal(selDormido.operar && /^OVER_/.test(selDormido.jugada?.clave || ''), false, 'Con 0.00 xG en los últimos 10 min del 2T debe vetar OVER aunque haya habido córners');
});

test('64. Blindaje anti-trampas de hoy: veto vivo min <24 sin roja, filtro GOL_V_0.5 por split visitante y prioridad Ticket 1 Seguro', () => {
    // 1. Minuto 20 sin roja (caso Getafe X2 / Kairat OVER 1.5) -> jamás dispara
    const estMin20 = VIVO.calcularEstadoEnVivo({
        minuto: 20, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 2, totalShots: 4, wonCorners: 2, possessionPct: 54 },
        statsV: { shotsOnTarget: 2, totalShots: 4, wonCorners: 2, possessionPct: 46 },
        telemetriaDisponible: true, lambdaBaseL: 1.5, lambdaBaseV: 1.4, rho: -0.04
    });
    const selMin20 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'KAIRAT_20', ligaId: 'uefa.europa.conf', ligaNombre: 'Conference League', minuto: 20, estado: "20'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            local: { nombre: 'Kairat Almaty', goles: 0, rojas: 0 },
            visitante: { nombre: 'Mjallby AIF', goles: 0, rojas: 0 }
        },
        estado: estMin20
    });
    assert.equal(selMin20.operar, false, 'En min 20 sin roja no debe disparar pronóstico en vivo prematuro');

    // 2. Visitante con mal split fuera de casa (<1.35 GF en >=4 PJ fuera) NO recibe GOL_V_0.5
    const selVisitaFloja = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'PLZEN_BENFICA', ligaId: 'uefa.europa', ligaNombre: 'Europa League',
            local: { nombre: 'Viktoria Plzen' }, visitante: { nombre: 'Benfica' },
            cuotas: { H: 4.2, D: 3.6, A: 1.85, lineaTotales: 2.5, Over: 1.95, Under: 1.85 }
        },
        estado: {
            lambdaBaseL: 1.0, lambdaBaseV: 2.10,
            probs: { L: 0.20, E: 0.24, V: 0.56, '1X': 0.44, X2: 0.80, dnbL: 0.26, dnbV: 0.74, over15: 0.78, over25: 0.55, under25: 0.45, btts: 0.52 }
        },
        formaL: { pj: 8, gfMedio: 1.3, gcMedio: 1.1 },
        formaV: { pj: 8, gfMedio: 1.9, gcMedio: 1.0, splitFuera: { pj: 5, gf: 1.10, gc: 1.40 } },
        modoTicket: true
    });
    assert.notEqual(selVisitaFloja.jugada?.clave, 'GOL_V_0.5', 'Con split visitante <1.35 GF no debe emitir GOL_V_0.5');

    // 3. En Ticket 1 Valor, patas de local/over en copas desplazan a un GOL_V_0.5 visitante de copa europea con valor similar
    const mkP = (id, liga, clave, jugada, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `L_${id}` }, visitante: { nombre: `V_${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: jugada, prob, cuotaMercado: cuota, ev } }
    });
    const tks = VIVO.construirTicketsPrevia([
        mkP('1', 'uefa.europa.conf', 'L', 'Gana Local', 0.59, 1.85, 0.09),
        mkP('2', 'uefa.europa', 'OVER_2.5', 'Más de 2.5 Goles', 0.58, 1.88, 0.09),
        mkP('3', 'uefa.europa', 'GOL_V_0.5', 'Visita +0.5', 0.66, 1.55, 0.023),
        mkP('4', 'ita.1', 'BTTS_SI', 'Ambos Anotan', 0.58, 1.85, 0.073),
        mkP('5', 'esp.1', 'DNB_L', 'Local DNB', 0.62, 1.72, 0.066)
    ]);
    const clavesT1 = tks[0].patas.map(p => p.info.partidoId);
    assert.equal(clavesT1.includes('3'), false, 'GOL_V_0.5 en copa europea debe ceder prioridad frente a jugadas de mayor valor');
});

test('65. Descarga de historial completo en documento (HTML/CSV) por día y por mes sin truncar nombres', () => {
    const BT = require('./ia/backtest_roi');
    const PREV_AP = require('./ia/previa_aprendizaje');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');

    db.exec(`
        CREATE TABLE predicciones_ia (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            partido_id TEXT, liga TEXT, fecha TEXT, fecha_analisis TEXT, minuto INTEGER,
            local TEXT, visitante TEXT, mercado TEXT, cuota REAL, cuotas_json TEXT,
            aprobado INTEGER, y_real REAL, acierto INTEGER,
            prob_local REAL, prob_empate REAL, prob_visita REAL,
            marcador_final TEXT, metadata_json TEXT
        );
    `);
    PREV_AP.asegurarTablaPrevia(db);

    db.prepare(`
        INSERT INTO predicciones_ia (partido_id, liga, fecha, fecha_analisis, minuto, local, visitante, mercado, cuota, aprobado, y_real, acierto, marcador_final, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
    `).run('V1', 'Bundesliga', '2026-11-26', '2026-11-26T15:00:00Z', 35, 'SC Freiburg', 'FC Twente Enschede', 'Más de 1.5 Goles', 1.65, 1, '2-1', JSON.stringify({ mostradoAlUsuario: true, origen: 'RADAR' }));
    db.prepare(`
        INSERT INTO predicciones_ia (partido_id, liga, fecha, fecha_analisis, minuto, local, visitante, mercado, cuota, aprobado, y_real, acierto, marcador_final, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)
    `).run('V2', 'Serie A', '2026-10-15', '2026-10-15T15:00:00Z', 40, 'Juventus Turin', 'Omonia Nicosia', 'Más de 1.5 Goles', 1.50, 1, '4-1', JSON.stringify({ mostradoAlUsuario: true, origen: 'RADAR' }));

    db.prepare(`
        INSERT INTO predicciones_previa (partido_id, fecha, local, visitante, mercado, clave_jugada, cuota, goles_l, goles_v, acierto_jugada, cerrado, creado_el, cerrado_el)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run('P1', '2026-11-26', 'Torpedo Kutaisi', 'Celtic Glasgow', 'Celtic Glasgow anota Más de 0.5 Goles', 'GOL_V_0.5', 1.35, 1, 2, 1, '2026-11-26T10:00:00Z', '2026-11-26T16:00:00Z');
    db.prepare(`
        INSERT INTO predicciones_previa (partido_id, fecha, local, visitante, mercado, clave_jugada, cuota, goles_l, goles_v, acierto_jugada, cerrado, creado_el, cerrado_el)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run('P2', '2026-11-25', 'Borac Banja Luka', 'Atalanta Bergamo', 'Atalanta Bergamo anota Más de 0.5 Goles', 'GOL_V_0.5', 1.30, 2, 3, 1, '2026-11-25T10:00:00Z', '2026-11-25T16:00:00Z');

    // 1. Parser de comandos
    assert.equal(BT.parsearSolicitudDocumentoHistorial('/historial hoy'), null);
    assert.equal(BT.parsearSolicitudDocumentoHistorial('/historial radar'), null);
    const refDate = new Date('2026-11-26T17:00:00-05:00');
    const sHoy = BT.parsearSolicitudDocumentoHistorial('/historialdoc hoy', refDate);
    assert.equal(sHoy.periodo, '2026-11-26');
    assert.equal(sHoy.formato, 'html');
    const sMes = BT.parsearSolicitudDocumentoHistorial('/historial doc 2026-11 csv', refDate);
    assert.equal(sMes.periodo, '2026-11');
    assert.equal(sMes.formato, 'csv');

    // 2. Generación por día (2026-11-26): incluye nombres completos sin truncar y excluye otros días
    const docDia = BT.generarDocumentoHistorial({ periodo: '2026-11-26', etiquetaPeriodo: '2026-11-26', formato: 'html', dbOverride: db, desde: null });
    assert.equal(docDia.nombreArchivo, 'historial_2026-11-26.html');
    assert.equal(docDia.totalPrevia, 1);
    assert.equal(docDia.totalVivo, 1);
    assert.ok(docDia.contenido.includes('Torpedo Kutaisi vs Celtic Glasgow'));
    assert.ok(docDia.contenido.includes('SC Freiburg vs FC Twente Enschede'));
    assert.equal(docDia.contenido.includes('Borac Banja Luka'), false);

    // 3. Generación por mes (2026-11) en CSV: incluye ambos días de noviembre, excluye octubre
    const docMesCsv = BT.generarDocumentoHistorial({ periodo: '2026-11', etiquetaPeriodo: '2026-11', formato: 'csv', dbOverride: db, desde: null });
    assert.equal(docMesCsv.nombreArchivo, 'historial_2026-11.csv');
    assert.equal(docMesCsv.totalPrevia, 2);
    assert.equal(docMesCsv.totalVivo, 1);
    assert.ok(docMesCsv.contenido.startsWith('\uFEFFSeccion,Fecha,Liga,Local,Visitante'));
    assert.ok(docMesCsv.contenido.includes('Borac Banja Luka'));
    assert.equal(docMesCsv.contenido.includes('Juventus Turin'), false);
});

test('66. Modo valor real: no se cierra en partidos 52-62 pct con cuota >= 1.45, rechaza <1.45 y arma /ticket en vivo de 3.00 a 7.00', async () => {
    // 1. Previa: partido competitivo (55% local @ 1.95) NO se cierra y gana por EV positivo
    const selValorPrev = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'VAL_PREV_1', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Villarreal' }, visitante: { nombre: 'Real Sociedad' },
            cuotas: { H: 1.95, D: 3.45, A: 3.90, lineaTotales: 2.5, Over: 2.05, Under: 1.80 }
        },
        estado: {
            lambdaBaseL: 1.55, lambdaBaseV: 1.00,
            probs: { L: 0.56, E: 0.25, V: 0.19, '1X': 0.81, X2: 0.44, dnbL: 0.75, dnbV: 0.25, over15: 0.72, over25: 0.46, under25: 0.54, btts: 0.48 }
        },
        formaL: { pj: 8, gfMedio: 1.7, gcMedio: 1.0 },
        formaV: { pj: 8, gfMedio: 1.1, gcMedio: 1.4 }
    });
    assert.equal(selValorPrev.operar, true, 'No debe cerrarse con 56 pct y cuota 1.95 (+EV)');
    assert.ok(selValorPrev.jugada.cuotaMercado >= 1.45);

    // 2. Vivo: equipo dominando con prob >= 0.55 y cuota live 1.78 NO se cierra como partido cerrado
    const estVivoVal = VIVO.calcularEstadoEnVivo({
        minuto: 52, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 5, totalShots: 12, wonCorners: 5, possessionPct: 60, redCards: 0 },
        statsV: { shotsOnTarget: 1, totalShots: 3, wonCorners: 1, possessionPct: 40, redCards: 0 },
        telemetriaDisponible: true, lambdaBaseL: 2.05, lambdaBaseV: 0.75, rho: -0.04,
        cuotasLive: { H: 1.78, D: 3.30, A: 5.20, lineaTotales: 0.5, Over: 1.50, Under: 2.55 }
    });
    const selVivoVal = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'VAL_VIVO_1', ligaId: 'ita.1', ligaNombre: 'Serie A', minuto: 52, estado: "52'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true, calidadDatos: 'ALTA',
            cuotas: { live: { H: 1.78, D: 3.30, A: 5.20, lineaTotales: 0.5, Over: 1.50, Under: 2.55 } },
            local: { nombre: 'Roma', goles: 0, rojas: 0 },
            visitante: { nombre: 'Torino', goles: 0, rojas: 0 }
        },
        estado: estVivoVal
    });
    assert.equal(selVivoVal.operar, true, 'En vivo con dominio real y cuota >= 1.50 no debe cerrarse');
    assert.ok(selVivoVal.jugada.cuotaMercado >= 1.45);

    // 3. /ticket en vivo: descarta patas < 1.45 y arma combinada de 3.00 a 7.00
    const resTkAlto = await VIVO.armarTicketEnVivo('/ticket', {
        radarOverride: {
            totalEnVivo: 4,
            oportunidades: [
                {
                    info: { partidoId: 'L1', estado: "40'", minuto: 40, telemetriaDisponible: true, local: { nombre: 'A1', goles: 0 }, visitante: { nombre: 'B1', goles: 0 } },
                    estado: { minuto: 40, golesActuales: 0, sotL: 5, sotV: 1, probs: { L: 0.72 } },
                    seleccion: { operar: true, scoreInterno: 0.80, jugada: { clave: '1X', jugadaLimpia: 'A1 1X', cuotaMercado: 1.16, ev: -0.02 } }
                },
                {
                    info: { partidoId: 'L2', estado: "54'", minuto: 54, telemetriaDisponible: true, local: { nombre: 'A2', goles: 0 }, visitante: { nombre: 'B2', goles: 0 } },
                    estado: { minuto: 54, golesActuales: 0, sotL: 4, sotV: 1, probs: { L: 0.60 } },
                    seleccion: { operar: true, scoreInterno: 0.72, jugada: { clave: 'L', jugadaLimpia: 'Gana A2', cuotaMercado: 1.80, ev: 0.08 } }
                },
                {
                    info: { partidoId: 'L3', estado: "35'", minuto: 35, telemetriaDisponible: true, local: { nombre: 'A3', goles: 1 }, visitante: { nombre: 'B3', goles: 1 } },
                    estado: { minuto: 35, golesActuales: 2, sotL: 4, sotV: 3, probs: { alMenosUnGolMas: 0.62 } },
                    seleccion: { operar: true, scoreInterno: 0.71, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5 Goles', cuotaMercado: 1.78, ev: 0.10 } }
                },
                {
                    info: { partidoId: 'L4', estado: "48'", minuto: 48, telemetriaDisponible: true, local: { nombre: 'A4', goles: 0 }, visitante: { nombre: 'B4', goles: 1 } },
                    estado: { minuto: 48, golesActuales: 1, sotL: 3, sotV: 3, probs: { btts: 0.60 } },
                    seleccion: { operar: true, scoreInterno: 0.69, jugada: { clave: 'BTTS_SI', jugadaLimpia: 'Ambos Anotan', cuotaMercado: 1.75, ev: 0.05 } }
                }
            ]
        }
    });
    assert.equal(resTkAlto.texto.includes('A1 1X'), false, 'Debe descartar pata de cuota 1.16');
    const mComb = resTkAlto.texto.match(/Cuota combinada:<\/b>\s*([0-9.]+)/);
    assert.ok(mComb, 'Debe imprimir Cuota combinada');
    const cuotaComb = Number(mComb[1]);
    assert.ok(cuotaComb >= 3.00 && cuotaComb <= 7.20, `Cuota combinada en vivo debe caer entre 3.00 y 7.20, dio ${cuotaComb}`);
});

test('67. Integración 5DollarFootballAPI: normalización de cuotas multi-mercado (pre + live), stats en vivo y rescate sobre ESPN', () => {
    const FD = VIVO.fiveDollar;
    const rawOdds = {
        fixture_id: 27877166,
        bookmakers: [
            {
                name: 'Bet 365',
                slug: 'bet365',
                odds: {
                    '1x2': {
                        opening: { home: 1.50, draw: 4.10, away: 7.50 },
                        closing: { home: 1.45, draw: 4.30, away: 8.50 },
                        inplay: { home: 1.85, draw: 3.30, away: 4.40 }
                    },
                    asian_handicap: {
                        closing: { line: -1.0, home: 1.88, away: 1.96 }
                    },
                    goal_line: {
                        opening: { line: 2.75, over: 1.92, under: 1.92 },
                        closing: { line: 2.5, over: 1.85, under: 2.00 },
                        inplay: { line: 1.5, over: 1.72, under: 2.10 }
                    },
                    goal_line_fixed: [
                        { line: 1.5, opening: { over: 1.25, under: 3.90 }, closing: { over: 1.28, under: 3.70 }, inplay: { over: 1.72, under: 2.10 } },
                        { line: 2.5, opening: { over: 1.80, under: 2.00 }, closing: { over: 1.85, under: 1.95 }, inplay: { over: 3.10, under: 1.36 } }
                    ],
                    goal_line_half: {
                        inplay: { line: 0.5, over: 1.68, under: 2.15 }
                    },
                    btts: {
                        opening: { yes: 2.10, no: 1.70 },
                        closing: { yes: 1.95, no: 1.82 },
                        inplay: { yes: 2.05, no: 1.74 }
                    }
                }
            }
        ]
    };

    const c5 = FD.normalizarCuotasFiveDollar(rawOdds);
    assert.ok(c5 && c5.completo1X2 && c5.completosTotales);
    assert.equal(c5.H, 1.45);
    assert.equal(c5.bttsSi, 1.95);
    assert.equal(c5.bttsNo, 1.82);
    assert.equal(c5.Over25, 1.85);
    assert.equal(c5.totalesPorLinea['1.5'].Over, 1.28);
    assert.equal(c5.esPrecioEnVivoVerificado, true);
    assert.equal(c5.live.H, 1.85);
    assert.equal(c5.live.bttsSi, 2.05);
    assert.equal(c5.live.totalesPorLinea['1.5'].Over, 1.72);
    assert.equal(c5.live.htTotalesPorLinea['0.5'].Over, 1.68);

    // Pre-partido resuelve BTTS_SI y OVER_2.5 con cuotas reales de 5DollarFootballAPI
    const selBttsPre = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'FD_PRE_1', ligaId: 'bra.1', ligaNombre: 'Serie A',
            local: { nombre: 'Sao Paulo' }, visitante: { nombre: 'Flamengo' },
            cuotas: c5
        },
        estado: {
            lambdaBaseL: 1.55, lambdaBaseV: 1.40,
            probs: { L: 0.44, E: 0.26, V: 0.30, '1X': 0.70, X2: 0.56, dnbL: 0.59, dnbV: 0.41, btts: 0.64, over15: 0.78, over25: 0.57, under25: 0.43 }
        },
        formaL: { pj: 10, gfMedio: 1.6, gcMedio: 1.2, tasaBtts: 0.65, tasaOver25: 0.60 },
        formaV: { pj: 10, gfMedio: 1.4, gcMedio: 1.3, tasaBtts: 0.65, tasaOver25: 0.55 }
    });
    assert.equal(selBttsPre.operar, true);
    assert.equal(selBttsPre.jugada.clave, 'BTTS_SI');
    assert.equal(selBttsPre.jugada.cuotaMercado, 1.95);
    assert.ok(selBttsPre.jugada.ev > 0.15);

    // Normalización de stats en vivo + rescate sobre ESPN vacío
    const rawStats = {
        fixture_id: 27877166,
        statistics: {
            attacks: { home: 92, away: 45 },
            dangerous_attacks: { home: 44, away: 14 },
            shots_on_target: { home: 5, away: 1 },
            shots_off_target: { home: 6, away: 3 },
            possession: { home: 62, away: 38 }
        }
    };
    const fixMock = { corners: { home: 6, away: 2 }, cards: { home: { yellow: 1, red: 0 }, away: { yellow: 3, red: 0 } } };
    const s5 = FD.normalizarStatsFiveDollar(rawStats, fixMock);
    assert.equal(s5.telemetriaDisponible, true);
    assert.equal(s5.statsL.shotsOnTarget, 5);
    assert.equal(s5.statsL.totalShots, 11);
    assert.equal(s5.statsL.wonCorners, 6);
    assert.equal(s5.statsL.possessionPct, 62);
    assert.equal(s5.statsL.dangerousAttacks, 44);
    assert.equal(s5.statsV.yellowCards, 3);

    // Combinación con ESPN cuando ESPN no trajo live odds
    const espnBase = { H: 1.42, D: 4.25, A: 8.0, Over: 1.82, Under: 1.98, lineaTotales: 2.5, esPrecioEnVivoVerificado: false };
    const merged = VIVO.combinarCuotasConFiveDollar(espnBase, c5);
    assert.equal(merged.H, 1.42, 'Mantiene cuota pre-partido de ESPN si existe');
    assert.equal(merged.bttsSi, 1.95, 'Completa BTTS desde 5DollarFootballAPI');
    assert.equal(merged.esPrecioEnVivoVerificado, true);
    assert.equal(merged.live.H, 1.85);
});

test('combinarCuotas: prioriza 5Dollar cuando tiene 1X2 live y cae a ESPN si falta', () => {
    const espnLive = { H: 2.00, D: 3.00, A: 3.00, Over: 2.00, Under: 2.00, lineaTotales: 2.5, completo1X2: true, completosTotales: true, proveedor: 'DraftKings - Live Odds' };
    const c5Live = { H: 1.85, D: 3.20, A: 4.40, Over: 1.72, Under: 2.10, lineaTotales: 1.5, completo1X2: true, completosTotales: true, proveedor: '5Dollar Live (bet365)' };
    const base = { H: 1.50, D: 3.80, A: 6.50, live: espnLive, esPrecioEnVivoVerificado: true };
    const c5 = { H: 1.45, D: 4.30, A: 8.50, live: c5Live, esPrecioEnVivoVerificado: true };
    const m1 = VIVO.combinarCuotasConFiveDollar(base, c5);
    assert.equal(m1.live.H, 1.85, 'Usa 5Dollar como primaria si trae 1X2 live');
    assert.equal(m1.fuenteLive, '5dollar');
    assert.equal(m1.live.fuenteLive, '5dollar');
    assert.equal(m1.H, 1.50, 'El pre-partido sigue de ESPN');
    const c5SinLive = { H: 1.45, D: 4.30, A: 8.50, live: null, esPrecioEnVivoVerificado: false };
    const m2 = VIVO.combinarCuotasConFiveDollar(base, c5SinLive);
    assert.equal(m2.live.H, 2.00, 'Cae a ESPN/DraftKings si 5Dollar no tiene live');
    assert.equal(m2.fuenteLive, 'espn');
});

test('combinarCuotas: 5Dollar null (rate limit/sin cobertura) igual etiqueta fuente ESPN', () => {
    const espnLive = { H: 2.10, D: 3.40, A: 3.20, Over: 1.90, Under: 1.90, lineaTotales: 2.5, completo1X2: true, completosTotales: true, proveedor: 'DraftKings - Live Odds' };
    const base = { H: 2.20, D: 3.30, A: 3.10, live: espnLive, esPrecioEnVivoVerificado: true };
    const m = VIVO.combinarCuotasConFiveDollar(base, null);
    assert.equal(m.fuenteLive, 'espn', 'Sin 5Dollar las cuotas live son ESPN y deben etiquetarse');
    assert.equal(m.live.fuenteLive, 'espn');
    assert.equal(m.live.H, 2.10);
    const sinLive = VIVO.combinarCuotasConFiveDollar({ H: 1.5, D: 3.8, A: 6.5 }, null);
    assert.equal(sinLive.fuenteLive, null, 'Sin live no hay fuente live');
});

test('69. 5Dollar: 4 consultas concurrentes con caché fría comparten un solo barrido de /fixtures (sin cache stampede)', async () => {
    const rutaFD = require.resolve('./ia/vivo/five_dollar_cliente');
    const moduloOriginal = require.cache[rutaFD];
    delete require.cache[rutaFD];
    const FD = require('./ia/vivo/five_dollar_cliente');

    try {
        const ahoraTs = Math.floor(Date.now() / 1000);
        const fixtures = [
            { id: 101, status: 'in_play', kickoff_ts: ahoraTs - 1800, teams: { home: { name: 'Brighton & Hove Albion' }, away: { name: 'Newcastle United' } } },
            { id: 102, status: 'in_play', kickoff_ts: ahoraTs - 2400, teams: { home: { name: 'Crystal Palace' }, away: { name: 'Hull City' } } },
            { id: 103, status: 'in_play', kickoff_ts: ahoraTs - 1200, teams: { home: { name: 'Valencia' }, away: { name: 'Osasuna' } } },
            { id: 104, status: 'in_play', kickoff_ts: ahoraTs - 600, teams: { home: { name: '1. FC Magdeburg' }, away: { name: 'Energie Cottbus' } } }
        ];
        const paginas = { 1: fixtures.slice(0, 2), 2: fixtures.slice(2), 3: [] };
        const listaReq = [];
        const oddsReq = [];

        const fetchOverride = async (url) => {
            const u = new URL(url);
            if (u.pathname.endsWith('/fixtures')) {
                const page = Number(u.searchParams.get('page') || 1);
                listaReq.push(page);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({ success: 1, data: paginas[page] || [], pagination: { has_more: page < 3 } })
                };
            }
            const m = u.pathname.match(/\/fixtures\/(\d+)\/odds$/);
            if (m) {
                const id = Number(m[1]);
                oddsReq.push(id);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        success: 1,
                        data: {
                            bookmakers: [{
                                slug: 'bet365',
                                name: 'Bet 365',
                                odds: {
                                    '1x2': { inplay: { home: 2.6, draw: 3.5, away: 2.5 } },
                                    goal_line: { inplay: { line: 3.5, over: 2.025, under: 1.825 } }
                                }
                            }]
                        }
                    })
                };
            }
            throw new Error(`URL inesperada en mock: ${url}`);
        };

        const casos = [
            ['Brighton & Hove Albion', 'Newcastle United'],
            ['Crystal Palace', 'Hull City'],
            ['Valencia', 'Osasuna'],
            ['1. FC Magdeburg', 'Energie Cottbus']
        ];
        const opts = { fetchOverride, apiKeyOverride: 'test-key' };
        const resultados = await Promise.all(casos.map(([local, visita]) =>
            FD.obtenerCuotasMatch(local, visita, { esEnVivo: true, opts })
        ));

        assert.deepEqual(listaReq, [1, 2, 3], 'Un solo barrido de /fixtures: una petición por página');
        assert.equal(oddsReq.length, 4, 'Los 4 partidos deben llegar a /fixtures/{id}/odds');
        assert.deepEqual([...new Set(oddsReq)].sort((a, b) => a - b), [101, 102, 103, 104]);
        assert.ok(listaReq.length + oddsReq.length <= 9, `Total de requests (${listaReq.length + oddsReq.length}) debe respetar el tope de 9/min`);

        for (const c5 of resultados) {
            assert.ok(c5, 'obtenerCuotasMatch no debe devolver null');
            assert.equal(c5.fuente, '5dollarfootballapi');
            assert.match(c5.proveedor, /Bet 365/);
            assert.equal(c5.live?.completo1X2, true);
            assert.equal(c5.live?.completosTotales, true);
            const merged = VIVO.combinarCuotasConFiveDollar({
                H: 1.5, D: 3.8, A: 6.5,
                live: { H: 2, D: 3, A: 3, completo1X2: true, completosTotales: true, proveedor: 'DraftKings - Live Odds' },
                esPrecioEnVivoVerificado: true
            }, c5);
            assert.equal(merged.fuenteLive, '5dollar');
            assert.equal(merged.live.fuenteLive, '5dollar');
        }

        const barridosPrevios = listaReq.length;
        const oddsPrevias = oddsReq.length;
        await FD.obtenerCuotasMatch(casos[0][0], casos[0][1], { esEnVivo: true, opts });
        assert.equal(listaReq.length, barridosPrevios, 'La caché de 10 min evita otro barrido de /fixtures');
        assert.equal(oddsReq.length, oddsPrevias, 'La caché de cuotas evita otra petición de /odds');
    } finally {
        if (moduloOriginal) require.cache[rutaFD] = moduloOriginal;
        else delete require.cache[rutaFD];
    }
});

test('68. Motor de combos acertables: prioriza patas prob>=0.56 en Ticket 1 (3-4.5), rechaza <0.48 y usa dangerousAttacks', () => {
    const mkC = (id, liga, clave, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `L_${id}` }, visitante: { nombre: `V_${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: `${clave}_${id}`, prob, cuotaMercado: cuota, ev } }
    });
    const tks = VIVO.construirTicketsPrevia([
        mkC('COIN', 'eng.1', 'L', 0.45, 2.35, 0.057),
        mkC('SOL1', 'esp.1', 'DNB_L', 0.64, 1.68, 0.075),
        mkC('SOL2', 'ita.1', 'OVER_2.5', 0.61, 1.80, 0.098),
        mkC('SOL3', 'ger.1', 'BTTS_SI', 0.59, 1.85, 0.091)
    ]);
    assert.ok(tks.length >= 1);
    const idsT1 = tks[0].patas.map(p => p.info.partidoId);
    assert.equal(idsT1.includes('COIN'), false, 'Combo no debe aceptar patas de prob < 0.48');
    assert.ok(tks[0].cuotaTotal >= 3.00 && tks[0].cuotaTotal <= 4.50, `Ticket 1 debe quedar entre 3.00 y 4.50, dio ${tks[0].cuotaTotal}`);

    // dangerousAttacks de 5DollarFootballAPI impulsa lambdaVivo cuando no hay xG real ni comentario
    const estBaseDA = VIVO.calcularEstadoEnVivo({
        minuto: 38, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 4, possessionPct: 56 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 44 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 1.2, rho: -0.04
    });
    const estConDA = VIVO.calcularEstadoEnVivo({
        minuto: 38, golesLocal: 0, golesVisita: 0,
        statsL: { shotsOnTarget: 3, totalShots: 7, wonCorners: 4, possessionPct: 56, dangerousAttacks: 42 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 44, dangerousAttacks: 14 },
        telemetriaDisponible: true, lambdaBaseL: 1.4, lambdaBaseV: 1.2, rho: -0.04
    });
    assert.ok(estConDA.lambdaVivoL > estBaseDA.lambdaVivoL, 'Ventaja clara en dangerousAttacks debe subir lambdaVivoL');
});

test('69. Null-safety: cuotas_json "null" no rompe snapshots y dossier vivo nunca imprime undefined', () => {
    const AA = require('./ia/auto_alimentacion');
    const IA_TR = require('./ia/vivo/ia_tiempo_real');

    // Versiones anteriores persistían el string "null"; al parsearlo devolvía null
    // y `a[k]` lanzaba TypeError en la detección de cambios de precio.
    assert.deepEqual(AA.parsearCuotasJson('null'), {});
    assert.deepEqual(AA.parsearCuotasJson('[]'), {});
    assert.deepEqual(AA.parsearCuotasJson('{corrupto'), {});
    assert.deepEqual(AA.parsearCuotasJson(null), {});
    const cuotas = AA.parsearCuotasJson(JSON.stringify({ H: 1.9, D: 3.4, A: 4.1 }));
    assert.equal(cuotas.H, 1.9);
    assert.doesNotThrow(() => ['H', 'D', 'A', 'Over25', 'Under25'].forEach(k => Number(cuotas[k])));

    // Dossier en vivo con telemetría parcial: los pares ausentes deben ser null,
    // nunca el texto "undefined-undefined" enviado al LLM.
    const dossier = IA_TR.construirDossierTiempoReal({
        info: {
            partidoId: 'NULL_1', ligaId: 'esp.1',
            local: { nombre: 'Local', goles: 1 }, visitante: { nombre: 'Visita', goles: 0 },
            telemetriaDisponible: true, cuotas: {}
        },
        estado: {
            minuto: 30, lambdaVivoL: 1.2, lambdaVivoV: 0.9,
            sotL: 3, sotV: 1, shotsL: 7, shotsV: 4,
            corL: 2, corV: 1, clrL: 5, clrV: 6, rojasL: 0, rojasV: 0
        },
        seleccion: { operar: false }
    }, true);
    assert.equal(dossier.enCancha.area, undefined, 'Sin tiros de área el campo se elimina (sin nulls en el dossier)');
    assert.equal(dossier.enCancha.sot, '3-1');
    assert.equal(JSON.stringify(dossier).includes('undefined'), false);
    assert.equal(JSON.stringify(dossier).includes('null'), false);

    const dossierSinStats = IA_TR.construirDossierTiempoReal({
        info: {
            partidoId: 'NULL_2', ligaId: 'esp.1',
            local: { nombre: 'Local', goles: 0 }, visitante: { nombre: 'Visita', goles: 0 },
            telemetriaDisponible: true, cuotas: {}
        },
        estado: { minuto: 12, lambdaVivoL: 1.0, lambdaVivoV: 1.0 },
        seleccion: { operar: false }
    }, true);
    assert.equal(dossierSinStats.enCancha, undefined); // sin telemetría real no se envía bloque vacío
    assert.equal(JSON.stringify(dossierSinStats).includes('undefined'), false);
});

test('70. MiMo analiza TODOS los partidos (10, 3 aprobados + 7 descartados) en sublotes de 3', async () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const mkOp = (i, opera) => ({
        info: {
            partidoId: `ALL_${i}`, ligaId: 'esp.1', ligaNombre: 'LaLiga', minuto: 60,
            local: { nombre: `L${i}`, goles: 0 }, visitante: { nombre: `V${i}`, goles: 0 },
            cuotas: { H: 2.0, D: 3.4, A: 3.6 }
        },
        base: { lambdaBaseL: 1.4, lambdaBaseV: 1.0 }, formaL: { pj: 8 }, formaV: { pj: 8 },
        estado: {
            lambdaBaseL: 1.4, lambdaBaseV: 1.0, minuto: 60, probs: { L: 0.6, over25: 0.55 },
            xgVivoL: 1.2, xgVivoV: 0.6, posL: 62, posV: 38, peligroRec10XGL: 0.4, peligroRec10XGV: 0.1,
            sotL: 5, sotV: 2, ycL: 1, ycV: 2, rojasL: 0, rojasV: 0, clrL: 4, clrV: 9,
            shotsInsideBoxL: 4, shotsInsideBoxV: 1, guionMarkov: 'NEUTRO',
            posesionEsterilL: false, posesionEsterilV: false, muroDefensivoContraL: false, muroDefensivoContraV: false
        },
        seleccion: opera
            ? { operar: true, decision: 'JUGADA DETECTADA', jugada: { clave: 'L', jugadaLimpia: 'Gana local', prob: 0.6, cuotaMercado: 2.0, ev: 0.2, cuotaEsLive: true }, candidatosTop: [] }
            : { operar: false, decision: 'PARTIDO CERRADO', jugada: null, motivos: ['Sin ventaja clara'], candidatosTodos: [] }
    });
    const lista = Array.from({ length: 10 }, (_, i) => mkOp(i + 1, i < 3));

    const prompts = [];
    const salida = await IA_TR.auditarBatchVivo(lista, {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async (p) => {
            const parsed = JSON.parse(p.slice(p.indexOf('{')));
            prompts.push(parsed.partidos.map(x => x.id));
            return {
                ok: true,
                texto: JSON.stringify({
                    decisiones: parsed.partidos.map(x => ({ id: x.id, operar: false, claveElegida: null, razon: 'Partido trabado.', lectura: 'Dominio estéril, sin gol.', riesgos: 'Cierre.', confianza: 'MEDIA' }))
                })
            };
        }
    });
    const cubiertos = new Set(prompts.flat());
    for (let i = 1; i <= 10; i++) assert.ok(cubiertos.has(`ALL_${i}`), `MiMo debe ver ALL_${i}`);
    assert.ok(prompts.every(l => l.length <= 3), `Sublotes de 3 como máximo: ${prompts.map(l => l.length).join(',')}`);
    assert.equal(salida.length, 0, 'MiMo vetó todo: sin jugadas finales');
});

test('71. Dossier vivo completo: xG, posesión real, minuto, probsModelo, veredictoModelo y sin campos vacíos', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const dossier = IA_TR.construirDossierTiempoReal({
        info: {
            partidoId: 'DOS_1', ligaId: 'esp.1', local: { nombre: 'Local', goles: 1 }, visitante: { nombre: 'Visita', goles: 0 },
            estado: "63'", telemetriaDisponible: true,
            cuotas: { H: 1.8, D: 3.5, A: 4.2, live: { H: 1.62, D: 3.8, A: 6.0, lineaTotales: 1.5, Over: 1.55, Under: 2.35 }, apertura: { H: 2.1 } }
        },
        estado: {
            minuto: 63, lambdaVivoL: 1.8, lambdaVivoV: 0.7, golesActuales: 1,
            xgVivoL: 1.65, xgVivoV: 0.72, posL: 63, posV: 37, peligroRec10XGL: 0.45, peligroRec10XGV: 0.12,
            sotL: 6, sotV: 2, shotsL: 13, shotsV: 5, corL: 5, corV: 2, clrL: 3, clrV: 11,
            ycL: 2, ycV: 1, rojasL: 0, rojasV: 0, shotsInsideBoxL: 5, shotsInsideBoxV: 1,
            posesionEsterilL: false, posesionEsterilV: false, muroDefensivoContraL: false, muroDefensivoContraV: true,
            guionMarkov: 'VENTAJA_CONGELADA',
            probs: { L: 0.71, E: 0.19, V: 0.10, '1X': 0.90, X2: 0.29, over25: 0.42, btts: 0.31, alMenosUnGolMas: 0.66, sinMasGoles: 0.34 }
        },
        seleccion: { operar: false, decision: 'CERRADO', motivos: ['Muro defensivo rival'], candidatosTodos: [] }
    }, true);
    assert.equal(dossier.enVivo.minuto, 63);
    assert.equal(dossier.enVivo.marcador, '1-0');
    assert.equal(dossier.enVivo.xgVivo, '1.65-0.72');
    assert.equal(dossier.enVivo.posesion, '63-37');
    assert.equal(dossier.enVivo.xgUltimos10, '0.45-0.12');
    assert.equal(dossier.enVivo.muroDefensivoContraV, true);
    assert.equal(dossier.enCancha.area, '5-1');
    assert.ok(dossier.probsModelo.length >= 8, 'probsModelo incluye todos los mercados');
    assert.ok(dossier.probsModelo.some(p => p.mercado === 'L' && p.cuota >= 1.45 && Number.isFinite(p.ev)));
    assert.equal(dossier.veredictoModelo.operar, false);
    assert.ok(dossier.veredictoModelo.bloqueos.length >= 1);
    assert.equal(JSON.stringify(dossier).includes('null'), false);
    assert.equal(JSON.stringify(dossier).includes('undefined'), false);

    // Posesión 50-50 por defecto de 5Dollar NO es dato real: no se envía.
    const d50 = IA_TR.construirDossierTiempoReal({
        info: { partidoId: 'D50', local: { nombre: 'A', goles: 0 }, visitante: { nombre: 'B', goles: 0 }, telemetriaDisponible: true, cuotas: {} },
        estado: { minuto: 30, lambdaVivoL: 1, lambdaVivoV: 1, posL: 50, posV: 50, sotL: 2, sotV: 1 },
        seleccion: { operar: false }
    }, true);
    assert.equal(d50.enVivo.posesion, undefined, 'posesión 50-50 por defecto no se envía');
});

test('72. Rescate IA: se acepta con cuota real >=1.45 y EV del modelo >=0; se rechaza si no', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const mk = () => ({
        info: { partidoId: 'RES_1', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: {
            operar: false, decision: 'PARTIDO CERRADO', jugada: null, motivos: [],
            candidatosTodos: [
                { clave: 'DNB_L', cuotaMercado: 2.10, ev: 0.18, prob: 0.56, jugadaLimpia: 'A (DNB)' },
                { clave: 'L', cuotaMercado: 1.30, ev: 0.25, prob: 0.85, jugadaLimpia: 'Gana A' },
                { clave: 'V', cuotaMercado: 3.10, ev: -0.05, prob: 0.30, jugadaLimpia: 'Gana B' }
            ]
        }
    });
    const ok = mk();
    IA_TR.aplicarDecisionIA(ok, { id: 'RES_1', operar: true, claveElegida: 'DNB_L', razon: 'Dominio real.', lectura: 'A asedia.', riesgos: 'Cierre.', confianza: 'ALTA' }, true);
    assert.equal(ok.seleccion.operar, true);
    assert.equal(ok.seleccion.origen, 'RESCATE_IA');
    assert.equal(ok.seleccion.jugada.clave, 'DNB_L');
    assert.equal(ok.seleccion.jugada.cuotaMercado, 2.10);
    assert.equal(ok.seleccion.jugada.probBruta, 0.56, 'probabilidad del modelo, no inventada');

    const cuotaBaja = mk();
    IA_TR.aplicarDecisionIA(cuotaBaja, { id: 'RES_1', operar: true, claveElegida: 'L', razon: 'x' }, true);
    assert.equal(cuotaBaja.seleccion.operar, false, 'cuota < 1.45 no se rescata');

    const evNeg = mk();
    IA_TR.aplicarDecisionIA(evNeg, { id: 'RES_1', operar: true, claveElegida: 'V', razon: 'x' }, true);
    assert.equal(evNeg.seleccion.operar, false, 'EV negativo no se rescata');
});

test('73. 429 se espera y se reintenta sin degradar (responderOverride)', async () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    let intentos = 0;
    const op = {
        info: { partidoId: 'R429', local: { nombre: 'A' }, visitante: { nombre: 'B' }, cuotas: { H: 2.0 } },
        base: {}, estado: { minuto: 40, probs: {} },
        seleccion: { operar: true, jugada: { clave: 'L', cuotaMercado: 2.0, ev: 0.2 } }
    };
    const res = await IA_TR.auditarBatchVivo([op], {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async () => {
            intentos++;
            if (intentos < 3) return { ok: false, status: 429, retryAfterMs: 5000, motivo: 'HTTP 429 rate-limit de mimo' };
            return { ok: true, texto: JSON.stringify({ decisiones: [{ id: 'R429', operar: true, claveElegida: null, razon: 'Coherente.' }] }) };
        }
    });
    assert.equal(intentos, 3, '429 se reintenta sin degradar');
    assert.equal(res.length, 1);
    assert.equal(res[0].seleccion.iaFallo, undefined, 'No degradó tras recuperarse');
});

test('74. Revalidación anula la jugada si cambió el marcador y lo indica en el texto', async () => {
    const SEL_VIVO = require('./ia/vivo/selector_vivo');
    const op = {
        info: { partidoId: 'RV_1', local: { nombre: 'A', goles: 0 }, visitante: { nombre: 'B', goles: 0 } },
        estado: { minuto: 60 },
        seleccion: { operar: true, decision: 'JUGADA', motivos: [], jugada: { clave: 'OVER_1.5', cuotaMercado: 1.90, cuotaEsLive: true, ev: 0.2 } }
    };
    const anuladas = [];
    const filtradas = await SEL_VIVO.revalidarCuotasPostThinkingVivo([op], {
        anuladasRevalidacion: anuladas,
        resumenRevalidacionFn: async () => ({ esEnVivo: true, esFinal: false, minuto: 62, local: { goles: 1 }, visitante: { goles: 0 }, cuotas: { live: { lineaTotales: 2.5, Over: 1.9, Under: 1.9 } } })
    });
    assert.equal(filtradas.length, 0);
    assert.equal(op.seleccion.operar, false);
    assert.match(op.seleccion.decision, /marcador cambió mientras MiMo analizaba/);
    assert.equal(anuladas.length, 1);
});

test('75. Texto del radar muestra lectura/razón/riesgo de MiMo y el resumen de cobertura', async () => {
    const VIVO = require('./ia/vivo_global');
    VIVO.limpiarRadarEntregados();
    VIVO.limpiarTesisActivas();
    const partido = (id) => ({
        id: String(id), partidoId: String(id), ligaId: 'eng.1', ligaNombre: 'Premier League', estado: "35'", minuto: 35,
        local: { nombre: `L${id}`, goles: 0 }, visitante: { nombre: `V${id}`, goles: 0 },
        _mock: {
            info: { partidoId: String(id), ligaId: 'eng.1', ligaNombre: 'Premier League', estado: "35'", minuto: 35, esEnVivo: true, telemetriaDisponible: false, local: { nombre: `L${id}`, goles: 0, rojas: 0 }, visitante: { nombre: `V${id}`, goles: 0, rojas: 0 } },
            estado: { minuto: 35, golesActuales: 0, probs: { L: 0.7 } },
            seleccion: { operar: true, decision: 'JUGADA', scoreInterno: 0.8, jugada: { clave: 'L', jugadaLimpia: 'Gana local', cuotaMercado: 2.0, cuotaEsLive: false, ev: 0.2 }, lecturaIA: 'El local presiona y merece más.', razonIA: 'Dominio real con xG a favor.', riesgosIA: 'Contracorre del visitante.', confianzaIA: 'MEDIA' }
        }
    });
    const r = await VIVO.escanearRadarEnVivo(10, {
        tanda: 2, omitirYaMostrados: false,
        vivosOverride: [partido(1), partido(2)], analizarOverride: p => p._mock
    });
    assert.match(r.texto, /🤖 <b>MiMo:<\/b> El local presiona/);
    assert.match(r.texto, /<b>Por qué:<\/b> Dominio real/);
    assert.match(r.texto, /<b>Riesgo:<\/b> Contracorre.*Confianza MEDIA/);
    assert.match(r.texto, /MiMo analizó \d+ de \d+ partidos/);
    assert.equal(r.texto.includes('%'), false);
    assert.equal(/@\d/.test(r.texto), false);
});

test('76. Hueco 1: probsModelo usa los goles de info para marcadorEmpatado (no siempre true)', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const VIVO = require('./ia/vivo_global');
    const { resolverCuotaDetalleParaMercado } = require('./ia/vivo/modelo_estado');
    const cuotas = {
        H: 2.0, D: 3.4, A: 3.6, spreadLinea: 0, spreadLocal: 1.9, spreadVisita: 1.9,
        live: { H: 2.1, D: 3.5, A: 3.8, spreadLinea: 0, spreadLocal: 1.95, spreadVisita: 1.85 }
    };
    const mk = (gL, gV) => IA_TR.construirDossierTiempoReal({
        info: { partidoId: 'EMP', local: { nombre: 'A', goles: gL }, visitante: { nombre: 'B', goles: gV }, cuotas },
        estado: { minuto: 50, golesActuales: gL + gV, lambdaVivoL: 1.4, lambdaVivoV: 1.1, probs: { dnbL: 0.55, dnbV: 0.45 } },
        seleccion: { operar: false }
    }, true);
    const empatado = mk(0, 0).probsModelo.find(p => p.mercado === 'dnbL');
    const noEmpatado = mk(1, 0).probsModelo.find(p => p.mercado === 'dnbL');
    const detEmp = resolverCuotaDetalleParaMercado({ clave: 'DNB_L' }, cuotas, { minuto: 50, golesActuales: 0, marcadorEmpatado: true });
    const detNoEmp = resolverCuotaDetalleParaMercado({ clave: 'DNB_L' }, cuotas, { minuto: 50, golesActuales: 1, marcadorEmpatado: false });
    assert.equal(empatado.cuota, Number(detEmp.cuota.toFixed(3)));
    assert.equal(noEmpatado.cuota, Number(detNoEmp.cuota.toFixed(3)));
    // Si el bug estuviera presente, ambas darían la misma cuota (marcadorEmpatado=true siempre).
    assert.notEqual(empatado.cuota, noEmpatado.cuota, 'marcador empatado vs no empatado debe resolverse distinto');
});

test('77. Hueco 2: rescate exige EV explode presente; ev null/und no rescatan', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const mk = (ev) => ({
        info: { partidoId: 'EVN', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: {
            operar: false, decision: 'CERRADO', jugada: null, motivos: [],
            candidatosTodos: [{ clave: 'L', cuotaMercado: 2.0, ev, prob: 0.7, jugadaLimpia: 'Gana A' }]
        }
    });
    for (const ev of [null, undefined, '']) {
        const op = mk(ev);
        IA_TR.aplicarDecisionIA(op, { id: 'EVN', operar: true, claveElegida: 'L', razon: 'x' }, true);
        assert.equal(op.seleccion.operar, false, `ev=${JSON.stringify(ev)} no debe rescatar`);
        assert.match(op.seleccion.decision, /RESCATE IA RECHAZADO/);
    }
    const opOk = mk(0.1);
    IA_TR.aplicarDecisionIA(opOk, { id: 'EVN', operar: true, claveElegida: 'L', razon: 'x' }, true);
    assert.equal(opOk.seleccion.origen, 'RESCATE_IA');
});

test('78. Hueco 3: los rescates se registran en decisiones_ia con tipo RESCATE_IA', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const AUD = require('./ia/auditoria_ia');
    const db = new DatabaseSync(':memory:');
    AUD.asegurarTablaDecisionesIA(db);
    const op = {
        info: { partidoId: 'RAUD', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        estado: { minuto: 40 },
        seleccion: {
            operar: false, decision: 'CERRADO', jugada: null, motivos: [],
            candidatosTodos: [{ clave: 'L', cuotaMercado: 2.0, ev: 0.2, prob: 0.7, jugadaLimpia: 'Gana A' }]
        }
    };
    await IA_TR.auditarBatchVivo([op], {
        registrarOficial: false, dbOverride: db, memoriaOverride: null,
        responderOverride: async () => ({ ok: true, texto: JSON.stringify({ decisiones: [{ id: 'RAUD', operar: true, claveElegida: 'L', razon: 'Rescate.' }] }) })
    });
    assert.equal(op.seleccion.origen, 'RESCATE_IA');
    const fila = db.prepare('SELECT tipo, clave_elegida FROM decisiones_ia WHERE partido_id = ?').get('RAUD');
    assert.ok(fila, 'El rescate debe quedar registrado');
    assert.equal(fila.tipo, 'RESCATE_IA');
    assert.equal(fila.clave_elegida, 'L');
});

test('79. Hueco 4: 429 con cooldown no degrada en la llamada directa (chat)', async (t) => {
    const fs = require('fs');
    const path = require('path');
    const LLM = require('./ia/llm_cliente');
    const ledgerPath = process.env.MIMO_LEDGER_PATH || path.join(__dirname, 'ia', 'consumo_tokens.json');
    const prev = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : null;
    try {
        const cfg = LLM.cargarConfig();
        if (!cfg.apiKey) { t.skip('sin MIMO_API_KEY: no se prueba el proveedor real'); return; }
        LLM.registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_RATE_LIMIT', status: 429, cooldownHastaMs: Date.now() + 1000, ok: false });
        // En entorno de test NO se duerme; lo que importa es que NO se devuelva degradar:true.
        const r = await LLM.responder('cuota live del partido', { forzarTema: true, sinTimeout: true });
        assert.notEqual(r.fuente, 'CIRCUITO_ABIERTO', 'Un cooldown 429 no debe degradar como si fuera 401/402');
        assert.notEqual(r.degradar, true);
    } finally {
        if (prev === null) { try { fs.unlinkSync(ledgerPath); } catch (_) {} }
        else fs.writeFileSync(ledgerPath, prev, 'utf8');
    }
});

test('80. IA no puede cambiar una jugada aprobada por un candidato bloqueado sin cuota real', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const op = {
        info: { partidoId: 'BLQ', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: {
            operar: true,
            jugada: { clave: 'L', cuotaMercado: 1.80, ev: 0.08, prob: 0.60, mercado: 'Gana A', jugadaLimpia: 'Gana A', tipo: '1X2' },
            candidatosTop: [],
            alternativa: null,
            candidatosTodos: [
                { clave: 'BTTS_SI', prob: 0.62, cuota: 2.10, ev: null, bloqueo: 'Clima severo: mercados de goles vetados.' }
            ]
        }
    };
    IA_TR.aplicarDecisionIA(op, { id: 'BLQ', operar: true, claveElegida: 'BTTS_SI', razon: 'prueba' }, false);
    assert.equal(op.seleccion.operar, true);
    assert.equal(op.seleccion.jugada.clave, 'L');
    assert.equal(op.seleccion.jugada.cuotaMercado, 1.80);
    assert.match(op.seleccion.iaRechazoCambio, /bloqueado/i);
});

test('81. Rescate IA funciona con la forma real de candidatosTodos (campo cuota)', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const op = {
        info: { partidoId: 'RCOMP', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: {
            operar: false, decision: 'CERRADO', jugada: null, motivos: [],
            candidatosTodos: [
                { clave: 'DNB_L', cuota: 2.10, ev: 0.18, prob: 0.56, jugadaLimpia: 'A (DNB)' }
            ]
        }
    };
    IA_TR.aplicarDecisionIA(op, { id: 'RCOMP', operar: true, claveElegida: 'DNB_L', razon: 'Dominio.' }, true);
    assert.equal(op.seleccion.operar, true);
    assert.equal(op.seleccion.origen, 'RESCATE_IA');
    assert.equal(op.seleccion.jugada.clave, 'DNB_L');
    assert.equal(op.seleccion.jugada.cuotaMercado, 2.10);
    assert.equal(op.seleccion.jugada.probBruta, 0.56);
});

test('82. Parser IA rechaza decisiones sin operar explícito (nunca aprueba por omisión)', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const sTrue = IA_TR.normalizarDecisionIA({ id: 'X1', operar: 'true' });
    assert.equal(sTrue.operar, true, 'un "true" explícito es aceptable');
    assert.equal(IA_TR.normalizarDecisionIA({ id: 'X2' }), null, 'operar ausente es inválido');
    assert.equal(IA_TR.normalizarDecisionIA({ id: 'X3', operar: 'quizás' }), null, 'valor ambiguo es inválido');
    const sFalse = IA_TR.normalizarDecisionIA({ id: 'X4', operar: 'false', razon: 'x' });
    assert.equal(sFalse.operar, false);
    assert.equal(sFalse.claveElegida, null);
    assert.equal(IA_TR.normalizarDecisionIA({ id: 'X5', operar: 1 }).operar, true);
    assert.equal(IA_TR.normalizarDecisionIA({ id: 'X6', operar: 0 }).operar, false);
});

test('83. Timeout duro de IA corta una promesa colgada', async () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    await assert.rejects(
        IA_TR.conTimeoutDuro(new Promise(() => {}), 25),
        /timeout duro IA/i
    );
});

test('84. Dixon-Coles en vivo usa los lambdas restantes en la corrección tau', () => {
    const U = require('./ia/util');
    const est = VIVO.calcularEstadoEnVivo({
        minuto: 80, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.5, lambdaBaseV: 1.2, rho: -0.12
    });
    const pmf = (lam, k) => {
        let p = Math.exp(-lam);
        for (let i = 1; i <= k; i++) p = (p * lam) / i;
        return p;
    };
    let masa = 0, p00 = 0;
    for (let i = 0; i <= 10; i++) {
        for (let j = 0; j <= 10; j++) {
            const tau = Math.max(U.tauDC(i, j, est.lambdaRemL, est.lambdaRemV, -0.12), 0.05);
            const p = pmf(est.lambdaRemL, i) * pmf(est.lambdaRemV, j) * tau;
            masa += p;
            if (i === 0 && j === 0) p00 += p;
        }
    }
    assert.ok(Math.abs(est.probs.sinMasGoles - p00 / masa) < 1e-5,
        `sinMasGoles debe usar tau con lambdas restantes (${est.probs.sinMasGoles} vs ${p00 / masa})`);
});

test('85. /collect exige COLECTA_TOKEN y rechaza llamadas sin token', () => {
    const prev = process.env.COLECTA_TOKEN;
    try {
        delete process.env.COLECTA_TOKEN;
        assert.equal(CENT.autorizarColecta({ headers: {} }).status, 503);
        process.env.COLECTA_TOKEN = 'token-test';
        assert.equal(CENT.autorizarColecta({ headers: {} }).status, 403);
        assert.equal(CENT.autorizarColecta({ headers: { 'x-collect-token': 'token-test' } }).ok, true);
        assert.equal(CENT.autorizarColecta({ headers: { authorization: 'Bearer token-test' } }).ok, true);
        assert.equal(CENT.autorizarColecta({ headers: { 'x-collect-token': 'otro' } }).ok, false);
    } finally {
        if (prev === undefined) delete process.env.COLECTA_TOKEN;
        else process.env.COLECTA_TOKEN = prev;
    }
});

test('86. Calibrador vivo usa lambda_base real y no un prior fijo', () => {
    const CAL = require('./ia/calibrador_vivo');
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE predicciones_ia (partido_id TEXT, liga TEXT, minuto INTEGER, marcador_final TEXT, metadata_json TEXT, fecha_analisis TEXT, fecha TEXT);
        CREATE TABLE observaciones_vivo (
            partido_id TEXT, liga_id TEXT, minuto INTEGER, goles_l INTEGER, goles_v INTEGER,
            final_l INTEGER, final_v INTEGER, sot_l INTEGER, sot_v INTEGER, shots_l INTEGER, shots_v INTEGER,
            cor_l INTEGER, cor_v INTEGER, lambda_base_l REAL, lambda_base_v REAL, cerrado INTEGER, fecha TEXT
        );
        INSERT INTO observaciones_vivo VALUES ('P1','esp.1',40,0,0,1,2,3,2,7,5,4,2,1.80,0.90,1,'2026-11-27');
    `);
    const muestras = CAL.extraerMuestrasCalibracion(db);
    assert.equal(muestras.length, 1);
    assert.equal(muestras[0].lamBaseL, 1.80);
    assert.equal(muestras[0].lamBaseV, 0.90);
    assert.equal(muestras[0].tieneLamBaseReal, true);
});

test('87. Armador de tickets rechaza bloqueos y candidatos sin cuotaMercado verificada', () => {
    const ARM = require('./ia/vivo/armador_tickets');
    const mk = (jugada) => ({
        info: { partidoId: 'TK1', ligaId: 'esp.1', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: { operar: true, jugada }
    });
    const bloqueada = mk({ clave: 'BTTS_SI', prob: 0.62, cuota: 2.10, ev: 0.10, bloqueo: 'Clima severo' });
    assert.equal(ARM.construirTickets([bloqueada], { exigirCuotaReal: true }).length, 0);
    const sinCuotaMercado = mk({ clave: 'L', prob: 0.70, cuota: 2.00, ev: 0.10 });
    assert.equal(ARM.construirTickets([sinCuotaMercado], { exigirCuotaReal: true }).length, 0);
    const valida = mk({ clave: 'L', prob: 0.70, cuotaMercado: 2.00, ev: 0.10 });
    assert.equal(ARM.construirTickets([valida], { exigirCuotaReal: true }).length, 1);
});

test('88. Gate: sin aprobación no se permiten apuestas; override explícito sí', () => {
    const MODO = require('./ia/modo_operacion');
    assert.equal(MODO.decidirApuestas(false, false).permitido, false);
    assert.equal(MODO.decidirApuestas(true, false).permitido, true);
    assert.equal(MODO.decidirApuestas(false, true).permitido, true);
});

test('89. decision_ia_log conserva cada veredicto aunque decisiones_ia se actualice', () => {
    const AUD = require('./ia/auditoria_ia');
    const db = new DatabaseSync(':memory:');
    AUD.asegurarTablaDecisionesIA(db);
    const jugadaOriginal = { clave: 'L', jugadaLimpia: 'Gana A', cuotaMercado: 2.0, prob: 0.6 };
    const analisis = {
        info: { partidoId: 'LOG1', ligaId: 'esp.1', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        estado: { minuto: 50 },
        seleccion: { operar: true, jugada: { ...jugadaOriginal } }
    };
    AUD.registrarDecisionIA(analisis, jugadaOriginal, { razon: 'primera', operar: true, claveElegida: 'L' }, { dbOverride: db });
    analisis.seleccion.jugada = { clave: 'V', jugadaLimpia: 'Gana B', cuotaMercado: 3.0, prob: 0.4 };
    AUD.registrarDecisionIA(analisis, jugadaOriginal, { razon: 'segunda', operar: true, claveElegida: 'V' }, { dbOverride: db });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decisiones_ia').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decisiones_ia_log').get().n, 2);
    const razones = db.prepare('SELECT razon FROM decisiones_ia_log ORDER BY id ASC').all().map(r => r.razon);
    assert.deepEqual(razones, ['primera', 'segunda']);
});

test('90. Circuito 401/402 no queda pegado: permite sonda tras el cooldown', () => {
    const LLM = require('./ia/llm_cliente');
    const viejo = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    const reciente = new Date().toISOString();
    const base = { proveedor: 'mimo', evento: 'ERROR_HTTP', ok: false };
    assert.equal(
        LLM.estadoCircuito([{ ...base, status: 402, fecha: viejo }]).abierto,
        false,
        'tras 10 min debe permitir una sonda'
    );
    const c = LLM.estadoCircuito([{ ...base, status: 402, fecha: reciente }]);
    assert.equal(c.abierto, true);
    assert.equal(c.tipo, 'CREDITO_AUTH');
});

test('91. Parser IA tolera fences/texto alrededor y arrays directos sin aflojar operar', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const a = IA_TR.parsearJsonDecisiones('texto previo ```json\n{"decisiones":[{"id":"A","operar":true}]}\n``` cola');
    assert.equal(a.length, 1);
    assert.equal(a[0].id, 'A');
    const b = IA_TR.parsearJsonDecisiones('[{"id":"B","operar":false}]');
    assert.equal(b.length, 1);
    assert.equal(b[0].id, 'B');
    const c = IA_TR.parsearJsonDecisiones('{"decisiones":[{"id":"C","operar":"false"}]}');
    assert.equal(IA_TR.normalizarDecisionIA(c[0]).operar, false);
    assert.equal(IA_TR.extraerPrimerJson('xx {"a":1} yy'), '{"a":1}');
    const d = IA_TR.parsearJsonDecisiones('{"decisiones":[{"id":"D"}]}');
    assert.equal(IA_TR.normalizarDecisionIA(d[0]), null, 'sin operar sigue siendo inválido');
});

test('92. Infra: hash de modelos, validación de entorno y estado de Turso', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const REG = require('./ia/registro_modelos');
    const ENV = require('./ia/validar_entorno');
    const TURSO = require('./ia/turso_sync');
    const tmp = path.join(os.tmpdir(), `modelo-test-${process.pid}.json`);
    fs.writeFileSync(tmp, '{"modelo":"test"}', 'utf8');
    const hash = REG.hashArchivo(tmp);
    assert.match(hash, /^[0-9a-f]{64}$/);
    const reg = REG.estado();
    assert.equal(typeof reg.coincideCandidato, 'boolean');
    assert.equal(typeof reg.coincideActivo, 'boolean');
    const env = ENV.estado();
    assert.equal(typeof env.ok, 'boolean');
    assert.ok(Array.isArray(env.faltantes));
    assert.ok(Array.isArray(env.warnings));
    const sync = TURSO.estadoSync();
    assert.equal(typeof sync.configurado, 'boolean');
    fs.unlinkSync(tmp);
});

test('93. IA en modo veto: no cambia ni rescata; solo puede vetar', () => {
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const prev = process.env.IA_PERMITIR_CAMBIOS;
    const mk = () => ({
        info: { partidoId: 'VETO1', local: { nombre: 'A' }, visitante: { nombre: 'B' } },
        seleccion: {
            operar: true,
            jugada: { clave: 'L', cuotaMercado: 1.80, ev: 0.08, prob: 0.60, mercado: 'Gana A', jugadaLimpia: 'Gana A', tipo: '1X2' },
            candidatosTop: [],
            alternativa: null,
            candidatosTodos: []
        }
    });
    try {
        delete process.env.IA_PERMITIR_CAMBIOS;
        const op = mk();
        IA_TR.aplicarDecisionIA(op, { id: 'VETO1', operar: true, claveElegida: 'V', razon: 'cambio' }, false);
        assert.equal(op.seleccion.jugada.clave, 'L');
        assert.match(op.seleccion.iaRechazoCambio, /modo veto/i);
        IA_TR.aplicarDecisionIA(op, { id: 'VETO1', operar: false, razon: 'veto' }, false);
        assert.equal(op.seleccion.operar, false);
        assert.equal(op.seleccion.jugadaVetada.clave, 'L');
        assert.equal(op.seleccion.jugadaVetada.mercado, 'Gana A');
    } finally {
        process.env.IA_PERMITIR_CAMBIOS = prev ?? '1';
    }
});

test('ML 1X2: paridad Python (10 filas SB) error < 1e-5 y manejo de NaN', () => {
    const ML = require('./ia/ml/motor_1x2');
    const obs1 = { minuto: 55, goles_l: 0, goles_v: 2, rojas_l: 0, rojas_v: 0, xg_l: 0.5155, xg_v: 1.6818, xgot_l: 0.0581, xgot_v: 1.7279, sot_l: 2, sot_v: 2, tiros_l: 11, tiros_v: 5, shots_in_box_l: 5, shots_in_box_v: 4, inside_box_l: 5, inside_box_v: 4, touches_box_l: 32, touches_box_v: 22, opp_half_passes_l: 128, opp_half_passes_v: 151 };
    const p1 = ML.predecir1X2Puro(obs1);
    assert.ok(Math.abs((p1.pLocal + p1.pEmpate + p1.pVisita) - 1) < 1e-9);
    assert.ok(Math.abs(p1.pLocal - 0.018117) < 1e-5, 'paridad fila 55');
    assert.ok(Math.abs(p1.pVisita - 0.923544) < 1e-5, 'paridad fila 55 visita');
    const obsNan = { ...obs1, xgot_l: null, xgot_v: null, shots_in_box_l: null, shots_in_box_v: null, touches_box_l: null, touches_box_v: null, opp_half_passes_l: null, opp_half_passes_v: null, inside_box_l: 5, inside_box_v: 4 };
    const feats = ML.construirFeatures1X2(obsNan);
    assert.equal(feats.length, 21);
    const idxXgot = 8, idxTouch = 12, idxOpp = 13;
    assert.ok(Number.isNaN(feats[idxXgot]) || feats[idxXgot] === null, 'xGOT ausente queda NaN (no 0)');
    assert.ok(Number.isNaN(feats[idxTouch]), 'touches ausente queda NaN');
    assert.ok(Number.isNaN(feats[idxOpp]), 'opp_pass ausente queda NaN');
    const pNan = ML.predecir1X2Puro(obsNan);
    assert.ok(Math.abs((pNan.pLocal + pNan.pEmpate + pNan.pVisita) - 1) < 1e-9, 'NaN usa rama default sin romper');
});

test('ML 1X2: fusión híbrida con pre y EV de mercados', () => {
    const ML = require('./ia/ml/motor_1x2');
    const obs = { minuto: 55, goles_l: 0, goles_v: 2, rojas_l: 0, rojas_v: 0, xg_l: 0.5155, xg_v: 1.6818, xgot_l: 0.0581, xgot_v: 1.7279, sot_l: 2, sot_v: 2, tiros_l: 11, tiros_v: 5, shots_in_box_l: 5, shots_in_box_v: 4, inside_box_l: 5, inside_box_v: 4, touches_box_l: 32, touches_box_v: 22, opp_half_passes_l: 128, opp_half_passes_v: 151, pre_h: 2.00, pre_d: 3.20, pre_a: 3.40, live_h: 5.50, live_d: 3.70, live_a: 1.625 };
    const puro = ML.predecir1X2Puro(obs);
    const hib = ML.predecir1X2Hibrido(obs);
    assert.ok(hib.w > 0, 'con pre_h/d/a hay fusión');
    assert.ok(Math.abs((hib.pLocal + hib.pEmpate + hib.pVisita) - 1) < 1e-9);
    assert.ok(Number.isFinite(hib.dnbLocal) && hib.dnbLocal > 0 && hib.dnbLocal < 1);
    assert.ok(Number.isFinite(hib.dc1X));
    assert.ok(hib.mejorMercado !== null && Number.isFinite(hib.mejorEv) && Number.isFinite(hib.mejorCuota));
    const sinPre = ML.predecir1X2Hibrido({ ...obs, pre_h: null, pre_d: null, pre_a: null });
    assert.equal(sinPre.w, 0);
    assert.ok(Math.abs(sinPre.pLocal - puro.pLocal) < 1e-12);
    const sinLive = ML.predecir1X2Hibrido({ ...obs, live_h: null, live_d: null, live_a: null });
    assert.equal(sinLive.mejorMercado, null);
});

test('94. Combinados no repiten familia de mercado correlacionada', () => {
    const ARM = require('./ia/vivo/armador_tickets');
    const mk = (id) => ({
        info: { partidoId: id, ligaId: 'esp.1', local: { nombre: `L${id}` }, visitante: { nombre: `V${id}` } },
        seleccion: {
            operar: true,
            jugada: { clave: 'OVER_2', prob: 0.60, cuotaMercado: 2.0, ev: 0.10, jugadaLimpia: `Más de 2 en ${id}` }
        }
    });
    const tickets = ARM.construirTickets([mk('A'), mk('B')], { exigirCuotaReal: true, evitarMismaFamilia: true });
    assert.equal(tickets.every(t => t.patas.length < 2), true, 'no debe combinar dos OVER de la misma familia');
    assert.equal(ARM.familiaMercado('OVER_2'), 'TOTALES');
    assert.equal(ARM.familiaMercado('OVER_1.5'), 'TOTALES');
    assert.equal(ARM.familiaMercado('DNB_L'), 'RESULTADO');
});

test('95. priorizarPartidosParaRecoleccion pone ligas con cobertura delante antes del slice', () => {
    const RECO = require('./ia/recolector_ml');
    const mk = (id, ligaId, ligaNombre) => ({ id, ligaId, ligaNombre, esEnVivo: true });
    const lista = [
        mk('usl', 'usa.usl', 'USL Championship'),
        mk('bra', 'bra.1', 'Brasileirão'),
        mk('premier', 'eng.1', 'Premier League'),
        mk('laliga', 'esp.1', 'LaLiga'),
        mk('seriea', 'ita.1', 'Serie A'),
        mk('usl2', 'usa.usl', 'USL League One'),
        mk('champ', 'uefa.champions', 'UEFA Champions League'),
        mk('europa_por_nombre', 'foo.99', 'UEFA Europa League'),
        mk('lower', 'lower.div', 'Lower Division')
    ];
    const out = RECO.priorizarPartidosParaRecoleccion(lista);
    assert.deepEqual(out.map(p => p.id), [
        'premier', 'laliga', 'seriea', 'champ', 'europa_por_nombre',
        'bra', 'usl', 'usl2', 'lower'
    ], 'P1 (top+UEFA) > P2 (cobertura FotMob/Bet365) > P3, estable dentro de cada prioridad');
    // slice(0,10) sobre una lista de 12 dejaría fuera solo P3
    const larga = Array.from({ length: 12 }, (_, i) => mk(`p${i}`, i < 2 ? 'eng.1' : 'lower.div', i < 2 ? 'Premier League' : 'Lower'));
    const top10 = RECO.priorizarPartidosParaRecoleccion(larga).slice(0, 10);
    assert.equal(top10.filter(p => p.ligaId === 'eng.1').length, 2, 'las de prioridad siempre entran en el cupo');
});

test('96. esperarSyncTurso drena promesas pendientes y respeta el timeout', async () => {
    const TURSO = require('./ia/turso_sync');
    let r = await TURSO.esperarSyncTurso(1000);
    assert.equal(r.ok, true);
    assert.equal(r.timeout, false);
    assert.equal(r.pendientes, 0);

    let resolveLate;
    TURSO.registrarPendienteSync(new Promise(res => { resolveLate = res; }));
    setTimeout(() => resolveLate('fin'), 60);
    const t0 = Date.now();
    r = await TURSO.esperarSyncTurso(2000);
    assert.equal(r.ok, true);
    assert.equal(r.timeout, false);
    assert.ok(Date.now() - t0 >= 40, 'esperó a que la promesa pendiente terminara');
    assert.equal(TURSO.pendientesSync.size, 0, 'la promesa resuelta sale del set');

    TURSO.registrarPendienteSync(new Promise(() => {}));
    const t1 = Date.now();
    r = await TURSO.esperarSyncTurso(60);
    assert.equal(r.timeout, true, 'timeout con promesa colgada');
    assert.ok(Date.now() - t1 < 1500, 'no esperó más que el timeout');
    TURSO.pendientesSync.clear();
});

