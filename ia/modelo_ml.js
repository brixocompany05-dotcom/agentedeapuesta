/**
 * CAPA DE APRENDIZAJE SUPERVISADO (regresión logística multinomial + calibración)
 * =============================================================================
 * Es ML real: parámetros aprendidos por descenso de gradiente sobre 12.911
 * partidos reales, con estandarización y calibración ajustadas SÓLO con datos
 * del pasado (walk-forward). Sin dependencias externas.
 *
 * Entradas (todas disponibles ANTES del partido, sin lookahead):
 *   - probabilidades del Dixon-Coles ajustado por MLE
 *   - probabilidades implícitas de las cuotas de APERTURA (nunca de cierre)
 *   - desacuerdo modelo-mercado (donde puede residir el edge)
 *   - forma rolling: goles, xG proxy, tiros al arco, córners, descanso
 *
 * Salida: distribución 1X2 calibrada. NO produce "% de confianza" inventado.
 */

const { softmax, clamp, finito, logLoss, media, desviacion, EPS } = require('./util');

const NOMBRES = [
    'intercepto',
    'logOddsDC_LV', 'logOddsDC_EV',
    'logOddsMercado_LV', 'logOddsMercado_EV',
    'desacuerdo_L', 'desacuerdo_E', 'desacuerdo_V',
    'diffGf', 'diffXg', 'diffSot', 'diffCor',
    'ataqueLocalVsDefVisita', 'ataqueVisitaVsDefLocal',
    'logNL', 'logNV', 'descansoL', 'descansoV',
    'tieneCuotas', 'overround',
    'pDC_L', 'pDC_E', 'pDC_V'
];

function logit(p) {
    const q = clamp(finito(p, 1 / 3), 0.01, 0.99);
    return Math.log(q / (1 - q));
}

/** Vector de features de UN partido. `predDC` = salida de fit_dixon_coles.predecir(). */
function vector(p, predDC) {
    const f = p.features || {};
    const d = predDC?.p || [1 / 3, 1 / 3, 1 / 3];
    const m = [finito(f.pL, 1 / 3), finito(f.pE, 1 / 3), finito(f.pV, 1 / 3)];
    const g = k => finito(f[k], 0);
    const lz = logit(d[2]), mz = logit(m[2]);
    return [
        1,
        logit(d[0]) - lz, logit(d[1]) - lz,
        logit(m[0]) - mz, logit(m[1]) - mz,
        d[0] - m[0], d[1] - m[1], d[2] - m[2],
        g('diffGf'), g('diffXg'), g('diffSot'), g('diffCor'),
        g('gfL') + g('gaV'), g('gfV') + g('gaL'),
        Math.log1p(Math.max(g('nL'), 0)), Math.log1p(Math.max(g('nV'), 0)),
        clamp(g('descansoL') / 14, 0, 3), clamp(g('descansoV') / 14, 0, 3),
        g('tieneCuotas'), clamp(g('overround') - 1, 0, 0.3),
        d[0], d[1], d[2]
    ];
}

function estandarizar(filas) {
    const F = filas[0]?.x?.length || NOMBRES.length;
    const medias = new Array(F).fill(0), desvs = new Array(F).fill(1);
    for (let j = 0; j < F; j++) {
        const col = filas.map(r => finito(r.x[j], 0));
        medias[j] = media(col);
        const s = desviacion(col);
        desvs[j] = s > 1e-6 ? s : 1;
        if (j === 0) { medias[0] = 0; desvs[0] = 1; }
    }
    return { medias, desvs };
}

function aplicar(x, medias, desvs) {
    return x.map((v, j) => clamp((finito(v, medias[j]) - medias[j]) / desvs[j], -8, 8));
}

/**
 * Entrena el modelo. `filas` = [{ x:[...], y:0|1|2 }] en orden cronológico.
 * cfg: { lr, epocas, l2 }
 */
function entrenar(filas, cfg = {}) {
    const lr0 = finito(cfg.lr, 0.1);
    const epocas = Math.max(20, finito(cfg.epocas, 300));
    const l2 = Math.max(0, finito(cfg.l2, 0.002));
    if (!filas.length) return null;

    const { medias, desvs } = estandarizar(filas);
    const X = filas.map(r => aplicar(r.x, medias, desvs));
    const Y = filas.map(r => r.y);
    const F = filas[0]?.x?.length || NOMBRES.length;
    const W = Array.from({ length: 3 }, () => new Array(F).fill(0));

    // Descenso de gradiente por LOTE COMPLETO + momentum.
    // La regresión logística multinomial es CONVEXA: el lote completo converge
    // al óptimo global de forma estable. (Adam por muestra con lr alto divergía:
    // m/sqrt(v) ~ sign(g) y 1M+ pasos hacían crecer los pesos sin control.)
    const n = X.length;
    const V = Array.from({ length: 3 }, () => new Array(F).fill(0));
    const mom = finito(cfg.momentum, 0.9);
    const lr = finito(cfg.lr, 0.1);
    let lrActual = lr;

    for (let ep = 0; ep < epocas; ep++) {
        const G = Array.from({ length: 3 }, () => new Array(F).fill(0));
        for (let i = 0; i < n; i++) {
            const x = X[i], y = Y[i];
            const z = [0, 0, 0];
            for (let k = 0; k < 3; k++) {
                let s = 0; const wk = W[k];
                for (let j = 0; j < F; j++) s += wk[j] * x[j];
                z[k] = s;
            }
            const p = softmax(z);
            for (let k = 0; k < 3; k++) {
                const gk = p[k] - (k === y ? 1 : 0);
                const g = G[k];
                for (let j = 0; j < F; j++) g[j] += gk * x[j];
            }
        }
        for (let k = 0; k < 3; k++) {
            const wk = W[k], vk = V[k], gk = G[k];
            for (let j = 0; j < F; j++) {
                // gradiente medio + weight decay DESACOPLADO (no dentro de Adam)
                const grad = gk[j] / n + (j === 0 ? 0 : l2 * wk[j]);
                vk[j] = mom * vk[j] - lrActual * grad;
                wk[j] += vk[j];
            }
        }
        lrActual = lr / (1 + 0.002 * ep);
    }

    // --- Calibración por temperatura sobre el ÚLTIMO 20% del entrenamiento
    //     (tramo cronológico separado, nunca sobre los partidos a predecir).
    const corte = Math.floor(n * 0.8);
    const cal = [];
    for (let i = corte; i < n; i++) {
        const z = [0, 1, 2].map(k => W[k].reduce((s, w, j) => s + w * X[i][j], 0));
        cal.push({ z, y: Y[i] });
    }
    let mejorT = 1, mejorLL = Infinity;
    // Prior suave hacia T=1: solo se aleja si la mejora es real, evitando
    // sobreajustar la temperatura a un tramo de calibración pequeño.
    for (let T = 0.60; T <= 1.801; T += 0.05) {
        const preds = cal.map(c => softmax(c.z.map(z => z / T)));
        const ll = logLoss(preds, cal.map(c => c.y)) + 0.002 * (T - 1) ** 2;
        if (ll < mejorLL) { mejorLL = ll; mejorT = +T.toFixed(2); }
    }

    return {
        tipo: 'logistica-multinomial-1x2',
        nombres: NOMBRES.slice(),
        W, medias, desvs, temperatura: mejorT,
        logLossCalibracion: mejorLL,
        nEntrenamiento: n,
        hiper: { lr: lr0, epocas, l2 }
    };
}

function predecir(modelo, x) {
    if (!modelo) return [1 / 3, 1 / 3, 1 / 3];
    const xs = aplicar(x, modelo.medias, modelo.desvs);
    const z = [0, 1, 2].map(k => modelo.W[k].reduce((s, w, j) => s + w * xs[j], 0));
    return softmax(z.map(v => v / finito(modelo.temperatura, 1)));
}

/** Mezcla convexa de dos distribuciones. */
function mezclar(a, b, w) {
    const k = clamp(finito(w, 0), 0, 1);
    const p = [0, 1, 2].map(i => (1 - k) * finito(a?.[i], 1 / 3) + k * finito(b?.[i], 1 / 3));
    const s = p.reduce((x, y) => x + y, 0) || 1;
    return p.map(v => Math.max(v, 0) / s);
}

module.exports = { NOMBRES, vector, entrenar, predecir, mezclar, estandarizar, aplicar, logit };
