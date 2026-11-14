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
const COMANDOS_DE_ESTADO = /^(hola|buenas|saludos|partidos|proximos|proximos partidos|ratings|alineaciones|aprendizaje|conocimiento|historial|paper|\/clear|\/new|\/reset|\/start|\/ayuda|\/menu|\/ratings|\/alineaciones|\/aprendizaje|\/conocimiento|\/lecciones|\/historial|\/paper|\/partidos|\/agenda|\/proximos)\b/i;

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

async function escucharMensajesTelegram() {
    if (procesandoTelegram) return;
    procesandoTelegram = true;

    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return;

        const url = `https://api.telegram.org/bot${conf.botToken}/getUpdates?offset=${ultimoUpdateId + 1}&timeout=1`;
        const res = await fetch(url);
        const data = await res.json();

        if (data.result && data.result.length > 0) {
            const updates = data.result;
            ultimoUpdateId = updates[updates.length - 1].update_id;

            for (const item of updates) {
                if (item.callback_query) {
                    try {
                        await fetch(`https://api.telegram.org/bot${conf.botToken}/answerCallbackQuery`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ callback_query_id: item.callback_query.id })
                        });
                    } catch (e) {}
                    continue;
                }

                const msg = item.message;
                if (!msg || !msg.text) continue;
                if (conf.chatId && String(msg.chat.id) !== String(conf.chatId)) continue;

                const textoOriginal = msg.text.trim();
                let texto = textoOriginal;

                if (texto === '/partidos' || texto === '/agenda') texto = 'partidos';
                if (texto === '/proximos') texto = 'proximos partidos';
                if (texto === '/ratings') texto = 'ratings';
                if (texto === '/alineaciones') texto = 'alineaciones';
                if (texto === '/aprendizaje' || texto === '/conocimiento' || texto === '/lecciones') texto = 'aprendizaje';
                if (texto === '/historial' || texto === '/paper') texto = 'historial';
                if (texto === '/clear' || texto === '/new' || texto === '/reset') texto = '/clear';
                if (texto === '/start' || texto === '/ayuda' || texto === '/menu') texto = 'hola';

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
                    respuesta = '👍 Listo. Dime cualquier partido <b>EN VIVO</b> (ej: <i>"Barca vs Madrid"</i>) o usa <b>/radar</b>.';
                } else if (esComandoEstado) {
                    try {
                        const necesitaLigas = /\b(ratings|alineaciones)\b/i.test(texto);
                        const partidos = necesitaLigas ? await obtenerPartidosEnVivo() : [];
                        respuesta = await procesarConsulta(texto, partidos);
                    } catch (e) {
                        respuesta = `⛔ No se pudo resolver el comando: ${e.message}`;
                    }
                } else {
                    try {
                        respuesta = await responderEnVivo(textoOriginal);
                        registrarLog(`[RESPUESTA] fuente=VIVO_GLOBAL | "${textoOriginal}"`);
                    } catch (e) {
                        respuesta = `⛔ No se pudo analizar en vivo: ${e.message}`;
                    }
                }

                const respLimpia = respuesta.replace(/={10,}/g, '').trim();
                try {
                    const resEnvio = await fetch(`https://api.telegram.org/bot${conf.botToken}/sendMessage`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            chat_id: msg.chat.id,
                            text: respLimpia,
                            parse_mode: 'HTML'
                        })
                    });

                    if (!resEnvio.ok) {
                        await fetch(`https://api.telegram.org/bot${conf.botToken}/sendMessage`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                chat_id: msg.chat.id,
                                text: respLimpia.replace(/<[^>]+>/g, '')
                            })
                        });
                    }
                } catch (errEnv) {
                    registrarLog(`⚠️ Error al enviar respuesta Telegram: ${errEnv.message}`);
                }

                registrarLog(`📤 Respuesta enviada a Telegram para: "${textoOriginal}"`);
            }
        }
    } catch (e) {
        // ANTES era silencioso y cualquier fallo dejaba al usuario sin respuesta
        // y sin rastro. Ahora se registra para poder diagnosticar.
        registrarLog(`⚠️ Error en escucharMensajesTelegram: ${e.message}`);
    } finally {
        procesandoTelegram = false;
    }
}

/**
 * Bucle silencioso de AUTO-ALIMENTACIÓN 24/7:
 *  1) Captura snapshots en vivo de partidos mundiales en curso (12'-82').
 *  2) Cierra cualquier partido finalizado contra su resultado real y eventos.
 *  3) Recalibra pesos tácticos, ratings online, parámetros MLE y lecciones.
 * Cero alertas no pedidas, cero tickets, cero consumo LLM.
 */
async function cicloCentinela() {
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

        for (let i = 0; i < enVivo.length; i += 5) {
            await Promise.all(
                enVivo.slice(i, i + 5).map(p => VIVO.analizarPartidoEnVivo(p, { guardarSnapshot: true }).catch(() => null))
            );
        }

        // 2) Verificar partidos finalizados (en scoreboard actual + pendientes en BD / observaciones_vivo)
        const finalizadosMap = new Map();
        for (const pf of globales) {
            if (pf && pf.esFinal && pf.id) finalizadosMap.set(String(pf.id), pf);
        }

        try {
            MEMORIA_CASOS.asegurarTablaObservaciones(db);
            const pendientes = db.prepare(`
                SELECT partido_id FROM (
                    SELECT DISTINCT partido_id FROM predicciones_ia WHERE y_real IS NULL AND partido_id IS NOT NULL AND partido_id <> ''
                    UNION
                    SELECT DISTINCT partido_id FROM observaciones_vivo WHERE cerrado = 0
                ) LIMIT 20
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
            // Resolver quién anotó primero después del snapshot si hace falta (Próximo Gol)
            let proximoGolScorer = null;
            let golesRef = null;
            try {
                const snapProx = db.prepare(`
                    SELECT metadata_json FROM predicciones_ia
                    WHERE partido_id = ? AND mercado LIKE '%Próximo Gol%' LIMIT 1
                `).get(String(pf.id));
                if (snapProx) {
                    const meta = JSON.parse(snapProx.metadata_json || '{}');
                    golesRef = meta.golesAlMomento;
                } else {
                    const obsProx = db.prepare(`
                        SELECT goles_l, goles_v FROM observaciones_vivo
                        WHERE partido_id = ? AND cerrado = 0 AND jugada_mercado LIKE '%Próximo Gol%' LIMIT 1
                    `).get(String(pf.id));
                    if (obsProx) golesRef = { local: obsProx.goles_l, visita: obsProx.goles_v };
                }
                if (golesRef) {
                    const { fetchConTimeout } = require('./utilidades_red');
                    const sumJson = await fetchConTimeout(
                        `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/summary?event=${encodeURIComponent(pf.id)}`,
                        {},
                        8000
                    ).catch(() => null);
                    proximoGolScorer = CONOCIMIENTO.extraerProximoGolScorerDeSummary(
                        sumJson,
                        pf.local?.id,
                        pf.visitante?.id,
                        golesRef
                    );
                }
            } catch (e) {}

            const r = AA.registrarResultadoReal({
                partidoId: pf.id,
                ligaId: pf.ligaId,
                local: pf.local?.nombre,
                visita: pf.visitante?.nombre,
                gL: pf.local?.goles,
                gV: pf.visitante?.goles,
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
                    proximoGolScorer
                });
            }

            const mcRes = MEMORIA_CASOS.cerrarObservacionesPartido({
                partidoId: pf.id,
                local: pf.local?.nombre,
                visita: pf.visitante?.nombre,
                gL: pf.local?.goles,
                gV: pf.visitante?.goles,
                proximoGolScorer
            });
            if (mcRes.cerradas > 0 && !(r && !r.yaProcesado && !r.sinPrediccion)) {
                nuevosCerrados++;
            }
        }

        try {
            const { actualizarRatingsDePartidosFinalizados } = require('./ratings_engine');
            actualizarRatingsDePartidosFinalizados(Array.from(finalizadosMap.values()));
        } catch (e) {}

        if (nuevosCerrados > 0) {
            const wf = MEMORIA_CASOS.entrenarWalkForward();
            registrarLog(
                `[APRENDIZAJE] ${nuevosCerrados} partido(s) finalizado(s) cerrados` +
                (wf?.validadoWalkForward ? ` | ML Walk-Forward validado (LL=${wf.logLossOutOfSample} vs base ${wf.logLossBaseline})` : '')
            );
        }
    } catch (errCiclo) {
        registrarLog(`⚠️ Error en ciclo de aprendizaje: ${errCiclo.message}`);
    }
}

async function configurarComandosBot() {
    try {
        const conf = obtenerConfigTelegram();
        if (!conf.activo || !conf.botToken || conf.botToken === 'TU_BOT_TOKEN_AQUI') return;

        const url = `https://api.telegram.org/bot${conf.botToken}/setMyCommands`;
        const comandos = [
            { command: "radar", description: "📡 Buscar mejores jugadas EN VIVO ahora mismo" },
            { command: "partidos", description: "🔴 Ver partidos en vivo en curso ahora" },
            { command: "historial", description: "📋 Últimos picks cerrados del Paper Trading" },
            { command: "aprendizaje", description: "🧠 Ver conocimiento y evolución del motor" },
            { command: "clear", description: "🧹 Limpiar chat y reiniciar contexto" },
            { command: "ayuda", description: "ℹ️ Cómo pedir jugadas en vivo" }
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
        if (req.url === '/health' || req.url === '/ping') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'OK', hora: new Date().toISOString() }));
        }
        if (req.url === '/status') {
            const mc = MEMORIA_CASOS.resumenObservaciones();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
                status: 'OK',
                hora: new Date().toISOString(),
                observaciones: mc.totalObservaciones,
                partidosUnicos: mc.partidosUnicos,
                partidosCerrados: mc.partidosCerrados,
                mlValidado: Boolean(mc.modeloWalkForward?.validadoWalkForward),
                mlTipo: mc.modeloWalkForward?.tipoGolGanador || null,
                mlLogLoss: mc.modeloWalkForward?.logLossOutOfSample ?? null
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
    try {
        const FB = require('./ia/firebase_sync');
        const hid = await FB.hidratarDesdeFirebase();
        if (hid.ok) {
            registrarLog(`☁️ Firestore hidratado: ${hid.restauradosJson} JSONs y ${hid.restauradosFilas} registros restaurados.`);
        }
    } catch (e) {}

    configurarComandosBot();
    cicloCentinela();
    setInterval(cicloCentinela, INTERVALO_MS);
    setInterval(escucharMensajesTelegram, 2500);
}

module.exports = {
    iniciarCentinela,
    cicloCentinela,
    responderEnVivo,
    COMANDOS_DE_ESTADO
};

if (require.main === module) {
    iniciarCentinela();
}
