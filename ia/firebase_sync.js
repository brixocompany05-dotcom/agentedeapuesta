'use strict';

/**
 * SINCRONIZACIÓN CON CLOUD FIRESTORE (FIREBASE ADMIN SDK)
 * ========================================================
 * Conecta el motor local (SQLite + JSON de conocimiento/parámetros) con el
 * proyecto Firebase (`agentedeapuesta`, Cloud Firestore `(default)` en us-east1).
 *
 * - Las escrituras en tiempo real son asíncronas y tolerantes a fallos: si no
 *   hay red o falta la credencial local, SQLite sigue funcionando sin bloquear
 *   al agente ni a la consola.
 * - Desactivado automáticamente durante `node --test` (`NODE_TEST_CONTEXT`) o
 *   si `FIREBASE_SYNC_DISABLE=1`, para no contaminar la nube con mocks.
 */

const fs = require('fs');
const path = require('path');
const TURSO = require('./turso_sync');

const RAIZ = path.resolve(__dirname, '..');
const RUTAS_JSON_SISTEMA = [
    { docId: 'conocimiento_vivo', ruta: path.join(__dirname, 'conocimiento_vivo.json') },
    { docId: 'modelo_vivo_aprendido', ruta: path.join(__dirname, 'modelo_vivo_aprendido.json') },
    { docId: 'calibracion_vivo', ruta: path.join(__dirname, 'calibracion_vivo.json') },
    { docId: 'parametros_candidato', ruta: path.join(__dirname, 'parametros_candidato.json') },
    { docId: 'analisis_calibracion', ruta: path.join(__dirname, 'analisis_calibracion.json') },
    { docId: 'ratings', ruta: path.join(RAIZ, 'ratings.json') }
];

const TABLAS_SQLITE = [
    { tabla: 'observaciones_vivo', coleccion: 'observaciones_vivo', idCol: 'id' },
    { tabla: 'eventos_vivo', coleccion: 'eventos_vivo', idCol: 'id' },
    { tabla: 'candidatos_jugadas', coleccion: 'candidatos_jugadas', idCol: 'id' },
    { tabla: 'predicciones_ia', coleccion: 'predicciones_ia', idCol: 'id' },
    { tabla: 'calibracion_algoritmo', coleccion: 'calibracion_algoritmo', idCol: 'liga_id' },
    { tabla: 'eventos_aprendizaje', coleccion: 'eventos_aprendizaje', idCol: 'id' },
    { tabla: 'partidos_monitoreados', coleccion: 'partidos_monitoreados', idCol: 'id' },
    { tabla: 'conversaciones', coleccion: 'conversaciones', idCol: 'id' },
    { tabla: 'memoria_usuario', coleccion: 'memoria_usuario', idCol: 'clave' }
];

let firestoreCache = null;
let estadoInit = { inicializado: false, motivo: null, projectId: null, rutaCredencial: null };

function syncDeshabilitado() {
    return Boolean(process.env.NODE_TEST_CONTEXT) || process.env.FIREBASE_SYNC_DISABLE === '1';
}

function resolverRutaCredencial() {
    const candidatosEnv = [
        process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
        process.env.GOOGLE_APPLICATION_CREDENTIALS
    ].filter(Boolean);

    for (const c of candidatosEnv) {
        const abs = path.isAbsolute(c) ? c : path.resolve(RAIZ, c);
        if (fs.existsSync(abs)) return abs;
    }

    const defecto = path.join(RAIZ, 'firebase-service-account.json');
    if (fs.existsSync(defecto)) return defecto;

    try {
        const archivos = fs.readdirSync(RAIZ);
        const match = archivos.find(f => /adminsdk|service-account/i.test(f) && f.endsWith('.json'));
        if (match) return path.join(RAIZ, match);
    } catch (e) {}
    return null;
}

function docIdSeguro(rawId, fallback = 'item') {
    const base = String(rawId ?? fallback).trim() || fallback;
    // Firestore prohíbe '/', '.' y '..' literales como ID de documento
    return base.replace(/[/\\]/g, '_').replace(/^\.+$/, fallback).slice(0, 1400);
}

function sanitizarValor(val, profundidad = 0) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (typeof val === 'bigint') return Number(val);
    if (typeof val === 'boolean' || typeof val === 'string') return val;
    if (val instanceof Date) return val.toISOString();
    if (profundidad > 8) return String(val);

    if (Array.isArray(val)) {
        return val.map(item => sanitizarValor(item, profundidad + 1));
    }
    if (typeof val === 'object') {
        const limpio = {};
        for (const [k, v] of Object.entries(val)) {
            if (v === undefined || typeof v === 'function') continue;
            const key = String(k || '').replace(/\./g, '_');
            if (!key) continue;
            limpio[key] = sanitizarValor(v, profundidad + 1);
        }
        return limpio;
    }
    return String(val);
}

function sanitizarDoc(obj) {
    const base = sanitizarValor(obj, 0);
    return (base && typeof base === 'object' && !Array.isArray(base)) ? base : { valor: base };
}

function cargarCredencial() {
    const rawEnv = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (rawEnv && rawEnv.trim().startsWith('{')) {
        return { credJson: JSON.parse(rawEnv.replace(/^\uFEFF/, '')), origen: 'env:FIREBASE_SERVICE_ACCOUNT_JSON' };
    }
    const b64Env = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
    if (b64Env) {
        const decoded = Buffer.from(b64Env.trim(), 'base64').toString('utf8');
        return { credJson: JSON.parse(decoded.replace(/^\uFEFF/, '')), origen: 'env:FIREBASE_SERVICE_ACCOUNT_BASE64' };
    }
    const rutaKey = resolverRutaCredencial();
    if (!rutaKey) return null;
    const credJson = JSON.parse(fs.readFileSync(rutaKey, 'utf8').replace(/^\uFEFF/, ''));
    return { credJson, origen: rutaKey };
}

function obtenerFirestore() {
    if (syncDeshabilitado()) {
        estadoInit = { inicializado: false, motivo: 'deshabilitado_en_test', projectId: null, rutaCredencial: null };
        return null;
    }
    if (firestoreCache) return firestoreCache;

    let cargado = null;
    try {
        cargado = cargarCredencial();
    } catch (e) {
        estadoInit = { inicializado: false, motivo: `credencial_invalida: ${e.message}`, projectId: null, rutaCredencial: null };
        return null;
    }
    if (!cargado || !cargado.credJson) {
        estadoInit = { inicializado: false, motivo: 'falta_firebase_service_account_json', projectId: null, rutaCredencial: null };
        return null;
    }

    try {
        const { initializeApp, getApps, getApp, cert } = require('firebase-admin/app');
        const { getFirestore } = require('firebase-admin/firestore');
        const { credJson, origen } = cargado;

        const app = getApps().length
            ? getApp()
            : initializeApp({
                credential: cert(credJson),
                projectId: credJson.project_id
            });
        firestoreCache = getFirestore(app);
        try {
            firestoreCache.settings({ ignoreUndefinedProperties: true });
        } catch (e) { /* settings ya aplicadas */ }

        estadoInit = {
            inicializado: true,
            motivo: 'ok',
            projectId: credJson.project_id || null,
            rutaCredencial: origen
        };
        return firestoreCache;
    } catch (e) {
        estadoInit = { inicializado: false, motivo: e.message, projectId: null, rutaCredencial: cargado?.origen || null };
        return null;
    }
}

function estadoFirebase() {
    if (!firestoreCache && !estadoInit.motivo) obtenerFirestore();
    return { ...estadoInit };
}

async function escribirDoc(coleccion, docId, data) {
    const db = obtenerFirestore();
    if (!db) return { ok: false, motivo: estadoInit.motivo || 'sin_firestore' };
    try {
        const id = docIdSeguro(docId);
        const payload = { ...sanitizarDoc(data), _syncedAt: new Date().toISOString() };
        await db.collection(coleccion).doc(id).set(payload, { merge: true });
        return { ok: true, coleccion, id };
    } catch (e) {
        return { ok: false, motivo: e.message };
    }
}

function encolarSync(promesaFn) {
    if (syncDeshabilitado()) return;
    setImmediate(() => {
        Promise.resolve().then(promesaFn).catch(() => {});
    });
}

async function escribirLote(items) {
    const db = obtenerFirestore();
    if (!db) return { ok: false, escritos: 0, motivo: estadoInit.motivo || 'sin_firestore' };
    let escritos = 0;
    const ahora = new Date().toISOString();

    for (let i = 0; i < items.length; i += 400) {
        const bloque = items.slice(i, i + 400);
        const batch = db.batch();
        for (const it of bloque) {
            const ref = db.collection(it.coleccion).doc(docIdSeguro(it.id));
            batch.set(ref, { ...sanitizarDoc(it.data), _syncedAt: ahora }, { merge: true });
        }
        await batch.commit();
        escritos += bloque.length;
    }
    return { ok: true, escritos };
}

function syncObservacionVivoRow(fila) {
    if (!fila || !fila.id || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncObservacionVivoRow(fila); return; }
    encolarSync(() => escribirDoc('observaciones_vivo', fila.id, fila));
}

function syncCierrePartidoObservaciones(partidoId, dbSqlite) {
    if (!partidoId || !dbSqlite || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncCierrePartidoObservaciones(dbSqlite, partidoId); return; }
    try {
        const filas = dbSqlite.prepare(`SELECT * FROM observaciones_vivo WHERE partido_id = ?`).all(String(partidoId));
        if (!filas.length) return;
        encolarSync(() => escribirLote(filas.map(f => ({ coleccion: 'observaciones_vivo', id: f.id, data: f }))));
    } catch (e) {}
}

function syncPrediccionPorId(predId, dbSqlite) {
    if (!predId || !dbSqlite || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncPrediccionPorId(dbSqlite, predId); return; }
    try {
        const fila = dbSqlite.prepare(`SELECT * FROM predicciones_ia WHERE id = ?`).get(String(predId));
        if (fila) encolarSync(() => escribirDoc('predicciones_ia', fila.id, fila));
    } catch (e) {}
}

function syncPrediccionesPartido(partidoId, dbSqlite) {
    if (!partidoId || !dbSqlite || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncPrediccionesPartido(dbSqlite, partidoId); return; }
    try {
        const filas = dbSqlite.prepare(`SELECT * FROM predicciones_ia WHERE partido_id = ?`).all(String(partidoId));
        if (!filas.length) return;
        encolarSync(() => escribirLote(filas.map(f => ({ coleccion: 'predicciones_ia', id: f.id, data: f }))));
    } catch (e) {}
}

function syncCandidatosPartido(partidoId, dbSqlite) {
    if (!partidoId || !dbSqlite || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncCandidatosPartido(dbSqlite, partidoId); return; }
    try {
        const filas = dbSqlite.prepare(`SELECT * FROM candidatos_jugadas WHERE partido_id = ?`).all(String(partidoId));
        if (!filas.length) return;
        encolarSync(() => escribirLote(filas.map(f => ({ coleccion: 'candidatos_jugadas', id: f.id, data: f }))));
    } catch (e) {}
}

function syncCalibracionLiga(ligaId, dbSqlite) {
    if (!ligaId || !dbSqlite || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncCalibracionLiga(dbSqlite, ligaId); return; }
    try {
        const fila = dbSqlite.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`).get(String(ligaId));
        if (fila) encolarSync(() => escribirDoc('calibracion_algoritmo', fila.liga_id, fila));
    } catch (e) {}
}

function syncEventoAprendizaje(id, fila) {
    if (!id || !fila || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncEventoAprendizaje({ id, ...fila }); return; }
    encolarSync(() => escribirDoc('eventos_aprendizaje', id, { id, ...fila }));
}

function syncConversacion(id, fila) {
    if (!id || !fila || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncConversacion({ id, ...fila }); return; }
    encolarSync(() => escribirDoc('conversaciones', id, { id, ...fila }));
}

function syncMemoriaUsuario(clave, valor, actualizadoEl) {
    if (!clave || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncMemoriaUsuario({ clave, valor, actualizado_el: actualizadoEl }); return; }
    encolarSync(() => escribirDoc('memoria_usuario', clave, { clave, valor, actualizado_el: actualizadoEl }));
}

function syncSistema(docId, data) {
    if (!docId || !data || syncDeshabilitado()) return;
    if (TURSO.tursoConfigurado()) { TURSO.syncSistema(docId, data).catch(() => {}); return; }
    encolarSync(() => escribirDoc('sistema', docId, data));
}

/**
 * Espera a que terminen los upserts a Turso lanzados en fire-and-forget.
 * La usa /collect antes de responder 200 para no perder escrituras.
 */
async function esperarSyncNube(timeoutMs = 15000) {
    if (TURSO.tursoConfigurado() && typeof TURSO.esperarSyncTurso === 'function') {
        return TURSO.esperarSyncTurso(timeoutMs);
    }
    return { ok: true, pendientes: 0, timeout: false };
}

function leerJsonSeguro(ruta) {
    try {
        if (!fs.existsSync(ruta)) return null;
        return JSON.parse(fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
        return null;
    }
}

/**
 * Sube de forma masiva e idempotente toda la base SQLite + JSONs de aprendizaje
 * hacia Cloud Firestore y actualiza `sistema/sync_meta`.
 */
async function subirTodoAFirebase({ onLog = null } = {}) {
    const log = msg => { if (typeof onLog === 'function') onLog(msg); };
    const firestore = obtenerFirestore();
    if (!firestore) {
        return { ok: false, motivo: estadoInit.motivo || 'No se pudo inicializar Firestore', ...estadoInit };
    }

    const dbSqlite = require('../base_datos_quant').obtenerDB();
    try { require('./auto_alimentacion').asegurarTablas(); } catch (e) {}
    try { require('./memoria_casos').asegurarTablaObservaciones(dbSqlite); } catch (e) {}

    const resumenTablas = {};
    let totalDocumentos = 0;

    for (const { tabla, coleccion, idCol } of TABLAS_SQLITE) {
        let filas = [];
        try {
            filas = dbSqlite.prepare(`SELECT * FROM ${tabla}`).all();
        } catch (e) {
            resumenTablas[coleccion] = { locales: 0, subidos: 0, nota: 'tabla no existe aún' };
            continue;
        }
        if (!filas.length) {
            resumenTablas[coleccion] = { locales: 0, subidos: 0 };
            log(`- ${coleccion}: 0 registros locales`);
            continue;
        }
        const items = filas.map((f, idx) => ({
            coleccion,
            id: f[idCol] ?? `${tabla}_${idx}`,
            data: f
        }));
        const res = await escribirLote(items);
        resumenTablas[coleccion] = { locales: filas.length, subidos: res.escritos || 0 };
        totalDocumentos += res.escritos || 0;
        log(`+ ${coleccion}: ${res.escritos}/${filas.length} documentos sincronizados`);
    }

    const resumenSistema = {};
    for (const { docId, ruta } of RUTAS_JSON_SISTEMA) {
        const json = leerJsonSeguro(ruta);
        if (!json) {
            resumenSistema[docId] = { presente: false, subido: false };
            continue;
        }
        const r = await escribirDoc('sistema', docId, json);
        resumenSistema[docId] = { presente: true, subido: r.ok, motivo: r.ok ? 'ok' : r.motivo };
        if (r.ok) totalDocumentos += 1;
        log(`${r.ok ? '+' : '!'} sistema/${docId}: ${r.ok ? 'sincronizado' : r.motivo}`);
    }

    const meta = {
        proyecto: estadoInit.projectId,
        database: '(default)',
        ultimaSincronizacionCompleta: new Date().toISOString(),
        totalDocumentosSubidos: totalDocumentos,
        tablas: resumenTablas,
        sistema: resumenSistema
    };
    await escribirDoc('sistema', 'sync_meta', meta);

    return {
        ok: true,
        proyecto: estadoInit.projectId,
        totalDocumentosSubidos: totalDocumentos,
        tablas: resumenTablas,
        sistema: resumenSistema
    };
}

/**
 * Descarga conocimiento y registros desde Firestore hacia el disco local
 * (pensado para servidores efímeros como Render que arrancan con disco vacío).
 */
async function hidratarDesdeFirebase() {
    if (TURSO.tursoConfigurado()) {
        return TURSO.hidratarDesdeTurso();
    }
    const firestore = obtenerFirestore();
    if (!firestore) return { ok: false, motivo: estadoInit.motivo };

    const dbSqlite = require('../base_datos_quant').obtenerDB();
    try { require('./auto_alimentacion').asegurarTablas(); } catch (e) {}
    try { require('./memoria_casos').asegurarTablaObservaciones(dbSqlite); } catch (e) {}

    let restauradosJson = 0;
    for (const { docId, ruta } of RUTAS_JSON_SISTEMA) {
        try {
            const snap = await firestore.collection('sistema').doc(docId).get();
            if (!snap.exists) continue;
            const remoto = snap.data() || {};
            delete remoto._syncedAt;
            const local = leerJsonSeguro(ruta);
            const debeEscribir = !local ||
                (remoto.actualizadoEn && (!local.actualizadoEn || remoto.actualizadoEn > local.actualizadoEn)) ||
                ((remoto.totalSnapshots || 0) > (local.totalSnapshots || 0));
            if (debeEscribir) {
                fs.mkdirSync(path.dirname(ruta), { recursive: true });
                fs.writeFileSync(ruta, JSON.stringify(remoto, null, 2), 'utf8');
                restauradosJson++;
            }
        } catch (e) {}
    }

    let restauradosFilas = 0;
    for (const { tabla, coleccion } of TABLAS_SQLITE) {
        try {
            const cols = dbSqlite.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name);
            if (!cols.length) continue;
            const snap = await firestore.collection(coleccion).get();
            if (snap.empty) continue;

            const placeholders = cols.map(() => '?').join(',');
            const stmt = dbSqlite.prepare(`INSERT OR IGNORE INTO ${tabla} (${cols.join(',')}) VALUES (${placeholders})`);
            dbSqlite.exec('BEGIN');
            try {
                for (const doc of snap.docs) {
                    const data = doc.data() || {};
                    const vals = cols.map(c => (data[c] === undefined ? null : data[c]));
                    const info = stmt.run(...vals);
                    restauradosFilas += info?.changes || 0;
                }
                dbSqlite.exec('COMMIT');
            } catch (eTx) {
                try { dbSqlite.exec('ROLLBACK'); } catch (_) {}
            }
        } catch (e) {}
    }

    return { ok: true, restauradosJson, restauradosFilas };
}

/** Cuenta documentos reales existentes en Firestore por colección. */
async function verificarEstadoRemoto() {
    const firestore = obtenerFirestore();
    if (!firestore) return { ok: false, motivo: estadoInit.motivo };
    const conteos = {};
    const colecciones = [...TABLAS_SQLITE.map(t => t.coleccion), 'sistema'];
    for (const col of colecciones) {
        const agg = await firestore.collection(col).count().get();
        conteos[col] = agg.data().count;
    }
    return { ok: true, proyecto: estadoInit.projectId, conteos };
}

module.exports = {
    RUTAS_JSON_SISTEMA,
    TABLAS_SQLITE,
    syncDeshabilitado,
    resolverRutaCredencial,
    cargarCredencial,
    docIdSeguro,
    sanitizarDoc,
    obtenerFirestore,
    estadoFirebase,
    escribirDoc,
    escribirLote,
    syncObservacionVivoRow,
    syncCierrePartidoObservaciones,
    syncPrediccionPorId,
    syncPrediccionesPartido,
    syncCandidatosPartido,
    syncCalibracionLiga,
    syncEventoAprendizaje,
    syncConversacion,
    syncMemoriaUsuario,
    syncSistema,
    esperarSyncNube,
    subirTodoAFirebase,
    hidratarDesdeFirebase,
    verificarEstadoRemoto
};
