'use strict';

/**
 * VALIDACIÓN DE ENTORNO
 * =====================
 * Detecta configuraciones incompletas al arrancar y las expone en /status.
 * No tumba el bot: solo avisa. Un servicio que falla cerrado debe decirlo.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');

const RAIZ = path.resolve(__dirname, '..');

function cargarEnvLocal() {
    try {
        const envPath = path.join(RAIZ, '.env');
        if (!fs.existsSync(envPath)) return;
        for (const linea of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
            const m = linea.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
            if (m && !process.env[m[1]]) {
                process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '').trim();
            }
        }
    } catch (_) {}
}

function tieneEnv(...claves) {
    return claves.some(k => String(process.env[k] || '').trim().length > 0);
}

function tieneTelegramConfig() {
    try {
        const c = U.leerJSON(path.join(RAIZ, 'telegram_config.json'), {}) || {};
        return { botToken: Boolean(c.botToken), chatId: Boolean(c.chatId) };
    } catch (_) {
        return { botToken: false, chatId: false };
    }
}

function tieneMimoConfig() {
    try {
        const LLM = require('./llm_cliente');
        return Boolean(LLM.cargarConfig()?.apiKey);
    } catch (_) {
        return false;
    }
}

function estado() {
    cargarEnvLocal();
    const tg = tieneTelegramConfig();
    const faltantes = [];
    const warnings = [];
    const presentes = [];

    if (!tieneEnv('BOT_TOKEN', 'TELEGRAM_BOT_TOKEN') && !tg.botToken) faltantes.push('BOT_TOKEN');
    else presentes.push('BOT_TOKEN');
    if (!tieneEnv('CHAT_ID', 'TELEGRAM_CHAT_ID') && !tg.chatId) faltantes.push('CHAT_ID');
    else presentes.push('CHAT_ID');
    if (!tieneMimoConfig()) faltantes.push('MIMO_API_KEY');
    else presentes.push('MIMO_API_KEY');
    if (!tieneEnv('COLECTA_TOKEN')) faltantes.push('COLECTA_TOKEN');
    else presentes.push('COLECTA_TOKEN');

    const tursoUrl = tieneEnv('TURSO_DATABASE_URL');
    const tursoToken = tieneEnv('TURSO_AUTH_TOKEN');
    if (!tursoUrl || !tursoToken) {
        warnings.push(`Turso incompleto: ${!tursoUrl ? 'falta TURSO_DATABASE_URL ' : ''}${!tursoToken ? 'falta TURSO_AUTH_TOKEN' : ''}`.trim());
    } else {
        presentes.push('TURSO');
    }
    if (!tieneEnv('THE_ODDS_API_KEY')) warnings.push('THE_ODDS_API_KEY ausente (fallback de cuotas limitado)');
    if (!tieneEnv('FIVE_DOLLAR_API_KEY')) warnings.push('FIVE_DOLLAR_API_KEY ausente (cuotas live limitadas)');

    return {
        ok: faltantes.length === 0,
        faltantes,
        warnings,
        presentes,
        revisadoEn: new Date().toISOString()
    };
}

function validarEntorno(logger = console) {
    const e = estado();
    if (e.faltantes.length) {
        logger.warn?.(`⚠️ Entorno incompleto: faltan ${e.faltantes.join(', ')}`);
    }
    for (const w of e.warnings) logger.warn?.(`⚠️ ${w}`);
    return e;
}

module.exports = { estado, validarEntorno, cargarEnvLocal };
