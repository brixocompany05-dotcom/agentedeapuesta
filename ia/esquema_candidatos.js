'use strict';

/**
 * Esquema de `candidatos_jugadas`.
 * Guarda TODAS las jugadas evaluadas de un partido, no solo la elegida.
 * Sirve para medir, por mercado, cuál acierta y cuál da ROI con el tiempo.
 */

function asegurarTabla(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS candidatos_jugadas (
            id TEXT PRIMARY KEY,
            partido_id TEXT NOT NULL,
            liga_id TEXT,
            liga_nombre TEXT,
            local TEXT,
            visita TEXT,
            fase TEXT,
            fecha TEXT,
            minuto INTEGER,
            clave TEXT,
            mercado TEXT,
            prob REAL,
            cuota REAL,
            prob_implicita REAL,
            ev REAL,
            edge REAL,
            bloqueo TEXT,
            elegida INTEGER DEFAULT 0,
            marcador_momento_l INTEGER,
            marcador_momento_v INTEGER,
            marcador_final_l INTEGER,
            marcador_final_v INTEGER,
            outcome TEXT,
            acierto INTEGER,
            roi REAL,
            cerrado INTEGER DEFAULT 0,
            metadata_json TEXT,
            creado_el TEXT,
            cerrado_el TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_cand_partido ON candidatos_jugadas(partido_id, fase);
        CREATE INDEX IF NOT EXISTS idx_cand_clave ON candidatos_jugadas(clave);
        CREATE INDEX IF NOT EXISTS idx_cand_cerrado ON candidatos_jugadas(cerrado);
    `);
}

module.exports = { asegurarTabla };
