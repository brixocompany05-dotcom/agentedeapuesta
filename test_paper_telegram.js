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
