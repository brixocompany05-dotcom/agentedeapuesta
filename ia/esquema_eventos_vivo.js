'use strict';

/**
 * Esquema de `eventos_vivo`.
 * Vive aparte para que la base se cree al arrancar sin cargar clientes de red.
 */

const COLUMNAS_EXTRA = [
    ['minuto_texto', 'TEXT'],
    ['categoria', 'TEXT']
];

function asegurarTabla(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS eventos_vivo (
            id TEXT PRIMARY KEY,
            partido_id TEXT NOT NULL,
            liga_id TEXT,
            liga_nombre TEXT,
            local TEXT,
            visita TEXT,
            fecha TEXT,
            minuto_evento INTEGER,
            minuto_texto TEXT,
            minuto_actual INTEGER,
            tipo TEXT,
            categoria TEXT,
            equipo TEXT,
            texto TEXT,
            gol INTEGER DEFAULT 0,
            live_h REAL,
            live_d REAL,
            live_a REAL,
            live_linea REAL,
            live_over REAL,
            live_under REAL,
            lambda_vivo_l REAL,
            lambda_vivo_v REAL,
            goles_l INTEGER,
            goles_v INTEGER,
            registrado_el TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_eventos_partido ON eventos_vivo(partido_id, minuto_evento);
        CREATE INDEX IF NOT EXISTS idx_eventos_tipo ON eventos_vivo(tipo);
        CREATE INDEX IF NOT EXISTS idx_eventos_categoria ON eventos_vivo(categoria);
    `);

    // Compatibilidad si la tabla se creó con una versión anterior.
    try {
        const existentes = new Set(db.prepare('PRAGMA table_info(eventos_vivo)').all().map(c => c.name));
        for (const [nombre, tipo] of COLUMNAS_EXTRA) {
            if (!existentes.has(nombre)) db.exec(`ALTER TABLE eventos_vivo ADD COLUMN ${nombre} ${tipo}`);
        }
    } catch (_) {}
}

module.exports = { asegurarTabla };
