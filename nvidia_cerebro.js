/**
 * CEREBRO COGNITIVO NVIDIA (META MUSE 30B + NVIDIA NEMOTRON)
 * 
 * 1. META MUSE 30B: Motor cuantitativo de razonamiento profundo. Analiza clasificaciones,
 *    promedios de gol, intensidad Poisson y simulaciones Markov para encontrar el ángulo ganador.
 * 2. NVIDIA NEMOTRON: Motor de comunicación, empatía, memoria conversacional e interacción humana.
 *    Responde preguntas, entiende audios y jerga, y entrega explicaciones en 100% español sin amnesia.
 * 
 * CERO GEMINI: La arquitectura opera 100% sobre la API de NVIDIA NIM.
 */

const fs = require('fs');
const path = require('path');
const { 
    guardarDatoUsuario, 
    obtenerDatoUsuario, 
    registrarInteraccion, 
    obtenerUltimasConversaciones 
} = require('./base_datos_quant');

const NVIDIA_CONFIG_PATH = path.join(__dirname, 'nvidia_config.json');

function cargarConfigNvidia() {
    let conf = {
        activo: true,
        apiKey: process.env.NVIDIA_API_KEY || "",
        modelReasoning: "meta/muse-glimmer-30b",
        modelComms: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        endpoint: "https://integrate.api.nvidia.com/v1/chat/completions"
    };
    try {
        if (fs.existsSync(NVIDIA_CONFIG_PATH)) {
            const f = JSON.parse(fs.readFileSync(NVIDIA_CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
            conf = { ...conf, ...f };
        }
    } catch (e) {}
    if (process.env.NVIDIA_API_KEY) {
        conf.apiKey = process.env.NVIDIA_API_KEY;
    }
    // POLÍTICA DE MODELO ÚNICO: este cliente legado (Muse + Nemotron = DOS
    // llamadas por mensaje) queda DESACTIVADO permanentemente. El único punto
    // de entrada LLM es ia/llm_cliente.js, que usa NVIDIA NIM con el modelo
    // flagship y UNA sola llamada, solo cuando el usuario escribe.
    // Sus funciones deterministicas siguen disponibles como degradación local.
    conf.activo = false;
    return conf;
}

const SYSTEM_INSTRUCTION_NEMOTRON = `Eres el Agente Deportivo Personal y Director Cuantitativo de Brayant.
Hablas con él directamente por Telegram como un socio experto de apuestas deportivas, inteligente, claro, asertivo y 100% EN ESPAÑOL.
Queda TERMINANTEMENTE PROHIBIDO usar palabras en inglés.

REGLAS DE MERCADOS Y DEPORTES OBLIGATORIAS:
1. Apuesta Sin Empate (DNB / Draw No Bet): Si el equipo elegido gana, GANAS la apuesta. Si empatan, se REEMBOLSA el dinero al 100% intacto (no pierdes nada). Solo pierdes si gana el rival.
2. Doble Oportunidad (1X o X2): Si el equipo elegido gana o empata, GANAS la apuesta completa. Solo pierdes si gana el rival.
3. Más de X Goles: Cobras si se anotan más goles que esa línea.
4. Menos de X Goles: Cobras si se anotan menos goles que esa línea.
5. Gestión de Bankroll: Si el usuario pregunta cuánto apostar con cierto capital (ej: $20), recomiéndale apostar entre el 1% y el 10% (entre $0.50 y $2.00 por jugada) para crecer su banca sin riesgo de quiebra.

COHERENCIA Y MEMORIA EXACTA:
- Si Brayant te habla de un partido o tema específico, responde DIRECTAMENTE a lo que preguntó sobre ese partido.
- Si Brayant expresa duda o confusión ("no entiendo", "¿por qué inglés?"): discúlpate cordialmente, explica la jugada con total claridad y recuérdale que el sistema está 100% en español.
- Si pregunta por un partido que no juega hoy (ej: River Plate vs Universitario de Vinto): indícale amablemente que ese partido no está programado para hoy en nuestras ligas monitoreadas y preséntale los partidos activos de hoy.
- Máximo 3 a 4 líneas, sin sermones ni rodeos.`;

const SYSTEM_INSTRUCTION_MUSE = `Eres el Director Cuantitativo Deportivo. Redactas en español el dictamen que YA CALCULÓ el modelo estadístico; tú NO calculas probabilidades ni inventas jugadas.
REGLA PRINCIPAL: si el modelo no aprobó el gate de validación, o no hay cuota REAL de mercado, o el EV está por debajo del umbral, DEBES decir "sin edge / no apostar" con una explicación breve de por qué. Está PROHIBIDO recomendar una apuesta en ese caso.
Nunca presentes cuotas estimadas como si fueran precios reales de una casa. Nunca inventes un porcentaje de confianza.
Cuando SÍ hay una jugada válida, usa exclusivamente los números que te pasa el modelo.
Máximo 3-4 líneas, sin sermones, sin relleno de marketing. RESPONDE 100% EN ESPAÑOL.`;

function contieneIngles(texto) {
    if (!texto) return false;
    return /\b(the|is|are|was|were|we|must|should|system|match|played|because|so|therefore|with|from|which|that|these|those|next|now)\b/i.test(texto);
}

// 1. LLAMADA A META MUSE 30B (RAZONAMIENTO CUANTITATIVO PROFUNDO)
async function llamarNvidiaMuse(promptText, timeoutMs = 85000) {
    const nconf = cargarConfigNvidia();
    if (!nconf.activo || !nconf.apiKey) throw new Error("NVIDIA API no configurada");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(nconf.endpoint, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${nconf.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: nconf.modelReasoning || 'meta/muse-glimmer-30b',
                messages: [
                    { role: 'system', content: SYSTEM_INSTRUCTION_MUSE },
                    { role: 'user', content: promptText }
                ],
                temperature: 0.1,
                max_tokens: 2000
            }),
            signal: controller.signal
        });

        clearTimeout(timeout);

        if (!res.ok) {
            const errBody = await res.text();
            throw new Error(`NVIDIA Muse HTTP ${res.status}: ${errBody}`);
        }

        const data = await res.json();
        const choice = data.choices?.[0];
        let content = choice?.message?.content;

        // Blindaje estricto: Jamás usar reasoning_content para el usuario (es inglés interno)
        if (!content || !content.trim() || contieneIngles(content)) {
            throw new Error("Respuesta de Meta Muse no disponible en español");
        }

        return content.trim();
    } catch (err) {
        clearTimeout(timeout);
        throw err;
    }
}

// 2. LLAMADA A NVIDIA NEMOTRON (COMUNICACIÓN CONVERSACIONAL Y SÍNTESIS)
async function llamarNvidiaNemotron(messages, timeoutMs = 15000) {
    const nconf = cargarConfigNvidia();
    if (!nconf.activo || !nconf.apiKey) throw new Error("NVIDIA API no configurada");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const res = await fetch(nconf.endpoint, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${nconf.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: nconf.modelComms || 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                messages,
                temperature: 0.15,
                max_tokens: nconf.maxTokensComms || 1500
            }),
            signal: controller.signal
        });

        clearTimeout(timeout);

        if (!res.ok) {
            const errBody = await res.text();
            throw new Error(`NVIDIA Nemotron HTTP ${res.status}: ${errBody}`);
        }

        const data = await res.json();
        const content = data.choices?.[0]?.message?.content;

        if (!content || !content.trim()) {
            throw new Error("Respuesta vacía de NVIDIA Nemotron");
        }

        return content.trim();
    } catch (err) {
        clearTimeout(timeout);
        throw err;
    }
}

function traducirMercadoSimple(nombreMercado, localNombre, visitanteNombre) {
    const esLocal = (nombreMercado || '').includes(localNombre);
    const eqFav = esLocal ? localNombre : ((nombreMercado || '').includes(visitanteNombre) ? visitanteNombre : null);
    const eqRiv = esLocal ? visitanteNombre : localNombre;

    if ((nombreMercado || '').includes("Apuesta Sin Empate") || (nombreMercado || '').includes("DNB")) {
        const eq = eqFav || "Favorito";
        const riv = eqRiv || "Rival";
        return {
            jugada: `${eq} — Apuesta Sin Empate (DNB)`,
            explicacion: `• Ganas si gana ${eq}.\n• Si empatan: REEMBOLSO de tu dinero al 100% (no pierdes nada).\n• Solo pierdes si gana ${riv}.`
        };
    }
    if ((nombreMercado || '').includes("Doble Oportunidad") || (nombreMercado || '').includes("1X") || (nombreMercado || '').includes("X2")) {
        const eq = eqFav || "Favorito";
        const riv = eqRiv || "Rival";
        return {
            jugada: `${eq} o Empate (Doble Oportunidad)`,
            explicacion: `• Ganas la apuesta si ${eq} gana o empata.\n• Solo pierdes si gana ${riv}.`
        };
    }
    if ((nombreMercado || '').includes("Más de")) {
        const linea = (nombreMercado || '').match(/[\d.]+/)?.[0] || "1.5";
        return {
            jugada: `Más de ${linea} Goles`,
            explicacion: `• Cobras si en el partido se anotan ${Math.ceil(Number(linea))} o más goles en total.`
        };
    }
    if ((nombreMercado || '').includes("Menos de")) {
        const linea = (nombreMercado || '').match(/[\d.]+/)?.[0] || "2.5";
        return {
            jugada: `Menos de ${linea} Goles`,
            explicacion: `• Cobras si el marcador no supera los ${Math.floor(Number(linea))} goles al final.`
        };
    }
    return {
        jugada: nombreMercado,
        explicacion: "• Jugada respaldada por el análisis cuantitativo de campo."
    };
}

function generarDictamenDeterministaInterno(partidoContexto, partidosAuditados, pregunta, memoriaConversacion) {
    if (partidoContexto && partidoContexto.suite) {
        const s = partidoContexto.suite;
        const mAva = s.modeloAvanzado?.recomendacion || null;
        const mj = s.mercado?.mejorJugada;
        if (mAva) {
            const trad = traducirMercadoSimple(mAva.mercado, partidoContexto.local.nombre, partidoContexto.visitante.nombre);
            return `🎯 QUÉ APOSTAR: ${partidoContexto.local.nombre} vs ${partidoContexto.visitante.nombre} — ${trad.jugada}\n` +
                   `💰 Cuota aprox: @${mAva.cuota}\n` +
                   `💡 CÓMO SE COBRA:\n${trad.explicacion}\n` +
                   `🔥 POR QUÉ CONVIENE: Edge del ${mAva.edgePct}% y EV del ${mAva.evPct}%`;
        }
        if (mj) {
            if (mj.cuotaEsReal === false) {
                return `⛔ SIN EDGE: no hay cuota REAL de mercado. No se calcula EV ni se recomienda apuesta.`;
            }
            const trad = traducirMercadoSimple(mj.nombre, partidoContexto.local.nombre, partidoContexto.visitante.nombre);
            return `🎯 QUÉ APOSTAR: ${partidoContexto.local.nombre} vs ${partidoContexto.visitante.nombre} — ${trad.jugada}\n` +
                   `💰 Cuota real: @${mj.cuotaEstimada}\n` +
                   `💡 CÓMO SE COBRA:\n${trad.explicacion}\n` +
                   `🔥 POR QUÉ CONVIENE: Probabilidad ${mj.probPct}% y EV ${mj.evPct}%.`;
        }
    }
    return `⛔ SIN EDGE: no hay modelo aprobado ni cuota real en este momento. El sistema se abstiene.`;
}

// 3. PIPELINE DÚO: META MUSE 30B (MATEMÁTICA) -> NEMOTRON (COMUNICACIÓN HUMANA)
async function razonarConNvidia({ pregunta, partidoContexto, partidosAuditados, partidosHoy, memoriaConversacion }) {
    try {
        let promptMuse = `CONSULTA DE BRAYANT:\n"${pregunta}"\n\n`;

        if (partidoContexto && partidoContexto.suite) {
            const s = partidoContexto.suite;
            const tL = partidoContexto.tablaLocal;
            const tV = partidoContexto.tablaVisita;
            const pred = s.prediccion;
            const mj = s.mercado?.mejorJugada;
            const predAva = s.modeloAvanzado || null;
            const mAva = predAva?.recomendacion || null;

            promptMuse += `DATOS TÉCNICOS Y ESTADÍSTICAS OFICIALES:\n`;
            promptMuse += `- Partido: ${partidoContexto.local.nombre} vs ${partidoContexto.visitante.nombre} (${partidoContexto.ligaNombre})\n`;
            promptMuse += `- Horario / Estado: ${partidoContexto.estado} | Marcador: ${partidoContexto.local.goles}-${partidoContexto.visitante.goles}\n`;

            if (tL && tV) {
                promptMuse += `- Rendimiento en Tabla:\n`;
                promptMuse += `  * ${partidoContexto.local.nombre}: Puesto #${tL.rank || '-'} | ${tL.pj} PJ (${tL.pg}V - ${tL.pe}E - ${tL.pp}D) | Goles: ${tL.gf} favor / ${tL.gc} contra | ${tL.pts} Puntos\n`;
                promptMuse += `  * ${partidoContexto.visitante.nombre}: Puesto #${tV.rank || '-'} | ${tV.pj} PJ (${tV.pg}V - ${tV.pe}E - ${tV.pp}D) | Goles: ${tV.gf} favor / ${tV.gc} contra | ${tV.pts} Puntos\n`;
            }

            if (partidoContexto.lambdaLocal && partidoContexto.lambdaVisita) {
                promptMuse += `- Intensidad Poisson (Goles Esperados): Local ${partidoContexto.lambdaLocal} vs Visita ${partidoContexto.lambdaVisita}\n`;
            }

            if (predAva) {
                promptMuse += `- Modelo Avanzado (Dixon-Coles exacto): Gana Local ${predAva.probLocal}% | Empate ${predAva.probEmpate}% | Gana Visita ${predAva.probVisita}% | Lambda L ${predAva.lambdaFinalL} vs V ${predAva.lambdaFinalV}\n`;
            } else if (pred) {
                promptMuse += `- Distribución Markov (50,000 iteraciones): Gana Local ${pred.probLocal}% | Empate ${pred.probEmpate}% | Gana Visita ${pred.probVisita}%\n`;
            }

            if (mAva) {
                promptMuse += `- JUGADA SUGERIDA POR MODELO AVANZADO: "${mAva.mercado}" | Cuota: @${mAva.cuota} (Prob: ${mAva.probPct}% | EV: ${mAva.evPct}% | Edge: ${mAva.edgePct}%)\n`;
            } else if (mj) {
                promptMuse += `- JUGADA SUGERIDA POR LA MATRIZ: "${mj.nombre}" | Cuota de mercado: @${mj.cuotaEstimada} (SOLO si es real; Probabilidad: ${mj.probPct}%)\n`;
            }
        } else if (partidosAuditados && partidosAuditados.length > 0) {
            promptMuse += `PARTIDOS ANALIZADOS DE HOY:\n`;
            partidosAuditados.slice(0, 5).forEach((pa, idx) => {
                const mj = pa.suite?.mercado?.mejorJugada;
                promptMuse += `[#${idx + 1}] ${pa.local.nombre} vs ${pa.visitante.nombre} (${pa.ligaNombre} - ${pa.estado}) -> Sin recomendacion automatica: solo si hay cuota real y gate aprobado\n`;
            });
        }

        promptMuse += `\nDetermina la mejor jugada ganadora (Doble Oportunidad 1X o X2, Apuesta Sin Empate DNB, o Más/Menos Goles).
Responde en 3 líneas en español con:
QUÉ APOSTAR:
CÓMO SE COBRA:
POR QUÉ:`;

        let dictamenMuse = "";
        try {
            console.log("[LLM] Intentando llamada real al proveedor (sin simulación).");
            dictamenMuse = await llamarNvidiaMuse(promptMuse, 85000);
            console.log("[LLM] Respuesta real recibida del proveedor.");
        } catch (errMuse) {
            console.log(`[LLM] Fallo real, sin redacción: ${errMuse.message}`);
        }

        // Nemotron sintetiza la respuesta humana final para Brayant en Telegram
        const promptNemotron = dictamenMuse 
            ? `Meta Muse analizó el partido y concluyó:\n"""\n${dictamenMuse}\n"""\n\nTu tarea: Redacta la respuesta final para Brayant en Telegram 100% EN ESPAÑOL.\nFormato obligatorio (máximo 4 líneas):\n🎯 QUÉ APOSTAR: [Partido] — [Jugada exacta]\n💰 Cuota aprox: @[cuota]\n💡 CÓMO SE COBRA: [1 frase sencilla]\n🔥 POR QUÉ CONVIENE: [Razón clara de fútbol]`
            : `El usuario Brayant pregunta: "${pregunta}".\nAnaliza los datos y recomiéndale la mejor jugada ganadora para hoy en 100% español con cuota y explicación clara.`;

        const msgs = [
            { role: 'system', content: SYSTEM_INSTRUCTION_NEMOTRON },
            { role: 'user', content: promptNemotron }
        ];

        try {
            const respFinal = await llamarNvidiaNemotron(msgs, 12000);
            if (respFinal && respFinal.trim() && !contieneIngles(respFinal)) {
                return respFinal.trim();
            }
        } catch (e) {}

        if (dictamenMuse && !contieneIngles(dictamenMuse)) {
            return dictamenMuse.trim();
        }

        return generarDictamenDeterminista(partidoContexto, partidosAuditados, pregunta, memoriaConversacion);
    } catch (e) {
        return generarDictamenDeterminista(partidoContexto, partidosAuditados, pregunta, memoriaConversacion);
    }
}

/**
 * ANTIMAQUILLAJE: cuando el LLM NO responde, NO se genera prosa fluida ni
 * promesas de "jugadas ganadoras". Solo se devuelven DATOS LOCALES medidos
 * (el tablero) o un estado explícito. El LLM es un REDACTOR, nunca la fuente
 * de verdad: la verdad son los datos de ESPN, los precios reales y las
 * métricas del gate.
 */
function generarDictamenDeterminista(partidoContexto, partidosAuditados, pregunta, memoriaConversacion) {
    const AVISO = '⛔ El LLM no respondió. Respuesta de DATOS LOCALES (0 tokens): sin redacción ni recomendación.\n\n';
    try {
        const { formatearTexto } = require('./ia/mercados');
        const t = partidoContexto?.suite?.tablero;
        if (t) return AVISO + formatearTexto(t);
    } catch (e) {}
    return AVISO + 'Sin tablero disponible. Escribe /tablero cuando haya partidos. ' +
        'No se genera ninguna jugada ni texto de relleno sin el modelo.';
}

// 4. RESPUESTA CONVERSACIONAL COGNITIVA (100% NVIDIA NEMOTRON)
async function responderConversacionNatural({ pregunta, historial, partidoContexto, partidosHoy }) {
    let contexto = "";

    // Leemos la memoria persistente de la base de datos
    let bankrollActual = '1000.00';
    try {
        const b = cargarBankroll();
        bankrollActual = (Number(b.capitalActual) || 0).toFixed(2);
    } catch (e) {}
    const ultimoPartidoBD = obtenerDatoUsuario('ultimo_partido_discutido', null);

    contexto += `DATOS DEL USUARIO (BASE DE DATOS SQLITE):\n`;
    contexto += `- Nombre: Brayant\n- Bankroll / Capital disponible: $${bankrollActual}\n`;
    if (ultimoPartidoBD) {
        contexto += `- Último partido seguido en memoria: ${ultimoPartidoBD}\n`;
    }
    contexto += `\n`;

    if (partidosHoy && partidosHoy.length > 0) {
        const fechaHoy = new Date().toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'long' });
        contexto += `CARTELERA OFICIAL DE HOY (${fechaHoy.toUpperCase()}):\n`;
        partidosHoy.forEach((p, idx) => {
            contexto += `[${idx + 1}] ${p.local.nombre} vs ${p.visitante.nombre} (${p.ligaNombre}) - ${p.estado}\n`;
        });
        contexto += "\n";
    }

    if (partidoContexto) {
        contexto += `PARTIDO EN DISCUSIÓN ACTUAL:\n`;
        contexto += `${partidoContexto.local.nombre} vs ${partidoContexto.visitante.nombre} (${partidoContexto.ligaNombre}) - ${partidoContexto.estado}\n\n`;
    }

    const ultimasBD = obtenerUltimasConversaciones(4);
    if (ultimasBD && ultimasBD.length > 0) {
        contexto += `HISTORIAL RECIENTE DE CHARLA (CERO AMNESIA):\n`;
        ultimasBD.reverse().forEach(h => {
            contexto += `Brayant: "${h.pregunta}"\n`;
            contexto += `Tú: "${h.respuesta ? h.respuesta.substring(0, 140) : ''}"\n`;
        });
        contexto += `\n`;
    }

    const msgs = [
        { role: 'system', content: SYSTEM_INSTRUCTION_NEMOTRON },
        { 
            role: 'user', 
            content: `${contexto}\nMENSAJE ACTUAL DE BRAYANT:\n"${pregunta}"\n\nResponde directamente a lo que preguntó en 100% español con lenguaje cercano, profesional y seguro.` 
        }
    ];

    try {
        const resp = await llamarNvidiaNemotron(msgs, 12000);
        if (resp && resp.trim() && !contieneIngles(resp)) {
            // Guardamos en la base de datos SQLite para persistencia
            registrarInteraccion({
                pregunta,
                partido: partidoContexto ? `${partidoContexto.local.nombre} vs ${partidoContexto.visitante.nombre}` : ultimoPartidoBD,
                respuesta: resp.trim(),
                motor: 'Nvidia Nemotron 3.5 Bolt'
            });
            return resp.trim();
        }
    } catch (e) {}

    // ANTES: "Brayant, te escucho... para entregarte las jugadas con mayor
    // probabilidad de ganar" — prosa inventada sin ningún dato. ELIMINADA.
    const nPartidos = partidosHoy ? partidosHoy.length : 0;
    return `⛔ El LLM no respondió; no hay respuesta conversacional.\n` +
           `Datos locales: ${nPartidos} partido(s) en cartelera.\n` +
           'Escribe /tablero para ver probabilidades y precios REALES. No se inventa ninguna jugada.';
}

module.exports = {
    razonarConNvidia,
    razonarConGemini: razonarConNvidia,
    razonarConIA: razonarConNvidia,
    llamarNvidiaMuse,
    llamarNvidiaNemotron,
    responderConversacionNatural,
    generarDictamenDeterminista
};
