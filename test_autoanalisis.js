'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('./ia/autoanalisis');

function partido(id, { vivo = false } = {}) {
    return {
        id,
        ligaId: 'esp.1',
        ligaNombre: 'LaLiga',
        local: { id: 'L' + id, nombre: 'Local ' + id },
        visitante: { id: 'V' + id, nombre: 'Visita ' + id },
        esEnVivo: vivo,
        esFinal: false
    };
}

function deps({ previaThrows = false } = {}) {
    return {
        ESPN: {
            obtenerPartidosGlobal: async ({ soloEnVivo }) => soloEnVivo
                ? [partido('v1', { vivo: true }), partido('j1', { vivo: true })]
                : [partido('p1'), partido('p2')],
            esLigaUniversitaria: () => false,
            esCategoriaJuvenilOReserva: (liga, nombre, local) => String(local?.id).startsWith('Lj1')
        },
        PREVIA: {
            analizarPartidoPrevia: async (p) => {
                if (previaThrows && p.id === 'p1') throw new Error('fallo simulado');
                return { info: p, seleccion: { decision: 'PREVIA' }, candidatosGuardados: 3 };
            }
        },
        VIVO: {
            analizarPartidoEnVivo: async (p) => ({
                info: { ...p, minuto: 30 },
                seleccion: { decision: 'VIVO' },
                candidatosGuardados: 2
            })
        }
    };
}

test('autoanálisis analiza próximos y en vivo, filtra juveniles y suma candidatos', async () => {
    const out = await A.ejecutarAutoanalisis({ maxPrevia: 1, maxVivo: 1, deps: deps() });
    assert.equal(out.ok, true);
    assert.equal(out.previa.length, 1);
    assert.equal(out.vivo.length, 1);
    assert.equal(out.totalPartidos, 2);
    assert.equal(out.totalCandidatos, 5);
    assert.equal(out.previa[0].candidatos, 3);
    assert.equal(out.vivo[0].candidatos, 2);
    assert.equal(out.errores.length, 0);
});

test('autoanálisis sigue con el lote si un partido falla', async () => {
    const out = await A.ejecutarAutoanalisis({ maxPrevia: 2, maxVivo: 0, deps: deps({ previaThrows: true }) });
    assert.equal(out.ok, true);
    assert.equal(out.previa.length, 1, 'p2 debe analizarse aunque p1 falle');
    assert.equal(out.totalCandidatos, 3);
    assert.equal(out.errores.length, 1);
    assert.match(out.errores[0].error, /fallo simulado/);
});
