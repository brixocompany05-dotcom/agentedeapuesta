// PROTOTIPO DE MOTOR INSTITUCIONAL DIXON-COLES + MARKOV + TIME-DEPENDENT POISSON

// Factor de correlación Dixon-Coles para empates y baja anotación
const RHO_DIXON_COLES = -0.11;

function tauDixonColes(x, y, lambda, mu) {
    if (x === 0 && y === 0) return 1 - (lambda * mu * RHO_DIXON_COLES);
    if (x === 1 && y === 0) return 1 + (mu * RHO_DIXON_COLES);
    if (x === 0 && y === 1) return 1 + (lambda * RHO_DIXON_COLES);
    if (x === 1 && y === 1) return 1 - RHO_DIXON_COLES;
    return 1.0;
}

function factorial(n) {
    if (n <= 1) return 1;
    let r = 1;
    for (let i = 2; i <= n; i++) r *= i;
    return r;
}

function poisson(k, lambda) {
    return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k);
}

// Intensidad de gol minuto a minuto (Hazard Rate temporal del fútbol europeo)
function factorIntensidadMinuto(minuto) {
    if (minuto <= 15) return 0.82; // Fase de estudio táctico
    if (minuto <= 35) return 0.95; // Ritmo normal
    if (minuto <= 45) return 1.35; // Desesperación previa al descanso
    if (minuto <= 60) return 0.90; // Reacomodo post-descanso
    if (minuto <= 75) return 1.15; // Sustituciones y piernas frescas
    return 1.65; // Cierre de partido: defensas rotas y tiempo añadido
}

function simularMarkovMonteCarlo20k(lambdaBaseL, lambdaBaseV, minutoActual, marcadorActual, iteraciones = 20000) {
    const minutosRestantes = Math.max(90 - minutoActual, 5);
    let victoriasL = 0, empates = 0, victoriasV = 0;
    let over15 = 0, over25 = 0, btts = 0;
    const marcadores = {};

    const g0L = marcadorActual.local;
    const g0V = marcadorActual.visitante;

    // Simulación paso a paso en intervalos de 5 minutos
    const intervalos = [];
    for (let m = minutoActual; m < 90; m += 5) {
        const factor = factorIntensidadMinuto(m + 2.5);
        const lPaso = (lambdaBaseL / 18) * factor; // 18 bloques de 5 min en 90 min
        const vPaso = (lambdaBaseV / 18) * factor;
        intervalos.push({ lPaso, vPaso });
    }

    for (let i = 0; i < iteraciones; i++) {
        let gL = g0L;
        let gV = g0V;

        for (const inter of intervalos) {
            // Game-state Markov shift: si un equipo va perdiendo, sube su intensidad ofensiva
            let lEfectivo = inter.lPaso;
            let vEfectivo = inter.vPaso;

            if (gL > gV) {
                vEfectivo *= 1.25; // Visitante empuja desesperado
                lEfectivo *= 1.10; // Local tiene espacios a la contra
            } else if (gV > gL) {
                lEfectivo *= 1.25; // Local empuja
                vEfectivo *= 1.10; // Visitante a la contra
            }

            // Muestreo Poisson estocástico por bloque
            if (Math.random() < lEfectivo) gL++;
            if (Math.random() < vEfectivo) gV++;
        }

        if (gL > gV) victoriasL++;
        else if (gL === gV) empates++;
        else victoriasV++;

        if (gL + gV > 1.5) over15++;
        if (gL + gV > 2.5) over25++;
        if (gL > 0 && gV > 0) btts++;

        const k = `${gL}-${gV}`;
        marcadores[k] = (marcadores[k] || 0) + 1;
    }

    let topMarcador = `${g0L}-${g0V}`, maxC = 0;
    for (const [m, c] of Object.entries(marcadores)) {
        if (c > maxC) { maxC = c; topMarcador = m; }
    }

    return {
        iteraciones,
        probLocal: +((victoriasL / iteraciones) * 100).toFixed(1),
        probEmpate: +((empates / iteraciones) * 100).toFixed(1),
        probVisita: +((victoriasV / iteraciones) * 100).toFixed(1),
        probOver15: +((over15 / iteraciones) * 100).toFixed(1),
        probOver25: +((over25 / iteraciones) * 100).toFixed(1),
        probBtts: +((btts / iteraciones) * 100).toFixed(1),
        marcadorMasProbable: topMarcador,
        probMarcadorTop: +((maxC / iteraciones) * 100).toFixed(1)
    };
}

console.log("Probando simulación 20k Markov + Time Hazard...");
const t0 = Date.now();
const res = simularMarkovMonteCarlo20k(1.55, 1.05, 53, { local: 0, visitante: 0 }, 20000);
console.log(`Ejecutado en ${Date.now() - t0}ms:`, res);
