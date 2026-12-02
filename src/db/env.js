'use strict';

/**
 * Carga local y segura del .env de la raíz del repositorio.
 *
 * - No usa dependencias externas.
 * - No sobreescribe variables ya presentes en process.env.
 * - Nunca imprime valores (solo devuelve las claves cargadas).
 * - El archivo .env está en .gitignore y no debe commitearse.
 */

const fs = require('fs');
const path = require('path');

const ENV_PATH = path.resolve(__dirname, '..', '..', '.env');

function parseEnv(text) {
    const out = {};
    const source = String(text || '').replace(/^\uFEFF/, '');
    for (const rawLine of source.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eq = withoutExport.indexOf('=');
        if (eq <= 0) continue;
        const key = withoutExport.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        let value = withoutExport.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"'))
            || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        out[key] = value;
    }
    return out;
}

function applyEnv(values, env = process.env) {
    const applied = [];
    for (const [key, value] of Object.entries(values || {})) {
        if (Object.prototype.hasOwnProperty.call(env, key)) continue;
        env[key] = value;
        applied.push(key);
    }
    return applied;
}

/**
 * Carga .env si existe. Las variables ya definidas en el entorno tienen
 * prioridad (útil para CI, producción local o tests).
 */
function loadEnv(filePath = ENV_PATH, env = process.env) {
    if (!fs.existsSync(filePath)) return { loaded: [], values: {} };
    const values = parseEnv(fs.readFileSync(filePath, 'utf8'));
    const loaded = applyEnv(values, env);
    return { loaded, values };
}

module.exports = {
    ENV_PATH,
    parseEnv,
    applyEnv,
    loadEnv
};
