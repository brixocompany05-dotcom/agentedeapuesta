// @ts-check
'use strict';

function finite(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function poisson(lambda, maxGoals) {
    const values = Array(maxGoals + 1).fill(0);
    values[0] = Math.exp(-lambda);
    for (let goals = 1; goals <= maxGoals; goals++) {
        values[goals] = values[goals - 1] * lambda / goals;
    }
    return values;
}

/**
 * Matriz conjunta Bivariate Poisson (Karlis & Ntzoufras 2003):
 *   X = X1 + Z,  Y = X2 + Z  con  X1 ~ Pois(l1), X2 ~ Pois(l2), Z ~ Pois(l3)
 * Propiedades exactas:
 *   E[X] = l1 + l3 = homeRate,  E[Y] = l2 + l3 = awayRate,  Cov(X, Y) = l3 >= 0.
 * Captura la correlación real del ritmo del partido (partidos abiertos producen goles
 * en ambos arcos y partidos cerrados los suprimen en ambos) sin alterar las medias.
 *
 * @param {number} homeRate
 * @param {number} awayRate
 * @param {number} lambda3
 * @param {number} maxGoals
 */
function bivariatePoissonGrid(homeRate, awayRate, lambda3, maxGoals) {
    const l3 = Math.max(0, Math.min(lambda3, homeRate * 0.5, awayRate * 0.5));
    const l1 = Math.max(0, homeRate - l3);
    const l2 = Math.max(0, awayRate - l3);
    const p1 = poisson(l1, maxGoals);
    const p2 = poisson(l2, maxGoals);
    if (l3 <= 1e-9) {
        return p1.map(ph => p2.map(pa => ph * pa));
    }
    const p3 = poisson(l3, maxGoals);
    /** @type {number[][]} */
    const grid = Array.from({ length: maxGoals + 1 }, () => Array(maxGoals + 1).fill(0));
    for (let h = 0; h <= maxGoals; h++) {
        for (let a = 0; a <= maxGoals; a++) {
            const kMax = Math.min(h, a);
            let sum = 0;
            for (let k = 0; k <= kMax; k++) {
                sum += p1[h - k] * p2[a - k] * p3[k];
            }
            grid[h][a] = sum;
        }
    }
    return grid;
}

function normalize(matrix) {
    const total = matrix.flat().reduce((sum, value) => sum + value, 0);
    if (!(total > 0)) throw new Error('score matrix has no probability mass');
    return matrix.map(row => row.map(value => value / total));
}

function probability(matrix, predicate) {
    let sum = 0;
    for (let home = 0; home < matrix.length; home++) {
        for (let away = 0; away < matrix[home].length; away++) {
            if (predicate(home, away)) sum += matrix[home][away];
        }
    }
    return sum;
}

/**
 * Limita el parámetro rho de Dixon-Coles para garantizar que todos los factores
 * tau(x, y) permanezcan estrictamente positivos y con medias marginales válidas.
 * En vivo rho SOLO se aplica con el marcador 0-0 (currentTotal === 0), donde
 * las 4 celdas de Dixon-Coles (0-0, 0-1, 1-0, 1-1 finales) están activas.
 * Con currentTotal >= 1 esas celdas ya son imposibles/parciales: tau solo
 * bajaría el 1-0 y subiría el 1-1, inflando artificialmente el empate al
 * renormalizar. Por eso desde el primer gol (1-0/0-1 en adelante) rho = 0.
 *
 * @param {number} requestedRho
 * @param {number} homeRate
 * @param {number} awayRate
 * @param {number} currentTotal
 */
function effectiveDixonColesRho(requestedRho, homeRate, awayRate, currentTotal) {
    if (currentTotal >= 1 || requestedRho === 0) return 0;
    let rho = Math.max(-0.2, Math.min(0.2, requestedRho));
    const maxRate = Math.max(homeRate, awayRate);
    if (rho < 0 && maxRate > 0) {
        const lowerBound = -0.75 / maxRate;
        if (rho < lowerBound) rho = lowerBound;
    }
    if (rho > 0 && homeRate * awayRate > 0) {
        const upperBound = 0.75 / (homeRate * awayRate);
        if (rho > upperBound) rho = upperBound;
    }
    return rho;
}

/**
 * @typedef {Object} ScoreMatrixOptions
 * @property {number} [maxGoals]
 * @property {number} [scoreHome]
 * @property {number} [scoreAway]
 * @property {number} [rho]
 * @property {number} [cov]
 * @property {number[]} [lines]
 */

/**
 * @param {number} lambdaHome
 * @param {number} lambdaAway
 * @param {ScoreMatrixOptions} [options]
 */
function scoreMatrix(lambdaHome, lambdaAway, options = {}) {
    const maxGoals = Math.max(1, Math.min(12, Math.trunc(finite(options.maxGoals, 8))));
    const homeRate = Math.max(0, finite(lambdaHome));
    const awayRate = Math.max(0, finite(lambdaAway));
    const currentHome = Math.max(0, Math.trunc(finite(options.scoreHome)));
    const currentAway = Math.max(0, Math.trunc(finite(options.scoreAway)));
    const currentTotal = currentHome + currentAway;
    const rho = effectiveDixonColesRho(finite(options.rho, -0.1), homeRate, awayRate, currentTotal);
    const cov = Math.max(0, Math.min(0.15, finite(options.cov, 0.04)));
    const lambda3 = cov * Math.min(homeRate, awayRate);

    const baseGrid = bivariatePoissonGrid(homeRate, awayRate, lambda3, maxGoals);
    const matrix = baseGrid.map((row, home) => row.map((baseProb, away) => {
        let correction = 1;
        if (rho !== 0) {
            const finalHome = currentHome + home;
            const finalAway = currentAway + away;
            if (finalHome === 0 && finalAway === 0) correction = 1 - homeRate * awayRate * rho;
            else if (finalHome === 0 && finalAway === 1) correction = 1 + homeRate * rho;
            else if (finalHome === 1 && finalAway === 0) correction = 1 + awayRate * rho;
            else if (finalHome === 1 && finalAway === 1) correction = 1 - rho;
        }
        return baseProb * Math.max(0, correction);
    }));
    const normalized = normalize(matrix);

    const homeWin = probability(normalized, (h, a) => currentHome + h > currentAway + a);
    const draw = probability(normalized, (h, a) => currentHome + h === currentAway + a);
    const awayWin = probability(normalized, (h, a) => currentHome + h < currentAway + a);
    const bttsYes = currentHome > 0 && currentAway > 0
        ? 1
        : probability(normalized, (h, a) => currentHome + h > 0 && currentAway + a > 0);
    const lines = [...new Set([
        ...(options.lines || [0.5, 1.5, 2.5, 3.5]).map(Number).filter(Number.isFinite),
        currentHome + currentAway + 0.5,
        currentHome + currentAway + 1.5
    ])].sort((a, b) => a - b);
    /** @type {Record<string, { line: number, over: number, under: number, push: number }>} */
    const totals = {};
    for (const line of lines) {
        const key = String(line);
        const over = probability(normalized, (h, a) => currentHome + currentAway + h + a > line);
        const under = probability(normalized, (h, a) => currentHome + currentAway + h + a < line);
        const push = probability(normalized, (h, a) => currentHome + currentAway + h + a === line);
        totals[key] = { line, over, under, push };
    }

    // Hándicap asiático estándar sobre marcador final (útiles para evaluación y boletos)
    const ahHomeMinus15 = probability(normalized, (h, a) => (currentHome + h) - (currentAway + a) >= 2);
    const ahAwayMinus15 = probability(normalized, (h, a) => (currentAway + a) - (currentHome + h) >= 2);

    return {
        matrix: normalized,
        lambda_home: homeRate,
        lambda_away: awayRate,
        lambda_shared: Number(lambda3.toFixed(5)),
        score_home: currentHome,
        score_away: currentAway,
        rho_effective: rho,
        cov_effective: cov,
        probabilities: {
            '1x2': { home: homeWin, draw, away: awayWin },
            double_chance: {
                '1x': homeWin + draw,
                x2: awayWin + draw,
                '12': homeWin + awayWin
            },
            dnb: {
                home: draw < 1 ? homeWin / (1 - draw) : 0,
                away: draw < 1 ? awayWin / (1 - draw) : 0
            },
            btts: { yes: bttsYes, no: 1 - bttsYes },
            asian_handicap: {
                home_minus_1_5: ahHomeMinus15,
                away_plus_1_5: 1 - ahHomeMinus15,
                away_minus_1_5: ahAwayMinus15,
                home_plus_1_5: 1 - ahAwayMinus15
            },
            totals
        }
    };
}

module.exports = { scoreMatrix, effectiveDixonColesRho, bivariatePoissonGrid };
