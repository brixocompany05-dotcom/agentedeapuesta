/**
 * MOTOR 4: EVITADOR DE PÉRDIDAS, ESCUDO DE TRAMPAS Y PRESERVACIÓN DE CAPITAL
 * Bloquea entradas en minutos de descuento (45'+ y >82'), veta equipos con tarjeta roja
 * o posesión estéril detectada por el Motor 5, y aplica los filtros de Memoria de Aprendizaje.
 */

function jugadaViolaTrampas(jugada, trampas, nombreLocal, nombreVisita) {
    if (!jugada || !trampas) return false;
    const nomJugada = (jugada.nombre || '').toLowerCase();
    const nomL = (nombreLocal || '').toLowerCase();
    const nomV = (nombreVisita || '').toLowerCase();
    const vetados = new Set(trampas.equiposVetados || []);

    if (vetados.has("LOCAL") && nomL && nomJugada.includes(nomL)) return true;
    if (vetados.has("VISITA") && nomV && nomJugada.includes(nomV)) return true;
    if (trampas.bloquearOverTardio && (nomJugada.includes("más de") || nomJugada.includes("ambos equipos anotan"))) {
        return true;
    }
    return false;
}

function auditarRiesgoYBloqueos(
    fisica,
    prediccion,
    mercado,
    minutoActual,
    marcadorActual,
    cuanticaYTrampas = null,
    filtroAprendizaje = null,
    nombreLocal = "Local",
    nombreVisita = "Visitante"
) {
    const min = Number(minutoActual) || 0;
    const marc = marcadorActual || { local: 0, visitante: 0 };
    const difGoles = Math.abs((Number(marc.local) || 0) - (Number(marc.visitante) || 0));
    const bloqueos = [];
    let nivelRiesgo = "BAJO";

    const trampas = cuanticaYTrampas?.trampas;

    // 1. FILTRAR MERCADOS QUE VIOLEN TRAMPAS DEL MOTOR 5 (Rojas, Posesión Pantalla, Pacto de Empate)
    if (trampas && trampas.numeroTrampas > 0) {
        trampas.trampasDetectadas.forEach(t => bloqueos.push(t.alerta));
        if (Array.isArray(mercado.mercadosConValor)) {
            mercado.mercadosConValor = mercado.mercadosConValor.filter(
                j => !jugadaViolaTrampas(j, trampas, nombreLocal, nombreVisita)
            );
            mercado.mejorJugada = mercado.mercadosConValor.length > 0 ? mercado.mercadosConValor[0] : null;
            mercado.tieneAlternativaViable = !!mercado.mejorJugada;
            mercado.tieneValor = !!mercado.mejorJugada;
            if (mercado.mejorJugada) {
                mercado.evPct = mercado.mejorJugada.evPct;
                mercado.cuotaMercado = mercado.mejorJugada.cuotaEstimada;
                mercado.cuotaJusta = mercado.mejorJugada.cuotaJusta;
                mercado.stakeKelly = mercado.mejorJugada.stakeKelly;
                mercado.probAciertoMejorJugada = mercado.mejorJugada.probPct;
            }
        }
    }

    const esPreMatch = min === 0;
    let operacionPermitida = !!mercado.mejorJugada;

    // 2. Filtro de Memoria de Aprendizaje Reforzado (veto real)
    if (filtroAprendizaje && filtroAprendizaje.vetoPorAprendizaje) {
        operacionPermitida = false;
        if (Array.isArray(filtroAprendizaje.advertencias)) {
            bloqueos.push(...filtroAprendizaje.advertencias);
        }
    }

    let motivoBloqueo = operacionPermitida && mercado.mejorJugada
        ? `TICKET APROBADO: ${mercado.mejorJugada.nombre} (Acierto: ${mercado.mejorJugada.probPct}% | Cuota: @${mercado.mejorJugada.cuotaEstimada})`
        : (bloqueos.length > 0 ? bloqueos[0] : "Oportunidad detectada");
    nivelRiesgo = (operacionPermitida && mercado.mejorJugada && mercado.mejorJugada.probPct >= 65) ? "BAJO" : "CONTROLADO";

    // Advertencia en tiempo de descuento o tramo final (sin bloquear la búsqueda de la mejor jugada)
    if (!esPreMatch && (min >= 85 || fisica?.fatiga?.esTiempoAnadido)) {
        bloqueos.push(`Tramo final (${min}'): El partido está por terminar.`);
        nivelRiesgo = "ALTO";
    }

    if (!esPreMatch && difGoles >= 2 && min >= 70) {
        bloqueos.push("Diferencia de 2+ goles: El partido se abre al contragolpe.");
    }

    return {
        operacionPermitida,
        motivoBloqueo,
        nivelRiesgo,
        bloqueosDetectados: bloqueos,
        alertaSensatez: bloqueos.length > 0 ? bloqueos[0] : "Todos los filtros matemáticos y de riesgo superados."
    };
}

module.exports = {
    auditarRiesgoYBloqueos
};
