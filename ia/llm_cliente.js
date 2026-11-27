/**
 * CLIENTE LLM ÚNICO · XIAOMI MIMO (`mimo-v2.6-flash`)
 * ===================================================
 * Único proveedor de IA configurado en todo el sistema: Xiaomi MiMo v2.6 Flash
 * sobre API OpenAI-compatible (`https://api.xiaomimimo.com/v1`).
 *
 * El LLM RAZONA sobre el estado medido y el dossier real del partido que se le
 * entrega. No inventa datos ni cuotas fuera de lo verificado.
 *
 * Reglas:
 *  1) SOLO se invoca bajo demanda del usuario (/hoy, /radar, partido o chat).
 *  2) Filtro de tema local determinista (0 tokens si está fuera de tema).
 *  3) Circuito abierto automático ante 401/402 para no desperdiciar peticiones.
 *  4) Sin simulación cuando falla o falta apiKey: devuelve error explícito.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');
const { RUTAS, UMBRAL } = require('./config');

const RAIZ = path.join(__dirname, '..');
const CONFIG = path.join(RAIZ, 'llm_config.json');
const CONFIG_MIMO = path.join(RAIZ, 'mimo_config.json');
const LEDGER = process.env.MIMO_LEDGER_PATH
    ? path.resolve(process.env.MIMO_LEDGER_PATH)
    : path.join(__dirname, 'consumo_tokens.json');

const MIMO_ENDPOINT_DEF = 'https://api.xiaomimimo.com/v1/chat/completions';
const MIMO_BASE_DEF = 'https://api.xiaomimimo.com/v1';
const MIMO_MODEL_DEF = 'mimo-v2.6-flash';

const leer = r => {
    try { return fs.existsSync(r) ? JSON.parse(fs.readFileSync(r, 'utf8').replace(/^\uFEFF/, '')) : null; }
    catch (e) { return null; }
};

function cargarConfig() {
    const porDefecto = {
        proveedor: 'mimo',
        activo: true,
        endpoint: MIMO_ENDPOINT_DEF,
        baseUrl: MIMO_BASE_DEF,
        apiKey: null,
        model: MIMO_MODEL_DEF,
        esfuerzo: 'alto',
        formato: 'openai-compatible',
        timeoutMs: 75000,
        maxTokens: 8192,
        temperatura: 0.4
    };
    const cfg = leer(CONFIG) || {};
    const mimo = leer(CONFIG_MIMO) || {};
    const c = { ...porDefecto, ...cfg, proveedor: 'mimo' };

    c.apiKey = process.env.MIMO_API_KEY || mimo.apiKey || cfg.apiKey || null;
    c.endpoint = process.env.MIMO_ENDPOINT || mimo.endpoint || cfg.endpoint || MIMO_ENDPOINT_DEF;
    c.baseUrl = process.env.MIMO_BASE_URL || mimo.baseUrl || cfg.baseUrl || MIMO_BASE_DEF;
    c.model = process.env.LLM_MODEL || process.env.MIMO_MODEL || mimo.model || cfg.model || MIMO_MODEL_DEF;
    return c;
}

const TEMAS = [
    /\b(apuest\w*|apues\w*|apost\w*|jugad\w*|ticket\w*|cuot\w*|odds|dnb|empate|handicap|h[aá]ndicap|over|under|m[aá]s de|menos de|gol\w*|btts|doble oportunidad|bankroll|banca|stake|kelly|ev\b|edge|yield|roi|acierto|pron[oó]stic\w*|predicci[oó]n\w*|partid\w*|radar|cartelera|liga\w*|equipo\w*|f[uú]tbol|marcador|minuto\w*|alineaci[oó]n\w*|rating\w*|historial|lecci[oó]n\w*|aprendizaje|modelo|calibraci[oó]n|pinnacle|mercado|ganar|perder|resultado|ventaja|sin edge|log-?loss|brier|gate|tablero|segur\w*|pr[oó]ximo gol|\bvs\b)/i,
    /^\/(radar|partidos|agenda|proximos|bankroll|saldo|historial|historia|ratings|alineaciones|aprendizaje|lecciones|start|ayuda|menu|estado|gate|validacion|tablero|mercados|clear|new|reset)\b/i,
    /\b(qu[eé]\s+(me\s+)?recomiend|qui[eé]n\b|c[oó]mo\s+(va|est[aá])|cu[aá]nto\s+apost|hay\s+ventaja|cual\s+es\s+la\s+m[aá]s)/i
];
const FUERA = /\b(clima|tiempo\s+atmosf|receta|chiste|poema|programaci[oó]n\s+web|criptomoneda\s+general|pol[ií]tica|religi[oó]n|amor|salud\s+m[eé]dica)\b/i;

function esDelTema(texto) {
    const t = String(texto || '').trim();
    if (!t) return false;
    if (FUERA.test(t)) return false;
    return TEMAS.some(r => r.test(t));
}

/** Contexto REAL medido: BD de predicciones + informe + gate. Sin adornos. */
function construirContextoReal() {
    const partes = [];
    const informe = U.leerJSON(RUTAS.informe, null);
    const umbral = U.leerJSON(RUTAS.umbral, null);

    partes.push('=== ESTADO MEDIDO DEL SISTEMA (datos reales, no marketing) ===');
    if (informe?.metricas) {
        const m = informe.metricas;
        const f = v => Number.isFinite(v) ? v.toFixed(4) : 'n/d';
        partes.push(`Walk-forward holdout (temporadas no vistas): n=${m.n}`);
        partes.push(`log-loss modelo=${f(m.logLossModelo)} | Dixon-Coles=${f(m.logLossDixonColes)} | cuota apertura=${f(m.logLossApertura)} | Pinnacle CIERRE=${f(m.logLossPinnacle)}`);
        partes.push(`Brier modelo=${f(m.brierModelo)} | Pinnacle=${f(m.brierPinnacle)}`);
        partes.push(`Apuestas=${m.apuestas} | acierto=${m.aciertoPct}% | yield=${m.yieldPct}% | IC95=[${(m.yieldIC95 || []).join(', ')}]`);
    } else {
        partes.push('Sin informe de validación: ejecuta `node ia/entrenar.js`.');
    }
    partes.push(`Gate: ${umbral?.pasado ? 'APROBADO' : 'RECHAZADO'} — ${umbral?.motivo || 'sin evaluar'}`);
    partes.push(`Benchmark innegociable: superar log-loss ${UMBRAL.logLossPinnacleCierre} de la cuota de cierre.`);

    try {
        const AA = require('./auto_alimentacion');
        const r = AA.resumen();
        partes.push(`Predicciones guardadas=${r.predicciones} | con resultado REAL=${r.conResultadoReal} | log-loss medio en vivo=${Number.isFinite(r.logLossMedio) ? r.logLossMedio.toFixed(4) : 'n/d'} | eventos de aprendizaje=${r.eventos}`);
        const cal = AA.obtenerCalibracionDinamica('esp.1');
        if (cal) partes.push(`Re-estimación MLE por resultados reales: promedio_goles=${cal.promedio_goles}, factor_local=${cal.factor_local}, rho=${cal.rho} (${cal.reestimadoEn})`);
    } catch (e) { partes.push(`(contexto de BD no disponible: ${e.message})`); }

    partes.push('=== FIN DEL ESTADO MEDIDO ===');
    return partes.join('\n');
}

const ESFUERZO = {
    minimo: 'minimal', bajo: 'low', medio: 'medium', alto: 'high',
    muyalto: 'xhigh', maximo: 'max'
};

/** Construye el payload canónico para Xiaomi MiMo (OpenAI-compatible) SIN enviarlo. */
function construirPayload(textoUsuario, contextoExtra = '', cfg = cargarConfig(), opciones = {}) {
    const baseCtx = opciones.soloContextoDado ? '' : construirContextoReal();
    const contexto = baseCtx
        ? baseCtx + (contextoExtra ? `\n\n=== DATOS DEL PARTIDO ===\n${contextoExtra}` : '')
        : (contextoExtra || '');

    const mensajes = [
        { role: 'system', content: opciones.systemPrompt || SYSTEM },
        { role: 'user', content: contexto ? `${contexto}\n\n=== CONSULTA DEL USUARIO ===\n${textoUsuario}` : textoUsuario }
    ];

    const body = {
        model: cfg.model || MIMO_MODEL_DEF,
        messages: mensajes,
        stream: false,
        max_completion_tokens: Number(opciones.maxTokens) > 0 ? Number(opciones.maxTokens) : cfg.maxTokens
    };

    if (opciones.sinThinking || cfg.sinThinking) {
        body.thinking = { type: 'disabled' };
    }
    const temp = Number.isFinite(Number(opciones.temperatura))
        ? Number(opciones.temperatura)
        : (Number.isFinite(Number(cfg.temperatura)) ? Number(cfg.temperatura) : null);
    if (temp !== null) body.temperature = temp;
    return body;
}

const SYSTEM = `Eres el analista cuantitativo de un agente de apuestas deportivas. Respondes SOLO en español, SOLO sobre apuestas, fútbol, predicciones y el estado del sistema.

REGLAS NO NEGOCIABLES:
1. NUNCA inventes datos, cuotas, porcentajes de confianza ni jugadas. Usa EXCLUSIVAMENTE el "ESTADO MEDIDO" que se te entrega y las probabilidades calculadas por los motores.
2. El usuario quiere APOSTAR y ASUME EL RIESGO. Responde SIEMPRE a lo que pregunta con las jugadas y los datos disponibles.
3. Si el estado medido muestra yield negativo o log-loss peor que la cuota de cierre, DÍLO claramente en una línea.
4. No prometas ganar dinero ni hables de "0 riesgo" o "seguro". Tampoco prohíbas apostar: solo cifras medidas.
5. Si la pregunta no es de apuestas/fútbol/estado del sistema, responde solo: "Fuera de tema. Solo atiendo apuestas y análisis del sistema."
6. Sé breve (3-5 líneas), concreto y cita los números reales cuando los haya.
7. No presentes cuotas estimadas como precios reales de una casa de apuestas.
8. RAZONA sobre el estado medido, pero NO aportes ningún dato que no esté en él.`;

function registrarConsumo(reg) {
    try {
        const arr = U.leerJSON(LEDGER, []);
        arr.push({ fecha: new Date().toISOString(), ...reg });
        U.escribirJSON(LEDGER, arr.slice(-500));
    } catch (e) {}
}

const AUTH_COOLDOWN_MS = 10 * 60 * 1000;

function estadoCircuito(ledgerOverride = null) {
    const arr = Array.isArray(ledgerOverride) ? ledgerOverride : (U.leerJSON(LEDGER, []) || []);
    const propios = arr.filter(x => x && x.proveedor === 'mimo');
    const ultimos = propios.slice(-3);
    if (!ultimos.length) return { abierto: false, tipo: null, motivo: null };
    const ultimo = ultimos[ultimos.length - 1];
    if (ultimo && ultimo.ok === true) return { abierto: false, tipo: null, motivo: null };
    if (ultimo && ultimo.status === 429 && Number(ultimo.cooldownHastaMs) > Date.now()) {
        const retrySec = Math.max(1, Math.ceil((Number(ultimo.cooldownHastaMs) - Date.now()) / 1000));
        return {
            abierto: true,
            tipo: 'RATE_LIMIT_429',
            retrySec,
            motivo: `Cooldown HTTP 429 rate-limit activo (${retrySec}s)`
        };
    }
    // 401/402: circuito semiabierto. No puede quedar pegado para siempre:
    // tras un cooldown se permite una sonda; si el proveedor ya tiene saldo,
    // la siguiente llamada exitosa cierra el circuito.
    // Solo el ÚLTIMO intento define el estado de auth. Si después hubo un 429
    // (u otro error), el circuito no debe quedar pegado a un 402 viejo.
    const authErr = (ultimo && ultimo.ok === false && (ultimo.status === 402 || ultimo.status === 401)) ? ultimo : null;
    if (authErr) {
        const ts = Date.parse(String(authErr.fecha || ''));
        const edadMs = Number.isFinite(ts) ? (Date.now() - ts) : Infinity;
        if (edadMs < AUTH_COOLDOWN_MS) {
            const retrySec = Math.max(1, Math.ceil((AUTH_COOLDOWN_MS - edadMs) / 1000));
            return {
                abierto: true,
                tipo: 'CREDITO_AUTH',
                retrySec,
                motivo: `Circuito abierto HTTP ${authErr.status} (sin crédito o clave inválida); sonda automática en ${retrySec}s`
            };
        }
        // Cooldown vencido: se permite una llamada de prueba.
    }
    return { abierto: false, tipo: null, motivo: null };
}

function circuitoAbierto() {
    return estadoCircuito().abierto;
}

/** Lee una respuesta SSE (stream:true) OpenAI-compatible y acumula el contenido final. */
async function leerStreamSSE(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let texto = '';
    let usage = null;
    const procesar = linea => {
        const l = linea.trim();
        if (!l.startsWith('data:')) return;
        const d = l.slice(5).trim();
        if (!d || d === '[DONE]') return;
        try {
            const j = JSON.parse(d);
            const delta = j.choices?.[0]?.delta;
            if (delta?.content) texto += delta.content;
            if (j.usage) usage = j.usage;
        } catch (e) {}
    };
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
            procesar(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
        }
    }
    if (buf) procesar(buf);
    return { texto, usage };
}

/**
 * UNA llamada REAL a Xiaomi MiMo. Devuelve SIEMPRE { ok, texto, motivo, tokens }.
 */
async function responder(textoUsuario, opciones = {}) {
    const { contextoExtra = '', forzarTema = false } = opciones;
    const cfg = cargarConfig();

    if (!forzarTema && !esDelTema(textoUsuario)) {
        return {
            ok: true, sinTokens: true, tokens: 0, fuente: 'FILTRO_TEMA_LOCAL',
            texto: 'Fuera de tema. Solo atiendo apuestas, fútbol y el estado medido del sistema.',
            motivo: 'Filtro local de tema (no se llamó al LLM)'
        };
    }

    const estadoCirc = estadoCircuito();
    if (estadoCirc?.abierto) {
        const esSolo429 = estadoCirc.tipo === 'RATE_LIMIT_429' || /429|rate.?limit/i.test(estadoCirc.motivo || '');
        if (esSolo429) {
            // Hueco 4: un cooldown de 429 NO degrada; se espera a que termine y se reintenta.
            // Solo 401/402 (clave/crédito) degradan de verdad.
            const esperaMs = Number(estadoCirc.retrySec) > 0 ? Number(estadoCirc.retrySec) * 1000 + 250 : 5000;
            if (!process.env.NODE_TEST_CONTEXT) await new Promise(r => setTimeout(r, Math.min(esperaMs, 180000)));
            const circ2 = estadoCircuito();
            if (circ2?.abierto && circ2.tipo !== 'RATE_LIMIT_429') {
                return {
                    ok: false, sinTokens: true, tokens: 0, texto: null, degradar: true, fuente: 'CIRCUITO_AUTH',
                    motivo: circ2.motivo || 'Proveedor MiMo sin crédito o clave inválida (401/402).'
                };
            }
        } else {
            return {
                ok: false, sinTokens: true, tokens: 0, texto: null, degradar: true, fuente: 'CIRCUITO_ABIERTO',
                motivo: estadoCirc.motivo || 'Proveedor MiMo sin crédito o clave inválida (401/402). Circuito abierto.'
            };
        }
    }

    if (!cfg.activo) return { ok: false, tokens: 0, texto: null, motivo: 'LLM desactivado en llm_config.json' };
    if (!cfg.endpoint) return { ok: false, tokens: 0, texto: null, motivo: 'Falta endpoint de MiMo.' };
    if (!cfg.apiKey) return { ok: false, tokens: 0, texto: null, motivo: 'Falta MIMO_API_KEY / mimo_config.json.' };

    const body = construirPayload(textoUsuario, contextoExtra, cfg, opciones);
    // sinTimeout: se espera a MiMo SIEMPRE (sin AbortController). Se usa streaming SSE
    // para que la conexión siga viva mientras MiMo razona (thinking) y Node no la corte.
    const sinTimeout = Boolean(opciones.sinTimeout);
    if (sinTimeout) {
        body.stream = true;
        body.stream_options = { include_usage: true };
    }
    const timeoutMs = Number(opciones.timeoutMs) > 0 ? Number(opciones.timeoutMs) : cfg.timeoutMs;
    // Fase 5: 429/errores de red se ESPERAN y se reintentan (con thinking, sin abrir circuito en estos flujos).
    // Solo 401/402 degradan. El circuito 429 sigue disponible como último recurso tras agotar reintentos.
    const MAX_REINTENTOS = Number.isFinite(Number(opciones.maxReintentos))
        ? Math.max(0, Math.min(5, Number(opciones.maxReintentos)))
        : (opciones.sinTimeout ? 5 : 1);
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const inicio = Date.now();

    for (let intento = 0; intento <= MAX_REINTENTOS; intento++) {
        const ctrl = new AbortController();
        const timer = sinTimeout ? null : setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const res = await fetch(cfg.endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${cfg.apiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(body),
                signal: ctrl.signal
            });
            const raw = (sinTimeout && res.ok) ? null : await res.text();
            const stream = (sinTimeout && res.ok) ? await leerStreamSSE(res) : null;
            clearTimeout(timer);
            const comun = { proveedor: 'mimo', modelo: body.model, ms: Date.now() - inicio };
            if (!res.ok) {
                if (res.status === 429 && intento < MAX_REINTENTOS) {
                    const retryHeader = Number(res.headers?.get?.('retry-after'));
                    const retryMs = Number.isFinite(retryHeader) && retryHeader > 0
                        ? Math.min(180000, Math.max(5000, retryHeader * 1000))
                        : 5000;
                    registrarConsumo({ ...comun, evento: 'REINTENTO_429', status: 429, retryAfterMs: retryMs, ok: false });
                    if (!process.env.NODE_TEST_CONTEXT) await sleep(retryMs);
                    continue;
                }
                if (res.status === 429) {
                    const retryHeader = Number(res.headers?.get?.('retry-after'));
                    const retryMs = Number.isFinite(retryHeader) && retryHeader > 0
                        ? Math.min(180000, Math.max(5000, retryHeader * 1000))
                        : 60000;
                    const cooldownHastaMs = Date.now() + retryMs;
                    registrarConsumo({ ...comun, evento: 'ERROR_RATE_LIMIT', status: 429, retryAfterMs: retryMs, cooldownHastaMs, ok: false });
                    return {
                        ok: false, status: 429, retryAfterMs: retryMs, tokens: 0, texto: null,
                        motivo: `HTTP 429 rate-limit de mimo (cooldown ${Math.round(retryMs / 1000)}s)`
                    };
                }
                registrarConsumo({ ...comun, evento: 'ERROR_HTTP', status: res.status, ok: false });
                if (res.status === 402) {
                    return { ok: false, status: 402, tokens: 0, texto: null, motivo: 'HTTP 402 de MiMo: saldo insuficiente en la cuenta' };
                }
                if (res.status === 401) {
                    return { ok: false, status: 401, tokens: 0, texto: null, motivo: 'HTTP 401 de MiMo: clave inválida o no autorizada' };
                }
                return { ok: false, status: res.status, tokens: 0, texto: null, motivo: `HTTP ${res.status} de mimo: ${String(raw || '').slice(0, 300)}` };
            }
            let data;
            if (stream) {
                data = { choices: [{ message: { content: stream.texto } }], usage: stream.usage };
            } else {
                try { data = JSON.parse(raw); } catch (e) {
                    return { ok: false, tokens: 0, texto: null, motivo: 'Respuesta de MiMo no es JSON válido.' };
                }
            }
            const msg = data.choices?.[0]?.message;
            const content = msg?.content;
            if (!content || !String(content).trim()) {
                return { ok: false, tokens: 0, texto: null, motivo: 'MiMo devolvió una respuesta vacía.' };
            }
            const usados = data.usage?.completion_tokens ?? data.usage?.total_tokens ?? null;
            registrarConsumo({ ...comun, evento: 'LLAMADA_REAL_POR_MENSAJE', status: 200, tokens: usados, ok: true });
            return {
                ok: true, sinTokens: false, tokens: usados,
                fuente: 'LLM_MIMO_V26_FLASH',
                texto: String(content).trim(),
                motivo: 'Respuesta real de Xiaomi MiMo (razonamiento sobre datos medidos)'
            };
        } catch (e) {
            clearTimeout(timer);
            const esRed = /fetch failed|econnreset|econnrefused|enotfound|network|socket hang up/i.test(String(e?.message || ''));
            if (esRed && intento < Math.min(3, MAX_REINTENTOS)) {
                registrarConsumo({ proveedor: 'mimo', evento: 'REINTENTO_RED', modelo: body.model, ms: Date.now() - inicio, error: e.message, ok: false });
                if (!process.env.NODE_TEST_CONTEXT) await sleep([2000, 5000, 10000][intento] || 10000);
                continue;
            }
            registrarConsumo({ proveedor: 'mimo', evento: 'ERROR_RED', modelo: body.model, ms: Date.now() - inicio, error: e.message, ok: false });
            return { ok: false, tokens: 0, texto: null, motivo: `No se pudo conectar con MiMo: ${e.message}` };
        }
    }
    return { ok: false, tokens: 0, texto: null, motivo: 'MiMo no respondió tras reintentos.' };
}

async function verificarConexion() {
    const c = cargarConfig();
    if (!c.apiKey) return { ok: false, verificado: false, tokens: 0, motivo: 'Falta MIMO_API_KEY.' };
    const url = `${String(c.baseUrl || MIMO_BASE_DEF).replace(/\/$/, '')}/models`;
    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${c.apiKey}`, 'Accept': 'application/json' },
            signal: AbortSignal.timeout(15000)
        });
        const raw = await res.text();
        let modelos = null;
        try { const j = JSON.parse(raw); modelos = Array.isArray(j?.data) ? j.data.map(m => m.id).slice(0, 20) : null; } catch (e) {}
        return {
            ok: res.ok, verificado: true, tokens: 0, url,
            status: res.status,
            modelosDisponibles: modelos,
            motivo: res.ok ? 'Clave aceptada por Xiaomi MiMo' : `MiMo respondió HTTP ${res.status}: ${raw.slice(0, 240)}`,
            cuerpo: res.ok ? null : raw.slice(0, 400)
        };
    } catch (e) {
        return { ok: false, verificado: true, tokens: 0, url, motivo: `No se pudo alcanzar ${url}: ${e.message}` };
    }
}

function diagnostico() {
    const c = cargarConfig();
    const arr = U.leerJSON(LEDGER, []) || [];
    const propios = arr.filter(x => x && x.proveedor === 'mimo');
    return {
        proveedor: 'mimo',
        endpoint: c.endpoint,
        baseUrl: c.baseUrl,
        apiKey: c.apiKey ? `presente (${String(c.apiKey).slice(0, 5)}…)` : 'FALTA',
        model: c.model,
        campoLimite: 'max_completion_tokens',
        rolReglas: 'system',
        formato: c.formato,
        listo: !!(c.activo && c.endpoint && c.apiKey),
        circuitoAbierto: circuitoAbierto(),
        consumos: arr.length,
        consumosProveedorActual: propios.length,
        ultimoConsumo: arr.slice(-1)[0] || null,
        ultimoError: (() => {
            const e = propios.slice().reverse().find(x => x.ok === false);
            if (!e) return null;
            return { proveedor: 'mimo', status: e.status, fecha: e.fecha };
        })()
    };
}

module.exports = { responder, esDelTema, construirContextoReal, construirPayload, diagnostico, verificarConexion, estadoCircuito, circuitoAbierto, cargarConfig, registrarConsumo, SYSTEM, ESFUERZO };
