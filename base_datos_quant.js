/**
 * BASE DE DATOS CUANTITATIVA PERSISTENTE (SQLITE NATIVO NODE 22)
 * Almacena memoria de conversación, perfil de usuario, calibración diaria del algoritmo,
 * partidos auditados y aprendizaje continuo sin dependencias externas.
 */

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'base_datos_quant.sqlite');

let dbInstance = null;

function obtenerDB() {
    if (!dbInstance) {
        dbInstance = new DatabaseSync(DB_PATH);
        inicializarTablas(dbInstance);
    }
    return dbInstance;
}

function inicializarTablas(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS memoria_usuario (
            clave TEXT PRIMARY KEY,
            valor TEXT,
            actualizado_el TEXT
        );

        CREATE TABLE IF NOT EXISTS conversaciones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha TEXT,
            pregunta TEXT,
            partido TEXT,
            respuesta TEXT,
            motor TEXT
        );

        CREATE TABLE IF NOT EXISTS partidos_monitoreados (
            id TEXT PRIMARY KEY,
            liga TEXT,
            local TEXT,
            visitante TEXT,
            fecha TEXT,
            estado TEXT,
            marcador TEXT,
            prob_local REAL,
            prob_empate REAL,
            prob_visita REAL,
            jugada_recomendada TEXT,
            cuota REAL,
            acierto_esperado REAL,
            fecha_analisis TEXT
        );

        CREATE TABLE IF NOT EXISTS calibracion_algoritmo (
            liga_id TEXT PRIMARY KEY,
            nombre_liga TEXT,
            total_partidos INTEGER DEFAULT 0,
            aciertos INTEGER DEFAULT 0,
            tasa_acierto REAL DEFAULT 0.0,
            factor_local REAL DEFAULT 1.15,
            promedio_goles REAL DEFAULT 2.45,
            ultima_actualizacion TEXT
        );

        CREATE TABLE IF NOT EXISTS tickets_historial (
            id TEXT PRIMARY KEY,
            partido TEXT,
            mercado TEXT,
            cuota REAL,
            monto REAL,
            resultado TEXT,
            pl REAL,
            fecha TEXT
        );
    `);
}

let FB_SYNC = null;
function fbSync() {
    if (!FB_SYNC) { try { FB_SYNC = require('./ia/firebase_sync'); } catch (e) {} }
    return FB_SYNC;
}

// 1. Memoria de Clave-Valor (Perfil, Preferencias, Contexto Activo)
function guardarDatoUsuario(clave, valor) {
    const db = obtenerDB();
    const valStr = typeof valor === 'object' ? JSON.stringify(valor) : String(valor);
    const ahora = new Date().toISOString();
    const stmt = db.prepare(`
        INSERT INTO memoria_usuario (clave, valor, actualizado_el)
        VALUES (?, ?, ?)
        ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = excluded.actualizado_el
    `);
    stmt.run(clave, valStr, ahora);
    fbSync()?.syncMemoriaUsuario(clave, valStr, ahora);
}

function obtenerDatoUsuario(clave, valorPorDefecto = null) {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT valor FROM memoria_usuario WHERE clave = ?`);
    const fila = stmt.get(clave);
    if (!fila) return valorPorDefecto;
    try {
        return JSON.parse(fila.valor);
    } catch (e) {
        return fila.valor;
    }
}

// 2. Historial de Conversación Persistente
function registrarInteraccion({ pregunta, partido, respuesta, motor = 'Nvidia Nemotron + Muse' }) {
    const db = obtenerDB();
    const ahora = new Date().toLocaleString('es-PE', { timeZone: 'America/Lima' });
    const stmt = db.prepare(`
        INSERT INTO conversaciones (fecha, pregunta, partido, respuesta, motor)
        VALUES (?, ?, ?, ?, ?)
    `);
    const info = stmt.run(ahora, pregunta, partido || null, respuesta, motor);
    fbSync()?.syncConversacion(info?.lastInsertRowid, {
        fecha: ahora, pregunta, partido: partido || null, respuesta, motor
    });

    if (partido) {
        guardarDatoUsuario('ultimo_partido_discutido', partido);
    }
}

function obtenerUltimasConversaciones(limite = 5) {
    const db = obtenerDB();
    const stmt = db.prepare(`
        SELECT fecha, pregunta, partido, respuesta 
        FROM conversaciones 
        ORDER BY id DESC 
        LIMIT ?
    `);
    return stmt.all(limite);
}

// 3. Alimentación y Calibración Diaria del Algoritmo
function registrarResultadoPartido({ ligaId, nombreLiga, local, visitante, gL, gV, jugadaRecomendada, acerto }) {
    const db = obtenerDB();
    const ahora = new Date().toISOString();

    const stmtSelect = db.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`);
    let fila = stmtSelect.get(ligaId);

    let total = fila ? fila.total_partidos + 1 : 1;
    let aciertos = fila ? fila.aciertos + (acerto ? 1 : 0) : (acerto ? 1 : 0);
    let tasa = +((aciertos / total) * 100).toFixed(1);

    const stmtUpsert = db.prepare(`
        INSERT INTO calibracion_algoritmo (liga_id, nombre_liga, total_partidos, aciertos, tasa_acierto, ultima_actualizacion)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(liga_id) DO UPDATE SET
            total_partidos = excluded.total_partidos,
            aciertos = excluded.aciertos,
            tasa_acierto = excluded.tasa_acierto,
            ultima_actualizacion = excluded.ultima_actualizacion
    `);
    stmtUpsert.run(ligaId, nombreLiga, total, aciertos, tasa, ahora);
    fbSync()?.syncCalibracionLiga(ligaId, db);

    // AUTO-ALIMENTACIÓN REAL: un resultado real ya NO solo suma un contador.
    // Dispara la re-estimación por MLE de esa liga, que escribe
    // factor_local / promedio_goles / rho en la BD y por tanto CAMBIA el modelo.
    // (require perezoso para evitar un ciclo de carga con ia/auto_alimentacion)
    try {
        require('./ia/auto_alimentacion').reestimarLiga(ligaId);
    } catch (e) { /* no bloquea la liquidación */ }
}

function obtenerResumenCalibracion() {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT * FROM calibracion_algoritmo ORDER BY total_partidos DESC`);
    return stmt.all();
}

function obtenerCalibracionLiga(ligaId) {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`);
    return stmt.get(ligaId) || null;
}

module.exports = {
    obtenerDB,
    guardarDatoUsuario,
    obtenerDatoUsuario,
    registrarInteraccion,
    obtenerUltimasConversaciones,
    registrarResultadoPartido,
    obtenerResumenCalibracion,
    obtenerCalibracionLiga
};
