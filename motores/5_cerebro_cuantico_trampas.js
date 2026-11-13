/**
 * MOTOR 5: DETECTOR DE DISTORSIÓN DE MERCADO Y CAZADOR DE TRAMPAS (TRAP HUNTER)
 * 1. Mide la discrepancia entre el rendimiento físico en cancha (Motor 1/2) y el precio base del mercado.
 * 2. Detecta trampas donde el apostador promedio pierde dinero:
 *    - Impuesto de Prestigio (favorito famoso sin llegadas reales al arco)
 *    - Posesión Pantalla (mucha tenencia horizontal sin remates a puerta)
 *    - Inferioridad Numérica (tarjetas rojas ignoradas al entrar por nombre)
 *    - Pacto Tácito de Empate en tramo final
 */

const EQUIPOS_PRESTIGIO_PUBLICO = new Set([
    "barcelona", "real madrid", "manchester city", "manchester united", "liverpool",
    "arsenal", "chelsea", "bayern munchen", "bayern", "psg", "paris saint-germain",
    "juventus", "inter", "ac milan", "atletico madrid", "borussia dortmund"
]);

function calcularInterferenciaCuantica({ prediccion, minuto, marcador }) {
    const pL = Math.max((prediccion?.probLocal || 33) / 100, 0.01);
    const pE = Math.max((prediccion?.probEmpate || 33) / 100, 0.01);
    const pV = Math.max((prediccion?.probVisita || 33) / 100, 0.01);

    const baseL = Math.max((prediccion?.mercadoBase?.probLocal || prediccion?.probLocal || 33) / 100, 0.01);
    const baseV = Math.max((prediccion?.mercadoBase?.probVisita || prediccion?.probVisita || 33) / 100, 0.01);

    const ampL = Math.sqrt(pL);
    const ampE = Math.sqrt(pE);
    const ampV = Math.sqrt(pV);

    // Divergencia real entre la probabilidad en cancha y la probabilidad base del mercado
    const divergenciaL = +((pL - baseL) * 100).toFixed(1);
    const divergenciaV = +((pV - baseV) * 100).toFixed(1);
    const maxDivergencia = +Math.max(Math.abs(divergenciaL), Math.abs(divergenciaV)).toFixed(1);

    const min = Number(minuto) || 0;
    const gL = Number(marcador?.local) || 0;
    const gV = Number(marcador?.visitante) || 0;
    const dif = gL - gV;

    // Índice de distorsión de mercado basado en divergencia real en cancha + marcador
    const moiPct = +(maxDivergencia * (dif !== 0 && min < 65 ? 1.35 : 1.0)).toFixed(1);
    const mercadoSobreReaccionado = moiPct >= 6.5;

    return {
        amplitudes: { local: +ampL.toFixed(2), empate: +ampE.toFixed(2), visita: +ampV.toFixed(2) },
        divergenciaLocalPct: divergenciaL,
        divergenciaVisitaPct: divergenciaV,
        interferenciaCuantica: +(divergenciaL / 100).toFixed(3),
        moiPct,
        mercadoSobreReaccionado,
        diagnosticoCuantico: mercadoSobreReaccionado
            ? `⚡ INEFICIENCIA DE MERCADO DETECTADA (Divergencia: ${maxDivergencia}%): El volumen real de llegadas en cancha supera la cotización base.`
            : "Mercado alineado con el rendimiento estadístico en cancha."
    };
}

function cazarTrampasDeMercado({ nombreLocal, nombreVisita, statsL, statsV, fisica, minuto, marcador, evPct }) {
    const trampas = [];
    const equiposVetados = new Set();
    let bloquearOverTardio = false;
    let riesgoTrampa = "BAJO";

    const locNorm = (nombreLocal || '').toLowerCase();
    const visNorm = (nombreVisita || '').toLowerCase();

    const esFavoritoPublicoLocal = Array.from(EQUIPOS_PRESTIGIO_PUBLICO).some(e => locNorm.includes(e));
    const esFavoritoPublicoVisita = Array.from(EQUIPOS_PRESTIGIO_PUBLICO).some(e => visNorm.includes(e));

    const sL = statsL || {};
    const sV = statsV || {};
    const min = Number(minuto) || 0;
    const gL = Number(marcador?.local) || 0;
    const gV = Number(marcador?.visitante) || 0;

    const posL = Number(sL.possessionPct || 50);
    const posV = Number(sV.possessionPct || 50);
    const tirosArcoL = Number(sL.shotsOnTarget || 0);
    const tirosArcoV = Number(sV.shotsOnTarget || 0);
    const rojasL = Number(fisica?.presion?.rojasLocal || sL.redCards || 0);
    const rojasV = Number(fisica?.presion?.rojasVisita || sV.redCards || 0);

    // Trampa 1: Tarjeta Roja en contra (Prohibido respaldar al equipo con menos jugadores)
    if (rojasL > rojasV) {
        equiposVetados.add("LOCAL");
        trampas.push({
            tipo: "INFERIORIDAD_NUMERICA_LOCAL",
            alerta: `${nombreLocal} juega con tarjeta roja (${rojasL} expulsado/s). Queda vetado apostar a favor de ${nombreLocal}.`
        });
        riesgoTrampa = "CRÍTICO";
    } else if (rojasV > rojasL) {
        equiposVetados.add("VISITA");
        trampas.push({
            tipo: "INFERIORIDAD_NUMERICA_VISITA",
            alerta: `${nombreVisita} juega con tarjeta roja (${rojasV} expulsado/s). Queda vetado apostar a favor de ${nombreVisita}.`
        });
        riesgoTrampa = "CRÍTICO";
    }

    // Trampa 2: Posesión Pantalla (Mucha tenencia, peligro nulo)
    if (posL >= 60 && tirosArcoL <= 1 && min >= 28) {
        equiposVetados.add("LOCAL");
        trampas.push({
            tipo: "POSESION_PANTALLA_LOCAL",
            alerta: `${nombreLocal} tiene ${posL}% de posesión pero solo ${tirosArcoL} tiro al arco en ${min}'. Dominio ficticio vulnerable al contragolpe.`
        });
        riesgoTrampa = "ALTO";
    }
    if (posV >= 60 && tirosArcoV <= 1 && min >= 28) {
        equiposVetados.add("VISITA");
        trampas.push({
            tipo: "POSESION_PANTALLA_VISITA",
            alerta: `${nombreVisita} tiene ${posV}% de posesión pero solo ${tirosArcoV} tiro al arco en ${min}'. Dominio estéril.`
        });
        riesgoTrampa = "ALTO";
    }

    // Trampa 3: Impuesto de Prestigio (Grande apagado en cancha)
    if (esFavoritoPublicoLocal && min >= 25 && tirosArcoL <= tirosArcoV && gL <= gV && evPct <= 0) {
        equiposVetados.add("LOCAL");
        trampas.push({
            tipo: "IMPUESTO_DE_PRESTIGIO_LOCAL",
            alerta: `${nombreLocal} cotiza barato solo por su escudo, pero no supera en remates al arco a ${nombreVisita}.`
        });
        riesgoTrampa = "ALTO";
    } else if (esFavoritoPublicoVisita && min >= 25 && tirosArcoV <= tirosArcoL && gV <= gL && evPct <= 0) {
        equiposVetados.add("VISITA");
        trampas.push({
            tipo: "IMPUESTO_DE_PRESTIGIO_VISITA",
            alerta: `${nombreVisita} tiene cuota inflada por fama pública sin superioridad real en remates al arco.`
        });
        riesgoTrampa = "ALTO";
    }

    // Trampa 4: Partido Cuadrado / Pacto Tácito de No Agresión
    if (min >= 68 && gL === gV && (tirosArcoL + tirosArcoV) <= 4) {
        bloquearOverTardio = true;
        trampas.push({
            tipo: "PACTO_TACITO_NO_AGRESION",
            alerta: "Ritmo ofensivo muerto en el segundo tiempo con empate. Bloqueado buscar Más Goles (Over); el valor está en el Under."
        });
        riesgoTrampa = "CRÍTICO";
    }

    return {
        trampasDetectadas: trampas,
        numeroTrampas: trampas.length,
        equiposVetados: Array.from(equiposVetados),
        bloquearOverTardio,
        riesgoTrampa,
        advertenciaPrincipal: trampas.length > 0 ? trampas[0].alerta : "Sin trampas activas detectadas en cancha."
    };
}

function auditarCerebroCuanticoYTrampas(contexto) {
    const {
        prediccion,
        fisica,
        minuto,
        marcador,
        nombreLocal,
        nombreVisita,
        statsL,
        statsV,
        evPct
    } = contexto;

    const cuantica = calcularInterferenciaCuantica({
        prediccion,
        minuto,
        marcador
    });

    const trampas = cazarTrampasDeMercado({
        nombreLocal,
        nombreVisita,
        statsL,
        statsV,
        fisica,
        minuto,
        marcador,
        evPct
    });

    return {
        cuantica,
        trampas
    };
}

module.exports = {
    auditarCerebroCuanticoYTrampas,
    calcularInterferenciaCuantica,
    cazarTrampasDeMercado
};
