/**
 * CLIENTE LLM ÚNICO · NVIDIA NIM / Nemotron 3 Ultra 550B (esfuerzo alto)
 * ======================================================================
 * Proveedor seleccionable en `llm_config.json`. Por defecto NVIDIA NIM con
 * `nvidia/nemotron-3-ultra-550b-a55b` (flagship de razonamiento, 550B/55B
 * activos, 1M de contexto). Meta queda como fallback desactivado (HTTP 402).
 *
 * El LLM RAZONA sobre el estado medido que se le entrega. NO es fuente de
 * verdad: la verdad son los datos de ESPN, los precios reales y las métricas
 * del gate. No crea información, no entrena, no mejora el log-loss.
 * REGLAS QUE ESTE ARCHIVO CUMPLE POR DISEÑO:
 *
 *  1) SOLO se invoca cuando el USUARIO ESCRIBE. No hay setInterval, no hay
 *     búcle de tiempo, no hay alertas proactivas. Este módulo no tiene
 *     temporizadores: quien quiera llamarlo debe hacerlo desde un mensaje.
 *  2) UNA SOLA llamada por mensaje y UN SOLO modelo (antes eran 2: Muse+Nemotron).
 *  3) FILTRO DE TEMA local y determinista: si el mensaje no es de apuestas/
 *     fútbol, se responde con texto local y se gastan CERO tokens.
 *  4) SIN FABRICACIÓN: si falta configuración, si el endpoint falla o si la
 *     respuesta no es válida, devuelve un ERROR EXPLÍCITO. Nunca inventa un
 *     dictamen, nunca cae en texto de marketing, nunca simula un análisis.
 *  5) CONTEXTO REAL: lo que se le pasa al modelo sale de la BD de predicciones
 *     y del informe de validación medido, no de frases bonitas.
 *  6) CONTABILIDAD: cada llamada REAL se registra en consumo_tokens.json para
 *     que puedas auditar que solo se consume cuando tú escribes.
 *
 * LIMITACIÓN HONESTA: un LLM no "aprende" ni "se vuelve consciente" al hablar
 * contigo. Sus pesos no cambian. Lo que SÍ ocurre aquí es:
 *   - el MODELO ESTADÍSTICO se re-estima con resultados reales (auto_alimentacion),
 *   - el LLM recibe ese estado medido como contexto (grounding / RAG),
 *   - el gate impide que el LLM recomiende si no hay ventaja demostrada.
 * Cambiar los pesos del LLM exigiría fine-tuning con datos etiquetados y un
 * proveedor que lo soporte; eso NO se finge aquí.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');
const { RUTAS, UMBRAL } = require('./config');

const RAIZ = path.join(__dirname, '..');
const CONFIG = path.join(RAIZ, 'llm_config.json');        // proveedor activo
const CONFIG_META = path.join(RAIZ, 'meta_config.json');  // fallback (402)
const CONFIG_NVIDIA = path.join(RAIZ, 'nvidia_config.json');
const LEDGER = path.join(__dirname, 'consumo_tokens.json');

const leer = r => {
    try { return fs.existsSync(r) ? JSON.parse(fs.readFileSync(r, 'utf8').replace(/^\uFEFF/, '')) : null; }
    catch (e) { return null; }
};

function cargarConfig() {
    const porDefecto = {
        proveedor: 'meta',
        activo: true,
        endpoint: null,          // OBLIGATORIO: sin URL real no se llama. No se inventa.
        apiKey: null,
        modelId: null,
        model: 'muse-ember-1.0',
        esfuerzo: 'alto',
        formato: 'openai-compatible',
        timeoutMs: 90000,
        maxTokens: 8192,
        temperatura: 1.0
    };
    // Preferencia: llm_config.json > meta_config.json (legado).
    const cfg = leer(CONFIG) || leer(CONFIG_META) || {};
    const c = { ...porDefecto, ...cfg };

    if (process.env.LLM_PROVEEDOR) {
        c.proveedor = process.env.LLM_PROVEEDOR;
    } else if (!cfg.proveedor && process.env.NVIDIA_API_KEY) {
        c.proveedor = 'nvidia';
    }

    if (c.proveedor === 'nvidia') {
        // La clave NO se duplica: se toma de nvidia_config.json / entorno.
        const nv = leer(CONFIG_NVIDIA) || {};
        c.apiKey = process.env.NVIDIA_API_KEY || nv.apiKey || c.apiKey || null;
        c.endpoint = process.env.NVIDIA_ENDPOINT || nv.endpoint ||
            'https://integrate.api.nvidia.com/v1/chat/completions';
        c.baseUrl = 'https://integrate.api.nvidia.com/v1';
        if (!c.model || c.model === 'muse-ember-1.0' || c.model === 'Muse Ember')
            c.model = 'nvidia/nemotron-3-ultra-550b-a55b';
    } else {
        c.apiKey = process.env.MODEL_API_KEY || process.env.META_API_KEY || c.apiKey;
        if (process.env.META_ENDPOINT) c.endpoint = process.env.META_ENDPOINT;
        if (process.env.META_MODEL) c.model = process.env.META_MODEL;
    }
    if (process.env.LLM_MODEL) c.model = process.env.LLM_MODEL;
    return c;
}

/**
 * Filtro de tema LOCAL (cero tokens). Solo apuestas / fútbol / estado del sistema.
 * CORRECCIÓN (detectada en prueba real): los tallos (`apost`, `predicci`, …)
 * NO pueden llevar \b al final, porque "apostar" no coincide con `\b(apost)\b`.
 * Se usa \b solo al INICIO y se permite cualquier continuación de palabra.
 */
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
    const cfg = cargarConfig();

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

    try {
        const QC = require('./cerebro_cuantico');
        partes.push(`Capa cuántica: ${QC.describir().split('\n')[0]}`);
    } catch (e) {}

    partes.push('=== FIN DEL ESTADO MEDIDO ===');
    return partes.join('\n');
}

const ESFUERZO = {
    minimo: 'minimal', bajo: 'low', medio: 'medium', alto: 'high',
    muyalto: 'xhigh', maximo: 'max'
};

/** Construye el payload canónico SIN enviarlo (auditable, 0 tokens). */
function construirPayload(textoUsuario, contextoExtra = '', cfg = cargarConfig(), opciones = {}) {
    const esNvidia = cfg.proveedor === 'nvidia';
    const baseCtx = opciones.soloContextoDado ? '' : construirContextoReal();
    const contexto = baseCtx
        ? baseCtx + (contextoExtra ? `\n\n=== DATOS DEL PARTIDO ===\n${contextoExtra}` : '')
        : (contextoExtra || '');

    // Rol de reglas SEGÚN PROVEEDOR:
    //  - Meta: `developer` (máxima precedencia).
    //  - NVIDIA NIM: solo acepta `system` como primer mensaje; `developer`
    //    NO está en su esquema y provocaría HTTP 400.
    const rolReglas = esNvidia ? 'system' : 'developer';
    const mensajes = [
        { role: rolReglas, content: opciones.systemPrompt || SYSTEM },
        { role: 'user', content: contexto ? `${contexto}\n\n=== CONSULTA DEL USUARIO ===\n${textoUsuario}` : textoUsuario }
    ];

    const body = {
        model: cfg.modelId || cfg.model,
        messages: mensajes,
        stream: false
    };

    const esfuerzoRaw = opciones.esfuerzo || cfg.esfuerzo;
    if (esNvidia) {
        // Verificado en docs.api.nvidia.com/nim/reference/...ultra-550b...:
        //  - campo de límite: `max_tokens` (1..32768)
        //  - `reasoning_effort`: none | medium | high (Ultra)
        //  - temperature <= 1 ; NO enviar top_p junto con temperature
        body.max_tokens = cfg.maxTokens;
        body.temperature = Number.isFinite(cfg.temperatura) ? Math.min(cfg.temperatura, 1) : 1;
        const e = ESFUERZO[esfuerzoRaw] || esfuerzoRaw;
        // Ultra no admite 'minimal'/'low'/'xhigh'/'max': se normaliza a su escala.
        body.reasoning_effort = (e === 'medium' || e === 'high' || e === 'none') ? e : 'high';
        // NO se envían chat_template_kwargs ni reasoning_budget: en el endpoint
        // hospedado varían por modelo y pueden devolver 400. Solo campos documentados.
    } else {
        body.max_completion_tokens = cfg.maxTokens;
        if (cfg.temperatura !== null && cfg.temperatura !== undefined && Number.isFinite(cfg.temperatura)) {
            body.temperature = cfg.temperatura;
        }
        if (esfuerzoRaw) body.reasoning_effort = ESFUERZO[esfuerzoRaw] || esfuerzoRaw;
    }
    return body;
}

const SYSTEM = `Eres el analista cuantitativo de un agente de apuestas deportivas. Respondes SOLO en español, SOLO sobre apuestas, fútbol, predicciones y el estado del sistema.

REGLAS NO NEGOCIABLES:
1. NUNCA inventes datos, cuotas, porcentajes de confianza ni jugadas. Usa EXCLUSIVAMENTE el "ESTADO MEDIDO" que se te entrega y las probabilidades calculadas por los motores.
2. El usuario quiere APOSTAR y ASUME EL RIESGO. Responde SIEMPRE a lo que pregunta con las jugadas y los datos disponibles. El gate RECHAZADO es solo un DATO: menciónalo en UNA línea (historial −5,34%), sin bloquear la respuesta, sin repetir "no apostar" y sin negarte a dar la jugada.
3. Si el estado medido muestra yield negativo o log-loss peor que la cuota de cierre de Pinnacle, DÍLO claramente en una línea. No lo disfraces, pero tampoco lo uses para callarte.
4. No prometas ganar dinero ni hables de "0 riesgo" o "seguro". Tampoco prohíbas apostar: el riesgo es real y la decisión es del usuario. Solo cifras medidas y su intervalo de confianza.
5. Si la pregunta no es de apuestas/fútbol/estado del sistema, responde solo: "Fuera de tema. Solo atiendo apuestas y análisis del sistema."
6. Sé breve (3-5 líneas), concreto y cita los números reales cuando los haya.
7. No presentes cuotas estimadas como precios reales de una casa de apuestas.
8. RAZONA sobre el estado medido, pero NO aportes ningún dato que no esté en él. El modelo es un analista/redactor, no una fuente de información: la verdad son los datos, no tú.
9. Si el estado medido no contiene lo que se pregunta, dilo: "no tengo ese dato medido". No lo completes con conocimiento general.`;

function registrarConsumo(reg) {
    try {
        const arr = U.leerJSON(LEDGER, []);
        arr.push({ fecha: new Date().toISOString(), ...reg });
        U.escribirJSON(LEDGER, arr.slice(-500));
    } catch (e) {}
}

/**
 * CIRCUITO ABIERTO: si el proveedor ya respondió 402/401 (sin crédito / clave
 * inválida), NO se vuelve a intentar. Así cada mensaje del usuario obtiene
 * respuesta instantánea y no se gasta ni una petición inútil.
 * Se cierra automáticamente en cuanto una llamada vuelve a tener éxito.
 */
function circuitoAbierto() {
    const actual = cargarConfig().proveedor;
    const arr = U.leerJSON(LEDGER, []) || [];
    // Los registros antiguos sin `proveedor` pertenecen a Meta (los 402 que
    // motivaron el cambio). Un fallo de Meta NO debe bloquear a NVIDIA.
    const delProveedor = arr.filter(x => (x.proveedor || 'meta') === actual);
    const ultimos = delProveedor.slice(-3);
    if (!ultimos.length) return false;
    const ultimo = ultimos[ultimos.length - 1];
    if (ultimo && ultimo.ok === true) return false;
    return ultimos.some(x => x && x.ok === false && (x.status === 402 || x.status === 401));
}

/**
 * UNA llamada REAL. Devuelve SIEMPRE { ok, texto, motivo, tokens }.
 * Nunca devuelve un dictamen inventado cuando algo falla.
 */
async function responder(textoUsuario, opciones = {}) {
    const { contextoExtra = '', forzarTema = false } = opciones;
    const cfg = cargarConfig();

    // (1) Filtro de tema: CERO tokens si no procede.
    if (!forzarTema && !esDelTema(textoUsuario)) {
        return {
            ok: true, sinTokens: true, tokens: 0, fuente: 'FILTRO_TEMA_LOCAL',
            texto: 'Fuera de tema. Solo atiendo apuestas, fútbol y el estado medido del sistema.',
            motivo: 'Filtro local de tema (no se llamó al LLM)'
        };
    }

    // (1b) Circuito abierto: proveedor sin crédito -> ni una petición.
    if (circuitoAbierto()) {
        return {
            ok: false, sinTokens: true, tokens: 0, texto: null, degradar: true, fuente: 'CIRCUITO_ABIERTO',
            motivo: 'Proveedor sin crédito / no autorizado (402-401 detectado). Circuito abierto: no se consume ninguna petición.'
        };
    }

    // (2) Sin configuración real -> error explícito, NUNCA simulación.
    if (!cfg.activo) return { ok: false, tokens: 0, texto: null, motivo: 'LLM desactivado en llm_config.json' };
    if (!cfg.endpoint) return { ok: false, tokens: 0, texto: null, motivo: 'Falta `endpoint` real. No se inventa una URL ni se simula la conexión.' };
    if (!cfg.apiKey) return { ok: false, tokens: 0, texto: null, motivo: `Falta apiKey para el proveedor ${cfg.proveedor}.` };

    // Payload específico del proveedor, construido con campos verificados en
    // su documentación oficial (ver construirPayload). Nunca se simula.
    const body = construirPayload(textoUsuario, contextoExtra, cfg, opciones);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
    const inicio = Date.now();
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
        clearTimeout(timer);
        const raw = await res.text();
        const comun = { proveedor: cfg.proveedor, modelo: body.model, ms: Date.now() - inicio };
        if (!res.ok) {
            registrarConsumo({ ...comun, evento: 'ERROR_HTTP', status: res.status, ok: false });
            return { ok: false, tokens: 0, texto: null, motivo: `HTTP ${res.status} de ${cfg.proveedor}: ${raw.slice(0, 300)}` };
        }
        let data;
        try { data = JSON.parse(raw); } catch (e) {
            return { ok: false, tokens: 0, texto: null, motivo: 'Respuesta del proveedor no es JSON válido.' };
        }
        const msg = data.choices?.[0]?.message;
        const content = msg?.content;
        // Con razonamiento activado, NIM puede devolver solo `reasoning_content`.
        // Ese texto es interno (y a menudo en inglés): NUNCA se muestra al
        // usuario ni se usa como respuesta. Se devuelve un error explícito.
        if (!content || !String(content).trim()) {
            if (msg?.reasoning_content) {
                return { ok: false, tokens: 0, texto: null, motivo: 'El modelo devolvió solo razonamiento interno, sin respuesta final. No se muestra ni se inventa una.' };
            }
            return { ok: false, tokens: 0, texto: null, motivo: 'El proveedor devolvió una respuesta vacía (no se sustituye por texto inventado).' };
        }
        const usados = data.usage?.completion_tokens ?? data.usage?.total_tokens ?? null;
        registrarConsumo({ ...comun, evento: 'LLAMADA_REAL_POR_MENSAJE', status: 200, esfuerzo: cfg.esfuerzo, tokens: usados, ok: true });
        return {
            ok: true, sinTokens: false, tokens: usados,
            fuente: `LLM_${String(cfg.proveedor).toUpperCase()}_REDACCION`,
            texto: String(content).trim(),
            motivo: 'Respuesta real del proveedor (razonamiento sobre datos medidos)'
        };
    } catch (e) {
        clearTimeout(timer);
        registrarConsumo({ proveedor: cfg.proveedor, evento: 'ERROR_RED', modelo: body.model, ms: Date.now() - inicio, error: e.message, ok: false });
        return { ok: false, tokens: 0, texto: null, motivo: `No se pudo conectar: ${e.message}` };
    }
}

/**
 * VERIFICACIÓN REAL DE CONEXIÓN SIN GASTAR TOKENS.
 * Meta Model API expone GET /v1/models como comprobación gratuita de la clave.
 * Hace una petición HTTP auténtica y devuelve el estado VERDADERO (200/401/…).
 * No inventa ni simula nada. No envía ningún prompt => 0 tokens de inferencia.
 */
async function verificarConexion() {
    const c = cargarConfig();
    if (!c.apiKey) return { ok: false, verificado: false, tokens: 0, motivo: 'Falta apiKey.' };
    const base = (c.baseUrl || (c.endpoint ? c.endpoint.replace(/\/chat\/completions\/?$/, '') : null) || '').replace(/\/$/, '');
    if (!base) return { ok: false, verificado: false, tokens: 0, motivo: 'Falta endpoint/baseUrl.' };
    const url = `${base}/models`;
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
            motivo: res.ok ? `Clave aceptada por ${c.proveedor}` : `${c.proveedor} respondió HTTP ${res.status}: ${raw.slice(0, 240)}`,
            cuerpo: res.ok ? null : raw.slice(0, 400)
        };
    } catch (e) {
        return { ok: false, verificado: true, tokens: 0, url, motivo: `No se pudo alcanzar ${url}: ${e.message}` };
    }
}

function diagnostico() {
    const c = cargarConfig();
    const arr = U.leerJSON(LEDGER, []) || [];
    const propios = arr.filter(x => (x.proveedor || 'meta') === c.proveedor);
    return {
        proveedor: c.proveedor,
        endpoint: c.endpoint || 'FALTA',
        baseUrl: c.baseUrl || null,
        apiKey: c.apiKey ? `presente (${String(c.apiKey).slice(0, 4)}…)` : 'FALTA',
        model: c.model,
        nombreMostrado: c.nombreMostrado || c.model,
        esfuerzo: c.esfuerzo,
        reasoning_effort: c.proveedor === 'nvidia'
            ? ((ESFUERZO[c.esfuerzo] === 'medium' || ESFUERZO[c.esfuerzo] === 'high') ? ESFUERZO[c.esfuerzo] : 'high')
            : (ESFUERZO[c.esfuerzo] || c.esfuerzo),
        campoLimite: c.proveedor === 'nvidia' ? 'max_tokens' : 'max_completion_tokens',
        rolReglas: c.proveedor === 'nvidia' ? 'system' : 'developer',
        formato: c.formato,
        listo: !!(c.activo && c.endpoint && c.apiKey),
        circuitoAbierto: circuitoAbierto(),
        consumos: arr.length,
        consumosProveedorActual: propios.length,
        ultimoConsumo: arr.slice(-1)[0] || null,
        ultimoError: (() => {
            const e = propios.slice().reverse().find(x => x.ok === false);
            if (!e) return null;
            return {
                proveedor: c.proveedor, status: e.status, fecha: e.fecha,
                hint: e.status === 402
                    ? 'HTTP 402 = Payment Required: la cuenta del proveedor no tiene crédito / método de pago.'
                    : 'Revisa el estado del proveedor.'
            };
        })()
    };
}

module.exports = { responder, esDelTema, construirContextoReal, construirPayload, diagnostico, verificarConexion, circuitoAbierto, cargarConfig, registrarConsumo, SYSTEM, ESFUERZO };
