'use strict';

/**
 * Tests del piloto XI: extracción de valor de mercado, features y matching de equipos.
 * No llaman a SportsAPIPro ni a la red.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('./ia/piloto_xi');

test('extraerLado cuenta 11 titulares, ignora suplentes y suma valor de mercado y bajas', () => {
    const players = Array.from({ length: 11 }, (_, i) => ({
        substitute: false,
        player: { proposedMarketValueRaw: { value: (i + 1) * 1e6 } }
    }));
    players.push({ substitute: true, player: { proposedMarketValueRaw: { value: 99e6 } } });

    const data = {
        data: {
            home: {
                formation: '4-3-3',
                players,
                missingPlayers: [{ player: { proposedMarketValueRaw: { value: 5e6 } } }]
            }
        }
    };

    const lu = P.extraerLado(data, 'home');
    assert.equal(lu.starters, 11);
    assert.equal(lu.startersConValor, 11);
    assert.equal(lu.xiValueMillones, 66);
    assert.equal(lu.xiTop5Millones, 45);
    assert.equal(lu.missingCount, 1);
    assert.equal(lu.missingValueMillones, 5);
    assert.equal(lu.formation, '4-3-3');
});

test('featuresXI calcula diferencias logarítmicas entre local y visita', () => {
    const luL = { xiValueMillones: 66, xiTop5Millones: 45, missingValueMillones: 5 };
    const luV = { xiValueMillones: 50, xiTop5Millones: 30, missingValueMillones: 2 };
    const x = P.featuresXI(luL, luV);
    assert.equal(x.length, 3);
    assert.ok(Math.abs(x[0] - (Math.log1p(66) - Math.log1p(50))) < 1e-4);
    assert.ok(Math.abs(x[1] - (Math.log1p(45) - Math.log1p(30))) < 1e-4);
    assert.ok(Math.abs(x[2] - (Math.log1p(5) - Math.log1p(2))) < 1e-4);
});

test('mismoEquipo resuelve alias de LaLiga y rechaza cruces falsos', () => {
    assert.equal(P.mismoEquipo('Ath Bilbao', 'Athletic Club'), true);
    assert.equal(P.mismoEquipo('Ath Madrid', 'Atlético Madrid'), true);
    assert.equal(P.mismoEquipo('Real Betis', 'Betis'), true);
    assert.equal(P.mismoEquipo('Sociedad', 'Real Sociedad'), true);
    assert.equal(P.mismoEquipo('Vallecano', 'Rayo Vallecano'), true);
    assert.equal(P.mismoEquipo('Barcelona', 'Real Madrid'), false);
});
