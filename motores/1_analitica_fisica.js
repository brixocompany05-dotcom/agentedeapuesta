/**
 * MOTOR 1: ANALÍTICA FÍSICA, PRESIÓN REAL EN ÁREA Y MULTIPLICADORES DE LAMBDA EN VIVO
 * Calcula el Field Tilt, el índice de presión ofensiva (tiros a puerta, atajadas, córners),
 * el impacto de tarjetas rojas y los multiplicadores dinámicos que alimentan la simulación Monte Carlo.
 */

function calcularFieldTilt(statsL, statsV) {
    const sL = statsL || {};
    const sV = statsV || {};
    const tirosL = Number(sL.totalShots || 0);
    const tirosV = Number(sV.totalShots || 0);
    const arcoL = Number(sL.shotsOnTarget || 0);
    const arcoV = Number(sV.shotsOnTarget || 0);
    const cornersL = Number(sL.wonCorners || 0);
    const cornersV = Number(sV.wonCorners || 0);
    const posL = Number(sL.possessionPct || 50);
    const posV = Number(sV.possessionPct || 50);

    // Ponderación real de peligro territorial (prioriza tiros al arco y córners sobre posesión pasiva)
    const accL = (arcoL * 4.0) + (tirosL * 1.8) + (cornersL * 2.5) + (posL * 0.35);
    const accV = (arcoV * 4.0) + (tirosV * 1.8) + (cornersV * 2.5) + (posV * 0.35);
    const total = Math.max(accL + accV, 1);

    const tiltL = +((accL / total) * 100).toFixed(1);
    const tiltV = +((accV / total) * 100).toFixed(1);

    return {
        tiltLocal: tiltL,
        tiltVisita: tiltV,
        dominante: tiltL >= 57 ? 'Local' : (tiltV >= 57 ? 'Visitante' : 'Disputado')
    };
}

function calcularCinematicaPresion(statsL, statsV, minutoActual, rojasL = 0, rojasV = 0) {
    const sL = statsL || {};
    const sV = statsV || {};

    const sOnTargetL = Number(sL.shotsOnTarget || 0);
    const sOnTargetV = Number(sV.shotsOnTarget || 0);
    const totalShotsL = Number(sL.totalShots || 0);
    const totalShotsV = Number(sV.totalShots || 0);
    const savesL = Number(sL.saves || 0); // Atajadas del portero local (ante tiros visitantes)
    const savesV = Number(sV.saves || 0); // Atajadas del portero visitante (ante tiros locales)
    const cornersL = Number(sL.wonCorners || 0);
    const cornersV = Number(sV.wonCorners || 0);
    const posL = Number(sL.possessionPct || 50);
    const posV = Number(sV.possessionPct || 50);

    const min = Math.max(Number(minutoActual) || 0, 1);
    const ritmoMinuto = Math.min(90 / Math.max(min, 15), 3.0);

    // Proxy de xG en vivo acumulado por volumen y calidad de llegadas
    const xGEnVivoL = +((sOnTargetL * 0.19) + (Math.max(totalShotsL - sOnTargetL, 0) * 0.05) + (cornersL * 0.035)).toFixed(2);
    const xGEnVivoV = +((sOnTargetV * 0.19) + (Math.max(totalShotsV - sOnTargetV, 0) * 0.05) + (cornersV * 0.035)).toFixed(2);

    // Puntos de presión proyectados a ritmo de partido
    const puntosL = +(((sOnTargetL * 2.2) + (savesV * 2.0) + (cornersL * 0.9)) * Math.min(ritmoMinuto * 0.65, 1.35)).toFixed(1);
    const puntosV = +(((sOnTargetV * 2.2) + (savesL * 2.0) + (cornersV * 0.9)) * Math.min(ritmoMinuto * 0.65, 1.35)).toFixed(1);

    // Multiplicadores de Lambda para inyectar la realidad de la cancha en el Motor 2
    // Un partido promedio a los 45' tiene ~2.2 tiros al arco y ~2.5 córners por equipo (xG ~0.55)
    const xGEsperadoTramo = Math.max((min / 90) * 1.15, 0.20);
    let multL = 1.0;
    let multV = 1.0;

    if (min >= 10 && (totalShotsL + totalShotsV + cornersL + cornersV) > 0) {
        const ratioL = xGEnVivoL / xGEsperadoTramo;
        const ratioV = xGEnVivoV / xGEsperadoTramo;
        // Suavizado bayesiano para no sobre-reaccionar en los primeros minutos
        const pesoCancha = Math.min(min / 55, 0.65);
        multL = (1 - pesoCancha) * 1.0 + (pesoCancha * Math.min(Math.max(ratioL, 0.45), 1.85));
        multV = (1 - pesoCancha) * 1.0 + (pesoCancha * Math.min(Math.max(ratioV, 0.45), 1.85));
    }

    // Penalización por Posesión Estéril (mucho toque sin patear al arco)
    if (min >= 30 && posL >= 62 && sOnTargetL <= 1) multL *= 0.78;
    if (min >= 30 && posV >= 62 && sOnTargetV <= 1) multV *= 0.78;

    // Impacto real de Tarjetas Rojas en cancha
    const rL = Number(rojasL || sL.redCards || 0);
    const rV = Number(rojasV || sV.redCards || 0);
    if (rL > rV) {
        const difRojas = rL - rV;
        multL *= Math.pow(0.62, difRojas);
        multV *= Math.pow(1.38, difRojas);
    } else if (rV > rL) {
        const difRojas = rV - rL;
        multV *= Math.pow(0.62, difRojas);
        multL *= Math.pow(1.38, difRojas);
    }

    let estado = "RITMO CONTROLADO (SIN ASEDIO)";
    if (puntosL >= 10 || puntosV >= 10) {
        estado = "🔴 ASEDIO TOTAL (ALTA FRECUENCIA DE REMATES AL ARCO)";
    } else if (puntosL >= 6 || puntosV >= 6) {
        estado = "🟡 PRESIÓN ALTA (LLEGADAS CONSTANTES AL ÁREA)";
    } else if (min >= 35 && (sOnTargetL + sOnTargetV) <= 2) {
        estado = "🧊 PARTIDO CERRADO (BAJA GENERACIÓN OFENSIVA)";
    }

    return {
        puntosAmenazaL: puntosL,
        puntosAmenazaV: puntosV,
        xGEnVivoL,
        xGEnVivoV,
        multiplicadorLambdaL: +Math.min(Math.max(multL, 0.35), 2.20).toFixed(2),
        multiplicadorLambdaV: +Math.min(Math.max(multV, 0.35), 2.20).toFixed(2),
        rojasLocal: rL,
        rojasVisita: rV,
        estadoAsedio: estado,
        equipoPeligroso: puntosL > puntosV + 1.5 ? 'Local' : (puntosV > puntosL + 1.5 ? 'Visitante' : 'Neutro'),
        porteroEnPeligro: savesV >= 3 ? 'Visitante (Exigido)' : (savesL >= 3 ? 'Local (Exigido)' : 'Estable')
    };
}

function calcularFatigaBiomecanica(minutoActual, estadoTexto = "") {
    const min = Math.min(Math.max(Number(minutoActual) || 0, 0), 100);
    const fatigaBase = min < 45 ? (min / 45) * 8 : 12 + Math.pow((min - 45) / 45, 1.8) * 28;
    const decaimiento = +Math.min(fatigaBase, 40).toFixed(1);

    const esTiempoAnadido = /\+/.test(String(estadoTexto));
    const zonaCriticaDescuento = esTiempoAnadido || (min >= 42 && min <= 45) || (min >= 83);

    return {
        minuto: min,
        decaimientoPct: decaimiento,
        esTiempoAnadido,
        zonaCriticaDescuento
    };
}

function analizarFisicaCompleta(statsL, statsV, minutoActual, rojasL = 0, rojasV = 0, estadoTexto = "") {
    const fieldTilt = calcularFieldTilt(statsL, statsV);
    const presion = calcularCinematicaPresion(statsL, statsV, minutoActual, rojasL, rojasV);
    const fatiga = calcularFatigaBiomecanica(minutoActual, estadoTexto);

    return {
        fieldTilt,
        presion,
        fatiga
    };
}

module.exports = {
    analizarFisicaCompleta,
    calcularFieldTilt,
    calcularCinematicaPresion,
    calcularFatigaBiomecanica
};
