'use strict';

/**
 * Tests del HISTORIAL ESTRICTAMENTE SEPARADO (vivo vs pre-partido).
 * Fuente: candidatos_jugadas con fase 'VIVO' y 'PREVIA'. Jamás mezcladas.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const HS = require('./ia/historial_separado');
const { asegurarTabla } = require('./ia/esquema_candidatos');

function dbConDatos() {
    const db = new DatabaseSync(':memory:');
    asegurarTabla(db);
    const ins = db.prepare(`
        INSERT INTO candidatos_jugadas (
            id, partido_id, liga_id, liga_nombre, local, visita, fase, fecha, minuto,
            clave, mercado, prob, cuota, prob_implicita, ev, edge, bloqueo, elegida,
            marcador_momento_l, marcador_momento_v, metadata_json, creado_el,
            cerrado, cerrado_el, outcome, acierto, roi
        ) VALUES (?, 'p1', 'esp.1', 'LaLiga', 'Local', 'Visita', ?, '2026-11-28T10:00:00Z', 60,
            ?, ?, 0.55, 1.90, 0.4737, 0.045, 0.02, NULL, 0,
            1, 0, '{}', '2026-11-28T10:00:00Z',
            ?, ?, ?, ?, ?)`);
    const casos = [
        // [fase, clave, mercado, cerrado, outcome, acierto, roi]
        ['VIVO', 'OVER_2.5', 'Más de 2.5 goles', 1, 'GANADA', 1, 0.9],
        ['VIVO', 'UNDER_3.5', 'Menos de 3.5 goles', 1, 'PERDIDA', 0, -1],
        ['VIVO', 'OVER_1.5', 'Más de 1.5 goles', 0, null, null, null],
        ['PREVIA', '1X', 'Local o empate', 1, 'GANADA', 1, 0.35],
        ['PREVIA', 'DNB_V', 'Visita sin empate', 0, null, null, null]
    ];
    let i = 0;
    for (const [fase, clave, mercado, cerrado, outcome, acierto, roi] of casos) {
        i++;
        ins.run(`id${i}`, fase, clave, mercado, cerrado ? 1 : 0, cerrado ? '2026-11-28T22:00:00Z' : null,
            cerrado ? outcome : null, cerrado ? acierto : null, cerrado ? roi : null);
    }
    return db;
}

test('historial separado: /historial muestra ambos bloques sin mezclar', async () => {
    const db = dbConDatos();
    const out = await HS.historialSeparado({ sub: 'ambos', dbOverride: db });
    assert.match(out, /🔴 <b>HISTORIAL EN VIVO<\/b>/);
    assert.match(out, /📅 <b>HISTORIAL PRE-PARTIDO<\/b>/);
    assert.match(out, /Jugadas totales: <b>3<\/b>/);
    assert.match(out, /Jugadas totales: <b>2<\/b>/);
    assert.doesNotMatch(out, /Total combinado/i);
});

test('historial separado: subcomando vivo muestra solo el bloque VIVO', async () => {
    const db = dbConDatos();
    const out = await HS.historialSeparado({ sub: 'vivo', dbOverride: db });
    assert.match(out, /🔴 <b>HISTORIAL EN VIVO<\/b>/);
    assert.doesNotMatch(out, /PRE-PARTIDO/);
    assert.match(out, /Ganadas: <b>1<\/b>/);
    assert.match(out, /Perdidas: <b>1<\/b>/);
    assert.match(out, /Pendientes: <b>1<\/b>/);
});

test('historial separado: subcomando pre muestra solo el bloque PREVIA', async () => {
    const db = dbConDatos();
    const out = await HS.historialSeparado({ sub: 'pre', dbOverride: db });
    assert.match(out, /📅 <b>HISTORIAL PRE-PARTIDO<\/b>/);
    assert.doesNotMatch(out, /EN VIVO/);
    assert.match(out, /Pendientes: <b>1<\/b>/);
});

test('historial separado: yield calculado solo con jugadas cerradas', async () => {
    const db = dbConDatos();
    const out = await HS.historialSeparado({ sub: 'vivo', dbOverride: db });
    // vivo: (+0.9 - 1) / 2 = -5.0%
    assert.match(out, /Yield \(ROI medio por jugada cerrada\): <b>-5.0 pct<\/b>/);
    // los últimos registros citan el partido
    assert.match(out, /Local vs Visita/);
});
