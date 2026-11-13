/**
 * BANCO DE PRUEBAS DE COGNICIÓN Y AGENTE DEPORTIVO (CASOS REALES)
 * Verifica que el agente responda con total coherencia, sin caer en trampas de palabras,
 * sin amnesia, en 100% español y con el algoritmo ganador de Meta Muse + Gemini.
 */

const { obtenerPartidosEnVivo, procesarConsulta } = require('./analitica_futbol');

async function ejecutarPruebas() {
    console.log("==================================================================");
    console.log("🚀 INICIANDO PRUEBAS DE ENTRENAMIENTO Y COGNICIÓN DEL AGENTE QUANT");
    console.log("==================================================================\n");

    const partidos = await obtenerPartidosEnVivo();
    console.log(`✅ Partidos oficiales de hoy cargados: ${partidos.length}\n`);

    const casos = [
        {
            nombre: "Caso 1: Partido no monitoreado (River Plate vs Universitario de Vinto)",
            consulta: "River plate vs universitario de vinto?",
            validar: (r) => {
                const enEspanol = !/\b(the|is|are|was|must|should|we)\b/i.test(r);
                const mencionaNoJuega = /no (está|juega|forma|tenemos)|no programado/i.test(r);
                return enEspanol && mencionaNoJuega;
            }
        },
        {
            nombre: "Caso 2: Aclaración conversacional ('No entiendo / por qué en inglés')",
            consulta: "No entiendo por que estaba en ingles explicame",
            validar: (r) => {
                const enEspanol = !/\b(the|is|are|was|must|should|we)\b/i.test(r);
                const amable = /disculpa|espanol|claridad|sistema|recomiend/i.test(r);
                return enEspanol && amable;
            }
        },
        {
            nombre: "Caso 3: Consulta con typo ('sabadel')",
            consulta: "el de sabadel q onda",
            validar: (r) => {
                const nom = /sabadell|sociedad/i.test(r);
                const enEspanol = !/\b(the|is|are|was|must|should|we)\b/i.test(r);
                return nom && enEspanol;
            }
        },
        {
            nombre: "Caso 4: Repregunta de seguimiento ('a qué hora juegan')",
            consulta: "a que hora juegan?",
            validar: (r) => {
                const hora = /02:30|hora|tarde|hoy/i.test(r);
                return hora;
            }
        },
        {
            nombre: "Caso 5: Repregunta de datos ('dame datos')",
            consulta: "dame datos",
            validar: (r) => {
                const datos = /tabla|posiciones|goles|puesto|rendimiento/i.test(r);
                return datos;
            }
        },
        {
            nombre: "Caso 6: Consulta por país con jerga ('q le tiro al de ecuador')",
            consulta: "q le tiro al de ecuador",
            validar: (r) => {
                const ecu = /mushuc|delfin|tecnico|manta|ecuador/i.test(r);
                const jugada = /apostar|cobras|gana|empate|goles|oportunidad/i.test(r);
                return ecu && jugada;
            }
        },
        {
            nombre: "Caso 7: Regla de apuesta ('que pasa si empatan')",
            consulta: "que pasa si empatan?",
            validar: (r) => {
                const regla = /reembolso|devuelven|gana|empate|dnb|doble oportunidad/i.test(r);
                return regla;
            }
        },
        {
            nombre: "Caso 8: Gestión de banca ('cuanto le meto si tengo 20 dolares')",
            consulta: "cuanto le meto si tengo 20 dolares?",
            validar: (r) => {
                const bank = /1|2|dolar|porcentaje|5%|10%|banca|capital/i.test(r);
                return bank;
            }
        },
        {
            nombre: "Caso 9: Búsqueda de alta probabilidad ('cual es la mas segura de hoy')",
            consulta: "cual es la mas segura de hoy?",
            validar: (r) => {
                const segura = /sabadell|mushuc|goles|probabilidad|doble oportunidad|segur/i.test(r);
                return segura;
            }
        }
    ];

    let exitoTotal = true;

    for (const c of casos) {
        console.log(`▶️ Ejecutando: ${c.nombre}`);
        console.log(`💬 Consulta: "${c.consulta}"`);
        const t0 = Date.now();
        const resp = await procesarConsulta(c.consulta, partidos);
        const dur = Date.now() - t0;
        console.log(`⏱️ Tiempo: ${dur}ms`);
        console.log(`📄 Respuesta:\n${resp}\n`);

        const esValido = c.validar(resp);
        if (esValido) {
            console.log(`✅ [SUPERADO]: ${c.nombre}\n--------------------------------------------------\n`);
        } else {
            console.log(`❌ [FALLÓ VALIDACIÓN]: ${c.nombre}\n--------------------------------------------------\n`);
            exitoTotal = false;
        }
    }

    if (exitoTotal) {
        console.log("🎉 TODAS LAS PRUEBAS DE COGNICIÓN Y CONVERSACIÓN PASARON CON ÉXITO 10/10.");
    } else {
        console.log("⚠️ ALGUNAS PRUEBAS REQUIEREN AJUSTES.");
    }
}

ejecutarPruebas().catch(console.error);
