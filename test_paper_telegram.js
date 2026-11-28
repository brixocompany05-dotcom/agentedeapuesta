'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const PT = require('./ia/paper_telegram');
const AF = require('./analitica_futbol');

test('paper estado muestra pre-partido y live', () => {
    const txt = PT.formatearEstado(
        { decisiones: 9, conJugada: 3, pendientes: 3, resueltas: 0 },
        { decisiones: 0, resueltas: 0 }
    );
    assert.match(txt, /PAPER TRADING/);
    assert.match(txt, /9 decisiones/);
    assert.match(txt, /3 jugadas/);
    assert.match(txt, /Gate cerrado/);
});

test('paper lista muestra jugadas, resultado y veto', () => {
    const txt = PT.formatearLista([
        {
            local: 'Málaga', visita: 'Athletic', final: { clave: 'OVER_2.5', jugada: 'Más de 2.5 Goles', cuota: 1.83 },
            resultado: { estado: 'GANADA', profit: 0.83 }, ia: { aplicada: true }
        },
        {
            local: 'Betis', visita: 'Rayo', final: null, ia: { razon: 'EV negativo' }
        }
    ], []);
    assert.match(txt, /Málaga vs Athletic/);
    assert.match(txt, /GANADA \+0\.83u/);
    assert.match(txt, /Betis vs Rayo/);
});

test('paper nuevas formatea jugada y veto', () => {
    const txt = PT.formatearNuevas([
        { local: 'A', visita: 'B', final: { clave: 'OVER_2.5', jugada: 'Más de 2.5 Goles', cuota: 1.8 }, ia: { aplicada: true } },
        { local: 'C', visita: 'D', final: null, ia: { razon: 'Sin cuota real' } }
    ]);
    assert.match(txt, /A vs B/);
    assert.match(txt, /C vs D/);
    assert.match(txt, /SIN JUGADA/);
    assert.match(txt, /Sin cuota real/);
});

test('paper calibracion muestra muestra, modelo vs mercado y veredicto', () => {
    const txt = PT.formatearCalibracion({
        muestraTotalCerrada: 13,
        muestra1X2ConCuotaLive: 5,
        minimoRequerido: 100,
        unoX2: { modelo: { logLoss: 2.268 }, mercado: { logLoss: 1.918 }, deltaLogLossModeloMenosMercado: 0.3502 },
        siguienteGol: { brier: 0.0762, n: 6 },
        veredicto: 'MUESTRA_INSUFICIENTE_NO_CALIBRAR',
        nota: 'No se ajusta nada con esta muestra.'
    });
    assert.match(txt, /5\/100/);
    assert.match(txt, /2\.268/);
    assert.match(txt, /MUESTRA_INSUFICIENTE_NO_CALIBRAR/);
    assert.match(txt, /No se ajusta nada/);
});

test('paper eventos muestra categorías e impacto preliminar', () => {
    const txt = PT.formatearEventos({
        totalEventos: 6,
        porCategoria: { PENAL: 2, ROJA: 1, CAMBIO: 3 },
        impacto: {
            PENAL: { n: 2, conCuotaAntesDespues: 1, deltaLocalMedio: 0.041, pctGol10Min: 50 },
            ROJA: { n: 1, conCuotaAntesDespues: 0, deltaLocalMedio: null, pctGol10Min: null }
        }
    });
    assert.match(txt, /EVENTOS LIVE/);
    assert.match(txt, /PENAL 2/);
    assert.match(txt, /Δ local \+0\.041/);
    assert.match(txt, /no es calibración/i);
});

test('paper vetadas muestra aciertos del modelo y del veto sin tratarlas como apuestas', () => {
    const txt = PT.formatearVetadas({
        total: 2,
        resueltas: 1,
        aciertos: 1,
        fallos: 0,
        tasaAciertoPct: 100,
        pendientes: 1,
        porFase: { VIVO: 2 },
        vetosEvaluados: 1,
        vetosAcertados: 0,
        tasaVetoPct: 0,
        roiOriginalMedio: 0.2,
        roiMuestra: 2,
        ultimas: [
            { local: 'Liverpool', visita: 'Racing', minuto: 58, mercado: 'Visitante', marcadorFinal: '0 - 1', resultado: 'ACERTÓ', vetoAcertado: false },
            { local: 'A', visita: 'B', minuto: 30, mercado: 'Local', marcadorFinal: null, resultado: 'PENDIENTE', vetoAcertado: null }
        ]
    });
    assert.match(txt, /HISTORIAL DE VETOS IA/);
    assert.match(txt, /100 pct/);
    assert.match(txt, /MODELO ACERTÓ/);
    assert.match(txt, /VETO FALLÓ/);
    assert.match(txt, /ROI hipotético del modelo: \+0\.2 u/);
    assert.match(txt, /PENDIENTE/);
    assert.match(txt, /No son apuestas/);
});

test('paper mercados muestra acierto y ROI por mercado', () => {
    const txt = PT.formatearMercados({
        total: 10,
        cerrados: 8,
        aciertos: 5,
        fallos: 3,
        tasaAciertoPct: 62.5,
        porMercado: [
            { clave: 'BTTS_SI', mercado: 'Ambos equipos anotan (Sí)', n: 5, tasaAciertoPct: 60, roiMedio: 0.12 }
        ]
    });
    assert.match(txt, /MERCADOS — HISTORIAL/);
    assert.match(txt, /62\.5 pct/);
    assert.match(txt, /Ambos equipos anotan/);
    assert.match(txt, /ROI \+12\.0 pct/);
    assert.match(txt, /n<30/);
});

test('paper stats resume los últimos días del motor', () => {
    const txt = PT.formatearStats({
        dias: 7,
        partidos: 12,
        candidatos: 48,
        cerrados: 30,
        pendientes: 18,
        aciertos: 18,
        fallos: 12,
        tasaAciertoPct: 60,
        roiMedio: 0.021,
        porFase: [{ fase: 'PREVIA', partidos: 8, candidatos: 30 }, { fase: 'VIVO', partidos: 4, candidatos: 18 }],
        vetos: { total: 5, evaluados: 3, acertados: 2 },
        eventos: 40,
        topMercados: [{ mercado: 'Ambos equipos anotan (Sí)', n: 10, tasaAciertoPct: 70, roiMedio: 0.08 }],
        nota: 'Muestra pequeña = no concluyente.'
    });
    assert.match(txt, /ESTADÍSTICAS DEL MOTOR/);
    assert.match(txt, /12/);
    assert.match(txt, /60 pct/);
    assert.match(txt, /ROI medio: <b>\+2\.1 pct/);
    assert.match(txt, /Ambos equipos anotan/);
    assert.match(txt, /no concluyente/);
});

test('paper cierre formatea profit y yield', () => {
    const txt = PT.formatearCierre('Pre-partido', {
        resueltas: 3, ganadas: 2, perdidas: 1, nulas: 0,
        profitUnidades: 1.23, yieldPct: 41, clvMedioPct: 1.2, pendientes: 0
    });
    assert.match(txt, /CIERRE PAPER/);
    assert.match(txt, /\+1\.23 u/);
    assert.match(txt, /41%/);
});

test('/paper responde desde Telegram sin red', async () => {
    const r = await AF.procesarConsulta('/paper', [], { chatId: 'test-paper' });
    assert.match(r, /PAPER TRADING|PAPER/);
});
