'use strict';

/**
 * Chequeo de sintaxis de todos los .js del repo (sin dependencias).
 * Uso: node scripts/check_syntax.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const RAIZ = path.resolve(__dirname, '..');
const EXCLUIR = new Set(['node_modules', '.git', 'backups', 'dist', 'coverage']);

function recorrer(dir, out = []) {
    for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entrada.name.startsWith('.') && entrada.name !== '.github') continue;
        const full = path.join(dir, entrada.name);
        if (entrada.isDirectory()) {
            if (!EXCLUIR.has(entrada.name)) recorrer(full, out);
        } else if (entrada.isFile() && entrada.name.endsWith('.js')) {
            out.push(full);
        }
    }
    return out;
}

const archivos = recorrer(RAIZ);
const errores = [];
for (const archivo of archivos) {
    try {
        execFileSync(process.execPath, ['--check', archivo], { stdio: 'pipe' });
    } catch (e) {
        errores.push({
            archivo: path.relative(RAIZ, archivo),
            error: String(e.stderr || e.message || e).split('\n').slice(0, 6).join('\n')
        });
    }
}

if (errores.length) {
    console.error(JSON.stringify({ ok: false, revisados: archivos.length, errores }, null, 2));
    process.exit(1);
}
console.log(JSON.stringify({ ok: true, revisados: archivos.length }, null, 2));
