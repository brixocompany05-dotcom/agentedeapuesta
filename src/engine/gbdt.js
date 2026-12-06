// @ts-check
'use strict';

/**
 * gbdt.js — Gradient Boosted Decision Trees binario de segundo orden
 * (estilo XGBoost/LightGBM), Node.js puro y determinista.
 *
 * Residual boosting sobre el Poisson: cada árbol aprende solo la corrección
 * no lineal al margen logit(pBase). Gradiente g = p - y, Hessiano
 * h = max(p(1-p), 1e-6), ganancia XGBoost exacta con regularización L2/gamma,
 * histogramas por cuantiles con dirección nativa para null/NaN, row/col
 * sampling con PRNG de seed fija y early stopping cronológico (último 15%
 * del fold como validación interna).
 */

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const round = (value, digits = 6) => {
    const n = finite(value);
    return n === null ? 0 : Number(n.toFixed(digits));
};
const clampProb = p => clamp(finite(p) ?? 0.5, 1e-5, 1 - 1e-5);
const logit = p => { const c = clampProb(p); return Math.log(c / (1 - c)); };
const sigmoid = z => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

function mulberry32(seed) {
    let state = (Math.trunc(finite(seed) ?? 42) >>> 0) || 1;
    return function next() {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const PREMATCH_FEATURES = [
    'pBase', 'lambdaHome', 'lambdaAway', 'lambdaTotal', 'lambdaDiff',
    'homeAttack', 'homeDefense', 'awayAttack', 'awayDefense',
    'eloDiff', 'xgCoverage', 'level',
    'homeRecentGd5', 'awayRecentGd5', 'homeRecentSotDiff5', 'awayRecentSotDiff5',
    'homeRestDays', 'awayRestDays', 'selectionCode', 'line',
    'pOpenMarket', 'marketGap'
];

const LIVE_FEATURES = [
    'pBase', 'minute', 'scoreDiff', 'totalGoals',
    'deltaSotHome10', 'deltaSotAway10', 'deltaDangerHome10', 'deltaDangerAway10',
    'lambdaHome', 'lambdaAway', 'oddsImplied', 'selectionCode', 'line'
];

function selectionCodeOf(row) {
    const direct = finite(row?.selectionCode);
    if (direct !== null) return direct;
    const selection = String(row?.selection || '').toUpperCase();
    const map = { HOME: 0, DRAW: 1, AWAY: 2, YES: 0, NO: 1, OVER: 0, UNDER: 1 };
    return Object.prototype.hasOwnProperty.call(map, selection) ? map[selection] : 0;
}

/** Valor numérico (o null) de una feature para una fila, con derivaciones. */
function featureValue(row, name) {
    if (!row || typeof row !== 'object') return null;
    if (name === 'selectionCode') return selectionCodeOf(row);
    if (name === 'lambdaTotal') {
        const direct = finite(row.lambdaTotal);
        if (direct !== null) return direct;
        const h = finite(row.lambdaHome);
        const a = finite(row.lambdaAway);
        return h !== null && a !== null ? h + a : null;
    }
    if (name === 'lambdaDiff') {
        const direct = finite(row.lambdaDiff);
        if (direct !== null) return direct;
        const h = finite(row.lambdaHome);
        const a = finite(row.lambdaAway);
        return h !== null && a !== null ? h - a : null;
    }
    if (name === 'marketGap') {
        const direct = finite(row.marketGap);
        if (direct !== null) return direct;
        const open = finite(row.pOpenMarket);
        const base = finite(row.pBase);
        return open !== null && base !== null ? open - base : null;
    }
    if (name === 'totalGoals') {
        const direct = finite(row.totalGoals);
        if (direct !== null) return direct;
        const h = finite(row.scoreHome ?? row.score_home);
        const a = finite(row.scoreAway ?? row.score_away);
        return h !== null && a !== null ? h + a : null;
    }
    if (name === 'scoreDiff') {
        const direct = finite(row.scoreDiff);
        if (direct !== null) return direct;
        const h = finite(row.scoreHome ?? row.score_home);
        const a = finite(row.scoreAway ?? row.score_away);
        return h !== null && a !== null ? h - a : null;
    }
    return finite(row[name]);
}

function gbdtFeatures(row, featureNames) {
    return (Array.isArray(featureNames) ? featureNames : []).map(name => featureValue(row, name));
}

function logLossOf(margins, labels, start, end) {
    let sum = 0;
    let n = 0;
    for (let i = start; i < end; i++) {
        const p = clampProb(sigmoid(margins[i]));
        sum += labels[i] === 1 ? -Math.log(p) : -Math.log(1 - p);
        n++;
    }
    return n ? sum / n : null;
}

function quantileCuts(values, maxBins) {
    if (values.length < 2) return [];
    const unique = [...new Set(values)].sort((a, b) => a - b);
    if (unique.length < 2) return [];
    const cuts = [];
    for (let k = 1; k < maxBins; k++) {
        let idx = Math.floor((k * unique.length) / maxBins);
        if (idx < 1) idx = 1;
        if (idx >= unique.length) idx = unique.length - 1;
        const cut = (unique[idx - 1] + unique[idx]) / 2;
        if (!cuts.length || cut > cuts[cuts.length - 1]) cuts.push(cut);
    }
    return cuts;
}

function binFor(value, cuts) {
    if (value === null || !Number.isFinite(value)) return cuts.length + 1;
    let lo = 0;
    let hi = cuts.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (value <= cuts[mid]) hi = mid;
        else lo = mid + 1;
    }
    return lo;
}

/**
 * Entrena un GBDT binario de segundo orden sobre filas con { y, pBase, ...features }.
 * Las filas se asumen en orden cronológico (la validación interna es el último 15%).
 * @param {any[]} rows @param {any} [opts]
 */
function trainGbdt(rows = [], opts = {}) {
    const kind = opts.kind === 'live' ? 'live' : 'prematch';
    const featureNames = Array.isArray(opts.featureNames) && opts.featureNames.length
        ? [...opts.featureNames]
        : [...(kind === 'live' ? LIVE_FEATURES : PREMATCH_FEATURES)];
    const maxDepth = clamp(Math.trunc(finite(opts.maxDepth) ?? 3), 1, 6);
    const learningRate = clamp(finite(opts.learningRate) ?? 0.05, 0.005, 1);
    const l2 = clamp(finite(opts.l2) ?? 6.0, 0, 1000);
    const minChildHess = clamp(finite(opts.minChildHess) ?? 15.0, 0, 100000);
    const gamma = clamp(finite(opts.gamma) ?? 0.05, 0, 100);
    const maxTrees = clamp(Math.trunc(finite(opts.maxTrees) ?? 140), 1, 2000);
    const rowSample = clamp(finite(opts.rowSample) ?? 0.8, 0.05, 1);
    const colSample = clamp(finite(opts.colSample) ?? 0.8, 0.05, 1);
    const maxBins = clamp(Math.trunc(finite(opts.maxBins) ?? 28), 4, 32);
    const patience = clamp(Math.trunc(finite(opts.patience) ?? 12), 1, 500);
    const seed = Math.trunc(finite(opts.seed) ?? 42);

    const usable = (Array.isArray(rows) ? rows : []).filter(row =>
        row && finite(row.y) !== null && finite(row.pBase ?? row.probability) !== null);
    const n = usable.length;
    const emptyArtifact = valLogLoss => ({
        algorithm: 'gbdt-newton-v1',
        kind,
        featureNames,
        learningRate,
        trees: [],
        bestTrees: 0,
        trainN: n,
        valLogLoss: valLogLoss !== null && valLogLoss !== undefined ? round(valLogLoss, 6) : null
    });
    if (!n) return emptyArtifact(null);

    const labels = new Uint8Array(n);
    const baseMargins = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        labels[i] = usable[i].y === 1 || usable[i].y === true ? 1 : 0;
        baseMargins[i] = logit(usable[i].pBase ?? usable[i].probability);
    }

    const valCount = n >= 50 ? Math.max(5, Math.floor(n * 0.15)) : 0;
    const trainEnd = n - valCount;

    // Matriz de features (columnas) y cortes por cuantiles del tramo train.
    const cols = featureNames.map(() => new Float64Array(n).fill(NaN));
    for (let i = 0; i < n; i++) {
        for (let f = 0; f < featureNames.length; f++) {
            const value = featureValue(usable[i], featureNames[f]);
            if (value !== null) cols[f][i] = value;
        }
    }
    const cutsByFeature = [];
    const binCols = [];
    const activeFeatures = [];
    for (let f = 0; f < featureNames.length; f++) {
        const trainValues = [];
        for (let i = 0; i < trainEnd; i++) if (Number.isFinite(cols[f][i])) trainValues.push(cols[f][i]);
        let sample = trainValues;
        if (trainValues.length > 6000) {
            sample = [];
            const stride = Math.ceil(trainValues.length / 6000);
            for (let i = 0; i < trainValues.length; i += stride) sample.push(trainValues[i]);
        }
        const cuts = quantileCuts(sample, maxBins);
        cutsByFeature.push(cuts);
        const bins = new Uint16Array(n);
        for (let i = 0; i < n; i++) bins[i] = binFor(cols[f][i], cuts);
        binCols.push(bins);
        if (cuts.length) activeFeatures.push(f);
    }

    const rng = mulberry32(seed);
    const marginsTrain = baseMargins.slice(0, trainEnd);
    const marginsVal = baseMargins.slice(trainEnd);
    const labelsTrain = labels.slice(0, trainEnd);
    const labelsVal = labels.slice(trainEnd);
    let bestVal = valCount ? logLossOf([...marginsVal], labelsVal, 0, valCount) : null;
    let bestTrees = 0;
    let roundsNoImprove = 0;
    const trees = [];

    const treeValueForIndex = (i, node) => {
        let current = node;
        while (current && current.w === undefined) {
            const value = cols[current.f][i];
            if (!Number.isFinite(value)) current = current.m ? current.l : current.r;
            else current = value <= current.t ? current.l : current.r;
        }
        return current ? current.w : 0;
    };

    for (let treeIndex = 0; treeIndex < maxTrees; treeIndex++) {
        const sampled = [];
        for (let i = 0; i < trainEnd; i++) {
            if (rowSample >= 1 || rng() < rowSample) sampled.push(i);
        }
        if (sampled.length < 2) break;
        let colFeatures = activeFeatures;
        if (colSample < 1 && activeFeatures.length > 1) {
            const shuffled = [...activeFeatures];
            for (let i = shuffled.length - 1; i > 0; i--) {
                const j = Math.floor(rng() * (i + 1));
                [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
            }
            colFeatures = shuffled.slice(0, Math.max(1, Math.ceil(activeFeatures.length * colSample)));
        }

        const grad = new Float64Array(n);
        const hess = new Float64Array(n);
        for (const i of sampled) {
            const p = sigmoid(marginsTrain[i]);
            grad[i] = p - labelsTrain[i];
            hess[i] = Math.max(p * (1 - p), 1e-6);
        }

        const buildNode = (indices, depth) => {
            let G = 0;
            let H = 0;
            for (const i of indices) { G += grad[i]; H += hess[i]; }
            const leaf = { w: round(-G / (H + l2)) };
            if (depth >= maxDepth || indices.length < 2) return leaf;

            /** @type {any} */
            let best = null;
            /** @type {any} */
            let bestAny = null;
            for (const f of colFeatures) {
                const cuts = cutsByFeature[f];
                const binCount = cuts.length + 1;
                const histG = new Float64Array(binCount + 1);
                const histH = new Float64Array(binCount + 1);
                for (const i of indices) {
                    const b = binCols[f][i];
                    histG[b] += grad[i];
                    histH[b] += hess[i];
                }
                const missIdx = binCount;
                const missG = histG[missIdx];
                const missH = histH[missIdx];
                let totalG = 0;
                let totalH = 0;
                for (let b = 0; b < binCount; b++) { totalG += histG[b]; totalH += histH[b]; }
                let cumG = 0;
                let cumH = 0;
                for (let b = 0; b < cuts.length; b++) {
                    cumG += histG[b];
                    cumH += histH[b];
                    for (const missingLeft of [true, false]) {
                        if (!missingLeft && missH === 0) continue;
                        if (missingLeft && missH === 0 && b !== 0) {
                            // Sin missing, la dirección es irrelevante; una sola pasada basta.
                            continue;
                        }
                        const GL = cumG + (missingLeft ? missG : 0);
                        const HL = cumH + (missingLeft ? missH : 0);
                        const GR = totalG - cumG + (missingLeft ? 0 : missG);
                        const HR = totalH - cumH + (missingLeft ? 0 : missH);
                        if (HL < minChildHess || HR < minChildHess) continue;
                        const gain = 0.5 * ((GL * GL) / (HL + l2) + (GR * GR) / (HR + l2)
                            - ((GL + GR) * (GL + GR)) / (HL + HR + l2)) - gamma;
                        const candidate = { gain, f, t: cuts[b], bin: b, m: missingLeft ? 1 : 0 };
                        if (!bestAny || gain > bestAny.gain) bestAny = candidate;
                        if (!best || gain > best.gain) {
                            best = candidate;
                        }
                    }
                }
            }
            if (!best || !(best.gain > 0)) {
                // Lookahead de un nivel para interacciones tipo XOR: un split
                // raíz casi neutro puede habilitar ganancias en los hijos.
                if (depth < maxDepth && bestAny && bestAny.gain > -1) best = bestAny;
                else return leaf;
            }

            const left = [];
            const right = [];
            const missBin = cutsByFeature[best.f].length + 1;
            for (const i of indices) {
                const b = binCols[best.f][i];
                const goLeft = b === missBin ? best.m === 1 : b <= best.bin;
                if (goLeft) left.push(i);
                else right.push(i);
            }
            if (!left.length || !right.length) return leaf;
            return {
                f: best.f,
                t: round(best.t),
                m: best.m,
                l: buildNode(left, depth + 1),
                r: buildNode(right, depth + 1)
            };
        };

        const tree = buildNode(sampled, 0);
        trees.push(tree);
        for (let i = 0; i < trainEnd; i++) marginsTrain[i] += learningRate * treeValueForIndex(i, tree);
        if (valCount) {
            for (let i = 0; i < valCount; i++) marginsVal[i] += learningRate * treeValueForIndex(trainEnd + i, tree);
            const val = logLossOf(marginsVal, labelsVal, 0, valCount);
            if (val !== null && (bestVal === null || val < bestVal - 1e-7)) {
                bestVal = val;
                bestTrees = trees.length;
                roundsNoImprove = 0;
            } else {
                roundsNoImprove++;
                if (roundsNoImprove >= patience) break;
            }
        } else {
            bestTrees = trees.length;
        }
    }

    return {
        algorithm: 'gbdt-newton-v1',
        kind,
        featureNames,
        learningRate,
        trees: valCount ? trees.slice(0, bestTrees) : trees,
        bestTrees: valCount ? bestTrees : trees.length,
        trainN: n,
        valLogLoss: valCount && bestVal !== null ? round(bestVal, 6) : null
    };
}

function treeValueForRow(values, node) {
    let current = node;
    while (current && current.w === undefined) {
        const value = values[current.f];
        if (value === null || value === undefined || !Number.isFinite(value)) {
            current = current.m ? current.l : current.r;
        } else {
            current = value <= current.t ? current.l : current.r;
        }
    }
    return current ? finite(current.w) ?? 0 : 0;
}

/** Predice con un artefacto GBDT: sigmoid(logit(pBase) + lr * Σ árboles). */
function predictGbdt(row, treeModel) {
    const pBase = clampProb(row?.pBase ?? row?.probability);
    if (!treeModel || !Array.isArray(treeModel.trees) || !treeModel.trees.length) return pBase;
    const values = gbdtFeatures(row, treeModel.featureNames || PREMATCH_FEATURES);
    const lr = finite(treeModel.learningRate) ?? 1;
    let margin = logit(pBase);
    for (const tree of treeModel.trees) margin += lr * treeValueForRow(values, tree);
    return clampProb(sigmoid(margin));
}

module.exports = {
    PREMATCH_FEATURES,
    LIVE_FEATURES,
    trainGbdt,
    predictGbdt,
    gbdtFeatures,
    featureValue,
    selectionCodeOf,
    mulberry32
};
