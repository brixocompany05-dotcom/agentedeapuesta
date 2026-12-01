'use strict';

// La suite prueba la lógica pura de tickets; el bloqueo por gate se testea aparte.
process.env.PERMITIR_APUESTAS_SIN_GATE = '1';
process.env.IA_PERMITIR_CAMBIOS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const os = require('node:os');
const path = require('node:path');
// Ledger aislado por archivo de test: no toca el real ni compite con el otro test.
process.env.MIMO_LEDGER_PATH = path.join(os.tmpdir(), `agente-test-ledger-${process.pid}.json`);

const VIVO = require('./ia/vivo_global');
const BANCA = require('./ia/vivo/banca_kelly');
const ARMADOR = require('./ia/vivo/armador_tickets');
const CON = require('./ia/conocimiento_vivo');
const PREV_AP = require('./ia/previa_aprendizaje');
const BDQ = require('./base_datos_quant');
const AF = require('./analitica_futbol');

test('1. Banca y Kelly Fraccional: configuración /banca, quita de vig, rechazo -EV y cálculo de stake', async () => {
    const db = new DatabaseSync(':memory:');
    BDQ.obtenerDB(); // asegura esquema base no rompe; probamos persistencia con memoria_usuario en db en memoria
    db.exec(`CREATE TABLE IF NOT EXISTS memoria_usuario (clave TEXT PRIMARY KEY, valor TEXT, actualizado_el TEXT)`);

    // Comando /banca y validación
    const msgSet = BANCA.procesarComandoBanca('/banca 200', db);
    assert.match(msgSet, /BANCA CONFIGURADA: S\/ 200\.00/);
    const cfg = BANCA.obtenerBancaUsuario(db);
    assert.equal(cfg.monto, 200);
    assert.equal(cfg.moneda, 'S/');

    const msgUSD = BANCA.procesarComandoBanca('/banca 500 USD', db);
    assert.match(msgUSD, /BANCA CONFIGURADA: USD 500\.00/);
    assert.equal(BANCA.obtenerBancaUsuario(db).moneda, 'USD');

    // Quita de vig (Overround)
    const nv = BANCA.probsSinVigPar(1.90, 1.90);
    assert.equal(nv.pA, 0.5);
    assert.equal(nv.pB, 0.5);
    assert.ok(nv.vigPct > 5);

    const nv1x2 = BANCA.probsSinVig1X2(2.0, 3.5, 4.0);
    assert.ok(Math.abs((nv1x2.L + nv1x2.E + nv1x2.V) - 1) < 0.01);

    // Kelly rechaza EV < +2% y acota apuestas con valor
    const rej = BANCA.calcularKellyStake(0.50, 1.95, { banca: 200 });
    assert.equal(rej.apto, false);
    assert.equal(rej.stakePct, 0);

    const ok = BANCA.calcularKellyStake(0.62, 1.85, { banca: 200, fraccion: 0.25, maxPct: 0.035 });
    assert.equal(ok.apto, true);
    assert.ok(ok.ev > 0.10);
    assert.ok(ok.stakePct >= 0.005 && ok.stakePct <= 0.035);
    assert.ok(ok.montoSugerido >= 1 && ok.montoSugerido <= 7);

    // Reset de banca
    BANCA.procesarComandoBanca('/banca reset', db);
    assert.equal(BANCA.obtenerBancaUsuario(db).monto, null);
});

test('2. Hándicap Asiático y Totales Asiáticos (.0, .25, .75): probabilidades exactas, selección +EV y liquidación real', () => {
    const est = VIVO.calcularEstadoEnVivo({
        minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
        lambdaBaseL: 1.85, lambdaBaseV: 0.95, rho: -0.04
    });

    // Evaluación de cuarto de gol (-0.25) y línea entera (-1.0)
    const ahQuarter = VIVO.evaluarHandicapAsiatico(est, 'L', -0.25, 1.80);
    assert.ok(ahQuarter.probWin > 0.50 && ahQuarter.probPush > 0);
    assert.ok(Number.isFinite(ahQuarter.ev));

    const totQuarter = VIVO.evaluarTotalAsiatico(est, 'OVER', 2.25, 1.85);
    assert.ok(totQuarter.probWin > 0.45 && totQuarter.probPush > 0);

    // Liquidación real en conocimiento_vivo (entero, medio y cuarto)
    assert.equal(CON.evaluarJugadaReal({ clave: 'AH_L_-0.25', local: 'A', visita: 'B', gL: 1, gV: 0 }), 'GANADA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'AH_L_-0.25', local: 'A', visita: 'B', gL: 0, gV: 0 }), 'MEDIA_PERDIDA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'AH_L_+0.25', local: 'A', visita: 'B', gL: 0, gV: 0 }), 'MEDIA_GANADA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'AH_L_-1.0', local: 'A', visita: 'B', gL: 1, gV: 0 }), 'PUSH');
    assert.equal(CON.evaluarJugadaReal({ clave: 'OVER_2.25', local: 'A', visita: 'B', gL: 1, gV: 1 }), 'MEDIA_PERDIDA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'UNDER_2.25', local: 'A', visita: 'B', gL: 1, gV: 1 }), 'MEDIA_GANADA');
    assert.equal(CON.evaluarJugadaReal({ clave: 'OVER_2.0', local: 'A', visita: 'B', gL: 1, gV: 1 }), 'PUSH');

    // Selector pre-partido exige +EV >= 2% (rechaza cuotas con EV negativo)
    const selNegEv = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'NO_NEG_EV', ligaId: 'eng.1', ligaNombre: 'Premier',
            local: { nombre: 'Club A' }, visitante: { nombre: 'Club B' },
            cuotas: { H: 1.90, D: 3.50, A: 4.10, lineaTotales: 2.5, Over: 1.85, Under: 1.95 }
        },
        estado: {
            lambdaBaseL: 1.05, lambdaBaseV: 0.90,
            probs: { L: 0.49, E: 0.27, V: 0.24, '1X': 0.76, X2: 0.51, dnbL: 0.67, dnbV: 0.33, over15: 0.68, over25: 0.42, under25: 0.50, btts: 0.44 }
        },
        formaL: { pj: 8, gfMedio: 1.0, gcMedio: 0.9 },
        formaV: { pj: 8, gfMedio: 0.9, gcMedio: 1.0 }
    });
    assert.equal(selNegEv.operar, false, 'Con EV negativo y sin cuota >= 1.45 no debe operar a pérdida');
});

test('3. Armador unificado + Liquidación completa de tickets + Medición de CLV contra cierre', () => {
    const db = new DatabaseSync(':memory:');
    BDQ.obtenerDB();
    db.exec(`
        CREATE TABLE IF NOT EXISTS tickets_historial (
            id TEXT PRIMARY KEY, partido TEXT, mercado TEXT, cuota REAL, monto REAL,
            resultado TEXT, pl REAL, fecha TEXT, origen TEXT, patas_json TEXT,
            prob_conjunta REAL, ev_esperado REAL, stake_pct REAL, estado TEXT DEFAULT 'PENDIENTE',
            creado_el TEXT, cerrado_el TEXT
        );
    `);
    PREV_AP.asegurarTablaPrevia(db);

    const mkLeg = (id, liga, clave, jugada, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `Loc_${id}` }, visitante: { nombre: `Vis_${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: jugada, prob, cuotaMercado: cuota, ev } }
    });

    // Rechaza patas sin cuota real y arma combo solo con patas +EV verificadas
    const tks = ARMADOR.construirTickets([
        mkLeg('NO_ODDS', 'eng.1', 'L', 'Sin cuota', 0.62, null, null),
        mkLeg('NEG_EV', 'ita.1', 'L', 'EV Neg', 0.50, 1.90, -0.05),
        mkLeg('LEG1', 'esp.1', 'AH_L_-0.25', 'Loc_LEG1 (-0.25 HA)', 0.60, 1.82, 0.09),
        mkLeg('LEG2', 'ger.1', 'OVER_2.25', 'Más de 2.25 Goles', 0.58, 1.88, 0.09)
    ], { dbOverride: db, bancaConfig: { monto: 200, moneda: 'S/', maxPctSimple: 0.035, maxPctCombo: 0.02 } });

    assert.equal(tks.length, 1);
    assert.deepEqual(tks[0].patas.map(p => p.info.partidoId), ['LEG1', 'LEG2']);
    assert.ok(tks[0].evConjunto > 0.15);
    assert.ok(tks[0].stake.montoSugerido >= 1 && tks[0].stake.montoSugerido <= 4);

    // Registrar pronósticos + ticket completo y cerrar con cuotas de cierre -> verifica CLV y ROI real
    for (const p of tks[0].patas) {
        PREV_AP.registrarPronosticoPrevia(p, db);
    }
    const gRes = BDQ.registrarTicketArmado(tks[0], { origen: 'HOY', dbOverride: db });
    assert.ok(gRes?.guardado);

    // LEG1 gana 1-0 (cierre bajó a 1.65 desde 1.82 -> CLV positivo +10.3%), LEG2 queda 1-1 (OVER 2.25 = MEDIA_PERDIDA!)
    const c1 = PREV_AP.cerrarPronosticoPrevia('LEG1', {
        gL: 1, gV: 0,
        cuotasCierre: { cierre: { spreadLinea: -0.25, spreadLocal: 1.65, spreadVisita: 2.20 } }
    }, db);
    assert.equal(c1.acierto_jugada, 1);
    assert.ok(c1.clv_pct > 9, `CLV debe medir ventaja vs cierre (~10.3%), dio ${c1.clv_pct}`);

    const c2 = PREV_AP.cerrarPronosticoPrevia('LEG2', {
        gL: 1, gV: 1,
        cuotasCierre: { totalesPorLinea: { '2.25': { Over: 1.92, Under: 1.90 } } }
    }, db);
    assert.equal(c2.acierto_jugada, 0);
    assert.ok(c2.clv_pct < 0);

    const resumenPrev = PREV_AP.resumenPreviaAuditoria(10, db);
    assert.equal(resumenPrev.clvN, 2);
    assert.ok(resumenPrev.clvMedioPct > 0);

    const liq = BDQ.liquidarTicketsPendientes(db);
    assert.equal(liq, 1);
    const tkSummary = BDQ.obtenerResumenTickets(5, db);
    assert.equal(tkSummary.ultimos[0].resultado, 'MEDIA_PERDIDA');
    // Factor = 1.82 * 0.5 = 0.91 -> P/L = monto * (0.91 - 1)
    assert.ok(tkSummary.ultimos[0].pl < 0 && tkSummary.ultimos[0].pl > -tkSummary.ultimos[0].monto);
});

test('4. Cobertura integral de comandos Telegram (router analitica_futbol) y render con Kelly stake', async () => {
    const cmds = [
        '/start',
        '/banca',
        '/banca 150',
        '/banca reset',
        '/encurso',
        '/encurso hoy',
        '/encurso radar',
        '/historial',
        '/historial hoy',
        '/historial radar',
        '/historialdoc hoy',
        '/aprendizaje',
        '/ratings',
        '/proximos',
        '/alertas off'
    ];
    for (const cmd of cmds) {
        const out = await AF.procesarConsulta(cmd, []);
        assert.equal(typeof out, 'string', `Comando ${cmd} debe devolver texto`);
        assert.ok(out.length > 15, `Comando ${cmd} no debe devolver vacío`);
    }

    // Pre-partido individual con +EV muestra Stake sugerido
    const htmlPrev = VIVO.formatearAnalisisPrevia({
        info: {
            partidoId: 'ST_PREV', ligaId: 'esp.1', ligaNombre: 'LaLiga', estado: 'Hoy 16:00',
            local: { nombre: 'Real Sociedad' }, visitante: { nombre: 'Getafe' },
            cuotas: { H: 1.85, D: 3.40, A: 4.50 }
        },
        estado: {
            lambdaBaseL: 1.75, lambdaBaseV: 0.75,
            probs: { L: 0.61, E: 0.24, V: 0.15, btts: 0.42 },
            ht: { pL: 0.45, pE: 0.39, pV: 0.16, pGolAntesDescanso: 0.62 }
        },
        formaL: { pj: 8, gfMedio: 1.8, gcMedio: 0.8 },
        formaV: { pj: 8, gfMedio: 0.9, gcMedio: 1.4 },
        seleccion: {
            operar: true,
            jugada: { clave: 'L', jugadaLimpia: 'Gana Real Sociedad', prob: 0.61, cuotaMercado: 1.85, ev: 0.1285 }
        }
    });
    assert.match(htmlPrev, /Stake sugerido:/);
    assert.equal(htmlPrev.includes('%'), false);
});

test('5. 5DollarFootballAPI fixes reales: possession 0-0 -> NULL, lineaTotales asiática en totalesPorLinea y OVER asiático en vivo', () => {
    const FD = VIVO.fiveDollar;
    // 1. Posesión 0-0 de 5Dollar queda NULL (no se inventa 50/50); dangerousAttacks habilita telemetría
    const stZeroPos = FD.normalizarStatsFiveDollar({
        statistics: {
            attacks: { home: 51, away: 24 },
            dangerous_attacks: { home: 19, away: 1 },
            shots_on_target: { home: 0, away: 0 },
            shots_off_target: { home: 6, away: 0 },
            possession: { home: 0, away: 0 }
        }
    }, { corners: { home: 2, away: 0 } });
    assert.equal(stZeroPos.statsL.possessionPct, null);
    assert.equal(stZeroPos.statsV.possessionPct, null);
    assert.equal(stZeroPos.telemetriaDisponible, true);

    // 2. goal_line asiática 2.25 queda indexada dentro de totalesPorLinea
    const norm225 = FD.normalizarCuotasFiveDollar({
        bookmakers: [{
            name: 'Bet 365',
            slug: 'bet365',
            odds: {
                '1x2': { closing: { home: 2.30, draw: 3.10, away: 3.40 }, inplay: { home: 5.50, draw: 3.50, away: 1.75 } },
                goal_line: { closing: { line: 2.25, over: 1.925, under: 1.875 }, inplay: { line: 2.75, over: 1.975, under: 1.825 } },
                goal_line_fixed: [{ line: 2.5, closing: { over: 2.05, under: 1.75 }, inplay: { over: 1.80, under: 2.00 } }]
            }
        }]
    });
    assert.ok(norm225.totalesPorLinea['2.25'], 'Debe incluir goal_line 2.25 en totalesPorLinea pre-partido');
    assert.ok(norm225.live.totalesPorLinea['2.75'], 'Debe incluir goal_line 2.75 en totalesPorLinea en vivo');

    // 2b. Mercados de tarjetas y córners (parseo aditivo con payloads reales de bet365)
    const normCards = FD.normalizarCuotasFiveDollar({
        bookmakers: [{
            name: 'Bet 365',
            slug: 'bet365',
            odds: {
                '1x2': { closing: { home: 1.55, draw: 4.0, away: 5.5 } },
                // Payload real capturado: Columbus Crew vs Inter Miami (finalizado)
                card_line: { opening: { line: 4.5, over: 2.0, under: 1.8 }, closing: { line: 4.5, over: 2.0, under: 1.8 }, inplay: null },
                card_asian: { opening: { line: 0.5, home: 1.9, away: 1.9 }, closing: { line: 0.5, home: 1.85, away: 1.95 }, inplay: null },
                corner_line: { opening: { line: 8.5, over: 1.875, under: 1.925 }, closing: { line: 8.5, over: 1.875, under: 1.925 }, inplay: { line: 13.5, over: 1.9, under: 1.9 } },
                corner_asian: { opening: { line: -0.5, home: 1.9, away: 1.9 }, closing: { line: -0.5, home: 1.9, away: 1.9 }, inplay: null }
            }
        }]
    });
    assert.ok(normCards.cardLine?.closing?.line === 4.5 && normCards.cardLine.closing.over === 2.0, 'card_line closing parseado');
    assert.equal(normCards.cardLine.inplay, null, 'card_line sin inplay queda null');
    assert.ok(normCards.cardAsian?.opening?.home === 1.9 && normCards.cardAsian.closing?.away === 1.95, 'card_asian fases parseadas');
    assert.ok(normCards.cornerLine?.closing?.line === 8.5, 'corner_line closing parseado');
    assert.ok(normCards.cornerLine?.inplay?.line === 13.5, 'corner_line inplay parseado');
    assert.ok(normCards.cornerAsian?.opening?.line === -0.5, 'corner_asian línea negativa parseada');
    // Los campos que consume producción no cambian
    assert.equal(normCards.H, 1.55);
    assert.equal(normCards.bttsSi, null);
    assert.equal(normCards.numProveedores, 1);
    // Mercado ausente -> null, no crash
    const normSinCards = FD.normalizarCuotasFiveDollar({
        bookmakers: [{ name: 'Bet 365', slug: 'bet365', odds: { '1x2': { closing: { home: 2.0, draw: 3.2, away: 3.6 } } } }]
    });
    assert.equal(normSinCards.cardLine, null);
    assert.equal(normSinCards.cornerAsian, null);
    assert.equal(normSinCards.H, 2.0);

    // 3. En vivo con presión alta y línea asiática 2.25 a cuota rentable, selector_vivo evalúa OVER_2.25 con EV exacto
    const estVivoAs = VIVO.calcularEstadoEnVivo({
        minuto: 34, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 9, wonCorners: 4, possessionPct: 60 },
        statsV: { shotsOnTarget: 2, totalShots: 5, wonCorners: 2, possessionPct: 40 },
        telemetriaDisponible: true, lambdaBaseL: 2.1, lambdaBaseV: 1.4, rho: -0.04,
        cuotasLive: { H: 1.40, D: 4.50, A: 7.50, lineaTotales: 2.25, Over: 1.85, Under: 1.95 }
    });
    const selVivoAs = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'VIVO_AS_225', ligaId: 'mex.1', ligaNombre: 'Liga MX', minuto: 34, estado: "34'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 1.40, D: 4.50, A: 7.50, lineaTotales: 2.25, Over: 1.85, Under: 1.95 } },
            local: { nombre: 'Pachuca', goles: 1, rojas: 0 },
            visitante: { nombre: 'Chivas', goles: 0, rojas: 0 }
        },
        estado: estVivoAs
    });
    assert.equal(selVivoAs.operar, true);
    assert.ok(selVivoAs.jugada.cuotaMercado >= 1.45);

    // 4. Descanso 0-1 cerrado con muro defensivo (caso real Pachuca 0-1 Chivas 45'): habilita Menos de 2.25/2.5 +EV con cuota live real
    const estHtUnder = VIVO.calcularEstadoEnVivo({
        minuto: 45, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 8, wonCorners: 4, possessionPct: 58, clearances: 5, blockedShots: 2 },
        statsV: { shotsOnTarget: 0, totalShots: 1, wonCorners: 0, possessionPct: 42, clearances: 18, blockedShots: 1 },
        telemetriaDisponible: true, lambdaBaseL: 1.31, lambdaBaseV: 1.41, rho: -0.04,
        cuotasLive: { H: 6.0, D: 3.4, A: 1.615, lineaTotales: 2.25, Over: 1.80, Under: 2.00, totalesPorLinea: { '2.5': { Over: 2.10, Under: 1.667 }, '2.25': { Over: 1.80, Under: 2.00 } } }
    });
    const selHtUnder = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'PAC_CHI_45', ligaId: 'mex.1', ligaNombre: 'Liga MX', minuto: 45, estado: "45'+1'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 6.0, D: 3.4, A: 1.615, lineaTotales: 2.25, Over: 1.80, Under: 2.00, totalesPorLinea: { '2.5': { Over: 2.10, Under: 1.667 }, '2.25': { Over: 1.80, Under: 2.00 } } } },
            local: { nombre: 'Pachuca', goles: 0, rojas: 0 },
            visitante: { nombre: 'Guadalajara', goles: 1, rojas: 0 }
        },
        estado: estHtUnder
    });
    assert.equal(selHtUnder.operar, true, 'En 0-1 al descanso cerrado con muro defensivo y +EV real en Under 2.25/2.5 debe operar');
    assert.match(selHtUnder.jugada.clave, /^UNDER_2\.(25|5)$/);
    assert.ok(selHtUnder.jugada.ev >= 0.04);
});

test('6. Resiliencia anti-omisión en /radar: reintenta fallos de API y reporta transparentemente los que no respondieron', async () => {
    let intentosP1 = 0;
    const resRadar = await VIVO.escanearRadarEnVivo(10, {
        omitirYaMostrados: false,
        vivosOverride: [
            { id: 'OK_RETRY', ligaId: 'esp.1', ligaNombre: 'LaLiga', estado: "40'", local: { nombre: 'A', goles: 0 }, visitante: { nombre: 'B', goles: 0 } },
            { id: 'FAIL_BOTH', ligaId: 'ita.1', ligaNombre: 'Serie A', estado: "55'", local: { nombre: 'C', goles: 1 }, visitante: { nombre: 'D', goles: 1 } }
        ],
        analizarOverride: async (p) => {
            if (p.id === 'OK_RETRY') {
                intentosP1++;
                if (intentosP1 === 1) throw new Error('timeout transitorio');
                return {
                    info: { ...p, partidoId: p.id, minuto: 40 },
                    estado: { minuto: 40 },
                    seleccion: { operar: false, decision: 'PARTIDO CERRADO', motivos: ['Sin ventaja clara todavía'] }
                };
            }
            throw new Error('HTTP 502');
        }
    });
    assert.equal(intentosP1, 2, 'Debe reintentar 1 vez si un partido falla por timeout');
    assert.equal(resRadar.fallidosCount, 1, 'Debe contabilizar 1 partido fallido tras agotar reintento');
    assert.match(resRadar.texto, /A 0-0 B/);
    assert.match(resRadar.texto, /1 partido\(s\) en vivo sin telemetría estable/);
});

test('7. Selección en vivo realista por +EV: escala shots con minuto, evalúa área en OVER y distingue spread marcador final', () => {
    // A) 11 tiros totales en min 45 (escala con minuto, ya no corta en 10) + muro defensivo + Under 2.25 con +EV >= 4%
    const estUnder11 = VIVO.calcularEstadoEnVivo({
        minuto: 45, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 0, totalShots: 9, wonCorners: 4, possessionPct: 55, effectiveClearance: 6, blockedShots: 2 },
        statsV: { shotsOnTarget: 0, totalShots: 2, wonCorners: 0, possessionPct: 45, effectiveClearance: 18, blockedShots: 2 },
        contextoVivo: { tieneComentario: true, tirosAreaL: 4, tirosFueraAreaL: 5, tirosAreaV: 1, tirosFueraAreaV: 1, rematesParsedL: 9, rematesParsedV: 2, xgShotL: 0.62, xgShotV: 0.07, presionRec10L: 8.5, presionRec10V: 5.6, peligroRec10XGL: 0.15, peligroRec10XGV: 0.05 },
        telemetriaDisponible: true, lambdaBaseL: 1.31, lambdaBaseV: 1.41, rho: -0.04,
        cuotasLive: { H: 6.5, D: 3.4, A: 1.57, lineaTotales: 2.25, Over: 1.75, Under: 2.05, totalesPorLinea: { '2.25': { Over: 1.75, Under: 2.05 } } }
    });
    assert.ok(estUnder11.hawkesTotal < 0.62, `Hawkes no debe inflarse por faltas/tarjetas (${estUnder11.hawkesTotal})`);
    const selUnder11 = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'U11_45', ligaId: 'mex.1', ligaNombre: 'Liga MX', minuto: 45, estado: 'HT',
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 6.5, D: 3.4, A: 1.57, lineaTotales: 2.25, Over: 1.75, Under: 2.05, totalesPorLinea: { '2.25': { Over: 1.75, Under: 2.05 } } } },
            local: { nombre: 'Pachuca', goles: 0, rojas: 0 },
            visitante: { nombre: 'Guadalajara', goles: 1, rojas: 0 }
        },
        estado: estUnder11
    });
    assert.equal(selUnder11.operar, true);
    assert.equal(selUnder11.jugada.clave, 'UNDER_2.25');

    // B) Llegadas reales dentro del área (4+ tiros área) con cuota Over 1.5 rentable (+EV >= 5%) aunque haya despejes
    const estOverArea = VIVO.calcularEstadoEnVivo({
        minuto: 54, golesLocal: 0, golesVisita: 1,
        statsL: { shotsOnTarget: 2, totalShots: 11, shotsInsideBox: 5, wonCorners: 5, possessionPct: 60, effectiveClearance: 5 },
        statsV: { shotsOnTarget: 2, totalShots: 4, shotsInsideBox: 2, wonCorners: 2, possessionPct: 40, effectiveClearance: 18 },
        telemetriaDisponible: true, lambdaBaseL: 1.65, lambdaBaseV: 1.25, rho: -0.04,
        cuotasLive: { H: 4.5, D: 3.3, A: 1.85, lineaTotales: 1.5, Over: 1.58, Under: 2.30, totalesPorLinea: { '1.5': { Over: 1.58, Under: 2.30 } } }
    });
    const selOverArea = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'OVR_AREA_54', ligaId: 'eng.1', ligaNombre: 'Premier', minuto: 54, estado: "54'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 4.5, D: 3.3, A: 1.85, lineaTotales: 1.5, Over: 1.58, Under: 2.30, totalesPorLinea: { '1.5': { Over: 1.58, Under: 2.30 } } } },
            local: { nombre: 'Local Area', goles: 0, rojas: 0 },
            visitante: { nombre: 'Visita Muro', goles: 1, rojas: 0 }
        },
        estado: estOverArea
    });
    assert.equal(selOverArea.operar, true);
    assert.equal(selOverArea.jugada.clave, 'OVER_1.5');
    assert.ok(selOverArea.jugada.ev >= 0.05);

    // C) Blindaje contra cuota live congelada tras gol reciente (ej. 1-1 min 50 con Over 2.5 @ 2.17 atrasado = EV +43% irreal)
    const estStale = VIVO.calcularEstadoEnVivo({
        minuto: 50, golesLocal: 1, golesVisita: 1,
        statsL: { shotsOnTarget: 2, totalShots: 10, shotsInsideBox: 5, wonCorners: 4, possessionPct: 52 },
        statsV: { shotsOnTarget: 1, totalShots: 3, shotsInsideBox: 2, wonCorners: 0, possessionPct: 48 },
        telemetriaDisponible: true, lambdaBaseL: 1.35, lambdaBaseV: 1.35, rho: -0.04,
        cuotasLive: { H: 7.0, D: 3.35, A: 1.588, lineaTotales: 2.5, Over: 2.17, Under: 1.592 }
    });
    const selStale = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'STALE_11_50', ligaId: 'mex.1', ligaNombre: 'Liga MX', minuto: 50, estado: "50'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true,
            cuotas: { live: { H: 7.0, D: 3.35, A: 1.588, lineaTotales: 2.5, Over: 2.17, Under: 1.592 } },
            local: { nombre: 'Pachuca', goles: 1, rojas: 0 },
            visitante: { nombre: 'Guadalajara', goles: 1, rojas: 0 }
        },
        estado: estStale
    });
    assert.equal(selStale.operar && selStale.jugada?.clave === 'OVER_2.5', false, 'Debe bloquear Over 2.5 @ 2.17 congelado de 0-1 cuando ya van 1-1');

    // D) En empate 1-1 tardío trabado con cuota D +EV y en DNB con spreadLinea=0 de Bet365 en empate, aprovecha la mejor cuota real
    const detDnbEmp = require('./ia/vivo/modelo_estado').resolverCuotaDetalleParaMercado(
        { clave: 'DNB_L' },
        { live: { H: 3.4, D: 2.0, A: 3.6, spreadLinea: 0, spreadLocal: 1.88, spreadVisita: 1.92 } },
        { minuto: 57, golesActuales: 2, marcadorEmpatado: true }
    );
    assert.ok(detDnbEmp && detDnbEmp.cuota >= 1.88, 'Con marcador empatado debe preferir spread 0.0 (1.88) sobre DNB derivado de 1X2');

    // E) lineups_engine compara correctamente contra ultima.jugadores como string[] (sin falsos 11 cambios)
    const LE = require('./lineups_engine');
    const hist = LE.cargarHistorial();
    hist['__test_xi_11__'] = { jugadores: ['Jugador 1', 'Jugador 2', 'Jugador 3', 'Jugador 4', 'Jugador 5', 'Jugador 6', 'Jugador 7', 'Jugador 8', 'Jugador 9', 'Jugador 10', 'Jugador 11'], fecha: new Date().toISOString() };
    const cmpXi = LE.calcularCambios('__test_xi_11__', hist['__test_xi_11__'].jugadores.map(n => ({ nombre: n, posicion: 'M' })));
    delete hist['__test_xi_11__'];
    assert.equal(cmpXi.cambios, 0, 'Mismo XI no puede reportar 11 cambios falsos');

    // F) Mega-favorito con cuota real (1.174 / línea 3.5) no queda comprimido artificialmente debajo de 2.55 tras calibración
    const bMegaCruda = VIVO.estimarFuerzaBase({
        ligaId: 'sau.1', local: 'Mega Fav', visita: 'Chico',
        formaL: { pj: 10, gfMedio: 2.1, gcMedio: 0.9 },
        formaV: { pj: 10, gfMedio: 1.0, gcMedio: 1.3 },
        cuotas: { H: 1.174, D: 8.0, A: 13.0, lineaTotales: 3.5, Over: 1.769, Under: 1.952 }
    });
    const bMega = VIVO.calibrarLambdasPreviaConTotales(bMegaCruda, { H: 1.174, D: 8.0, A: 13.0, lineaTotales: 3.5, Over: 1.769, Under: 1.952 }, { ligaId: 'sau.1' });
    assert.ok(bMega.lambdaBaseL >= 2.70 && bMega.lambdaBaseV <= 0.78, `Mega-favorito debe conservar fuerza real (${bMega.lambdaBaseL} vs ${bMega.lambdaBaseV})`);
});

test('8. Expansión MLE 15 ligas ($0) y detección temprana de bajas en noticias/injuries ESPN pre-XI', () => {
    // 1) Ligas extra (Liga MX, Brasileirão, Eredivisie, Portugal) deben tener parámetros MLE activos
    const baseMex = VIVO.estimarFuerzaBase({
        ligaId: 'mex.1',
        local: 'Pachuca',
        visita: 'Guadalajara',
        formaL: { pj: 10, gfMedio: 1.6, gcMedio: 1.1 },
        formaV: { pj: 10, gfMedio: 1.4, gcMedio: 1.0 }
    });
    assert.match(baseMex.origenFuerza, /MLE histórico/, `mex.1 debe usar MLE histórico (${baseMex.origenFuerza})`);

    // 2) Extractor de bajas desde noticias/injuries ESPN detecta estrella lesionada y no confunde jugador que vuelve
    const PXG = require('./ia/vivo/plantilla_xg');
    const plL = {
        equipo: 'Liverpool',
        pj: 15,
        jugadores: [
            { nombre: 'Cody Gakpo', pos: 'F', peso: 0.90, esEstrella: true, esArqueroTitular: false, contribGol: 0.35 },
            { nombre: 'Alisson Becker', pos: 'G', peso: 0.95, esEstrella: false, esArqueroTitular: true, contribGol: 0 }
        ]
    };
    const plV = {
        equipo: 'Everton',
        pj: 15,
        jugadores: [
            { nombre: 'Dominic Calvert-Lewin', pos: 'F', peso: 0.85, esEstrella: true, esArqueroTitular: false, contribGol: 0.32 }
        ]
    };
    const imp = PXG.extraerBajasDesdeNoticiasESPN({
        news: {
            articles: [
                { headline: 'Liverpool vs. Everton: Cody Gakpo ruled out with knee injury', description: 'Dominic Calvert-Lewin is available and fit again for Everton.' },
                { headline: 'Chelsea vs. Arsenal: Cody Gakpo ruled out a transfer move this summer', description: 'Contract extension talks.' },
                { headline: 'Man United vs. Brentford: Alisson Becker sidelined', description: 'Unrelated vs. match.' }
            ]
        }
    }, plL, plV, { localNombre: 'Liverpool', visitaNombre: 'Everton' });
    assert.ok(imp && imp.bajasL.length === 1 && imp.bajasL[0].nombre === 'Cody Gakpo');
    assert.equal(imp.bajasV.length, 0, 'No debe marcar como baja a jugador disponible/recuperado');
    assert.equal(imp.bajaCriticaL, true);
    assert.ok(imp.L.factorAtaque < 1.0);

    // 3) Emparejamiento MLE seguro: Sporting CP <-> Sp Lisbon y bloqueo de colisión New York Red Bulls vs New York City
    const basePor = VIVO.estimarFuerzaBase({
        ligaId: 'por.1', local: 'Sporting CP', visita: 'Benfica',
        formaL: { pj: 10, gfMedio: 2.2, gcMedio: 0.7 }, formaV: { pj: 10, gfMedio: 2.0, gcMedio: 0.8 }
    });
    assert.match(basePor.origenFuerza, /MLE histórico/, 'Sporting CP debe emparejar con Sp Lisbon en P1');

    const { emparejarMLE } = require('./ia/vivo/modelo_estado');
    assert.equal(emparejarMLE('New York Red Bulls', { 'New York City': 1.2 }, { 'New York City': 0.1 }), null, 'New York Red Bulls no debe colisionar con New York City');
    assert.equal(emparejarMLE('Atlético Mineiro', { 'Atletico-MG': 1.1 }, { 'Atletico-MG': 0.2 }), 'Atletico-MG');
    assert.equal(emparejarMLE('Borussia Mönchengladbach', { "M'gladbach": 0.2 }, { "M'gladbach": 0.1 }), "M'gladbach");
    assert.equal(emparejarMLE('Caykur Rizespor', { Rizespor: -0.1 }, { Rizespor: -0.2 }), 'Rizespor');
});

test('11. Blindaje anti-trampa de cuotas y prioridad por tasa real de acierto +EV', () => {
    // 1) calibrarLambdasPreviaConTotales conserva ventaja fundamental (MLE + xG + forma) ante 1X2 trampa
    const trampaCal = VIVO.calibrarLambdasPreviaConTotales(
        { lambdaBaseL: 2.05, lambdaBaseV: 0.85, rho: -0.04, origenFuerza: 'MLE histórico + xG histórico ESPN' },
        { H: 2.35, D: 3.30, A: 2.95, lineaTotales: 2.5, Over: 1.90, Under: 1.90 }
    );
    assert.ok(
        trampaCal.lambdaBaseL - trampaCal.lambdaBaseV >= 0.35,
        `No debe copiar 100 pct la cuota 1X2 trampa: diff=${(trampaCal.lambdaBaseL - trampaCal.lambdaBaseV).toFixed(3)}`
    );

    // 2) detectarMovimientoCuotaContra cubre Hándicap Asiático (AH_L / AH_V) y BTTS_NO
    const movAh = VIVO.detectarMovimientoCuotaContra('AH_L_-0.5', {
        H: 1.85, A: 4.10, spreadLinea: -0.5, spreadLocal: 1.92,
        apertura: { H: 1.80, A: 4.20, spreadLinea: -0.5, spreadLocal: 1.62, spreadVisita: 2.25 }
    });
    assert.equal(movAh.contra, true, 'Subida brusca de cuota AH_L (-0.5) desde apertura debe vetar trampa');

    const movBttsNo = VIVO.detectarMovimientoCuotaContra('BTTS_NO', {
        bttsSi: 1.72, bttsNo: 2.15,
        apertura: { bttsSi: 2.05, bttsNo: 1.78 }
    });
    assert.equal(movBttsNo.contra, true, 'Subida brusca de BTTS_NO desde apertura debe vetar trampa');

    // 3) armador_tickets prioriza patas sólidas >= 58% en Ticket 1 sobre volados de 50-53%
    const mkP = (id, liga, clave, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `L_${id}` }, visitante: { nombre: `V_${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: `${clave}_${id}`, prob, cuotaMercado: cuota, ev } }
    });
    const tks = VIVO.construirTicketsPrevia([
        mkP('COIN_50', 'eng.1', 'OVER_2.5', 0.50, 2.10, 0.05),
        mkP('VOL_53', 'ger.1', 'OVER_2.75', 0.53, 2.00, 0.06),
        mkP('SOL_62', 'esp.1', 'DNB_L', 0.62, 1.72, 0.066),
        mkP('SOL_60', 'ita.1', 'L', 0.60, 1.78, 0.068)
    ], { evitarMismaFamilia: false }); // este test verifica prioridad, no correlación
    assert.ok(tks.length >= 1);
    const idsT1 = tks[0].patas.map(p => p.info.partidoId);
    assert.equal(idsT1.includes('COIN_50'), false, 'Pata prob 0.50 (< 0.52) no debe entrar al ticket');
    assert.equal(idsT1.includes('VOL_53'), false, 'Ticket 1 debe preferir patas sólidas >= 58% sobre volado de 53%');
    assert.deepEqual(idsT1.sort(), ['SOL_60', 'SOL_62']);
});

test('12. Estudio real de partidos previos y coherencia de cuota (previa y /radar en vivo)', () => {
    // 1) OVER 3.25 rechazado si el historial real por sede no respalda festivales de 3-4+ goles
    const selOver325Irreal = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'EST_O325_NO', ligaId: 'ger.2', ligaNombre: '2. Bundesliga',
            local: { nombre: 'Club A' }, visitante: { nombre: 'Club B' },
            cuotas: { H: 2.10, D: 3.40, A: 3.30, totalesPorLinea: { '3.25': { Over: 1.90, Under: 1.90 } } }
        },
        estado: {
            lambdaBaseL: 2.05, lambdaBaseV: 1.75,
            probs: { L: 0.45, E: 0.25, V: 0.30, '1X': 0.70, X2: 0.55, dnbL: 0.60, dnbV: 0.40, btts: 0.60, over15: 0.85, over25: 0.68, under25: 0.32 }
        },
        formaL: { pj: 10, gfMedio: 1.2, gcMedio: 1.1, tasaOver25: 0.40, tasaOver35: 0.10, tasaAnote: 0.70, splitCasa: { pj: 6, gf: 1.25, gc: 1.0, tasaOver25: 0.33, tasaOver35: 0.17, tasaAnote: 0.67 } },
        formaV: { pj: 10, gfMedio: 1.1, gcMedio: 1.2, tasaOver25: 0.40, tasaOver35: 0.10, tasaAnote: 0.60, splitFuera: { pj: 6, gf: 1.0, gc: 1.2, tasaOver25: 0.33, tasaOver35: 0.17, tasaAnote: 0.50 } }
    });
    assert.notEqual(selOver325Irreal.jugada?.clave, 'OVER_3.25', 'OVER 3.25 no debe elegirse si los partidos previos promedian ~2.2 goles');

    // 2) Visitante flojo fuera (0.75 GF / 0.85 PPG fuera) ante local sólido en casa (2.15 PPG) veta DNB_V / V
    const selVisitaDebil = VIVO.seleccionarJugadaPrevia({
        info: {
            partidoId: 'EST_VIS_NO', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            local: { nombre: 'Local Solido' }, visitante: { nombre: 'Visita Irreal' },
            cuotas: { H: 3.30, D: 3.30, A: 2.05 }
        },
        estado: {
            lambdaBaseL: 1.00, lambdaBaseV: 1.65,
            probs: { L: 0.24, E: 0.25, V: 0.51, '1X': 0.49, X2: 0.76, dnbL: 0.32, dnbV: 0.68, over15: 0.72, over25: 0.48, under25: 0.52, btts: 0.46 }
        },
        formaL: { pj: 10, gfMedio: 1.5, gcMedio: 0.8, splitCasa: { pj: 6, gf: 1.7, gc: 0.7, ppg: 2.17 } },
        formaV: { pj: 10, gfMedio: 1.3, gcMedio: 1.2, splitFuera: { pj: 6, gf: 0.75, gc: 1.5, ppg: 0.83 } }
    });
    assert.notEqual(selVisitaDebil.jugada?.clave, 'V');
    assert.notEqual(selVisitaDebil.jugada?.clave, 'DNB_V');

    // 3) En vivo (/radar): bloquea BTTS_SI si el equipo con 0 goles apenas anota fuera (30 pct) y lleva < 3 tiros al arco
    const estVivoBttsNo = VIVO.calcularEstadoEnVivo({
        minuto: 52, golesLocal: 1, golesVisita: 0,
        statsL: { shotsOnTarget: 4, totalShots: 10, wonCorners: 5, possessionPct: 58 },
        statsV: { shotsOnTarget: 2, totalShots: 4, wonCorners: 2, possessionPct: 42 },
        telemetriaDisponible: true, lambdaBaseL: 1.6, lambdaBaseV: 1.2, rho: -0.04
    });
    estVivoBttsNo.probs.btts = 0.62;
    estVivoBttsNo.probs.alMenosUnGolMas = 0.60;
    const selVivoBttsBloq = VIVO.seleccionarJugadaEnVivo({
        info: {
            partidoId: 'VIVO_COH_BTTS', ligaId: 'ita.1', ligaNombre: 'Serie A', minuto: 52, estado: "52'",
            esEnVivo: true, esFinal: false, telemetriaDisponible: true, calidadDatos: 'ALTA',
            local: { nombre: 'Local A', goles: 1, rojas: 0 }, visitante: { nombre: 'Visita Seca', goles: 0, rojas: 0 }
        },
        estado: estVivoBttsNo,
        formaL: { pj: 10, gfMedio: 1.6, gcMedio: 0.9, splitCasa: { pj: 6, tasaAnote: 0.83, tasaArcoCero: 0.50 } },
        formaV: { pj: 10, gfMedio: 0.8, gcMedio: 1.3, splitFuera: { pj: 6, tasaAnote: 0.33, gf: 0.50 } }
    });
    assert.notEqual(selVivoBttsBloq.jugada?.clave, 'BTTS_SI', 'No debe recomendar BTTS_SI si la visita anota solo 33 pct fuera y suma <3 al arco');
});

test('13. Proveedor único Xiaomi MiMo v2.6 Flash + motor IA en tiempo real (auditoría batch, cambio de candidato y veto seguro)', async () => {
    const LLM = require('./ia/llm_cliente');
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const cfg = LLM.cargarConfig();
    assert.equal(cfg.proveedor, 'mimo', 'El proveedor único debe ser Xiaomi MiMo');
    assert.equal(cfg.model, 'mimo-v2.6-flash', 'El modelo activo debe ser mimo-v2.6-flash');

    const payload = LLM.construirPayload('Analiza partido', '', cfg, { soloContextoDado: true });
    assert.equal(payload.model, 'mimo-v2.6-flash');
    assert.equal(payload.messages[0].role, 'system');

    const op1 = {
        info: { partidoId: 'IA_1', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'Sevilla' }, visitante: { nombre: 'Betis' }, cuotas: { H: 2.1, D: 3.3, A: 3.5 } },
        base: { lambdaBaseL: 1.5, lambdaBaseV: 1.1, origenFuerza: 'MLE + forma' },
        formaL: { pj: 8, gfMedio: 1.6, gcMedio: 1.0, tasaOver25: 0.5, tasaAnote: 0.75 },
        formaV: { pj: 8, gfMedio: 1.2, gcMedio: 1.3, tasaOver25: 0.5, tasaAnote: 0.65 },
        estado: { lambdaBaseL: 1.5, lambdaBaseV: 1.1 },
        seleccion: {
            operar: true,
            decision: 'JUGADA PRE-PARTIDO',
            scoreInterno: 0.71,
            jugada: { clave: 'OVER_2.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 2.5 Goles', prob: 0.56, cuotaMercado: 1.92, ev: 0.075 },
            candidatosTop: [
                { clave: 'OVER_2.5', tipo: 'TOTALES', jugadaLimpia: 'Más de 2.5 Goles', prob: 0.56, cuotaMercado: 1.92, ev: 0.075 },
                { clave: 'DNB_L', tipo: 'DNB', jugadaLimpia: 'Sevilla DNB', prob: 0.64, cuotaMercado: 1.65, ev: 0.056 }
            ],
            motivos: []
        }
    };
    const op2 = {
        info: { partidoId: 'IA_2', ligaId: 'tur.1', ligaNombre: 'Super Lig', local: { nombre: 'Club X' }, visitante: { nombre: 'Club Y' }, cuotas: { H: 2.4, D: 3.2, A: 3.0 } },
        base: { lambdaBaseL: 1.1, lambdaBaseV: 1.0 },
        formaL: { pj: 8, gfMedio: 0.9, gcMedio: 1.0 },
        formaV: { pj: 8, gfMedio: 0.8, gcMedio: 1.1 },
        estado: { lambdaBaseL: 1.1, lambdaBaseV: 1.0 },
        seleccion: {
            operar: true,
            decision: 'JUGADA PRE-PARTIDO',
            scoreInterno: 0.66,
            jugada: { clave: 'OVER_2.25', tipo: 'TOTALES', jugadaLimpia: 'Más de 2.25 Goles', prob: 0.54, cuotaMercado: 1.90, ev: 0.026 },
            candidatosTop: [
                { clave: 'OVER_2.25', tipo: 'TOTALES', jugadaLimpia: 'Más de 2.25 Goles', prob: 0.54, cuotaMercado: 1.90, ev: 0.026 }
            ],
            motivos: []
        }
    };

    const resIA = await IA_TR.auditarBatchPrevia([op1, op2], {
        responderOverride: async () => ({
            ok: true,
            texto: JSON.stringify({
                decisiones: [
                    { id: 'IA_1', operar: true, claveElegida: 'DNB_L', razon: 'Sevilla sólido en casa hace DNB más coherente que Over.' },
                    { id: 'IA_2', operar: false, claveElegida: null, razon: 'Ambos equipos promedian menos de 1 gol; trampa en Over.' }
                ]
            })
        })
    });
    assert.equal(resIA.length, 1, 'Debe vetar IA_2 y conservar IA_1');
    assert.equal(resIA[0].seleccion.jugada.clave, 'DNB_L', 'Debe cambiar al candidato real más sólido elegido por MiMo');
    assert.equal(op2.seleccion.operar, false);
    assert.equal(op2.seleccion.jugada, null);
});

test('14. Emparejamiento 5Dollar (Gladbach/Sønderjyske/Heidenheim), Ticket 2 sin repetidos y dossier árbitro/motivación', () => {
    const FD = VIVO.fiveDollar;
    const IA_TR = require('./ia/vivo/ia_tiempo_real');

    assert.equal(FD.coincideEquipo('Borussia Mönchengladbach', "M'gladbach"), true);
    assert.equal(FD.coincideEquipo('1. FC Heidenheim 1846', 'Heidenheim'), true);
    assert.equal(FD.coincideEquipo('Sønderjyske Fodbold', 'Sonderjyske'), true);
    assert.equal(FD.coincideEquipo('Arsenal', 'Chelsea'), false);

    // Con solo 3 patas reales no debe repetir partidos del Ticket 1 en Ticket 2 ni sacar Ticket 2 < 4.32
    const mkP = (id, liga, clave, prob, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `L_${id}` }, visitante: { nombre: `V_${id}` } },
        seleccion: { operar: true, scoreInterno: +(0.60 + ev).toFixed(4), jugada: { clave, jugadaLimpia: `${clave}_${id}`, prob, cuotaMercado: cuota, ev } }
    });
    const tks3 = VIVO.construirTicketsPrevia([
        mkP('A', 'esp.1', 'L', 0.62, 1.75, 0.085),
        mkP('B', 'ita.1', 'OVER_2.5', 0.60, 1.80, 0.08),
        mkP('C', 'ger.1', 'BTTS_SI', 0.59, 1.85, 0.09)
    ]);
    assert.equal(tks3.length, 1, 'Con 3 partidos no debe duplicar patas del Ticket 1 en Ticket 2');

    // Dossier IA incluye árbitro y motivación de tabla
    const dossier = IA_TR.construirDossierTiempoReal({
        info: {
            partidoId: 'DOSS_1', ligaId: 'esp.1', ligaNombre: 'LaLiga',
            arbitro: 'Mateu Lahoz',
            tabla: { local: { rank: 2, points: 54 }, visita: { rank: 3, points: 52 }, motivacion: 'Duelo directo de zona alta' },
            local: { nombre: 'Barcelona' }, visitante: { nombre: 'Atlético' }
        },
        estado: { lambdaBaseL: 1.7, lambdaBaseV: 1.2 },
        seleccion: { operar: true, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', prob: 0.58, cuotaMercado: 1.85, ev: 0.07 } }
    }, false);
    assert.equal(dossier.arbitro, 'Mateu Lahoz');
    assert.equal(dossier.tabla.motivacion, 'Duelo directo de zona alta');
});

test('15. FotMob parser (árbitro/tarjetas, bajas previas y xG en vivo), extraerBajasDesdeFotMob y dossier enriquecido', () => {
    const FM = VIVO.fotmob;
    const IA_TR = require('./ia/vivo/ia_tiempo_real');

    const mockRaw = {
        general: { matchId: 4999999 },
        content: {
            matchFacts: {
                infoBox: {
                    Referee: {
                        text: 'Felix Zwayer',
                        stats: [
                            { type: 'matches', value: 18 },
                            { type: 'yellowCards', value: 4.83, average: 4.10, averageType: 'higher' },
                            { type: 'redCards', value: 4 },
                            { type: 'penalties', value: 6 },
                            { type: 'fouls', value: 23.4 }
                        ]
                    }
                },
                insights: [
                    { text: 'Bremen ha marcado en 6 de sus últimos 7 partidos.' },
                    { text: 'Gladbach encajó gol en sus últimas 5 salidas.' }
                ]
            },
            lineup: {
                lineupType: 'expected',
                homeTeam: {
                    unavailable: [
                        { name: 'Marvin Ducksch', unavailability: { type: 'injury' } },
                        { name: 'Mitchell Weiser', unavailability: { type: 'suspended' } }
                    ]
                },
                awayTeam: {
                    unavailable: [{ name: 'Tim Kleindienst', unavailability: { type: 'injury' } }]
                }
            },
            stats: {
                Periods: {
                    All: {
                        stats: [
                            {
                                title: 'Top stats',
                                stats: [
                                    { key: 'expected_goals', stats: ['1.74', '0.92'] },
                                    { key: 'touches_opp_box', stats: [24, 14] },
                                    { key: 'ShotsOnTarget', stats: [6, 3] },
                                    { key: 'total_shots', stats: [15, 9] },
                                    { key: 'big_chance', stats: [3, 1] }
                                ]
                            }
                        ]
                    }
                }
            }
        }
    };

    const fm = FM.parsearEstadisticasFotMob(mockRaw);
    assert.equal(fm.matchId, '4999999');
    assert.equal(fm.arbitro.nombre, 'Felix Zwayer');
    assert.equal(fm.arbitro.amarillasPorPartido, 4.83);
    assert.equal(fm.arbitro.penalesTotales, 6);
    assert.equal(fm.unavailableL.length, 2);
    assert.equal(fm.unavailableV.length, 1);
    assert.equal(fm.liveStats.xgL, 1.74);
    assert.equal(fm.liveStats.touchesBoxL, 24);
    assert.equal(fm.insights.length, 2);

    const pL = {
        equipo: 'Werder Bremen', pj: 20, xGF: 1.5, xGA: 1.1,
        jugadores: [
            { nombre: 'Marvin Ducksch', pos: 'F', rol: 'ESTRELLA', peso: 1.0, contribGol: 0.38, esEstrella: true, esArqueroTitular: false },
            { nombre: 'Mitchell Weiser', pos: 'D', rol: 'TITULAR', peso: 0.55, contribGol: 0.14, esEstrella: false, esArqueroTitular: false },
            { nombre: 'Michael Zetterer', pos: 'G', rol: 'ARQUERO_TITULAR', peso: 0.90, contribGol: 0, esEstrella: false, esArqueroTitular: true }
        ]
    };
    const pV = {
        equipo: 'Mönchengladbach', pj: 20, xGF: 1.3, xGA: 1.4,
        jugadores: [
            { nombre: 'Tim Kleindienst', pos: 'F', rol: 'ESTRELLA', peso: 1.0, contribGol: 0.42, esEstrella: true, esArqueroTitular: false },
            { nombre: 'Jonas Omlin', pos: 'G', rol: 'ARQUERO_TITULAR', peso: 0.90, contribGol: 0, esEstrella: false, esArqueroTitular: true }
        ]
    };
    const imp = VIVO.plantillaXG.extraerBajasDesdeFotMob(fm.unavailableL, fm.unavailableV, pL, pV);
    assert.equal(imp.origen, 'FOTMOB');
    assert.ok(imp.bajasL.some(b => /ducksch/i.test(b.nombre)));
    assert.ok(imp.L.estrellasFuera.some(n => /ducksch/i.test(n)));
    assert.ok(imp.L.factorAtaque < 1.0, 'Baja de Ducksch debe reducir factorAtaque local');

    const dossier = IA_TR.construirDossierTiempoReal({
        info: {
            partidoId: 'FM_DOSS', ligaId: 'ger.1', ligaNombre: 'Bundesliga',
            arbitro: fm.arbitro.nombre,
            arbitroStats: fm.arbitro,
            bajasFotMob: { L: fm.unavailableL, V: fm.unavailableV },
            fotmobInsights: fm.insights,
            impactoLesiones: imp,
            local: { nombre: 'Werder Bremen' }, visitante: { nombre: 'Mönchengladbach' }
        },
        estado: { lambdaBaseL: 1.5, lambdaBaseV: 1.1 },
        seleccion: { operar: true, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', prob: 0.58, cuotaMercado: 1.85, ev: 0.07 } }
    }, false);
    assert.equal(dossier.arbitroStats.amarillasPorPartido, 4.83);
    assert.equal(dossier.insights.length, 2);
    assert.equal(dossier.bajas.totalBajasL, 2);
});

test('FotMob parser: extrae xGOT, shots_in_box, big_chance_missed y opposition_half_passes (null si faltan)', () => {
    const FM = VIVO.fotmob;
    const mkRaw = (withNew) => ({
        general: { matchId: 5000001 },
        content: {
            matchFacts: { infoBox: {}, insights: [] },
            lineup: { lineupType: 'live', homeTeam: {}, awayTeam: {} },
            stats: {
                Periods: {
                    All: {
                        stats: [
                            {
                                title: 'Top stats',
                                stats: [
                                    { key: 'expected_goals', stats: ['1.20', '0.80'] },
                                    { key: 'touches_opp_box', stats: [30, 18] },
                                    { key: 'ShotsOnTarget', stats: [5, 2] },
                                    { key: 'total_shots', stats: [12, 8] },
                                    { key: 'big_chance', stats: [2, 1] },
                                    ...(withNew ? [
                                        { key: 'expected_goals_on_target', stats: ['0.90', '0.50'] },
                                        { key: 'shots_inside_box', stats: [8, 5] },
                                        { key: 'big_chance_missed_title', stats: [1, 1] },
                                        { key: 'opposition_half_passes', stats: [200, 120] }
                                    ] : [])
                                ]
                            }
                        ]
                    }
                }
            }
        }
    });
    const full = FM.parsearEstadisticasFotMob(mkRaw(true));
    // los 5 pares viejos intactos
    assert.equal(full.liveStats.xgL, 1.20);
    assert.equal(full.liveStats.touchesBoxL, 30);
    assert.equal(full.liveStats.sotL, 5);
    assert.equal(full.liveStats.shotsL, 12);
    assert.equal(full.liveStats.bigChancesL, 2);
    // los 4 pares nuevos
    assert.equal(full.liveStats.xgotL, 0.90);
    assert.equal(full.liveStats.xgotV, 0.50);
    assert.equal(full.liveStats.shotsInBoxL, 8);
    assert.equal(full.liveStats.shotsInBoxV, 5);
    assert.equal(full.liveStats.bigChancesMissedL, 1);
    assert.equal(full.liveStats.bigChancesMissedV, 1);
    assert.equal(full.liveStats.oppHalfPassesL, 200);
    assert.equal(full.liveStats.oppHalfPassesV, 120);
    // si faltan, null (nunca NaN ni 0 inventado)
    const partial = FM.parsearEstadisticasFotMob(mkRaw(false));
    assert.equal(partial.liveStats.xgotL, null);
    assert.equal(partial.liveStats.shotsInBoxL, null);
    assert.equal(partial.liveStats.bigChancesMissedL, null);
    assert.equal(partial.liveStats.oppHalfPassesL, null);
});

test('16. Auditoría completa IA (Propuestas 1+2+3): registro vetos/cambios/aprobadas, thinking final, cierre real y memoria en prompt', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const AUD_IA = VIVO.auditoriaIA;
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const dbMem = new DatabaseSync(':memory:');
    AUD_IA.asegurarTablaDecisionesIA(dbMem);

    const mkCandOp = (id, liga, clave, cuota, ev) => ({
        info: { partidoId: id, ligaId: liga, ligaNombre: liga, local: { nombre: `Loc_${id}`, goles: 0 }, visitante: { nombre: `Vis_${id}`, goles: 0 }, cuotas: { H: 2.0, D: 3.3, A: 3.6 } },
        base: { lambdaBaseL: 1.5, lambdaBaseV: 1.1 },
        formaL: { pj: 8, gfMedio: 1.5, gcMedio: 1.0 },
        formaV: { pj: 8, gfMedio: 1.1, gcMedio: 1.3 },
        estado: { lambdaBaseL: 1.5, lambdaBaseV: 1.1 },
        seleccion: {
            operar: true,
            decision: 'JUGADA PRE-PARTIDO',
            scoreInterno: 0.72,
            jugada: { clave, tipo: 'MERC', jugadaLimpia: `${clave}_${id}`, prob: 0.58, cuotaMercado: cuota, ev },
            candidatosTop: [
                { clave, tipo: 'MERC', jugadaLimpia: `${clave}_${id}`, prob: 0.58, cuotaMercado: cuota, ev },
                { clave: 'DNB_L', tipo: 'DNB', jugadaLimpia: `Loc_${id} DNB`, prob: 0.65, cuotaMercado: 1.62, ev: 0.053 }
            ],
            motivos: []
        }
    });

    // Propuesta 2: Auditoría completa SIN recorte de tokens (sinThinking: false, maxTokens: 8192) tanto en previa como en vivo
    const llamadas = [];
    const opA = mkCandOp('M1', 'esp.1', 'OVER_2.5', 1.90, 0.09); // Cambia a DNB_L con thinking completo
    const opB = mkCandOp('M2', 'ita.1', 'BTTS_SI', 1.85, 0.07);  // Veta tras thinking completo
    const opC = mkCandOp('M3', 'ger.1', 'OVER_2.5', 1.80, 0.05); // Veta tras thinking completo

    const finales = await IA_TR.auditarBatchPrevia([opA, opB, opC], {
        dbOverride: dbMem,
        registrarOficial: true,
        memoriaOverride: null,
        responderOverride: async (prompt, opts) => {
            llamadas.push({ sinThinking: opts.sinThinking, maxTokens: opts.maxTokens, prompt });
            return {
                ok: true,
                texto: JSON.stringify({
                    decisiones: [
                        { id: 'M1', operar: true, claveElegida: 'DNB_L', razon: 'Thinking completo confirma DNB local por solidez en casa.' },
                        { id: 'M2', operar: false, claveElegida: null, razon: 'Thinking completo detecta trampa BTTS por bajas clave.' },
                        { id: 'M3', operar: false, claveElegida: null, razon: 'Sin producción ofensiva suficiente para Over.' }
                    ]
                })
            };
        }
    });

    assert.equal(llamadas.length, 1);
    assert.equal(llamadas[0].sinThinking, false, 'Nunca desactivar thinking al analizar/predecir');
    assert.equal(llamadas[0].maxTokens, 16384, ' maxTokens completo (16384) al analizar/predecir');
    assert.equal(finales.length, 1);
    assert.equal(finales[0].info.partidoId, 'M1');
    assert.equal(finales[0].seleccion.jugada.clave, 'DNB_L');
    assert.equal(finales[0].seleccion.thinkingActivo, true);

    // También en vivo (auditarBatchVivo): thinking completo y maxTokens 8192
    let vivoOpts = null;
    await IA_TR.auditarBatchVivo([mkCandOp('MV1', 'esp.1', 'OVER_2.5', 1.95, 0.08)], {
        dbOverride: dbMem,
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async (_p, opts) => {
            vivoOpts = opts;
            return { ok: true, texto: JSON.stringify({ decisiones: [{ id: 'MV1', operar: true, claveElegida: 'OVER_2.5', razon: 'Ritmo real en vivo.' }] }) };
        }
    });
    // Cirugía de latencia (2026-11-28): en vivo sin thinking y tope compacto;
    // previa y ticket conservan thinking completo (asserts de arriba sin cambios).
    assert.equal(vivoOpts.sinThinking, true, 'En vivo se corta el thinking extendido');
    assert.equal(vivoOpts.maxTokens, 4096, 'En vivo tope compacto de respuesta');

    // Propuesta 1: Cierre real -> M1 (2-0: DNB_L ganó +0.62u vs OVER_2.5 perdió -1.0u => CAMBIO acertado +1.62u),
    // M2 (1-0: BTTS_SI vetado perdió => VETO acertado +1.0u), M3 (2-2: OVER_2.5 vetado ganó => VETO fallado -0.80u)
    assert.equal(AUD_IA.cerrarDecisionesPartido({ partidoId: 'M1', gL: 2, gV: 0 }, dbMem), 1);
    assert.equal(AUD_IA.cerrarDecisionesPartido({ partidoId: 'M2', gL: 1, gV: 0 }, dbMem), 1);
    assert.equal(AUD_IA.cerrarDecisionesPartido({ partidoId: 'M3', gL: 2, gV: 2 }, dbMem), 1);

    // Añadir 4 decisiones más cerradas sobre OVER_2.5 para superar minGlobal=5 y minPatron=5 en Propuesta 3
    for (let i = 4; i <= 7; i++) {
        const opExtra = mkCandOp(`M${i}`, 'eng.1', 'OVER_2.5', 2.00, 0.08);
        const decE = { id: `M${i}`, operar: false, claveElegida: null, razon: 'Veto defensivo' };
        IA_TR.aplicarDecisionIA(opExtra, decE, false);
        AUD_IA.registrarDecisionIA(opExtra, { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', cuotaMercado: 2.00, prob: 0.55 }, decE, {
            esEnVivo: false, thinkingActivo: false, registrarOficial: true, dbOverride: dbMem
        });
        AUD_IA.cerrarDecisionesPartido({ partidoId: `M${i}`, gL: 1, gV: 0 }, dbMem);
    }

    const resAud = AUD_IA.obtenerResumenAuditoriaIA(dbMem);
    assert.equal(resAud.vetos.resueltos, 6);
    assert.equal(resAud.vetos.acertados, 5);
    assert.equal(resAud.cambios.resueltos, 1);
    assert.equal(resAud.cambios.acertados, 1);
    assert.ok(resAud.vetos.unidadesSalvadas > 4.0, 'Unidades salvadas netas positivas');

    // Propuesta 3: Memoria generada e inyectada en consultarVeredictoBatchIA
    const mem = AUD_IA.generarMemoriaParaPrompt(dbMem, { minGlobal: 5, minPatron: 5 });
    assert.ok(mem && mem.vetos && mem.patronesConMuestra.length >= 1);

    let promptConMemoria = '';
    await IA_TR.evaluarPartidoIndividualIA(mkCandOp('M7', 'esp.1', 'OVER_2.5', 1.95, 0.08), {
        esEnVivo: false,
        memoriaOverride: mem,
        registrarOficial: false,
        responderOverride: async (prompt, opts) => {
            promptConMemoria = prompt;
            assert.equal(opts.sinThinking, false, 'Individual pre-partido debe activar thinking profundo');
            return { ok: true, texto: JSON.stringify({ decisiones: [{ id: 'M7', operar: true, claveElegida: 'OVER_2.5', razon: 'Aprobado.' }] }) };
        }
    });
    assert.ok(promptConMemoria.includes('"memoriaIA"'), 'Debe inyectar memoriaIA en el payload de MiMo');

    // Reintento automático ante fallo transitorio + auditarTicketManual sin cap de 9000ms
    let intentosRetry = 0;
    const opRetry = mkCandOp('MR1', 'esp.1', 'OVER_2.5', 1.90, 0.08);
    let ticketTimeoutVisto = 0;
    const retryOk = await IA_TR.auditarTicketManual([{ analisis: opRetry, esVivoPata: false }], {
        dbOverride: dbMem,
        registrarOficial: true,
        memoriaOverride: null,
        responderOverride: async (_p, opts) => {
            intentosRetry++;
            ticketTimeoutVisto = opts;
            if (intentosRetry === 1) return { ok: false, texto: null, motivo: 'HTTP 502 error temporal de gateway' };
            return {
                ok: true,
                texto: JSON.stringify({ decisiones: [{ id: 'MR1', operar: false, claveElegida: null, razon: 'Veto tras reintento en ticket manual.' }] })
            };
        }
    });
    assert.equal(retryOk, true, 'Debe recuperarse al segundo intento ante fallo transitorio');
    assert.equal(intentosRetry, 2);
    assert.equal(ticketTimeoutVisto.sinTimeout, true, '/ticket manual debe esperar a MiMo sin límite');
    assert.equal(ticketTimeoutVisto.sinThinking, false, '/ticket manual siempre con thinking');
    assert.equal(opRetry.seleccion.operar, false);
});

test('17. CLV en decisiones_ia, criterio pre-registrado, HTTP 429 cooldown, guard post-thinking vivo y aviso fallo IA', async () => {
    const fs = require('fs');
    const path = require('path');
    const { DatabaseSync } = require('node:sqlite');
    const AUD_IA = VIVO.auditoriaIA;
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const SEL_VIVO = require('./ia/vivo/selector_vivo');
    const LLM = require('./ia/llm_cliente');

    const dbMem = new DatabaseSync(':memory:');
    AUD_IA.asegurarTablaDecisionesIA(dbMem);

    // 1) CLV en decisiones_ia al cerrar partido con cuotasCierre
    const opClv = {
        info: { partidoId: 'CLV1', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'Getafe', goles: 0 }, visitante: { nombre: 'Osasuna', goles: 0 }, cuotas: { H: 2.0 } },
        estado: { minuto: 0 },
        seleccion: { operar: true, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', prob: 0.56, cuotaMercado: 1.95, ev: 0.092 } }
    };
    AUD_IA.registrarDecisionIA(opClv, opClv.seleccion.jugada, { id: 'CLV1', operar: true, claveElegida: 'OVER_2.5', razon: 'Valor real.' }, {
        esEnVivo: false, thinkingActivo: true, registrarOficial: true, dbOverride: dbMem
    });
    const cerr = AUD_IA.cerrarDecisionesPartido({
        partidoId: 'CLV1', gL: 2, gV: 1,
        cuotasCierre: { lineaTotales: 2.5, Over: 1.75, Under: 2.15 }
    }, dbMem);
    assert.equal(cerr, 1);
    const resClv = AUD_IA.obtenerResumenAuditoriaIA(dbMem);
    assert.ok(resClv.aprobadas.clvAvg > 10, 'CLV de cuota 1.95 vs cierre 1.75 debe ser > +10%');
    assert.equal(resClv.criterio.estado, 'RECOLECTANDO_MUESTRA');

    // Criterio pre-registrado: retiro <45% o unidades<0 con n>=50 vs validación >=55% y u>0
    assert.equal(AUD_IA.evaluarCriterioIA({ totalCerradas: 55, vetos: { resueltos: 55, pctAcierto: 41.8, unidadesSalvadas: -4.2 }, cambios: { unidadesDelta: 0 } }).estado, 'QUITAR_O_AFLOJAR_IA');
    assert.equal(AUD_IA.evaluarCriterioIA({ totalCerradas: 60, vetos: { resueltos: 52, pctAcierto: 61.5, unidadesSalvadas: 6.4 }, cambios: { unidadesDelta: 0.5 } }).estado, 'MANTENER_CAPA_IA');

    // 2) Guard post-thinking vivo: invalida si precio cae >10% o cambia marcador; preserva si variación mínima
    const mkVivo = (id, cuota) => ({
        info: { partidoId: id, local: { nombre: 'L', goles: 1 }, visitante: { nombre: 'V', goles: 0 } },
        estado: { minuto: 65, golesActuales: 1, probs: { alMenosUnGolMas: 0.72, over15: 0.72, under15: 0.28 } },
        seleccion: { operar: true, decision: 'JUGADA EN VIVO', motivos: [], jugada: { clave: 'OVER_1.5', probBruta: 0.72, cuotaMercado: cuota, cuotaEsLive: true, ev: 0.25 } }
    });
    const opCrash = mkVivo('VG1', 1.90);
    const opGol = mkVivo('VG2', 1.85);
    const opOk = mkVivo('VG3', 1.85);
    const filtradas = await SEL_VIVO.revalidarCuotasPostThinkingVivo([opCrash, opGol, opOk], {
        resumenRevalidacionFn: async (pid) => {
            if (pid === 'VG1') return { esEnVivo: true, esFinal: false, minuto: 66, local: { goles: 1 }, visitante: { goles: 0 }, cuotas: { live: { lineaTotales: 1.5, Over: 1.48, Under: 2.60 } } };
            if (pid === 'VG2') return { esEnVivo: true, esFinal: false, minuto: 66, local: { goles: 2 }, visitante: { goles: 0 }, cuotas: { live: { lineaTotales: 2.5, Over: 1.90, Under: 1.90 } } };
            return { esEnVivo: true, esFinal: false, minuto: 66, local: { goles: 1 }, visitante: { goles: 0 }, cuotas: { live: { lineaTotales: 1.5, Over: 1.80, Under: 2.00 } } };
        }
    });
    assert.equal(opCrash.seleccion.operar, false, 'Debe invalidar caída >10% de cuota');
    assert.equal(opGol.seleccion.operar, false, 'Debe invalidar si cayó gol tras thinking');
    assert.equal(filtradas.length, 1);
    assert.equal(filtradas[0].info.partidoId, 'VG3');
    assert.equal(filtradas[0].seleccion.jugada.cuotaMercado, 1.80);

    // 3) Aviso iaFallo cuando MiMo falla tras reintento
    const opFallo = {
        info: { partidoId: 'FAIL1', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'A' }, visitante: { nombre: 'B' }, cuotas: { H: 2.1, D: 3.3, A: 3.4 } },
        base: { lambdaBaseL: 1.4, lambdaBaseV: 1.0 }, formaL: { pj: 8 }, formaV: { pj: 8 }, estado: { lambdaBaseL: 1.4, lambdaBaseV: 1.0 },
        seleccion: { operar: true, jugada: { clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', prob: 0.56, cuotaMercado: 1.90, ev: 0.064 }, candidatosTop: [{ clave: 'OVER_2.5', jugadaLimpia: 'Más de 2.5', prob: 0.56, cuotaMercado: 1.90, ev: 0.064 }] }
    };
    await IA_TR.auditarBatchPrevia([opFallo], {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async () => ({ ok: false, motivo: 'HTTP 429 rate-limit de mimo (cooldown 60s)' })
    });
    assert.equal(opFallo.seleccion.iaFallo, true, 'Debe marcar iaFallo para avisar al usuario');
    assert.ok(/429/.test(opFallo.seleccion.iaFalloMotivo));

    // 4) Circuito 429 temporal en llm_cliente.js (restaurando ledger original)
    const ledgerPath = process.env.MIMO_LEDGER_PATH || path.join(__dirname, 'ia', 'consumo_tokens.json');
    const prevLedger = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : null;
    try {
        LLM.registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_RATE_LIMIT', status: 429, cooldownHastaMs: Date.now() + 30000, ok: false });
        assert.equal(LLM.circuitoAbierto(), true, 'Debe abrir circuito temporal ante HTTP 429 vigente');
        LLM.registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_RATE_LIMIT', status: 429, cooldownHastaMs: Date.now() - 1000, ok: false });
        assert.equal(LLM.circuitoAbierto(), false, 'Debe cerrar circuito cuando expira cooldown 429');
    } finally {
        if (prevLedger === null) { try { fs.unlinkSync(ledgerPath); } catch (_) {} }
        else fs.writeFileSync(ledgerPath, prevLedger, 'utf8');
    }
});

test('18. Correcciones auditoría: CLV solo PREVIA (nunca VIVO), aviso con circuito abierto/sin clave y piso >=20 vetos en criterio', async () => {
    const fs = require('fs');
    const path = require('path');
    const { DatabaseSync } = require('node:sqlite');
    const AUD_IA = VIVO.auditoriaIA;
    const IA_TR = require('./ia/vivo/ia_tiempo_real');
    const LLM = require('./ia/llm_cliente');
    const dbMem = new DatabaseSync(':memory:');
    AUD_IA.asegurarTablaDecisionesIA(dbMem);

    // 1) Fila VIVO cerrada con cuota_cierre NO debe generar clv_elegida_pct ni contaminar iaClvAprobadasPct
    const opVivo = {
        info: { partidoId: 'VIVO_CLV', ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'A', goles: 1 }, visitante: { nombre: 'B', goles: 0 }, cuotas: { H: 1.8 } },
        estado: { minuto: 30 },
        seleccion: { operar: true, jugada: { clave: 'L', jugadaLimpia: 'Gana A', prob: 0.65, cuotaMercado: 2.00, ev: 0.30 } }
    };
    AUD_IA.registrarDecisionIA(opVivo, opVivo.seleccion.jugada, { id: 'VIVO_CLV', operar: true, claveElegida: 'L', razon: 'Local domina.' }, {
        esEnVivo: true, thinkingActivo: true, registrarOficial: true, dbOverride: dbMem
    });
    AUD_IA.cerrarDecisionesPartido({
        partidoId: 'VIVO_CLV', gL: 2, gV: 0,
        cuotasCierre: { H: 1.80, D: 3.50, A: 4.50 }
    }, dbMem);
    const filaVivo = dbMem.prepare(`SELECT cuota_cierre_elegida, clv_elegida_pct, clv_original_pct FROM decisiones_ia WHERE partido_id = 'VIVO_CLV'`).get();
    assert.equal(filaVivo.cuota_cierre_elegida, null);
    assert.equal(filaVivo.clv_elegida_pct, null);
    assert.equal(filaVivo.clv_original_pct, null);
    assert.equal(AUD_IA.obtenerResumenAuditoriaIA(dbMem).aprobadas.clvAvg, null, 'VIVO no debe contaminar CLV promedio');

    // 2) Aviso iaFallo cuando circuito está abierto (429 cooldown vs 401/402) o falta apiKey
    const mkOp = (id) => ({
        info: { partidoId: id, ligaId: 'esp.1', ligaNombre: 'LaLiga', local: { nombre: 'L' }, visitante: { nombre: 'V' }, cuotas: { H: 2.0, D: 3.4, A: 3.6 } },
        base: { lambdaBaseL: 1.4, lambdaBaseV: 1.0 }, formaL: { pj: 8 }, formaV: { pj: 8 }, estado: { lambdaBaseL: 1.4, lambdaBaseV: 1.0 },
        seleccion: { operar: true, jugada: { clave: 'L', jugadaLimpia: 'Gana L', prob: 0.56, cuotaMercado: 2.0, ev: 0.12 }, candidatosTop: [{ clave: 'L', jugadaLimpia: 'Gana L', prob: 0.56, cuotaMercado: 2.0, ev: 0.12 }] }
    });

    const opSinClave = mkOp('SC1');
    await IA_TR.auditarBatchPrevia([opSinClave], {
        registrarOficial: false,
        configOverride: { activo: true, apiKey: null }
    });
    assert.equal(opSinClave.seleccion.iaFallo, true);
    assert.match(opSinClave.seleccion.iaFalloMotivo, /MIMO_API_KEY|clave/i);

    const ledgerPath = process.env.MIMO_LEDGER_PATH || path.join(__dirname, 'ia', 'consumo_tokens.json');
    const prevLedger = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : null;
    try {
        LLM.registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_RATE_LIMIT', status: 429, cooldownHastaMs: Date.now() + 45000, ok: false });
        const op429 = mkOp('C429');
        await IA_TR.auditarBatchVivo([op429], {
            registrarOficial: false,
            configOverride: { activo: true, apiKey: 'test-key' }
        });
        assert.equal(op429.seleccion.iaFallo, true);
        assert.match(op429.seleccion.iaFalloMotivo, /429/);

        LLM.registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_HTTP', status: 402, ok: false });
        const op402 = mkOp('C402');
        await IA_TR.evaluarPartidoIndividualIA(op402, {
            registrarOficial: false,
            configOverride: { activo: true, apiKey: 'test-key' }
        });
        assert.equal(op402.seleccion.iaFallo, true);
        assert.match(op402.seleccion.iaFalloMotivo, /402/);
    } finally {
        if (prevLedger === null) { try { fs.unlinkSync(ledgerPath); } catch (_) {} }
        else fs.writeFileSync(ledgerPath, prevLedger, 'utf8');
    }

    // 3) Criterio con 100 decisiones, solo 3 vetos (33.3%) y +2.5u netas NO debe disparar QUITAR_O_AFLOJAR_IA
    const critPocoVeto = AUD_IA.evaluarCriterioIA({
        totalCerradas: 100,
        vetos: { resueltos: 3, pctAcierto: 33.3, unidadesSalvadas: 2.5 },
        cambios: { unidadesDelta: 0 }
    });
    assert.equal(critPocoVeto.estado, 'NEUTRAL_SEGUIMIENTO');
    assert.equal(critPocoVeto.soloDiagnostico, true);

    const critVeinteVetos = AUD_IA.evaluarCriterioIA({
        totalCerradas: 100,
        vetos: { resueltos: 20, pctAcierto: 40.0, unidadesSalvadas: 1.0 },
        cambios: { unidadesDelta: 0 }
    });
    assert.equal(critVeinteVetos.estado, 'QUITAR_O_AFLOJAR_IA');

    // 4) Siempre con thinking y SIN límite de tiempo (espera a MiMo); ante error de red no se reintenta en bucle; sublotes paralelos (6 partidos -> 4+2)
    let intentosTimeout = 0;
    const llamadasTO = [];
    const opTO = mkOp('TO1');
    await IA_TR.auditarBatchPrevia([opTO], {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async (_p, o) => {
            intentosTimeout++;
            llamadasTO.push(o);
            return { ok: false, texto: null, motivo: 'No se pudo conectar con MiMo: The operation was aborted due to timeout' };
        }
    });
    assert.equal(intentosTimeout, 1, 'No debe reintentar en bucle');
    assert.equal(llamadasTO[0].sinThinking, false, 'Siempre con thinking');
    assert.equal(llamadasTO[0].sinTimeout, true, 'Debe esperar a MiMo sin límite');
    assert.equal(opTO.seleccion.iaFallo, true);

    // 4b) Cobertura TOTAL: MiMo analiza los 8 partidos (se eliminó el tope de 6), en sublotes de <=3
    const lote8 = [1, 2, 3, 4, 5, 6, 7, 8].map(i => mkOp(`L8_${i}`));
    const tamanosVivo = [];
    const salida8 = await IA_TR.auditarBatchVivo(lote8, {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async (p) => {
            const parsed = JSON.parse(p.slice(p.indexOf('{')));
            tamanosVivo.push(parsed.partidos.length);
            return { ok: true, texto: JSON.stringify({ decisiones: parsed.partidos.map(x => ({ id: x.id, operar: true, claveElegida: null, razon: 'Coherente con cancha.' })) }) };
        }
    });
    const porId = id => salida8.find(o => o.info.partidoId === id);
    assert.ok(!porId('L8_1').seleccion.iaFallo, 'Las revisadas no llevan aviso');
    assert.ok(salida8.length >= 6, 'MiMo debe cubrir TODOS los partidos (sin tope de 6)');
    assert.ok(!porId('L8_7').seleccion.iaFallo, 'El partido 7 también debe ser analizado');
    assert.ok(tamanosVivo.every(n => n <= 3), `Sublotes de 3 como máximo: ${tamanosVivo.join(',')}`);

    const lote6 = [1, 2, 3, 4, 5, 6].map(i => mkOp(`SUB_${i}`));
    const tamanosSublotes = [];
    const resSub = await IA_TR.auditarBatchPrevia(lote6, {
        registrarOficial: false,
        memoriaOverride: null,
        responderOverride: async (prompt) => {
            const parsed = JSON.parse(prompt.slice(prompt.indexOf('{')));
            tamanosSublotes.push(parsed.partidos.length);
            return {
                ok: true,
                texto: JSON.stringify({
                    decisiones: parsed.partidos.map(p => ({ id: p.id, operar: true, claveElegida: 'L', razon: 'Aprobado sublote.' }))
                })
            };
        }
    });
    assert.deepEqual(tamanosSublotes.sort((a, b) => b - a), [3, 3], 'Lote de 6 previa debe dividirse en sublotes de max 3 (plan Fase 3)');
    assert.equal(resSub.length, 6);

    // 5) Guardas null != 0 en auditoria_ia, previa_aprendizaje y armador_tickets
    const PREV_AP = require('./ia/previa_aprendizaje');
    const ARM = require('./ia/vivo/armador_tickets');
    assert.equal(PREV_AP.resumenPreviaAuditoria(5, dbMem).clvMedioPct, null, 'Sin datos CLV previa debe ser null, no 0');
    const opHT = mkOp('HT_NULL');
    opHT.seleccion.jugada = { clave: 'HT_OVER_0.5', jugadaLimpia: 'Más de 0.5 Goles (1T)', prob: 0.68, cuotaMercado: 1.50 };
    AUD_IA.registrarDecisionIA(opHT, opHT.seleccion.jugada, { id: 'HT_NULL', operar: true, claveElegida: 'HT_OVER_0.5', razon: '1T.' }, {
        esEnVivo: false, thinkingActivo: true, registrarOficial: true, dbOverride: dbMem
    });
    AUD_IA.cerrarDecisionesPartido({ partidoId: 'HT_NULL', gL: 2, gV: 1, gL_HT: null, gV_HT: null }, dbMem);
    const fHT = dbMem.prepare(`SELECT goles_l_ht, outcome_elegida FROM decisiones_ia WHERE partido_id = 'HT_NULL'`).get();
    assert.equal(fHT.goles_l_ht, null, 'gL_HT null no debe convertirse en 0');
    assert.equal(fHT.outcome_elegida, 'PUSH', 'Mercado 1T sin marcador HT real debe quedar PUSH, no perder 0-0');
    assert.ok(ARM.extraerEvPata({ seleccion: { jugada: { cuotaMercado: 2.0, prob: 0.60, ev: null } } }) > 0.19, 'ev null debe calcularse desde prob*cuota-1, no quedar en 0');
});
