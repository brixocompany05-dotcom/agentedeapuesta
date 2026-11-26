/**
 * CENTINELA AUTÓNOMO 24/7 (QUANT ASYMMETRIC SENTINEL & CHAT BIDIRECCIONAL)
 * 
 * POLÍTICA DE TOKENS (no negociable):
 *  - El LLM SOLO se invoca cuando el USUARIO ESCRIBE. Ningún bucle de tiempo
 *    lo llama. No hay alertas proactivas ni avisos automáticos.
 *  - UNA sola llamada y UN solo modelo por mensaje (antes eran dos).
 *  - Filtro de tema local: mensajes fuera de apuestas => 0 tokens.
 *  - El bucle de 45s queda EXCLUSIVAMENTE para ingesta de datos reales
 *    (ESPN), liquidación de tickets y re-estimación del modelo. Cero LLM.
 *  - El gate de validación puede impedir cualquier recomendación.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const { obtenerPartidosEnVivo, procesarConsulta } = require('./analitica_futbol');
const VIVO = require('./ia/vivo_global');
const CONOCIMIENTO = require('./ia/conocimiento_vivo');
const MEMORIA_CASOS = require('./ia/memoria_casos');

const NOTIFICADOR_PATH = path.join(__dirname, 'notificar.ps1');
const TELEGRAM_CONFIG_PATH = path.join(__dirname, 'telegram_config.json');
const ALERTAS_PATH = path.join(__dirname, 'alertas_en_vivo.json');
const LOG_PATH = path.join(__dirname, 'centinela.log');

// Blindaje global: el centinela nunca muere por desconexiones o promesas no capturadas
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

const INTERVALO_MS = 45000; // 45 segundos

const memoriaAlertas = new Map();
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

function notificarWindows(titulo, mensaje) {
    if (process.platform !== 'win32') return;
    try {
        spawn('powershell', [
            '-ExecutionPolicy', 'Bypass',
            '-File', NOTIFICADOR_PATH,
            '-Titulo', titulo,
            '-Mensaje', mensaje
        ], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) {}
}

async function enviarAlertaTelegram(mensajeHtml, replyMarkup = null) {
    try {
        const conf = obtenerConfigTelegram();
        if (conf.activo && conf.botToken && conf.chatId && conf.botToken !== 'TU_BOT_TOKEN_AQUI') {
            const url = `https://api.telegram.org/bot${conf.botToken}/sendMessage`;
            const payload = {
                chat_id: conf.chatId,
                text: mensajeHtml,
                parse_mode: 'HTML'
            };
            if (replyMarkup) payload.reply_markup = replyMarkup;
            await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });
            registrarLog('📡 Alerta enviada a Telegram con éxito.');
        }
    } catch (e) {
        registrarLog(`⚠️ Error al enviar a Telegram: ${e.message}`);
    }
}

function guardarAlertaEnHistorial(alerta) {
    try {
        let lista = [];
        if (fs.existsSync(ALERTAS_PATH)) {
            lista = JSON.parse(fs.readFileSync(ALERTAS_PATH, 'utf8').replace(/^\uFEFF/, ''));
        }
        lista.unshift(alerta);
        if (lista.length > 50) lista.length = 50;
        fs.writeFileSync(ALERTAS_PATH, JSON.stringify(lista, null, 2), 'utf8');
    } catch (e) {}
}

// Comandos locales de consulta directa (cero tickets, cero bankroll, cero sermones)
const COMANDOS_DE_ESTADO = /^(hola|buenas|saludos|aprendizaje|conocimiento|historial|historialdoc|historialcsv|encurso|en\s+curso|pendientes|activas|paper|pronosticos|aciertos|alertas|\/start|\/aprendizaje|\/conocimiento|\/lecciones|\/historial|\/historialdoc|\/historialcsv|\/encurso|\/pendientes|\/activas|\/paper|\/pronosticos|\/aciertos|\/alertas)\b/i;

const MAX_ALERTAS_ORO_DIA = 5;
const estadoAlertasOro = {
    activasCache: null,
    diaUtc: '',
    enviadasHoy: 0,
    partidosAlertados: new Set()
};

function configurarAlertasOro(activas) {
    const val = activas ? '1' : '0';
    estadoAlertasOro.activasCache = Boolean(activas);
    if (process.env.NODE_TEST_CONTEXT) return estadoAlertasOro.activasCache;
    try {
        const db = require('./base_datos_quant').obtenerDB();
        db.prepare(`
            INSERT INTO memoria_usuario (clave, valor, actualizado_el)
            VALUES ('alertas_oro_activas', ?, ?)
            ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = excluded.actualizado_el
        `).run(val, new Date().toISOString());
    } catch (_) {}
    return estadoAlertasOro.activasCache;
}

function obtenerEstadoAlertasOro() {
    const hoy = new Date().toISOString().slice(0, 10);
    if (estadoAlertasOro.diaUtc !== hoy) {
        estadoAlertasOro.diaUtc = hoy;
        estadoAlertasOro.enviadasHoy = 0;
        estadoAlertasOro.partidosAlertados.clear();
    }
    if (estadoAlertasOro.activasCache === null) {
        let activas = true;
        if (!process.env.NODE_TEST_CONTEXT) {
            try {
                const db = require('./base_datos_quant').obtenerDB();
                const row = db.prepare(`SELECT valor FROM memoria_usuario WHERE clave = 'alertas_oro_activas'`).get();
                if (row && row.valor === '0') activas = false;
            } catch (_) {}
        }
        estadoAlertasOro.activasCache = activas;
    }
    let oddsConfigurada = false;
    try {
        const ODDS = require('./ia/odds_feed');
        oddsConfigurada = Boolean(process.env.THE_ODDS_API_KEY || (typeof ODDS.obtenerTheOddsApiKey === 'function' && ODDS.obtenerTheOddsApiKey()));
    } catch (_) {}
    return {
        activas: estadoAlertasOro.activasCache,
        enviadasHoy: estadoAlertasOro.enviadasHoy,
        maxDia: MAX_ALERTAS_ORO_DIA,
        theOddsConfigurada: oddsConfigurada
    };
}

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
                motor: 'VivoGlobal + Nemotron'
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
    const esCortesia = /^(gracias|muchas gracias|ok|okay|vale|listo|perfecto|genial|chevere|excelente|dale)[!.]*$/i.test(textoOriginal);
    const esComandoEstado = COMANDOS_DE_ESTADO.test(texto) || COMANDOS_DE_ESTADO.test(textoOriginal);

    if (esCortesia) {
        respuesta = 'Listo. Escribe un partido o usa /radar o /hoy.';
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
                respuesta = await procesarConsulta(texto, []);
            } catch (e) {
                respuesta = `Error al resolver comando: ${e.message}`;
            }
        } else if (/^\//.test(textoOriginal) && !/^\/(radar|ticket|hoy|previa|alertas|historial|historialdoc|historialcsv|encurso|pendientes|activas)\b/i.test(textoOriginal)) {
            respuesta = `<b>Comandos:</b>\n/radar — Jugadas en vivo\n/hoy — Top 5 pre-partido\n/alertas — Avisos Nivel Oro (on/off)\n/historial — Mis aciertos y fallos\n/historialdoc — Descargar historial (hoy, mes, YYYY-MM-DD, YYYY-MM)`;
        } else {
            try {
                respuesta = await Promise.race([
                    responderEnVivo(textoOriginal),
                    new Promise((_, rej) => setTimeout(() => rej(new Error('Tiempo de espera agotado consultando datos en vivo')), 25000))
                ]);
                registrarLog(`[RESPUESTA] fuente=VIVO_GLOBAL | "${textoOriginal}"`);
            } catch (e) {
                respuesta = `Error consultando partido: ${e.message}`;
            }
        }
    }

    const respLimpia = String(respuesta || '').replace(/={10,}/g, '').trim() || 'Sin datos para esa consulta. Usa /radar o /hoy.';
    try {
        await enviarMensajeTelegram(conf, msg.chat.id, respLimpia);
    } catch (errEnv) {
        registrarLog(`⚠️ Error al enviar respuesta Telegram: ${errEnv.message}`);
    }

    registrarLog(`📤 Respuesta enviada a Telegram para: "${textoOriginal}"`);
}

async function escucharMensajesTelegram() {
    if (procesandoTelegram) {
        if (ultimoInicioTelegramMs && (Date.now() - ultimoInicioTelegramMs) > 45000) {
            registrarLog('⚠️ Watchdog Telegram: liberando lock tras >45s sin respuesta.');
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

/**
 * Bucle silencioso de AUTO-ALIMENTACIÓN 24/7:
 *  1) Captura snapshots en vivo de partidos mundiales en curso (12'-82').
 *  2) Cierra cualquier partido finalizado contra su resultado real y eventos.
 *  3) Recalibra pesos tácticos, ratings online, parámetros MLE y lecciones.
 * Cero alertas no pedidas, cero tickets, cero consumo LLM.
 */
let cicloCentinelaEnCurso = false;
let ultimoEntrenamientoWfMs = Date.now();

async function cicloCentinela() {
    if (cicloCentinelaEnCurso) return;
    cicloCentinelaEnCurso = true;
    registrarLog('🧠 Ciclo de recopilación y retroalimentación en vivo...');
    try {
        const AA = require('./ia/auto_alimentacion');
        const db = require('./base_datos_quant').obtenerDB();

        const globales = await VIVO.obtenerPartidosGlobal({ soloEnVivo: false }).catch(() => []);
        if (!globales || globales.length === 0) return;

        // 1) Capturar hasta 25 partidos EN VIVO mundiales (prioridad ligas pro sobre NCAA) cada >= 5 min
        const enVivo = globales
            .filter(p => {
                if (!p || !p.esEnVivo) return false;
                const m = VIVO.parsearMinuto(p.estado).minuto;
                return m >= 10 && m <= 83 && MEMORIA_CASOS.necesitaCaptura(p.id, m, 5);
            })
            .sort((a, b) => {
                const ncaaA = VIVO.esLigaUniversitaria(a.ligaId, a.ligaNombre) ? 1 : 0;
                const ncaaB = VIVO.esLigaUniversitaria(b.ligaId, b.ligaNombre) ? 1 : 0;
                return ncaaA - ncaaB;
            })
            .slice(0, 25);

        const analizadosCiclo = [];
        for (let i = 0; i < enVivo.length; i += 5) {
            const loteRes = await Promise.all(
                enVivo.slice(i, i + 5).map(p => VIVO.analizarPartidoEnVivo(p, { guardarSnapshot: true, origen: 'CENTINELA' }).catch(() => null))
            );
            analizadosCiclo.push(...loteRes.filter(Boolean));
        }

        // 1A-ORO) Alertas automáticas 🥇 NIVEL ORO para el usuario (vigila gratis con ESPN,
        // confirma SOLO el top 1-2 con API-Football y te escribe únicamente si es Nivel Oro)
        try {
            const confTg = obtenerConfigTelegram();
            const stAl = obtenerEstadoAlertasOro();
            const yaMostrados = (typeof AA.obtenerPartidosMostradosAlUsuario === 'function')
                ? new Set(AA.obtenerPartidosMostradosAlUsuario().map(String))
                : new Set();
            if (!process.env.NODE_TEST_CONTEXT && confTg.activo && confTg.chatId && stAl.activas &&
                stAl.enviadasHoy < MAX_ALERTAS_ORO_DIA) {
                const candidatosOro = analizadosCiclo
                    .filter(an => {
                        const pid = String(an?.info?.partidoId || '');
                        const min = Number(an?.estado?.minuto) || 0;
                        const esJuvONcaa = VIVO.esLigaUniversitaria?.(an?.info?.ligaId, an?.info?.ligaNombre) ||
                            VIVO.esCategoriaJuvenilOReserva?.(an?.info?.ligaId, an?.info?.ligaNombre, an?.info?.local, an?.info?.visitante);
                        const tieneTelemetriaZonaEspn = Boolean(an?.estado?.usaXGComentario && an?.estado?.shotsInsideBoxL !== null);
                        return pid &&
                            !esJuvONcaa &&
                            tieneTelemetriaZonaEspn &&
                            an.seleccion?.operar &&
                            an.seleccion?.jugada &&
                            min >= 24 && min <= 58 &&
                            (an.seleccion?.scoreInterno || 0) >= 0.80 &&
                            !yaMostrados.has(pid) &&
                            !estadoAlertasOro.partidosAlertados.has(pid);
                    })
                    .sort((a, b) => (b.seleccion?.scoreInterno || 0) - (a.seleccion?.scoreInterno || 0))
                    .slice(0, Math.min(2, MAX_ALERTAS_ORO_DIA - stAl.enviadasHoy));

                for (const cand of candidatosOro) {
                    const pid = String(cand.info.partidoId);
                    const verif = cand;
                    if (!verif || !VIVO.clasificarNivelJugada?.(verif)?.esOro) continue;

                    VIVO.registrarJugadaOficialAnalisis?.(verif, { origen: 'ALERTA' });
                    if (typeof AA.marcarJugadaMostradaAlUsuario === 'function') {
                        AA.marcarJugadaMostradaAlUsuario(pid, 'ALERTA');
                    }
                    const txtOro = VIVO.formatearTarjetaAlertaOro(verif);
                    await enviarMensajeTelegram(confTg, confTg.chatId, txtOro);
                    estadoAlertasOro.partidosAlertados.add(pid);
                    estadoAlertasOro.enviadasHoy += 1;
                    registrarLog(`🚨 [ALERTA ORO] Enviada: ${verif.info.local.nombre} vs ${verif.info.visitante.nombre} -> ${verif.seleccion.jugada.jugadaLimpia}`);
                }
            }
        } catch (errAl) {
            registrarLog(`⚠️ Error evaluando alertas Oro: ${errAl.message}`);
        }

        // 1B) predicciones_previa + aviso automático 45 min antes del pitazo si surge rotación, estrella en banca o tormenta ($0 API-Football)
        try {
            const PREV_AP = require('./ia/previa_aprendizaje');
            PREV_AP.asegurarTablaPrevia(db);
            const confTgPrev = obtenerConfigTelegram();
            const stAlPrev = obtenerEstadoAlertasOro();
            if (!process.env.NODE_TEST_CONTEXT && confTgPrev.activo && confTgPrev.chatId && stAlPrev.activas) {
                const proximos = PREV_AP.obtenerPendientesPreviaProximos(25, 70, db)
                    .filter(p => !partidosPreviaAlertados.has(String(p.partido_id)))
                    .slice(0, 4);
                const CLIMA = require('./ia/vivo/clima_estadio');
                const PXG = require('./ia/vivo/plantilla_xg');
                for (const pend of proximos) {
                    const pid = String(pend.partido_id);
                    const resumen = await VIVO.obtenerResumenEnVivoESPN(pid, { usarTheOdds: false }).catch(() => null);
                    const [clima, plL, plV] = await Promise.all([
                        resumen?.sede?.ciudad
                            ? CLIMA.obtenerClimaEstadio({ ciudad: resumen.sede.ciudad, pais: resumen.sede.pais || '', fecha: pend.fecha }).catch(() => null)
                            : Promise.resolve(null),
                        (pend.liga_id && resumen?.local?.id)
                            ? PXG.obtenerPlantillaXGESPN(pend.liga_id, resumen.local.id).catch(() => null)
                            : Promise.resolve(null),
                        (pend.liga_id && resumen?.visitante?.id)
                            ? PXG.obtenerPlantillaXGESPN(pend.liga_id, resumen.visitante.id).catch(() => null)
                            : Promise.resolve(null)
                    ]);
                    const ev = evaluarAlertaPreviaTicket({ pendiente: pend, resumen, clima, plantillaL: plL, plantillaV: plV });
                    if (ev.alertar && ev.texto) {
                        await enviarMensajeTelegram(confTgPrev, confTgPrev.chatId, ev.texto);
                        partidosPreviaAlertados.add(pid);
                        registrarLog(`⚠️ [AVISO TICKET /HOY] ${pend.local} vs ${pend.visitante}: ${ev.motivos.join(' | ')}`);
                    }
                }
            }
        } catch (e) {}

        // 2) Verificar partidos finalizados (en scoreboard actual + pendientes en BD / observaciones_vivo / predicciones_previa)
        const finalizadosMap = new Map();
        for (const pf of globales) {
            if (pf && pf.esFinal && pf.id) finalizadosMap.set(String(pf.id), pf);
        }

        try {
            MEMORIA_CASOS.asegurarTablaObservaciones(db);
            try { require('./ia/previa_aprendizaje').asegurarTablaPrevia(db); } catch (_) {}
            const pendientes = db.prepare(`
                SELECT partido_id FROM (
                    SELECT partido_id,
                           MAX(CASE WHEN metadata_json LIKE '%"mostradoAlUsuario":true%' THEN 2 WHEN aprobado = 1 THEN 1 ELSE 0 END) AS prio,
                           MAX(COALESCE(fecha_analisis, fecha)) AS ult
                    FROM predicciones_ia
                    WHERE y_real IS NULL AND partido_id IS NOT NULL AND partido_id <> ''
                    GROUP BY partido_id
                    UNION ALL
                    SELECT partido_id, 0 AS prio, MAX(fecha) AS ult FROM observaciones_vivo WHERE cerrado = 0 GROUP BY partido_id
                    UNION ALL
                    SELECT partido_id, 1 AS prio, MAX(creado_el) AS ult FROM predicciones_previa WHERE cerrado = 0 GROUP BY partido_id
                )
                GROUP BY partido_id
                ORDER BY MAX(prio) DESC, MAX(ult) DESC
                LIMIT 25
            `).all();
            for (const row of pendientes) {
                const pid = String(row.partido_id);
                if (finalizadosMap.has(pid)) continue;
                const info = await VIVO.obtenerResumenEnVivoESPN(pid).catch(() => null);
                if (info && info.esFinal) {
                    finalizadosMap.set(pid, {
                        id: info.partidoId,
                        ligaId: info.ligaId,
                        local: info.local,
                        visitante: info.visitante,
                        esFinal: true
                    });
                }
            }
        } catch (e) {}

        let nuevosCerrados = 0;
        for (const pf of finalizadosMap.values()) {
            // Resolver quién anotó primero después del snapshot (Próximo Gol) y marcador al descanso (1T)
            let proximoGolScorer = null;
            let gL_HT = pf.local?.golesHT ?? null;
            let gV_HT = pf.visitante?.golesHT ?? null;
            let golesRef = null;
            try {
                const snapProx = db.prepare(`
                    SELECT metadata_json FROM predicciones_ia
                    WHERE partido_id = ? AND (mercado LIKE '%Próximo Gol%' OR metadata_json LIKE '%PROX_GOL%') LIMIT 1
                `).get(String(pf.id));
                if (snapProx) {
                    const meta = JSON.parse(snapProx.metadata_json || '{}');
                    golesRef = meta.golesAlMomento || meta.marcador;
                } else {
                    const obsProx = db.prepare(`
                        SELECT goles_l, goles_v FROM observaciones_vivo
                        WHERE partido_id = ? AND cerrado = 0 AND (jugada_mercado LIKE '%Próximo Gol%' OR jugada_clave LIKE 'PROX_GOL%') LIMIT 1
                    `).get(String(pf.id));
                    if (obsProx) golesRef = { local: obsProx.goles_l, visita: obsProx.goles_v };
                }
                const necesitaHT = (gL_HT === null || gV_HT === null) && Boolean(
                    db.prepare(`
                        SELECT 1 FROM predicciones_ia WHERE partido_id = ? AND (mercado LIKE '%Tiempo%' OR mercado LIKE '%(1T)%' OR metadata_json LIKE '%HT_%')
                        UNION
                        SELECT 1 FROM predicciones_previa WHERE partido_id = ? AND cerrado = 0
                        LIMIT 1
                    `).get(String(pf.id), String(pf.id))
                );
                if (golesRef && CONOCIMIENTO.inferirProximoGolDeSnapshots) {
                    proximoGolScorer = CONOCIMIENTO.inferirProximoGolDeSnapshots(db, String(pf.id), golesRef);
                }
                if ((gL_HT === null || gV_HT === null) && CONOCIMIENTO.inferirMarcadorHTDeSnapshots) {
                    const htSnap = CONOCIMIENTO.inferirMarcadorHTDeSnapshots(db, String(pf.id), pf.local?.goles, pf.visitante?.goles);
                    if (htSnap) { gL_HT = htSnap.gL_HT; gV_HT = htSnap.gV_HT; }
                }
                if ((golesRef && !proximoGolScorer) || (necesitaHT && (gL_HT === null || gV_HT === null))) {
                    const { fetchConTimeout } = require('./utilidades_red');
                    const sumRes = await fetchConTimeout(
                        `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${encodeURIComponent(pf.id)}`,
                        {},
                        8000
                    ).catch(() => null);
                    const sumJson = sumRes?.ok ? await sumRes.json().catch(() => null) : null;
                    if (sumJson) {
                        if (golesRef && !proximoGolScorer) {
                            proximoGolScorer = CONOCIMIENTO.extraerProximoGolScorerDeSummary(
                                sumJson,
                                pf.local?.id,
                                pf.visitante?.id,
                                golesRef
                            );
                        }
                        if ((gL_HT === null || gV_HT === null) && CONOCIMIENTO.extraerMarcadorHTDeSummary) {
                            const htSum = CONOCIMIENTO.extraerMarcadorHTDeSummary(sumJson, pf.local?.id, pf.visitante?.id);
                            if (htSum) { gL_HT = htSum.gL_HT; gV_HT = htSum.gV_HT; }
                        }
                    }
                }
            } catch (e) {}

            const r = AA.registrarResultadoReal({
                partidoId: pf.id,
                ligaId: pf.ligaId,
                local: pf.local?.nombre,
                visita: pf.visitante?.nombre,
                gL: pf.local?.goles,
                gV: pf.visitante?.goles,
                gL_HT,
                gV_HT,
                marcadorFinal: `${pf.local?.goles} - ${pf.visitante?.goles}`,
                proximoGolScorer
            });

            if (r && r.ok && !r.yaProcesado && !r.sinPrediccion) {
                nuevosCerrados++;
                CONOCIMIENTO.registrarCierrePartidoVivo({
                    partidoId: pf.id,
                    local: pf.local?.nombre,
                    visita: pf.visitante?.nombre,
                    gL: pf.local?.goles,
                    gV: pf.visitante?.goles,
                    gL_HT,
                    gV_HT,
                    proximoGolScorer
                });
            }

            const mcRes = MEMORIA_CASOS.cerrarObservacionesPartido({
                partidoId: pf.id,
                local: pf.local?.nombre,
                visita: pf.visitante?.nombre,
                gL: pf.local?.goles,
                gV: pf.visitante?.goles,
                gL_HT,
                gV_HT,
                proximoGolScorer
            });
            let prevCerrado = null;
            try {
                prevCerrado = require('./ia/previa_aprendizaje').cerrarPronosticoPrevia(pf.id, {
                    gL: pf.local?.goles,
                    gV: pf.visitante?.goles,
                    gL_HT,
                    gV_HT,
                    statsL: pf.statsL || null,
                    statsV: pf.statsV || null,
                    rojasL: pf.local?.rojas || 0,
                    rojasV: pf.visitante?.rojas || 0
                });
            } catch (_) {}
            if ((mcRes.cerradas > 0 || (prevCerrado && prevCerrado.cerrado === 1)) && !(r && !r.yaProcesado && !r.sinPrediccion)) {
                nuevosCerrados++;
            }
        }

        try {
            const { actualizarRatingsDePartidosFinalizados } = require('./ratings_engine');
            actualizarRatingsDePartidosFinalizados(Array.from(finalizadosMap.values()));
        } catch (e) {}

        if (nuevosCerrados > 0) {
            const ahoraWf = Date.now();
            let wf = null;
            let calVivo = null;
            if (!ultimoEntrenamientoWfMs || (ahoraWf - ultimoEntrenamientoWfMs) >= 10 * 60 * 1000) {
                ultimoEntrenamientoWfMs = ahoraWf;
                wf = MEMORIA_CASOS.entrenarWalkForward();
                try {
                    const CALIBRADOR_VIVO = require('./ia/calibrador_vivo');
                    calVivo = CALIBRADOR_VIVO.calibrarPesosWalkForward();
                } catch (e) {}
            }
            registrarLog(
                `[APRENDIZAJE] ${nuevosCerrados} partido(s) finalizado(s) cerrados` +
                (wf?.validadoWalkForward ? ` | ML Walk-Forward validado (LL=${wf.logLossOutOfSample} vs base ${wf.logLossBaseline})` : '') +
                (calVivo?.validadoWalkForward ? ` | Calibrador Vivo validado (score=${calVivo.metricasOutOfSample?.calibrado?.scoreCompuesto})` : '')
            );
        }
    } catch (errCiclo) {
        registrarLog(`⚠️ Error en ciclo de aprendizaje: ${errCiclo.message}`);
    } finally {
        cicloCentinelaEnCurso = false;
    }
}

async function configurarComandosBot() {
    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return;

        const url = `https://api.telegram.org/bot${conf.botToken}/setMyCommands`;
        const comandos = [
            { command: "radar", description: "Jugadas en vivo ahora" },
            { command: "hoy", description: "Tickets pre-partido de hoy" },
            { command: "encurso", description: "Mis jugadas activas/pendientes" },
            { command: "historial", description: "Mis resultados cerrados" },
            { command: "alertas", description: "Avisos automáticos Nivel Oro (on/off)" }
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

function iniciarServidorHTTP() {
    const PORT = process.env.PORT || 3000;
    const server = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/telegram-webhook') {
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
        if (req.url === '/health' || req.url === '/ping') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'OK', hora: new Date().toISOString() }));
        }
        if (req.url === '/status') {
            const mc = MEMORIA_CASOS.resumenObservaciones();
            let calVivo = null;
            try { calVivo = require('./ia/calibrador_vivo').cargarCalibracionArchivo(); } catch (e) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                status: 'OK',
                hora: new Date().toISOString(),
                versionMotor: 'v2_puro',
                observaciones: mc.totalObservaciones,
                partidosUnicos: mc.partidosUnicos,
                partidosCerrados: mc.partidosCerrados,
                mlValidado: Boolean(mc.modeloWalkForward?.validadoWalkForward),
                mlTipo: mc.modeloWalkForward?.tipoGolGanador || null,
                mlLogLoss: mc.modeloWalkForward?.logLossOutOfSample ?? null,
                calibradorValidado: Boolean(calVivo?.validadoWalkForward),
                calibradorScore: calVivo?.metricasOutOfSample?.calibrado?.scoreCompuesto ?? null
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
                    <div class="badge"><span class="dot"></span> Analista EN VIVO + Aprendizaje 24/7</div>
                    <h1>⚽ Agente Deportivo En Vivo</h1>
                    <p>Cobertura global ESPN en vivo con retroalimentación automática continua.</p>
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

    // Auto-ping opcional para mantener despierto en plataformas gratuitas (ej: Render)
    const urlPublica = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
    if (urlPublica) {
        setInterval(async () => {
            try {
                await fetch(`${urlPublica}/health`);
            } catch (e) {}
        }, 10 * 60 * 1000); // Cada 10 minutos
    }
}

async function iniciarCentinela() {
    registrarLog('==================================================================');
    registrarLog(' 🤖 CENTINELA AUTÓNOMO QUANT 24/7 ACTIVO (SUITE REAL CONECTADA)');
    registrarLog(` ⏱️ Intervalo de monitoreo: cada ${INTERVALO_MS / 1000}s`);
    registrarLog('==================================================================');

    iniciarServidorHTTP();
    configurarComandosBot();
    setInterval(cicloCentinela, INTERVALO_MS);

    try {
        const FB = require('./ia/firebase_sync');
        promesaHidratacion = FB.hidratarDesdeFirebase()
            .then((hid) => {
                if (hid && hid.ok) {
                    const motorNube = hid.motor === 'turso' ? 'Turso' : 'Firestore';
                    registrarLog(`☁️ ${motorNube} hidratado: ${hid.restauradosJson} JSONs y ${hid.restauradosFilas} registros restaurados.`);
                }
            })
            .catch(() => {})
            .finally(() => {
                setTimeout(cicloCentinela, 8000);
            });
    } catch (e) {
        promesaHidratacion = Promise.resolve();
        setTimeout(cicloCentinela, 8000);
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
        const db = require('./base_datos_quant').obtenerDB();
        try { PREV_AP.asegurarTablaPrevia(db); } catch (_) {}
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
                    rojasV: info.visitante?.rojas || 0
                });
                if (prevRes && prevRes.cerrado === 1 && !(r && r.ok && !r.yaProcesado && !r.sinPrediccion)) {
                    cerrados++;
                }
            } catch (_) {}
        }
        return cerrados;
    } catch (e) {
        return 0;
    }
}

const partidosPreviaAlertados = new Set();

/**
 * Evalúa 30-65 min antes del pitazo si una pata guardada de `/hoy` tiene
 * riesgo nuevo confirmado (rotación fuerte >=5 cambios, estrella/arquero fuera
 * del XI confirmado o clima severo en el estadio). Costo $0 (sin API-Football).
 */
function evaluarAlertaPreviaTicket({ pendiente, resumen = null, clima = null, plantillaL = null, plantillaV = null } = {}) {
    if (!pendiente || !pendiente.clave_jugada) return { alertar: false, motivos: [], texto: null };
    const cl = String(pendiente.clave_jugada || '').toUpperCase();
    const loc = pendiente.local || 'Local';
    const vis = pendiente.visitante || 'Visitante';
    const apuestaALocal = ['L', '1X', 'DNB_L', 'GOL_L_0.5', 'HT_L'].includes(cl);
    const apuestaAVisita = ['V', 'X2', 'DNB_V', 'GOL_V_0.5', 'HT_V'].includes(cl);
    const esMercadoGoles = cl.startsWith('OVER_') || cl === 'BTTS_SI' || cl.startsWith('GOL_');
    const esMercadoUnder = cl.startsWith('UNDER_') || cl === 'BTTS_NO';

    const motivos = [];
    const al = resumen?.alineaciones || null;
    if (al?.disponible) {
        if (apuestaALocal && al.rotacionFuerteL) {
            motivos.push(`Rotación fuerte en ${loc} (${al.cambiosL} cambios en el XI confirmado)`);
        }
        if (apuestaAVisita && al.rotacionFuerteV) {
            motivos.push(`Rotación fuerte en ${vis} (${al.cambiosV} cambios en el XI confirmado)`);
        }

        const PXG = require('./ia/vivo/plantilla_xg');
        const revisarAusentesXI = (plantilla, nombresXI, equipoNom, respaldado) => {
            if (!plantilla?.jugadores?.length || !Array.isArray(nombresXI) || nombresXI.length < 9) return;
            const enXI = (nom) => nombresXI.some(t => PXG.coincideJugador(nom, t));
            if (respaldado) {
                const estrellasFuera = plantilla.jugadores
                    .filter(j => j.esEstrella && !enXI(j.nombre))
                    .map(j => j.nombre);
                if (estrellasFuera.length) {
                    motivos.push(`Estrella fuera del XI en ${equipoNom}: ${estrellasFuera.join(', ')}`);
                }
            }
            if (respaldado || esMercadoUnder) {
                const gkTit = plantilla.jugadores.find(j => j.esArqueroTitular);
                if (gkTit && !enXI(gkTit.nombre)) {
                    motivos.push(`Arquero titular fuera del XI en ${equipoNom}: ${gkTit.nombre}`);
                }
            }
        };
        revisarAusentesXI(plantillaL, al.nombresTitularesL, loc, apuestaALocal);
        revisarAusentesXI(plantillaV, al.nombresTitularesV, vis, apuestaAVisita);
    }

    if (esMercadoGoles && clima?.penalizaOver) {
        motivos.push(`Clima severo en estadio (${clima.resumen})`);
    }

    if (!motivos.length) return { alertar: false, motivos: [], texto: null };

    const minsTxt = Number.isFinite(Number(pendiente.minsParaInicio))
        ? `en ${pendiente.minsParaInicio} min`
        : 'próximo a iniciar';
    const texto = (
        `⚠️ <b>AVISO PREVIO · TICKET DE HOY</b>\n` +
        `<b>${loc} vs ${vis}</b> (${minsTxt})\n` +
        `🎯 Jugada guardada: <b>${pendiente.mercado || cl}</b>\n\n` +
        `<pre>\n` +
        motivos.map(m => `• ${m}`).join('\n') +
        `\n</pre>\n` +
        `<i>Revisa esta pata antes del pitazo inicial.</i>`
    ).replace(/%/g, ' pct').replace(/@(\d)/g, '$1');

    return { alertar: true, motivos, texto };
}

module.exports = {
    iniciarCentinela,
    cicloCentinela,
    cerrarPartidosPendientesRapido,
    configurarAlertasOro,
    obtenerEstadoAlertasOro,
    evaluarAlertaPreviaTicket,
    responderEnVivo,
    COMANDOS_DE_ESTADO
};

if (require.main === module) {
    iniciarCentinela();
}
