/**
 * MOTOR 2: PREDICCIÓN ESTOCÁSTICA EN VIVO (50,000 SIMULACIONES MONTE CARLO + DIXON-COLES)
 * Integra la fuerza pre-partido (lambdaBase) con la telemetría física en vivo (tiros a puerta,
 * córners, atajadas y tarjetas rojas del Motor 1) mediante actualización bayesiana minuto a minuto.
 */

const RHO_DIXON_COLES = -0.11;

function tauDixonColes(x, y, lambda, mu) {
    if (x === 0 && y === 0) return Math.max(1 - (lambda * mu * RHO_DIXON_COLES), 0.1);
    if (x === 1 && y === 0) return Math.max(1 + (mu * RHO_DIXON_COLES), 0.1);
    if (x === 0 && y === 1) return Math.max(1 + (lambda * RHO_DIXON_COLES), 0.1);
    if (x === 1 && y === 1) return Math.max(1 - RHO_DIXON_COLES, 0.1);
    return 1.0;
}

function factorIntensidadMinuto(minuto) {
    if (minuto <= 15) return 0.84;
    if (minuto <= 35) return 0.96;
    if (minuto <= 45) return 1.18;
    if (minuto <= 60) return 0.95;
    if (minuto <= 75) return 1.08;
    return 1.28;
}

function correrSimulacionPoissonMarkov(lambdaL, lambdaV, minAct, g0L, g0V, iteraciones) {
    const pasos = [];
    for (let m = minAct; m < 90; m += 2) {
        const dt = Math.min(2, 90 - m);
        const factor = factorIntensidadMinuto(m + 1);
        const tasaL = (lambdaL / 90) * dt * factor;
        const tasaV = (lambdaV / 90) * dt * factor;
        pasos.push({ min: m, tasaL, tasaV });
    }

    let pesoTotal = 0;
    let victoriasL = 0, empates = 0, victoriasV = 0;
    let over15 = 0, over25 = 0, over35 = 0, btts = 0;
    let golesNuevos = 0;
    let dosGolesNuevos = 0;
    const marcadores = {};
    const golesActuales = g0L + g0V;

    for (let i = 0; i < iteraciones; i++) {
        let gL = g0L;
        let gV = g0V;

        for (const p of pasos) {
            let lEff = p.tasaL;
            let vEff = p.tasaV;
            const dif = gL - gV;

            if (dif === 1) {
                vEff *= 1.14;
                lEff *= 0.96;
            } else if (dif === -1) {
                lEff *= 1.16;
                vEff *= 0.96;
            } else if (Math.abs(dif) >= 2 && p.min >= 60) {
                lEff *= 0.85;
                vEff *= 0.85;
            }

            if (Math.random() < (1 - Math.exp(-lEff))) gL++;
            if (Math.random() < (1 - Math.exp(-vEff))) gV++;
        }

        const w = tauDixonColes(gL, gV, lambdaL, lambdaV);
        pesoTotal += w;

        if (gL > gV) victoriasL += w;
        else if (gL === gV) empates += w;
        else victoriasV += w;

        const tot = gL + gV;
        if (tot > 1.5) over15 += w;
        if (tot > 2.5) over25 += w;
        if (tot > 3.5) over35 += w;
        if (gL > 0 && gV > 0) btts += w;

        const nuevos = tot - golesActuales;
        if (nuevos >= 1) golesNuevos += w;
        if (nuevos >= 2) dosGolesNuevos += w;

        const k = `${gL}-${gV}`;
        marcadores[k] = (marcadores[k] || 0) + w;
    }

    const divisor = Math.max(pesoTotal, 1);
    let topMarcador = `${g0L}-${g0V}`, maxC = 0;
    for (const [m, c] of Object.entries(marcadores)) {
        if (c > maxC) { maxC = c; topMarcador = m; }
    }

    const pL = +((victoriasL / divisor) * 100).toFixed(1);
    const pE = +((empates / divisor) * 100).toFixed(1);
    const pV = +((victoriasV / divisor) * 100).toFixed(1);

    const prob1X = +Math.min(pL + pE, 99.0).toFixed(1);
    const probX2 = +Math.min(pV + pE, 99.0).toFixed(1);

    const pSinEmpate = Math.max(pL + pV, 1);
    const probDnbLocal = +((pL / pSinEmpate) * 100).toFixed(1);
    const probDnbVisita = +((pV / pSinEmpate) * 100).toFixed(1);

    const probGolMas = +((golesNuevos / divisor) * 100).toFixed(1);
    const probDosGolesMas = +((dosGolesNuevos / divisor) * 100).toFixed(1);
    const probSinGoles = +(100 - probGolMas).toFixed(1);

    return {
        probLocal: pL,
        probEmpate: pE,
        probVisita: pV,
        prob1X,
        probX2,
        probDnbLocal,
        probDnbVisita,
        probOver15: +((over15 / divisor) * 100).toFixed(1),
        probOver25: +((over25 / divisor) * 100).toFixed(1),
        probUnder25: +(100 - ((over25 / divisor) * 100)).toFixed(1),
        probOver35: +((over35 / divisor) * 100).toFixed(1),
        probUnder35: +(100 - ((over35 / divisor) * 100)).toFixed(1),
        probBtts: +((btts / divisor) * 100).toFixed(1),
        probNoBtts: +(100 - ((btts / divisor) * 100)).toFixed(1),
        probAlMenosUnGolMas: probGolMas,
        probAlMenosDosGolesMas: probDosGolesMas,
        probSinMasGoles: probSinGoles,
        marcadorMasProbable: topMarcador,
        probMarcadorTop: +((maxC / divisor) * 100).toFixed(1)
    };
}

function simularMonteCarloMarkov50k(lambdaBaseL, lambdaBaseV, minutoActual, marcadorActual, iteraciones = 50000, fisica = null) {
    const minAct = Math.min(Math.max(Number(minutoActual) || 0, 0), 90);
    const g0L = Number(marcadorActual?.local || 0);
    const g0V = Number(marcadorActual?.visitante || 0);

    const multL = fisica?.presion?.multiplicadorLambdaL || 1.0;
    const multV = fisica?.presion?.multiplicadorLambdaV || 1.0;

    // Lambdas reales (incluyen volumen de tiros al arco, córners, posesión y rojas)
    const lambdaVivoL = +(Math.max(lambdaBaseL * multL, 0.20)).toFixed(2);
    const lambdaVivoV = +(Math.max(lambdaBaseV * multV, 0.20)).toFixed(2);

    // Lambdas de la casa de apuestas (la casa ajusta inmediatamente por goles y tarjetas rojas,
    // pero reacciona lento al Field Tilt, atajadas y volumen de remates en cancha)
    const rL = Number(fisica?.presion?.rojasLocal || 0);
    const rV = Number(fisica?.presion?.rojasVisita || 0);
    let multRojasL = 1.0, multRojasV = 1.0;
    if (rL > rV) {
        multRojasL = Math.pow(0.65, rL - rV);
        multRojasV = Math.pow(1.30, rL - rV);
    } else if (rV > rL) {
        multRojasV = Math.pow(0.65, rV - rL);
        multRojasL = Math.pow(1.30, rV - rL);
    }
    const lambdaCasaL = +(Math.max(lambdaBaseL * multRojasL, 0.20)).toFixed(2);
    const lambdaCasaV = +(Math.max(lambdaBaseV * multRojasV, 0.20)).toFixed(2);

    if (minAct >= 90) {
        const pL = g0L > g0V ? 100 : 0;
        const pE = g0L === g0V ? 100 : 0;
        const pV = g0V > g0L ? 100 : 0;
        const baseFinal = {
            iteraciones,
            minutosSimulados: 0,
            lambdaEfectivoL: lambdaVivoL,
            lambdaEfectivoV: lambdaVivoV,
            probLocal: pL,
            probEmpate: pE,
            probVisita: pV,
            prob1X: pL + pE,
            probX2: pV + pE,
            probDnbLocal: g0L > g0V ? 100 : (g0L < g0V ? 0 : 50),
            probDnbVisita: g0V > g0L ? 100 : (g0V < g0L ? 0 : 50),
            probOver15: (g0L + g0V > 1.5) ? 100 : 0,
            probOver25: (g0L + g0V > 2.5) ? 100 : 0,
            probUnder25: (g0L + g0V < 2.5) ? 100 : 0,
            probOver35: (g0L + g0V > 3.5) ? 100 : 0,
            probUnder35: (g0L + g0V < 3.5) ? 100 : 0,
            probBtts: (g0L > 0 && g0V > 0) ? 100 : 0,
            probNoBtts: (g0L > 0 && g0V > 0) ? 0 : 100,
            probAlMenosUnGolMas: 0,
            probAlMenosDosGolesMas: 0,
            probSinMasGoles: 100,
            marcadorMasProbable: `${g0L}-${g0V}`,
            probMarcadorTop: 100
        };
        return { ...baseFinal, mercadoBase: baseFinal };
    }

    const real = correrSimulacionPoissonMarkov(lambdaVivoL, lambdaVivoV, minAct, g0L, g0V, iteraciones);
    const mercadoBase = correrSimulacionPoissonMarkov(lambdaCasaL, lambdaCasaV, minAct, g0L, g0V, 15000);

    return {
        iteraciones,
        minutosSimulados: 90 - minAct,
        lambdaEfectivoL: lambdaVivoL,
        lambdaEfectivoV: lambdaVivoV,
        ...real,
        mercadoBase
    };
}

module.exports = {
    simularMonteCarloMarkov50k
};
