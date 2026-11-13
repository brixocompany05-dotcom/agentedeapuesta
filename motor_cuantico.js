/**
 * ORQUESTADOR CUÁNTICO INTEGRAL & SUITE DE ALTO RENDIMIENTO (5 MOTORES CONECTADOS + MEMORIA)
 * Motor 1: Analítica Física, Cinemática de Campo y Multiplicadores de Lambda en Vivo
 * Motor 2: Predicción Estocástica 50,000 Markov + Dixon-Coles alimentada por Telemetría Física
 * Motor 3: Matriz Multi-Mercado (+EV real vs Línea Base) & Filtro de Alta Tasa de Acierto (>=56%)
 * Motor 5: Detector de Distorsión de Mercado & Cazador de Trampas (Rojas, Posesión Pantalla, Prestigio)
 * Módulo 6: Filtro Activo de Memoria de Aprendizaje Reforzado
 * Motor 4: Evitador de Pérdidas y Bloqueo Estricto (integra Trampas y Memoria)
 */

const { analizarFisicaCompleta } = require('./motores/1_analitica_fisica');
const { simularMonteCarloMarkov50k } = require('./motores/2_prediccion_estocastica');
const { auditarMatrizCompleta } = require('./motores/3_mercado_ev');
const { auditarRiesgoYBloqueos } = require('./motores/4_evitador_perdidas');
const { auditarCerebroCuanticoYTrampas } = require('./motores/5_cerebro_cuantico_trampas');
const { consultarFiltroAprendizaje } = require('./memoria_aprendizaje');
const { calcularModeloAvanzado } = require('./modelo_avanzado');

function auditarPartidoCompleto({
    lambdaL, lambdaV,
    minutoActual, estadoTexto = "", marcadorActual,
    statsL, statsV,
    rojasLocal = 0, rojasVisita = 0,
    cuotaMercado, cuotasMercado = null,
    nombreLocal = "Local", nombreVisita = "Visitante",
    ligaId = null, tablaLocal = null, tablaVisita = null,
    partidoId = null
}) {
    const min = Number(minutoActual) || 0;
    const marc = marcadorActual || { local: 0, visitante: 0 };

    // 1. Motor de Analítica Física, Presión en Área y Tarjetas Rojas
    const fisica = analizarFisicaCompleta(statsL, statsV, min, rojasLocal, rojasVisita, estadoTexto);

    // 2. Motor de Predicción Estocástica 50,000 Markov (conectado a los multiplicadores del Motor 1)
    const prediccion = simularMonteCarloMarkov50k(lambdaL, lambdaV, min, marc, 50000, fisica);

    // 3. Motor de Matriz Multi-Mercado & Arbitraje (+EV real y probabilidad >= 56%)
    const mercado = auditarMatrizCompleta({
        prediccion,
        fisica,
        cuotaMercadoLocal: cuotaMercado,
        cuotasMercado,
        minutoActual: min,
        marcadorActual: marc,
        nombreLocal,
        nombreVisita
    });

    // 4. Motor de Distorsión de Mercado & Cazador de Trampas (Trap Hunter)
    const cuanticaYTrampas = auditarCerebroCuanticoYTrampas({
        prediccion,
        fisica,
        minuto: min,
        marcador: marc,
        nombreLocal,
        nombreVisita,
        statsL,
        statsV,
        evPct: mercado.evPct
    });

    // 5. Memoria de Aprendizaje Reforzado
    const filtroAprendizaje = consultarFiltroAprendizaje({
        nombreLocal,
        nombreVisita,
        statsL,
        statsV,
        minuto: min,
        estadoTexto,
        cuota: mercado.cuotaMercado,
        evPct: mercado.evPct
    });

    // 6. Motor Evitador de Pérdidas y Bloqueos (aplica las trampas del Motor 5 y los vetos de Memoria)
    const seguridad = auditarRiesgoYBloqueos(
        fisica,
        prediccion,
        mercado,
        min,
        marc,
        cuanticaYTrampas,
        filtroAprendizaje,
        nombreLocal,
        nombreVisita
    );

    // 7. Modelo Avanzado (ratings + Dixon-Coles exacto + edge estricto)
    let modeloAvanzado = null;
    try {
        modeloAvanzado = calcularModeloAvanzado({
            lambdaL, lambdaV,
            minutoActual: min,
            estadoTexto,
            marcadorActual: marc,
            statsL, statsV,
            rojasLocal, rojasVisita,
            cuotaMercado, cuotasMercado,
            nombreLocal, nombreVisita,
            ligaId, tablaLocal, tablaVisita
        });
    } catch (e) {
        console.error('[MODELO AVANZADO] Error:', e.message);
    }

    let tablero = null;

    // 8. MOTOR IA REAL (MLE + regresión calibrada + densidad cuántica)
    //    Se ejecuta SOLO cuando hay partidoId, es decir, desde el bot en vivo.
    //    Guarda el snapshot (predicción + estado de cancha + cuota real) para
    //    poder unirlo después con el marcador final: ese es el par que alimenta
    //    el aprendizaje. Si falla, el bot antiguo sigue funcionando intacto.
    let modeloIA = null;
    if (partidoId) {
        try {
            const { predecirPartido } = require('./ia/integracion');
            const c = cuotasMercado || {};
            modeloIA = predecirPartido({
                partidoId,
                ligaId,
                local: nombreLocal,
                visita: nombreVisita,
                // Paquete COMPLETO de precios reales: se persiste entero en el
                // snapshot para poder entrenar/auditar con precio de mercado.
                cuotasReales: {
                    H: c.cuotaDecimalLocal ?? null,
                    D: c.cuotaDecimalEmpate ?? null,
                    A: c.cuotaDecimalVisita ?? null,
                    Over: c.cuotaDecimalOver ?? null,
                    Under: c.cuotaDecimalUnder ?? null,
                    lineaTotales: c.lineaTotales ?? null,
                    Over25: c.cuotaDecimalOver25 ?? null,
                    Under25: c.cuotaDecimalUnder25 ?? null,
                    Over35: c.cuotaDecimalOver35 ?? null,
                    Under35: c.cuotaDecimalUnder35 ?? null,
                    m1X: c.cuotaDecimal1X ?? null,
                    mX2: c.cuotaDecimalX2 ?? null,
                    dnbLocal: c.cuotaDecimalDnbLocal ?? null,
                    dnbVisita: c.cuotaDecimalDnbVisita ?? null,
                    lineaOverUnder: c.lineaOverUnder ?? null,
                    apertura: c.apertura ?? null,
                    cierre: c.cierre ?? null,
                    movimientoPp: c.movimientoPp ?? null,
                    proveedor: c.proveedor ?? null,
                    proveedores: c.proveedores ?? null,
                    capturadoEn: c.capturadoEn ?? null,
                    fuente: c.fuente ?? null,
                    completo1X2: c.completo1X2 ?? false,
                    completosTotales: c.completosTotales ?? false,
                    esPrecioEnVivoVerificado: c.esPrecioEnVivoVerificado ?? false
                },
                minuto: min,
                estadoTexto,
                marcador: marc,
                statsL, statsV,
                rojasLocal, rojasVisita,
                guardar: true,
                snapshot: {
                    minuto: min, estadoTexto,
                    marcador: marc,
                    lambdaL, lambdaV,
                    fisica: {
                        multL: fisica?.multL, multV: fisica?.multV,
                        xGL: fisica?.xGL, xGV: fisica?.xGV
                    },
                    probMotores: prediccion ? {
                        probLocal: prediccion.probLocal,
                        probEmpate: prediccion.probEmpate,
                        probVisita: prediccion.probVisita
                    } : null,
                    cuotasReales: c
                }
            });
        } catch (e) {
            // Nunca romper la suite clásica por un fallo del motor nuevo.
            console.error('[MOTOR IA] Error no bloqueante:', e.message);
            modeloIA = { error: e.message };
        }

        // 9. TABLERO DE MERCADOS + tickets: quién gana, empate, próximo gol,
        //    goles, DNB, doble oportunidad y marcador exacto, con precios reales.
        try {
            const M = require('./ia/mercados');
            tablero = M.construirTablero({
                ligaId, local: nombreLocal, visita: nombreVisita, partidoId,
                minuto: min, marcador: marc, statsL, statsV,
                rojasLocal, rojasVisita,
                cuotas: cuotasMercado,
                referenciaIA: modeloIA?.p ? modeloIA.p.map(v => +(v * 100).toFixed(2)) : null
            });
        } catch (e) {
            console.error('[TABLERO] Error no bloqueante:', e.message);
        }
    }

    return {
        fisica,
        prediccion,
        mercado,
        seguridad,
        cuanticaYTrampas,
        filtroAprendizaje,
        modeloAvanzado,
        modeloIA,
        tablero
    };
}

module.exports = {
    auditarPartidoCompleto
};
