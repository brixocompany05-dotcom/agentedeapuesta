'use strict';

/**
 * Tests del menú numerado de partidos.
 * No tocan red ni IA: solo formato, paginación y selección por número.
 */

const test = require('node:test');
const assert = require('node:assert');
const MENU = require('./ia/menu_partidos');

function partido(i, extra = {}) {
    return {
        id: String(i),
        ligaId: 'esp.1',
        ligaNombre: 'LaLiga',
        fecha: new Date('2026-11-27T21:00:00Z'),
        estado: 'Programado',
        esEnVivo: false,
        esFinal: false,
        local: { nombre: `Local ${i}`, goles: 0 },
        visitante: { nombre: `Visita ${i}`, goles: 0 },
        ...extra
    };
}

const DOCE = Array.from({ length: 12 }, (_, i) => partido(i + 1));

test('previa: página 1 muestra 1-10 y página 2 muestra 11-12 con numeración continua', () => {
    MENU.limpiarEstado('previa-pag');
    MENU.guardarLista('previa-pag', 'previa', DOCE);

    const p1 = MENU.textoPrevia(DOCE, 1);
    assert.match(p1, /1\./);
    assert.match(p1, /10\./);
    assert.doesNotMatch(p1, /11\./);
    assert.match(p1, /Página 1\/2/);

    const p2 = MENU.textoPrevia(DOCE, 2);
    assert.match(p2, /11\./);
    assert.match(p2, /12\./);
    assert.doesNotMatch(p2, /10\./);
    assert.match(p2, /Página 2\/2/);
});

test('elegir por número devuelve el partido correcto, incluso en página 2', () => {
    MENU.limpiarEstado('elegir');
    MENU.guardarLista('elegir', 'previa', DOCE);

    const sel = MENU.elegir('elegir', '11');
    assert.equal(sel.tipo, 'previa');
    assert.equal(sel.partido.id, '11');
    assert.equal(sel.partido.local.nombre, 'Local 11');
});

test('número fuera de rango se rechaza', () => {
    MENU.limpiarEstado('rango');
    MENU.guardarLista('rango', 'vivo', DOCE.slice(0, 3));

    assert.match(MENU.elegir('rango', '4').error, /fuera de rango/i);
    assert.match(MENU.elegir('rango', '0').error, /fuera de rango/i);
    assert.match(MENU.elegir('rango', 'abc').error, /fuera de rango/i);
});

test('sin lista reciente no se puede elegir', () => {
    MENU.limpiarEstado('sin-lista');
    assert.match(MENU.elegir('sin-lista', '1').error, /lista reciente/i);
});

test('vivo: muestra marcador, minuto y número', () => {
    const vivos = [
        partido(1, {
            esEnVivo: true,
            estado: "67'",
            local: { nombre: 'Real Madrid', goles: 1 },
            visitante: { nombre: 'Barcelona', goles: 0 }
        }),
        partido(2, {
            esEnVivo: true,
            estado: "54'",
            local: { nombre: 'Arsenal', goles: 0 },
            visitante: { nombre: 'Chelsea', goles: 0 }
        })
    ];
    const txt = MENU.textoVivo(vivos);
    assert.match(txt, /1\./);
    assert.match(txt, /2\./);
    assert.match(txt, /Real Madrid.*1-0.*Barcelona/);
    assert.match(txt, /67'/);
    assert.match(txt, /Enviá el número/);
});

test('listas vacías responden sin romper', () => {
    assert.match(MENU.textoVivo([]), /No hay partidos en vivo/i);
    assert.match(MENU.textoPrevia([], 1), /No hay partidos próximos/i);
});
