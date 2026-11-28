'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const AA = require('./ia/auto_alimentacion');
const AUD = require('./ia/auditoria_ia');

function crearDB() {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE predicciones_ia (
            id TEXT PRIMARY KEY, partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT,
            prob_local REAL, prob_empate REAL, prob_visita REAL,
            prob_dc_local REAL, prob_dc_empate REAL, prob_dc_visita REAL,
            prob_ml_local REAL, prob_ml_empate REAL, prob_ml_visita REAL,
            prob_q_local REAL, prob_q_empate REAL, prob_q_visita REAL,
            joint6_json TEXT, cuotas_json TEXT, mercado TEXT, cuota REAL,
            aprobado INTEGER, motivo TEXT, prediccion_vetada INTEGER DEFAULT 0,
            marcador_final TEXT, y_real INTEGER, acierto INTEGER, log_loss REAL,
            minuto INTEGER, metadata_json TEXT, fecha_analisis TEXT, fecha_resultado TEXT,
            log_loss_vivo REAL, acierto_vivo INTEGER,
            precio_cambio INTEGER DEFAULT 0, precios_reales INTEGER DEFAULT 0
        );
    `);
    return db;
}

function guardarVetada(db, { partidoId, minuto, mercado, clave, cuota, local = 'Liverpool', visita = 'Racing', ev = 0.058 }) {
    return AA.guardarPrediccion({
        partidoId,
        ligaId: 'esp.1',
        local,
        visita,
        p: [0.25, 0.30, 0.45],
        pDC: [0.25, 0.30, 0.45],
        pML: [0.25, 0.30, 0.45],
        pQ: [0.25, 0.30, 0.45],
        cuotas: { H: 2.8, D: 3.3, A: 2.4 },
        mercado,
        cuota,
        aprobado: 0,
        prediccionVetada: true,
        motivo: 'VETADO POR IA EN TIEMPO REAL',
        minuto,
        metadata: {
            tipo: 'ANALISIS_VIVO_GLOBAL',
            claveJugada: clave,
            evEstimado: ev,
            probabilidadModelo: 0.45,
            telemetriaDisponible: false,
            prediccionVetada: true,
            origenVeto: 'IA',
            razonVeto: 'Sin estadísticas en vivo no hay jugada verificable.',
            golesAlMomento: { local: 0, visita: 1 },
            marcador: { local: 0, visitante: 1 }
        }
    }, db);
}

test('guarda una predicción vetada con mercado y clave, sin aprobarla', () => {
    const db = crearDB();
    const id = guardarVetada(db, { partidoId: 'p1', minuto: 58, mercado: 'Visitante', clave: 'V', cuota: 2.4 });
    const row = db.prepare('SELECT * FROM predicciones_ia WHERE id = ?').get(id);
    assert.equal(row.aprobado, 0);
    assert.equal(row.prediccion_vetada, 1);
    assert.equal(row.mercado, 'Visitante');
    assert.equal(row.cuota, 2.4);
    db.close();
});

test('cierra la predicción vetada y la evalúa contra el resultado real', () => {
    const db = crearDB();
    guardarVetada(db, { partidoId: 'p1', minuto: 58, mercado: 'Visitante', clave: 'V', cuota: 2.4 });
    const r = AA.registrarResultadoReal({
        partidoId: 'p1',
        ligaId: 'esp.1',
        local: 'Liverpool',
        visita: 'Racing',
        gL: 0,
        gV: 1,
        dbOverride: db
    });
    assert.equal(r.ok, true);
    const row = db.prepare('SELECT * FROM predicciones_ia WHERE partido_id = ?').get('p1');
    assert.equal(row.marcador_final, '0 - 1');
    assert.equal(row.y_real, 2);
    assert.equal(row.acierto, 1, 'Visitante acertó porque ganó Racing');
    db.close();
});

test('el historial resume aciertos, pendientes y nulas sin duplicar el mismo mercado', () => {
    const db = crearDB();
    guardarVetada(db, { partidoId: 'p1', minuto: 58, mercado: 'Visitante', clave: 'V', cuota: 2.4 });
    guardarVetada(db, { partidoId: 'p1', minuto: 70, mercado: 'Visitante', clave: 'V', cuota: 1.8 });
    guardarVetada(db, { partidoId: 'p2', minuto: 30, mercado: 'Local', clave: 'L', cuota: 2.1, local: 'A', visita: 'B' });

    AA.registrarResultadoReal({
        partidoId: 'p1', ligaId: 'esp.1', local: 'Liverpool', visita: 'Racing',
        gL: 0, gV: 1, dbOverride: db
    });

    const r = AA.resumenPrediccionesVetadas({ dbOverride: db, limite: 10 });
    assert.equal(r.total, 2, 'Dos pronósticos distintos: Visitante y Local');
    assert.equal(r.resueltas, 1);
    assert.equal(r.aciertos, 1);
    assert.equal(r.tasaAciertoPct, 100);
    assert.equal(r.pendientes, 1);
    assert.equal(r.ultimas.length, 2);
    assert.ok(r.ultimas.some(x => x.resultado === 'ACERTÓ'));
    assert.ok(r.ultimas.some(x => x.resultado === 'PENDIENTE'));
    db.close();
});

test('marcarPrediccionVetada corrige el snapshot aprobado cuando la IA veta después', () => {
    const db = crearDB();
    const id = AA.guardarPrediccion({
        partidoId: 'p9', ligaId: 'esp.1', local: 'Liverpool', visita: 'Racing',
        p: [0.3, 0.3, 0.4], pDC: [0.3, 0.3, 0.4], pML: [0.3, 0.3, 0.4], pQ: [0.3, 0.3, 0.4],
        cuotas: { H: 2.8, D: 3.3, A: 2.4 },
        mercado: 'Local', cuota: 2.8, aprobado: 1, motivo: 'aprobada por el modelo',
        minuto: 58, metadata: { claveJugada: 'L', evEstimado: 0.02 }
    }, db);
    const ok = AA.marcarPrediccionVetada({
        partidoId: 'p9', minuto: 58,
        jugada: { mercado: 'Visitante', clave: 'V', cuotaMercado: 2.4, ev: 0.058, prob: 0.45 },
        razon: 'sin stats en vivo', dbOverride: db
    });
    assert.equal(ok, true);
    const row = db.prepare('SELECT * FROM predicciones_ia WHERE id = ?').get(id);
    assert.equal(row.aprobado, 0);
    assert.equal(row.prediccion_vetada, 1);
    assert.equal(row.mercado, 'Visitante');
    assert.equal(row.cuota, 2.4);
    assert.equal(row.motivo, 'VETADO POR IA EN TIEMPO REAL');
    assert.match(row.metadata_json, /"claveJugada":"V"/);
    assert.match(row.metadata_json, /"prediccionVetada":true/);
    db.close();
});

test('resumenVetosIA mide el acierto del modelo y del veto', () => {
    const db = new DatabaseSync(':memory:');
    AUD.asegurarTablaDecisionesIA(db);
    const ins = db.prepare(`
        INSERT INTO decisiones_ia (
            id, partido_id, liga_nombre, local, visitante, fase, tipo,
            clave_original, mercado_original, cuota_original, prob_original,
            goles_momento_l, goles_momento_v, minuto_decision, razon,
            cerrado, goles_l, goles_v, outcome_original, veto_acertado, roi_original, creado_el, cerrado_el
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    ins.run('v1', 'p1', 'LaLiga', 'Liverpool', 'Racing', 'VIVO', 'VETO',
        'V', 'Visitante', 2.4, 0.45, 0, 1, 58, 'sin stats',
        1, 0, 1, 'GANADA', 0, 1.4, '2026-11-27T23:00:00Z', '2026-11-27T23:50:00Z');
    ins.run('v2', 'p2', 'LaLiga', 'A', 'B', 'VIVO', 'VETO',
        'L', 'Local', 2.1, 0.55, 0, 0, 30, 'sin stats',
        1, 0, 1, 'PERDIDA', 1, -1, '2026-11-27T22:00:00Z', '2026-11-27T22:50:00Z');
    ins.run('v3', 'p3', 'LaLiga', 'C', 'D', 'VIVO', 'VETO',
        'V', 'Visitante', 2.0, 0.50, 0, 0, 50, 'sin stats',
        0, null, null, null, null, null, '2026-11-27T23:30:00Z', null);

    const r = AUD.resumenVetosIA({ dbOverride: db, limite: 10 });
    assert.equal(r.total, 3);
    assert.equal(r.resueltos, 2);
    assert.equal(r.aciertos, 1);
    assert.equal(r.fallos, 1);
    assert.equal(r.tasaAciertoPct, 50);
    assert.equal(r.vetosEvaluados, 2);
    assert.equal(r.vetosAcertados, 1);
    assert.equal(r.tasaVetoPct, 50);
    assert.equal(r.pendientes, 1);
    assert.equal(r.porFase.VIVO, 3);
    assert.equal(r.roiMuestra, 2);
    assert.equal(r.roiOriginalMedio, 0.2);
    assert.ok(r.ultimas.some(x => x.resultado === 'ACERTÓ' && x.vetoAcertado === false));
    assert.ok(r.ultimas.some(x => x.resultado === 'FALLÓ' && x.vetoAcertado === true));
    db.close();
});
