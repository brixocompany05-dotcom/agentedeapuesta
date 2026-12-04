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
 * @typedef {Object} ScoreMatrixOptions
 * @property {number} [maxGoals]
 * @property {number} [scoreHome]
 * @property {number} [scoreAway]
 * @property {number} [rho]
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
    const rho = Math.max(-0.2, Math.min(0.2, finite(options.rho, -0.1)));
    const homePoisson = poisson(homeRate, maxGoals);
    const awayPoisson = poisson(awayRate, maxGoals);
    const matrix = homePoisson.map((pHome, home) => awayPoisson.map((pAway, away) => {
        let correction = 1;
        if (home === 0 && away === 0) correction = 1 - homeRate * awayRate * rho;
        else if (home === 0 && away === 1) correction = 1 + homeRate * rho;
        else if (home === 1 && away === 0) correction = 1 + awayRate * rho;
        else if (home === 1 && away === 1) correction = 1 - rho;
        return pHome * pAway * Math.max(0, correction);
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

    return {
        matrix: normalized,
        lambda_home: homeRate,
        lambda_away: awayRate,
        score_home: currentHome,
        score_away: currentAway,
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
            totals
        }
    };
}

module.exports = { scoreMatrix };
