'use strict';

/**
 * MIGRACIÓN COMPLETA HACIA TURSO (SQLite en la nube)
 * ===================================================
 * 1. (Opcional, --desde-firebase) Descarga los últimos JSON de sistema y tablas
 *    desde Firebase hacia el disco local si faltan o son más recientes.
 * 2. Crea el esquema completo en Turso y sube todas las tablas SQLite + JSONs.
 * 3. Verifica conteos reales en Turso.
 *
 * Uso:
 *   node ia/migrar_a_turso.js
 *   node ia/migrar_a_turso.js --desde-firebase
 */

const fs = require('fs');
const path = require('path');
const TURSO = require('./turso_sync');
const FB = require('./firebase_sync');

async function descargarDesdeFirebasePrimero() {
    const db = FB.obtenerFirestore();
    if (!db) {
        console.log('! Firebase no disponible localmente; se migrará desde SQLite/JSON locales.');
        return;
    }
    const dbSqlite = require('../base_datos_quant').obtenerDB();
    try { require('./auto_alimentacion').asegurarTablas(); } catch (e) {}
    try { require('./memoria_casos').asegurarTablaObservaciones(dbSqlite); } catch (e) {}

    console.log('1/3 Descargando modelos de sistema desde Firebase...');
    for (const { docId, ruta } of FB.RUTAS_JSON_SISTEMA) {
        try {
            const snap = await db.collection('sistema').doc(docId).get();
            if (!snap.exists) continue;
            const remoto = snap.data() || {};
            delete remoto._syncedAt;
            let local = null;
            try { if (fs.existsSync(ruta)) local = JSON.parse(fs.readFileSync(ruta, 'utf8')); } catch (_) {}
            const debeEscribir = !local ||
                (remoto.validadoWalkForward && !local.validadoWalkForward) ||
                ((remoto.observacionesTrain || 0) > (local.observacionesTrain || 0)) ||
                ((remoto.totalSnapshots || 0) > (local.totalSnapshots || 0));
            if (debeEscribir) {
                fs.mkdirSync(path.dirname(ruta), { recursive: true });
                fs.writeFileSync(ruta, JSON.stringify(remoto, null, 2), 'utf8');
                console.log(`  + sistema/${docId} actualizado desde Firebase`);
            }
        } catch (e) {
            console.log(`  ! sistema/${docId}: ${e.message}`);
        }
    }

    console.log('2/3 Sincronizando tablas desde Firebase hacia SQLite local...');
    for (const { tabla, coleccion } of FB.TABLAS_SQLITE) {
        try {
            const cols = dbSqlite.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name);
            if (!cols.length) continue;
            const snap = await db.collection(coleccion).get();
            if (snap.empty) continue;
            const placeholders = cols.map(() => '?').join(',');
            const stmt = dbSqlite.prepare(`INSERT OR IGNORE INTO ${tabla} (${cols.join(',')}) VALUES (${placeholders})`);
            let agregados = 0;
            dbSqlite.exec('BEGIN');
            try {
                for (const doc of snap.docs) {
                    const data = doc.data() || {};
                    const vals = cols.map(c => (data[c] === undefined ? null : data[c]));
                    const info = stmt.run(...vals);
                    agregados += info?.changes || 0;
                }
                dbSqlite.exec('COMMIT');
            } catch (eTx) {
                try { dbSqlite.exec('ROLLBACK'); } catch (_) {}
            }
            console.log(`  + ${tabla}: ${snap.size} en Firebase (${agregados} nuevas fusionadas en SQLite local)`);
        } catch (e) {
            console.log(`  ! ${tabla}: ${e.message}`);
        }
    }
}

async function main() {
    if (!TURSO.tursoConfigurado()) {
        console.error('Faltan TURSO_DATABASE_URL y/o TURSO_AUTH_TOKEN en .env o variables de entorno.');
        process.exit(1);
    }

    const desdeFirebase = process.argv.includes('--desde-firebase');
    if (desdeFirebase) {
        await descargarDesdeFirebasePrimero();
    }

    console.log(desdeFirebase ? '3/3 Subiendo todo a Turso...' : 'Subiendo SQLite y modelos locales a Turso...');
    const res = await TURSO.subirTodoATurso(msg => console.log(' ', msg));
    if (!res.ok) {
        console.error('Error al subir a Turso:', res.motivo);
        process.exit(1);
    }

    console.log('\nVerificando conteos en Turso:');
    const est = await TURSO.verificarEstadoRemoto();
    console.log(JSON.stringify(est, null, 2));
}

main().catch(e => {
    console.error(e);
    process.exit(1);
});
