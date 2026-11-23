'use strict';

/**
 * GRADIENT BOOSTED DECISION TREES (GBDT / CART Newton-Step) EN NODE PURO
 * =====================================================================
 * Implementación real sin dependencias externas de árboles potenciados
 * optimizando Log-Loss exacto mediante gradiente y hessiana de segundo orden
 * (estilo XGBoost: ganancia por split, regularización L2 en hojas y shrinkage).
 *
 * Soporta:
 *  - Clasificación binaria (ej. P(al menos 1 gol más en vivo))
 *  - Clasificación multiclase K=3 via softmax (ej. P(L, E, V) en vivo)
 */

const U = require('./util');

const sigmoid = z => 1 / (1 + Math.exp(-U.clamp(z, -20, 20)));

function gananciaNodo(G, H, l2) {
    return (G * G) / (H + l2);
}

/**
 * Construye recursivamente un árbol de regresión sobre gradientes/hessianas.
 */
function construirArbol(X, grad, hess, indices, profundidad, opts) {
    const { maxDepth, minHojas, l2, lambdaSplit } = opts;
    let G = 0, H = 0;
    for (const idx of indices) {
        G += grad[idx];
        H += hess[idx];
    }

    const valorHoja = +(-G / (H + l2)).toFixed(6);
    if (profundidad >= maxDepth || indices.length < minHojas * 2) {
        return { hoja: true, v: valorHoja, n: indices.length };
    }

    const baseScore = gananciaNodo(G, H, l2);
    const numCols = X[0]?.length || 0;
    let mejorGain = 0;
    let mejorCol = -1;
    let mejorUmbral = 0;
    let mejorIzq = null;
    let mejorDer = null;

    for (let col = 0; col < numCols; col++) {
        // Ordenar índices por el valor de la columna col
        const ord = indices.slice().sort((a, b) => (X[a][col] || 0) - (X[b][col] || 0));
        let gL = 0, hL = 0;
        for (let i = 0; i < ord.length - 1; i++) {
            const idx = ord[i];
            const nextIdx = ord[i + 1];
            gL += grad[idx];
            hL += hess[idx];

            const xi = X[idx][col] || 0;
            const xNext = X[nextIdx][col] || 0;
            if (xi === xNext) continue;
            const nL = i + 1;
            const nR = ord.length - nL;
            if (nL < minHojas || nR < minHojas) continue;

            const gR = G - gL;
            const hR = H - hL;
            const gain = 0.5 * (gananciaNodo(gL, hL, l2) + gananciaNodo(gR, hR, l2) - baseScore) - lambdaSplit;
            if (gain > mejorGain) {
                mejorGain = gain;
                mejorCol = col;
                mejorUmbral = +((xi + xNext) * 0.5).toFixed(6);
                mejorIzq = ord.slice(0, nL);
                mejorDer = ord.slice(nL);
            }
        }
    }

    if (mejorCol < 0 || mejorGain <= 0) {
        return { hoja: true, v: valorHoja, n: indices.length };
    }

    return {
        hoja: false,
        f: mejorCol,
        t: mejorUmbral,
        l: construirArbol(X, grad, hess, mejorIzq, profundidad + 1, opts),
        r: construirArbol(X, grad, hess, mejorDer, profundidad + 1, opts)
    };
}

function evaluarArbol(nodo, x) {
    let cur = nodo;
    while (cur && !cur.hoja) {
        cur = (Number(x[cur.f]) || 0) <= cur.t ? cur.l : cur.r;
    }
    return cur ? (Number(cur.v) || 0) : 0;
}

/**
 * Entrena un GBDT binario optimizando Log-Loss.
 * @param {Object} cfg { X: number[][], y: (0|1)[], nArboles, maxDepth, lr, minHojas, l2, lambdaSplit }
 */
function entrenarBinario({
    X,
    y,
    pesos = null,
    nArboles = 24,
    maxDepth = 3,
    lr = 0.08,
    minHojas = 8,
    l2 = 2.5,
    lambdaSplit = 0.05
}) {
    if (!Array.isArray(X) || !X.length || X.length !== y.length) return null;
    const n = X.length;
    const tienePesos = Array.isArray(pesos) && pesos.length === n;
    let sumY = 0, sumW = 0;
    for (let i = 0; i < n; i++) {
        const wi = tienePesos ? (Number(pesos[i]) || 1) : 1;
        sumY += wi * (y[i] ? 1 : 0);
        sumW += wi;
    }
    const pBase = U.clamp(sumY / Math.max(sumW, 1e-6), 0.02, 0.98);
    const baseScore = +Math.log(pBase / (1 - pBase)).toFixed(6);
    const raw = new Array(n).fill(baseScore);
    const arboles = [];
    const todosIdx = Array.from({ length: n }, (_, i) => i);
    const opts = { maxDepth, minHojas, l2, lambdaSplit };

    for (let t = 0; t < nArboles; t++) {
        const grad = new Array(n);
        const hess = new Array(n);
        for (let i = 0; i < n; i++) {
            const wi = tienePesos ? (Number(pesos[i]) || 1) : 1;
            const p = sigmoid(raw[i]);
            grad[i] = wi * (p - (y[i] ? 1 : 0));
            hess[i] = wi * Math.max(p * (1 - p), 1e-4);
        }
        const arbol = construirArbol(X, grad, hess, todosIdx, 0, opts);
        if (arbol.hoja && Math.abs(arbol.v) < 1e-5) break;
        arboles.push(arbol);
        for (let i = 0; i < n; i++) {
            raw[i] += lr * evaluarArbol(arbol, X[i]);
        }
    }

    return {
        tipo: 'GBDT_BINARIO',
        baseScore,
        lr,
        numFeatures: X[0].length,
        nArboles: arboles.length,
        arboles
    };
}

function predecirBinario(modelo, x) {
    if (!modelo || !Array.isArray(modelo.arboles) || !Array.isArray(x)) return null;
    if (modelo.numFeatures && x.length !== modelo.numFeatures) return null;
    let z = Number(modelo.baseScore) || 0;
    const lr = Number(modelo.lr) || 0.08;
    for (const a of modelo.arboles) {
        z += lr * evaluarArbol(a, x);
    }
    return +U.clamp(sigmoid(z), 0.02, 0.98).toFixed(5);
}

/**
 * Entrena un GBDT multiclase (K = 3: 0=L, 1=E, 2=V) optimizando softmax log-loss.
 */
function entrenarMulticlase({
    X,
    y,
    pesos = null,
    initLogits = null,
    clases = 3,
    nArboles = 18,
    maxDepth = 2,
    lr = 0.08,
    minHojas = 10,
    l2 = 3.5,
    lambdaSplit = 0.08
}) {
    if (!Array.isArray(X) || !X.length || X.length !== y.length) return null;
    const n = X.length;
    const tienePesos = Array.isArray(pesos) && pesos.length === n;
    const counts = new Array(clases).fill(1);
    for (let i = 0; i < n; i++) {
        const yi = y[i];
        const wi = tienePesos ? (Number(pesos[i]) || 1) : 1;
        if (yi >= 0 && yi < clases) counts[yi] += wi;
    }
    const tot = counts.reduce((s, c) => s + c, 0);
    const baseScores = counts.map(c => +Math.log(Math.max(c / tot, 0.01)).toFixed(6));

    const usaOffset = Array.isArray(initLogits) && initLogits.length === n;
    const logits = Array.from({ length: n }, (_, i) =>
        (usaOffset && Array.isArray(initLogits[i]) && initLogits[i].length === clases)
            ? initLogits[i].map(v => Number(v) || 0)
            : baseScores.slice()
    );
    const bloques = [];
    const todosIdx = Array.from({ length: n }, (_, i) => i);
    const opts = { maxDepth, minHojas, l2, lambdaSplit };

    for (let t = 0; t < nArboles; t++) {
        const probs = logits.map(row => U.softmax(row));
        const arbolesRonda = [];
        for (let k = 0; k < clases; k++) {
            const grad = new Array(n);
            const hess = new Array(n);
            for (let i = 0; i < n; i++) {
                const wi = tienePesos ? (Number(pesos[i]) || 1) : 1;
                const p = probs[i][k];
                const yk = y[i] === k ? 1 : 0;
                grad[i] = wi * (p - yk);
                hess[i] = wi * Math.max(2 * p * (1 - p), 1e-4);
            }
            const arbol = construirArbol(X, grad, hess, todosIdx, 0, opts);
            arbolesRonda.push(arbol);
            for (let i = 0; i < n; i++) {
                logits[i][k] += lr * evaluarArbol(arbol, X[i]);
            }
        }
        bloques.push({ trees: arbolesRonda });
    }

    return {
        tipo: 'GBDT_MULTICLASE',
        clases,
        baseScores,
        usaOffset,
        lr,
        numFeatures: X[0].length,
        nArboles: bloques.length,
        bloques
    };
}

function predecirMulticlase(modelo, x, baseProbs = null) {
    if (!modelo || !Array.isArray(modelo.bloques) || !Array.isArray(x)) return null;
    if (modelo.numFeatures && x.length !== modelo.numFeatures) return null;
    const logits = (Array.isArray(baseProbs) && baseProbs.length === (modelo.clases || 3))
        ? baseProbs.map(p => Math.log(Math.max(Number(p) || 0.01, 0.01)))
        : (modelo.baseScores || [0, 0, 0]).slice();
    const lr = Number(modelo.lr) || 0.08;
    for (const ronda of modelo.bloques) {
        const trees = Array.isArray(ronda) ? ronda : ronda?.trees;
        if (!Array.isArray(trees)) continue;
        for (let k = 0; k < logits.length; k++) {
            logits[k] += lr * evaluarArbol(trees[k], x);
        }
    }
    return U.normalizar(U.softmax(logits));
}

/**
 * Calibración Platt (regresión logística 1D sobre logit(p)) regularizada
 * suavemente hacia la identidad (a=1, b=0) para corregir sobre/subconfianza
 * de árboles sin romper probabilidades extremas ni memorizar ruido.
 */
function ajustarPlatt(probs, y) {
    if (!Array.isArray(probs) || probs.length < 25 || probs.length !== y.length) return null;
    let a = 1.0, b = 0.0;
    const lr = 0.06, l2 = 0.03;
    const n = probs.length;
    for (let ep = 0; ep < 140; ep++) {
        let ga = 0, gb = 0;
        for (let i = 0; i < n; i++) {
            const p = U.clamp(probs[i], 0.02, 0.98);
            const x = Math.log(p / (1 - p));
            const pc = sigmoid(a * x + b);
            const err = pc - (y[i] ? 1 : 0);
            ga += err * x;
            gb += err;
        }
        a -= lr * (ga / n + l2 * (a - 1));
        b -= lr * (gb / n + l2 * b);
    }
    a = U.clamp(a, 0.35, 2.2);
    b = U.clamp(b, -1.2, 1.2);
    return { a: +a.toFixed(5), b: +b.toFixed(5) };
}

function aplicarPlatt(p, platt) {
    if (!Number.isFinite(p)) return null;
    const pc = U.clamp(p, 0.02, 0.98);
    if (!platt || !Number.isFinite(platt.a) || !Number.isFinite(platt.b)) return +pc.toFixed(5);
    const x = Math.log(pc / (1 - pc));
    return +U.clamp(sigmoid(platt.a * x + platt.b), 0.02, 0.98).toFixed(5);
}

module.exports = {
    entrenarBinario,
    predecirBinario,
    entrenarMulticlase,
    predecirMulticlase,
    ajustarPlatt,
    aplicarPlatt
};
