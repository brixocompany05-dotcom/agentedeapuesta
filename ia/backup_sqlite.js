'use strict';

/**
 * Backup consistente de SQLite usando VACUUM INTO.
 * Uso: npm run backup
 * Conserva los últimos 14 archivos en ./backups.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const RAIZ = path.resolve(__dirname, '..');
const DB = path.join(RAIZ, 'base_datos_quant.sqlite');
const DIR = path.join(RAIZ, 'backups');

function main() {
    if (!fs.existsSync(DB)) throw new Error(`No existe ${DB}`);
    fs.mkdirSync(DIR, { recursive: true });
    const sello = new Date().toISOString().replace(/[:.]/g, '-');
    const destino = path.join(DIR, `base_datos_quant-${sello}.sqlite`);
    const db = new DatabaseSync(DB);
    try {
        db.exec(`VACUUM INTO '${destino.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    } finally {
        db.close();
    }
    const archivos = fs.readdirSync(DIR)
        .filter(f => /^base_datos_quant-.*\.sqlite$/.test(f))
        .map(f => ({ f, t: fs.statSync(path.join(DIR, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t);
    for (const viejo of archivos.slice(14)) {
        try { fs.unlinkSync(path.join(DIR, viejo.f)); } catch (_) {}
    }
    console.log(JSON.stringify({ ok: true, destino, backups: Math.min(archivos.length, 14) }, null, 2));
}

if (require.main === module) {
    try { main(); } catch (e) {
        console.error(JSON.stringify({ ok: false, error: e.message }, null, 2));
        process.exit(1);
    }
}

module.exports = { main };
