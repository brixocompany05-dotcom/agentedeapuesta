/**
 * BOT INTERACTIVO DE TELEGRAM (MODO BAJO DEMANDA)
 * ==============================================
 * Sin radar en segundo plano, sin bucles de vigilancia y sin alertas automáticas.
 * Responde únicamente cuando el usuario escribe por Telegram (/radar, /hoy, /ticket,
 * /encurso, /historial, o nombre de un partido).
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const { procesarConsulta } = require('./analitica_futbol');
const VIVO = require('./ia/vivo_global');
const CONOCIMIENTO = require('./ia/conocimiento_vivo');
const MEMORIA_CASOS = require('./ia/memoria_casos');

const TELEGRAM_CONFIG_PATH = path.join(__dirname, 'telegram_config.json');
const LOG_PATH = path.join(__dirname, 'centinela.log');

// Blindaje global: el bot nunca muere por desconexiones o promesas no capturadas
process.on('uncaughtException', (err) => {
    const timestamp = new Date().toLocaleTimeString('es-PE');
    const msg = `[${timestamp}] 🛑 [Excepción Evitada]: ${err.stack || err.message}\n`;
    try {
        fs.appendFileSync(LOG_PATH, msg, 'utf8');
    } catch(e) {}
    console.error(msg);
});

process.on('unhandledRejection', (reason) => {
    const timestamp = new Date().toLocaleTimeString('es-PE');
    const msg = `[${timestamp}] 🛑 [Promesa Rechazada Evitada]: ${reason?.stack || reason}\n`;
    try {
        fs.appendFileSync(LOG_PATH, msg, 'utf8');
    } catch(e) {}
    console.error(msg);
});

let ultimoUpdateId = 0;
let procesandoTelegram = false;

function registrarLog(texto) {
    const timestamp = new Date().toLocaleTimeString('es-PE');
    const linea = `[${timestamp}] ${texto}\n`;
    try {
        fs.appendFileSync(LOG_PATH, linea, 'utf8');
    } catch (e) {}
    console.log(linea.trim());
}

function obtenerConfigTelegram() {
    let conf = {
        activo: true,
        botToken: process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN,
        chatId: process.env.CHAT_ID || process.env.TELEGRAM_CHAT_ID
    };
    try {
        if (fs.existsSync(TELEGRAM_CONFIG_PATH)) {
            const f = JSON.parse(fs.readFileSync(TELEGRAM_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
            conf = { ...conf, ...f };
        }
    } catch (e) {}
    return conf;
}

// Comandos locales de consulta directa
const COMANDOS_DE_ESTADO = /^(hola|buenas|saludos|aprendizaje|conocimiento|vetos|ia|auditoriaia|historial|historialdoc|historialcsv|encurso|en\s+curso|pendientes|activas|paper|pronosticos|aciertos|alertas|banca|bankroll|bank|\/start|\/aprendizaje|\/conocimiento|\/lecciones|\/vetos|\/ia|\/historial|\/historialdoc|\/historialcsv|\/encurso|\/pendientes|\/activas|\/paper|\/pronosticos|\/aciertos|\/alertas|\/banca|\/bankroll|\/bank)\b/i;

/**
 * Motor único EN VIVO: busca cualquier partido/equipo del mundo jugándose AHORA
 * en ESPN y devuelve la jugada a ganar + lectura táctica adaptativa.
 */
async function responderEnVivo(texto) {
    const r = await VIVO.resolverConsultaEnVivo(texto);
    if (!process.env.NODE_TEST_CONTEXT && process.env.FIREBASE_SYNC_DISABLE !== '1') {
        try {
            const info = r?.analisis?.info;
            const partido = info ? `${info.local?.nombre || ''} vs ${info.visitante?.nombre || ''}` : null;
            require('./base_datos_quant').registrarInteraccion({
                pregunta: texto,
                partido,
                respuesta: r.texto,
                motor: 'VivoGlobal + MiMo v2.6 Flash'
            });
        } catch (e) {}
    }
    return r.texto;
}

let ultimoInicioTelegramMs = 0;

function dividirTextoTelegram(texto, maxLen = 3900) {
    const t = String(texto || '').trim();
    if (!t) return ['ℹ️ Sin datos disponibles para esa consulta ahora mismo.'];
    if (t.length <= maxLen) return [t];
    const partes = [];
    let resto = t;
    while (resto.length > maxLen) {
        let corte = resto.lastIndexOf('\n', maxLen);
        if (corte < Math.floor(maxLen * 0.4)) corte = maxLen;
        partes.push(resto.slice(0, corte).trim());
        resto = resto.slice(corte).trim();
    }
    if (resto) partes.push(resto);
    return partes;
}

async function enviarMensajeTelegram(conf, chatId, texto) {
    const partes = dividirTextoTelegram(texto, 3900);
    for (const parte of partes) {
        const resEnvio = await fetch(`https://api.telegram.org/bot${conf.botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: parte,
                parse_mode: 'HTML'
            }),
            signal: AbortSignal.timeout(10000)
        });
        if (!resEnvio.ok) {
            const errBody = await resEnvio.text().catch(() => '');
            registrarLog(`⚠️ sendMessage HTML falló (${resEnvio.status}): ${errBody.slice(0, 140)}`);
            const resPlano = await fetch(`https://api.telegram.org/bot${conf.botToken}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text: parte.replace(/<[^>]+>/g, '') || 'ℹ️ Respuesta generada.'
                }),
                signal: AbortSignal.timeout(10000)
            });
            if (!resPlano.ok) {
                registrarLog(`⚠️ sendMessage plano falló (${resPlano.status})`);
            }
        }
    }
}

async function enviarDocumentoTelegram(conf, chatId, nombreArchivo, contenido, mimeType = 'text/html; charset=utf-8', caption = '') {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('document', new Blob([contenido], { type: mimeType }), nombreArchivo);
    if (caption) {
        form.append('caption', caption);
        form.append('parse_mode', 'HTML');
    }
    const res = await fetch(`https://api.telegram.org/bot${conf.botToken}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`sendDocument falló (${res.status}): ${errBody.slice(0, 140)}`);
    }
}

const updatesProcesados = new Set();
let promesaHidratacion = Promise.resolve();

function obtenerSecretoWebhook(botToken) {
    return crypto.createHash('sha256').update(`wh_${botToken}`).digest('hex').slice(0, 48);
}

async function esperarHidratacionInicial(maxMs = 9000) {
    try {
        await Promise.race([
            promesaHidratacion,
            new Promise(resolve => setTimeout(resolve, maxMs))
        ]);
    } catch (e) {}
}

async function procesarUpdateTelegram(item, conf) {
    if (!item) return;
    if (item.update_id !== undefined) {
        if (updatesProcesados.has(item.update_id)) return;
        updatesProcesados.add(item.update_id);
        if (updatesProcesados.size > 300) {
            const primero = updatesProcesados.values().next().value;
            updatesProcesados.delete(primero);
        }
    }

    if (item.callback_query) {
        try {
            await fetch(`https://api.telegram.org/bot${conf.botToken}/answerCallbackQuery`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ callback_query_id: item.callback_query.id })
            });
        } catch (e) {}
        return;
    }

    const msg = item.message;
    if (!msg || !msg.text) return;
    if (conf.chatId && String(msg.chat.id) !== String(conf.chatId)) return;

    await esperarHidratacionInicial(9000);

    const textoOriginal = msg.text.trim();
    let texto = textoOriginal;

    if (texto === '/aprendizaje' || texto === '/conocimiento' || texto === '/lecciones') texto = 'aprendizaje';
    if (/^\/(historial|paper|pronosticos|aciertos)(\s+.+)?$/i.test(texto)) {
        texto = texto.replace(/^\//, '');
    }
    if (/^\/alertas(\s+.+)?$/i.test(texto)) {
        texto = texto.replace(/^\//, '');
    }
    if (texto === '/start') texto = 'hola';

    registrarLog(`📩 Consulta recibida por Telegram: "${textoOriginal}"`);

    try {
        await fetch(`https://api.telegram.org/bot${conf.botToken}/sendChatAction`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: msg.chat.id, action: 'typing' })
        });
    } catch (e) {}

    let respuesta = "";
    let yaEditadoMensaje = false;
    const esCortesia = /^(gracias|muchas gracias|ok|okay|vale|listo|perfecto|genial|chevere|excelente|dale)[!.]*$/i.test(textoOriginal);
    const esComandoEstado = COMANDOS_DE_ESTADO.test(texto) || COMANDOS_DE_ESTADO.test(textoOriginal);

    if (esCortesia) {
        respuesta = 'Listo. Escribe un partido o usa /partidos, /vivo o /paper.';
    } else {
        const BT = require('./ia/backtest_roi');
        const solDoc = BT.parsearSolicitudDocumentoHistorial(textoOriginal);
        if (solDoc) {
            if (!process.env.NODE_TEST_CONTEXT) {
                try {
                    await Promise.race([
                        cerrarPartidosPendientesRapido(12),
                        new Promise(resolve => setTimeout(resolve, 5500))
                    ]);
                } catch (e) {}
            }
            try {
                const doc = BT.generarDocumentoHistorial(solDoc);
                await enviarDocumentoTelegram(conf, msg.chat.id, doc.nombreArchivo, doc.contenido, doc.mimeType, doc.caption);
                registrarLog(`📄 Documento de historial enviado (${doc.nombreArchivo}) para: "${textoOriginal}"`);
                return;
            } catch (e) {
                respuesta = `Error generando documento de historial: ${e.message}`;
            }
        } else if (esComandoEstado) {
            try {
                respuesta = await procesarConsulta(texto, [], { chatId: msg.chat.id });
            } catch (e) {
                respuesta = `Error al resolver comando: ${e.message}`;
            }
        } else if (/^\//.test(textoOriginal) && !/^\/(vivo|partidos|paper|radar|ticket|hoy|previa|alertas|historial|historialdoc|historialcsv|encurso|pendientes|activas)\b/i.test(textoOriginal)) {
            respuesta = `<b>Comandos:</b>\n/vivo — Lista en vivo (elegís número)\n/partidos — Lista pre-partido (elegís número)\n/paper — Paper multi-mercado (sin dinero real)\n/ticket — Ticket combinado (3-7)\n/encurso — Jugadas activas\n/historial — Mis aciertos y fallos\n/historialdoc — Descargar historial (hoy, mes, YYYY-MM-DD, YYYY-MM)`;
        } else {
            // Sin límite de tiempo: /radar, /ticket y combinadas esperan SIEMPRE a MiMo (thinking).
            // Fase 9: avisar al usuario que MiMo está analizando; mantener "escribiendo..." cada 4 s y
            // editar el mensaje inicial con el resultado al terminar.
            const esSeleccionMenu = /^\d{1,2}$/.test(textoOriginal.trim())
                && Boolean(require('./ia/menu_partidos').obtenerLista(msg.chat.id));
            const esPaperLargo = /^\/?paper\s+(run|radar)\b/i.test(textoOriginal.trim());
            const esAnalisis = /\/(radar|ticket|hoy|previa)\b/i.test(textoOriginal) || esSeleccionMenu || esPaperLargo;
            let idMensajeEspera = null;
            if (esAnalisis && !process.env.NODE_TEST_CONTEXT) {
                try {
                    const resEspera = await fetch(`https://api.telegram.org/bot${conf.botToken}/sendMessage`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chat_id: msg.chat.id,
                            text: esSeleccionMenu
                                ? '🤖 MiMo está analizando el partido con thinking… puede tardar unos minutos.'
                                : '🤖 MiMo está analizando los partidos con thinking… puede tardar unos minutos.'
                        }),
                        signal: AbortSignal.timeout(10000)
                    });
                    const jEspera = await resEspera.json().catch(() => null);
                    idMensajeEspera = jEspera?.result?.message_id || null;
                } catch (e) {}
            }
            const latido = setInterval(() => {
                fetch(`https://api.telegram.org/bot${conf.botToken}/sendChatAction`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ chat_id: msg.chat.id, action: 'typing' })
                }).catch(() => {});
            }, 4000);
            try {
                // Los comandos de menú y la selección numérica van al router de
                // analitica_futbol. Antes caían en responderEnVivo y buscaban
                // un partido llamado "vivo", "partidos" o "paper".
                const esComandoMenu = /^\/(vivo|partidos|paper)\b/i.test(textoOriginal.trim());
                if (esComandoMenu || esSeleccionMenu) {
                    respuesta = await procesarConsulta(texto, [], { chatId: msg.chat.id });
                    registrarLog(`[RESPUESTA] fuente=MENU | "${textoOriginal}"`);
                } else {
                    respuesta = await responderEnVivo(textoOriginal);
                    registrarLog(`[RESPUESTA] fuente=VIVO_GLOBAL | "${textoOriginal}"`);
                }
            } catch (e) {
                respuesta = `Error consultando partido: ${e.message}`;
            } finally {
                clearInterval(latido);
            }
            if (idMensajeEspera && respuesta && String(respuesta).length <= 4096) {
                try {
                    const rEdit = await fetch(`https://api.telegram.org/bot${conf.botToken}/editMessageText`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chat_id: msg.chat.id,
                            message_id: idMensajeEspera,
                            text: String(respuesta).replace(/={10,}/g, '').trim(),
                            parse_mode: 'HTML'
                        }),
                        signal: AbortSignal.timeout(10000)
                    });
                    if (rEdit && rEdit.ok) { idMensajeEspera = null; yaEditadoMensaje = true; } // editado: no enviar duplicado
                } catch (e) {}
            }
        }
    }

    if (!yaEditadoMensaje) {
        const respLimpia = String(respuesta || '').replace(/={10,}/g, '').trim() || 'Sin datos para esa consulta. Usa /partidos, /vivo o /paper.';
        try {
            await enviarMensajeTelegram(conf, msg.chat.id, respLimpia);
        } catch (errEnv) {
            registrarLog(`⚠️ Error al enviar respuesta Telegram: ${errEnv.message}`);
        }
    }

    registrarLog(`📤 Respuesta enviada a Telegram para: "${textoOriginal}"`);
}

async function escucharMensajesTelegram() {
    if (procesandoTelegram) {
        if (ultimoInicioTelegramMs && (Date.now() - ultimoInicioTelegramMs) > 165000) {
            registrarLog('⚠️ Watchdog Telegram: liberando lock tras >165s sin respuesta.');
            procesandoTelegram = false;
        } else {
            return;
        }
    }
    procesandoTelegram = true;
    ultimoInicioTelegramMs = Date.now();

    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return;

        const url = `https://api.telegram.org/bot${conf.botToken}/getUpdates?offset=${ultimoUpdateId + 1}&timeout=1`;
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        const data = await res.json();
        if (data && data.ok === false) {
            registrarLog(`⚠️ Telegram getUpdates error ${data.error_code || ''}: ${data.description || 'desconocido'}`);
            return;
        }

        if (data.result && data.result.length > 0) {
            const updates = data.result;
            ultimoUpdateId = updates[updates.length - 1].update_id;
            for (const item of updates) {
                await procesarUpdateTelegram(item, conf);
            }
        }
    } catch (e) {
        registrarLog(`⚠️ Error en escucharMensajesTelegram: ${e.message}`);
    } finally {
        procesandoTelegram = false;
    }
}

async function configurarWebhookTelegram(urlPublica) {
    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return false;
        const base = String(urlPublica || '').replace(/\/+$/, '');
        if (!base.startsWith('https://')) return false;
        const webhookUrl = `${base}/telegram-webhook`;
        const secretToken = obtenerSecretoWebhook(conf.botToken);
        const res = await fetch(`https://api.telegram.org/bot${conf.botToken}/setWebhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                url: webhookUrl,
                secret_token: secretToken,
                allowed_updates: ['message', 'callback_query']
            }),
            signal: AbortSignal.timeout(10000)
        });
        const data = await res.json().catch(() => ({}));
        if (data.ok) {
            registrarLog(`🔗 Telegram Webhook activo: ${webhookUrl}`);
            return true;
        }
        registrarLog(`⚠️ setWebhook falló: ${data.description || res.status}`);
        return false;
    } catch (e) {
        registrarLog(`⚠️ Error configurando Webhook Telegram: ${e.message}`);
        return false;
    }
}

async function configurarComandosBot() {
    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return;

        const url = `https://api.telegram.org/bot${conf.botToken}/setMyCommands`;
        const comandos = [
            { command: "partidos", description: "Elegí un partido pre-partido" },
            { command: "vivo", description: "Elegí un partido en vivo" },
            { command: "paper", description: "Paper: estado, corrida y cierre" },
            { command: "start", description: "Ayuda" }
        ];

        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands: comandos })
        });
        const data = await res.json();
        if (data.ok) {
            registrarLog('✅ Menú de comandos nativo de Telegram registrado con éxito.');
        }
    } catch (e) {
        registrarLog(`⚠️ Error al registrar comandos en Telegram: ${e.message}`);
    }
}

let recoleccionEnCurso = false;
let autoanalisisEnCurso = false;

function autorizarColecta(req) {
    const esperado = String(process.env.COLECTA_TOKEN || '').trim();
    if (!esperado) return { ok: false, status: 503, motivo: 'COLECTA_TOKEN no configurado en el servidor' };
    const directo = String(req.headers['x-collect-token'] || '').trim();
    const auth = String(req.headers['authorization'] || '');
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const recibido = directo || bearer;
    if (!recibido || recibido !== esperado) return { ok: false, status: 403, motivo: 'token de recolección inválido' };
    return { ok: true };
}

function iniciarServidorHTTP() {
    const PORT = process.env.PORT || 3000;
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const path = url.pathname;
        if (req.method === 'POST' && path === '/telegram-webhook') {
            const conf = obtenerConfigTelegram();
            const esperado = conf.botToken ? obtenerSecretoWebhook(conf.botToken) : null;
            const recibido = req.headers['x-telegram-bot-api-secret-token'];
            if (!esperado || recibido !== esperado) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false }));
            }
            let body = '';
            req.on('data', chunk => {
                body += chunk;
                if (body.length > 512 * 1024) req.destroy();
            });
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                try {
                    const update = JSON.parse(body);
                    procesarUpdateTelegram(update, conf).catch(err => {
                        registrarLog(`⚠️ Error procesando webhook Telegram: ${err.message}`);
                    });
                } catch (e) {}
            });
            return;
        }
        if (path === '/health' || path === '/ping') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'OK', hora: new Date().toISOString() }));
        }
        if (path === '/collect' || path === '/collect-ml') {
            const auth = autorizarColecta(req);
            if (!auth.ok) {
                res.writeHead(auth.status, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: auth.motivo }));
            }
            if (recoleccionEnCurso) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'recolección ya en curso' }));
            }
            recoleccionEnCurso = true;
            Promise.resolve()
                .then(() => require('./ia/recolector_ml')
                    .ejecutarCicloRecoleccion({ maxEnVivo: 10, cerrarPendientesFn: cerrarPartidosPendientesRapido }))
                .then(out => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(out));
                })
                .catch(err => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: err?.message || 'error' }));
                })
                .finally(() => { recoleccionEnCurso = false; });
            return;
        }
        if (path === '/autoanalisis') {
            const auth = autorizarColecta(req);
            if (!auth.ok) {
                res.writeHead(auth.status, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: auth.motivo }));
            }
            if (autoanalisisEnCurso) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'autoanálisis ya en curso' }));
            }
            autoanalisisEnCurso = true;
            Promise.resolve()
                .then(async () => {
                    const out = await require('./ia/autoanalisis').ejecutarAutoanalisis({
                        maxPrevia: 6,
                        maxVivo: 4
                    });
                    let cerrados = 0;
                    try { cerrados = await cerrarPartidosPendientesRapido(5); } catch (_) {}
                    return { ...out, cerrados };
                })
                .then(out => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(out));
                })
                .catch(err => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: err?.message || 'error' }));
                })
                .finally(() => { autoanalisisEnCurso = false; });
            return;
        }
        if (path === '/status') {
            const mc = MEMORIA_CASOS.resumenObservaciones();
            let calVivo = null;
            let iaAud = null;
            try { calVivo = require('./ia/calibrador_vivo').cargarCalibracionArchivo(); } catch (e) {}
            try { iaAud = require('./ia/auditoria_ia').obtenerResumenAuditoriaIA(); } catch (e) {}
            let db = null;
            try { db = require('./base_datos_quant').obtenerDB(); } catch (_) {}
            const contar = (sql) => {
                try { return db?.prepare(sql).get()?.n ?? null; } catch (_) { return null; }
            };
            let ultimaObservacion = null;
            try { ultimaObservacion = db?.prepare('SELECT MAX(fecha) AS f FROM observaciones_vivo').get()?.f || null; } catch (_) {}
            const tsUltima = ultimaObservacion ? Date.parse(ultimaObservacion) : NaN;
            const dataFreshnessMin = Number.isFinite(tsUltima) ? Math.max(0, Math.round((Date.now() - tsUltima) / 60000)) : null;
            let iaCircuito = null;
            try { iaCircuito = require('./ia/llm_cliente').estadoCircuito(); } catch (_) {}
            let modelo = null;
            try { modelo = require('./ia/registro_modelos').resumen(); } catch (_) {}
            let entorno = null;
            try { entorno = require('./ia/validar_entorno').estado(); } catch (_) {}
            let turso = null;
            try { turso = require('./ia/turso_sync').estadoSync(); } catch (_) {}
            let apuestas = null;
            try { apuestas = require('./ia/modo_operacion').apuestasPermitidas(); } catch (_) {}
            let auto = null;
            try { auto = require('./ia/autoanalisis').estadoAutoanalisis(); } catch (_) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                status: 'OK',
                hora: new Date().toISOString(),
                commit: process.env.RENDER_GIT_COMMIT ? String(process.env.RENDER_GIT_COMMIT).slice(0, 7) : null,
                versionMotor: 'v2_puro',
                gateAprobado: (() => { try { return require('./ia/parametros').estado().aprobado; } catch (_) { return null; } })(),
                apuestasPermitidas: apuestas?.permitido ?? null,
                apuestasMotivo: apuestas?.motivo ?? null,
                modelo,
                observaciones: mc.totalObservaciones,
                partidosUnicos: mc.partidosUnicos,
                partidosCerrados: mc.partidosCerrados,
                ultimaObservacion,
                dataFreshnessMin,
                decisionesIa: contar('SELECT COUNT(*) AS n FROM decisiones_ia'),
                decisionesIaLog: contar('SELECT COUNT(*) AS n FROM decisiones_ia_log'),
                decisionesIaPendientes: contar('SELECT COUNT(*) AS n FROM decisiones_ia WHERE cerrado = 0'),
                prediccionesIa: contar('SELECT COUNT(*) AS n FROM predicciones_ia'),
                prediccionesPrevia: contar('SELECT COUNT(*) AS n FROM predicciones_previa'),
                candidatosJugadas: contar('SELECT COUNT(*) AS n FROM candidatos_jugadas'),
                candidatosPendientes: contar('SELECT COUNT(*) AS n FROM candidatos_jugadas WHERE cerrado = 0'),
                autoanalisis: auto,
                ticketsHistorial: contar('SELECT COUNT(*) AS n FROM tickets_historial'),
                mlValidado: Boolean(mc.modeloWalkForward?.validadoWalkForward),
                mlTipo: mc.modeloWalkForward?.tipoGolGanador || null,
                mlLogLoss: mc.modeloWalkForward?.logLossOutOfSample ?? null,
                calibradorValidado: Boolean(calVivo?.validadoWalkForward),
                calibradorScore: calVivo?.metricasOutOfSample?.calibrado?.scoreCompuesto ?? null,
                iaVetosCerrados: iaAud?.vetos?.resueltos ?? 0,
                iaVetosAciertoPct: iaAud?.vetos?.pctAcierto ?? null,
                iaUnidadesSalvadas: iaAud?.vetos?.unidadesSalvadas ?? 0,
                iaClvAprobadasPct: iaAud?.aprobadas?.clvAvg ?? null,
                iaCriterioEstado: iaAud?.criterio?.estado ?? null,
                iaPendientes: iaAud?.pendientes ?? 0,
                iaCircuito,
                turso,
                entorno
            }));
        }

        const c = CONOCIMIENTO.cargarConocimiento();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
            <!DOCTYPE html>
            <html lang="es">
            <head>
                <meta charset="utf-8">
                <title>Agente Deportivo EN VIVO</title>
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <style>
                    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 24px; display: flex; justify-content: center; }
                    .card { background: #1e293b; border-radius: 14px; padding: 28px; max-width: 480px; width: 100%; border: 1px solid #334155; }
                    .badge { display: inline-flex; align-items: center; gap: 8px; background: #064e3b; color: #34d399; padding: 6px 14px; border-radius: 20px; font-size: 13px; font-weight: 600; }
                    .dot { width: 8px; height: 8px; background: #34d399; border-radius: 50%; box-shadow: 0 0 8px #34d399; }
                    h1 { margin: 18px 0 6px; font-size: 22px; }
                    p { color: #94a3b8; font-size: 14px; margin: 0 0 20px; }
                    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
                    .box { background: #0f172a; padding: 14px; border-radius: 10px; border: 1px solid #334155; }
                    .box .lbl { font-size: 12px; color: #94a3b8; }
                    .box .num { font-size: 18px; font-weight: bold; margin-top: 4px; }
                    .footer { margin-top: 24px; font-size: 12px; color: #64748b; text-align: center; }
                </style>
            </head>
            <body>
                <div class="card">
                    <div class="badge"><span class="dot"></span> Bot Bajo Demanda (sin tareas en segundo plano)</div>
                    <h1>⚽ Agente Deportivo</h1>
                    <p>Consultas bajo demanda vía Telegram (/partidos, /vivo, /paper, /ticket).</p>
                    <div class="grid">
                        <div class="box">
                            <div class="lbl">Observaciones en Vivo</div>
                            <div class="num">${c.totalSnapshots || 0}</div>
                        </div>
                        <div class="box">
                            <div class="lbl">Partidos Cerrados</div>
                            <div class="num" style="color: #34d399">${c.partidosCerrados || 0}</div>
                        </div>
                        <div class="box">
                            <div class="lbl">Peso Tiros al Arco</div>
                            <div class="num">${c.pesosAprendidos?.pesoSot ?? 4.0}</div>
                        </div>
                        <div class="box">
                            <div class="lbl">Lecciones Activas</div>
                            <div class="num">${c.leccionesTacticas?.length || 0}</div>
                        </div>
                    </div>
                    <div class="footer">Analista EN VIVO Mundial</div>
                </div>
            </body>
            </html>
        `);
    });

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            registrarLog(`ℹ️ Puerto ${PORT} ocupado. Continuando centinela y bot en segundo plano.`);
        } else {
            registrarLog(`⚠️ Error en servidor HTTP: ${err.message}`);
        }
    });

    server.listen(PORT, '0.0.0.0', () => {
        registrarLog(`🌐 Servidor HTTP activo en puerto ${PORT} (preparado para Render / Nube).`);
    });
}

async function iniciarCentinela() {
    registrarLog('==================================================================');
    registrarLog(' 🤖 BOT DE TELEGRAM ACTIVO (MODO BAJO DEMANDA, CERO SEGUNDO PLANO)');
    registrarLog('==================================================================');

    iniciarServidorHTTP();
    configurarComandosBot();
    try {
        require('./ia/validar_entorno').validarEntorno({ warn: (m) => registrarLog(m) });
    } catch (_) {}
    try {
        const REG = require('./ia/registro_modelos');
        if (!REG.leerRegistro().candidato) REG.registrarCandidato();
    } catch (_) {}

    try {
        const FB = require('./ia/firebase_sync');
        promesaHidratacion = FB.hidratarDesdeFirebase()
            .then((hid) => {
                if (hid && hid.ok) {
                    const motorNube = hid.motor === 'turso' ? 'Turso' : 'Firestore';
                    registrarLog(`☁️ ${motorNube} hidratado: ${hid.restauradosJson} JSONs y ${hid.restauradosFilas} registros restaurados.`);
                }
            })
            .catch(() => {});
    } catch (e) {
        promesaHidratacion = Promise.resolve();
    }

    const urlPublica = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
    if (urlPublica && urlPublica.startsWith('https://')) {
        const whOk = await configurarWebhookTelegram(urlPublica);
        if (!whOk) {
            escucharMensajesTelegram();
            setInterval(escucharMensajesTelegram, 2500);
        }
    } else {
        try {
            const conf = obtenerConfigTelegram();
            if (conf.activo && conf.botToken && conf.botToken !== 'TU_BOT_TOKEN_AQUI') {
                await fetch(`https://api.telegram.org/bot${conf.botToken}/deleteWebhook`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ drop_pending_updates: false }),
                    signal: AbortSignal.timeout(8000)
                });
                registrarLog('🔄 Webhook liberado para escucha directa (polling) en local.');
            }
        } catch (e) {}
        escucharMensajesTelegram();
        setInterval(escucharMensajesTelegram, 2500);
    }
}

/**
 * Cierre rápido bajo demanda (usado antes de responder /historial) para que
 * cualquier partido de /radar o chat que ya terminó en ESPN se califique al instante
 * incluso si el servidor estuvo dormido en Render Free.
 */
async function cerrarPartidosPendientesRapido(maxRevisar = 12) {
    if (process.env.NODE_TEST_CONTEXT) return 0;
    try {
        const AA = require('./ia/auto_alimentacion');
        const PREV_AP = require('./ia/previa_aprendizaje');
        const AUD_IA = require('./ia/auditoria_ia');
        const db = require('./base_datos_quant').obtenerDB();
        try { PREV_AP.asegurarTablaPrevia(db); } catch (_) {}
        try { AUD_IA.asegurarTablaDecisionesIA(db); } catch (_) {}
        const pendientes = db.prepare(`
            SELECT partido_id FROM (
                SELECT partido_id,
                       MAX(CASE WHEN metadata_json LIKE '%"mostradoAlUsuario":true%' THEN 2 ELSE 1 END) AS prio,
                       MAX(COALESCE(fecha_analisis, fecha)) AS ult
                FROM predicciones_ia
                WHERE y_real IS NULL AND aprobado = 1 AND mercado IS NOT NULL AND partido_id IS NOT NULL AND partido_id <> ''
                GROUP BY partido_id
                UNION ALL
                SELECT partido_id, 1 AS prio, MAX(creado_el) AS ult
                FROM predicciones_previa
                WHERE cerrado = 0 AND partido_id IS NOT NULL AND partido_id <> ''
                GROUP BY partido_id
                UNION ALL
                SELECT partido_id, 1 AS prio, MAX(creado_el) AS ult
                FROM decisiones_ia
                WHERE cerrado = 0 AND partido_id IS NOT NULL AND partido_id <> ''
                GROUP BY partido_id
                UNION ALL
                SELECT partido_id, 1 AS prio, MAX(fecha) AS ult
                FROM candidatos_jugadas
                WHERE cerrado = 0 AND partido_id IS NOT NULL AND partido_id <> ''
                GROUP BY partido_id
                UNION ALL
                SELECT partido_id, 0 AS prio, MAX(fecha) AS ult
                FROM observaciones_vivo
                WHERE cerrado = 0 AND partido_id IS NOT NULL AND partido_id <> ''
                GROUP BY partido_id
            )
            GROUP BY partido_id
            ORDER BY MAX(prio) DESC, MAX(ult) DESC
            LIMIT ?
        `).all(maxRevisar);
        if (!pendientes.length) return 0;

        let cerrados = 0;
        const revisados = await Promise.all(
            pendientes.map(row => VIVO.obtenerResumenEnVivoESPN(String(row.partido_id)).catch(() => null))
        );
        for (const info of revisados) {
            if (!info || !info.esFinal) continue;
            const gL = info.local?.goles;
            const gV = info.visitante?.goles;
            if (!Number.isFinite(Number(gL)) || !Number.isFinite(Number(gV))) continue;
            let gL_HT = info.local?.golesHT ?? null;
            let gV_HT = info.visitante?.golesHT ?? null;
            if ((gL_HT === null || gV_HT === null) && CONOCIMIENTO.inferirMarcadorHTDeSnapshots) {
                const htSnap = CONOCIMIENTO.inferirMarcadorHTDeSnapshots(db, String(info.partidoId), gL, gV);
                if (htSnap) { gL_HT = htSnap.gL_HT; gV_HT = htSnap.gV_HT; }
            }
            const r = AA.registrarResultadoReal({
                partidoId: info.partidoId,
                ligaId: info.ligaId,
                local: info.local?.nombre,
                visita: info.visitante?.nombre,
                gL,
                gV,
                gL_HT,
                gV_HT,
                marcadorFinal: `${gL} - ${gV}`
            });
            if (r && r.ok && !r.yaProcesado && !r.sinPrediccion) {
                cerrados++;
                CONOCIMIENTO.registrarCierrePartidoVivo({
                    partidoId: info.partidoId,
                    local: info.local?.nombre,
                    visita: info.visitante?.nombre,
                    gL,
                    gV,
                    gL_HT,
                    gV_HT
                });
            }
            MEMORIA_CASOS.cerrarObservacionesPartido({
                partidoId: info.partidoId,
                local: info.local?.nombre,
                visita: info.visitante?.nombre,
                gL,
                gV,
                gL_HT,
                gV_HT
            });
            try {
                const prevRes = PREV_AP.cerrarPronosticoPrevia(info.partidoId, {
                    gL, gV, gL_HT, gV_HT,
                    statsL: info.statsL || null,
                    statsV: info.statsV || null,
                    rojasL: info.local?.rojas || 0,
                    rojasV: info.visitante?.rojas || 0,
                    cuotasCierre: info.cuotas || null
                });
                if (prevRes && prevRes.cerrado === 1 && !(r && r.ok && !r.yaProcesado && !r.sinPrediccion)) {
                    cerrados++;
                }
            } catch (_) {}
            try {
                const decCerr = AUD_IA.cerrarDecisionesPartido({
                    partidoId: info.partidoId,
                    gL, gV, gL_HT, gV_HT,
                    statsL: info.statsL || null,
                    statsV: info.statsV || null,
                    rojasL: info.local?.rojas || 0,
                    rojasV: info.visitante?.rojas || 0,
                    cuotasCierre: info.cuotas || null
                }, db);
                if (decCerr > 0 && !(r && r.ok && !r.yaProcesado && !r.sinPrediccion)) {
                    cerrados += decCerr;
                }
            } catch (_) {}
            try {
                require('./ia/ranking_jugadas').cerrarCandidatosPartido({
                    partidoId: info.partidoId,
                    local: info.local?.nombre,
                    visita: info.visitante?.nombre,
                    gL, gV, gL_HT, gV_HT
                }, db);
            } catch (_) {}
        }
        try {
            require('./base_datos_quant').liquidarTicketsPendientes(db);
        } catch (_) {}
        return cerrados;
    } catch (e) {
        return 0;
    }
}

module.exports = {
    iniciarCentinela,
    cerrarPartidosPendientesRapido,
    responderEnVivo,
    autorizarColecta,
    COMANDOS_DE_ESTADO
};

if (require.main === module) {
    iniciarCentinela();
}
