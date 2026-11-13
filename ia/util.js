/**
 * UTILIDADES NUMÉRICAS Y DE DATOS (Node puro, cero dependencias)
 * Compartidas por feature_store, fit_dixon_coles, modelo_ml, validar y cerebro_cuantico.
 * Regla: nada de constantes "a dedo" para el modelo. Aquí solo hay matemáticas.
 */

const fs = require('fs');
const path = require('path');

const EPS = 1e-12;

function num(x) {
    if (x === undefined || x === null || x === '') return null;
    const v = Number(String(x).trim());
    return Number.isFinite(v) ? v : null;
}

function fecha(s) {
    const partes = String(s || '').trim().split(/[\/-]/);
    if (partes.length < 3) return new Date(NaN);
    let [d, m, y] = partes;
    let yy = Number(y);
    if (yy < 100) yy += 2000;
    return new Date(yy, Number(m) - 1, Number(d));
}

function iso(d) {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Parser CSV robusto: respeta comillas, quita BOM, ignora líneas vacías. */
function leerCSV(ruta) {
    const raw = fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, '');
    const lineas = raw.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lineas.length === 0) return [];

    function partir(linea) {
        const out = [];
        let cur = '', dentro = false;
        for (let i = 0; i < linea.length; i++) {
            const ch = linea[i];
            if (ch === '"') {
                if (dentro && linea[i + 1] === '"') { cur += '"'; i++; }
                else dentro = !dentro;
            } else if (ch === ',' && !dentro) { out.push(cur); cur = ''; }
            else cur += ch;
        }
        out.push(cur);
        return out.map(s => s.trim());
    }

    const cab = partir(lineas[0]);
    const filas = [];
    for (let i = 1; i < lineas.length; i++) {
        const c = partir(lineas[i]);
        if (c.length < 2) continue;
        const o = Object.create(null);
        for (let k = 0; k < cab.length; k++) o[cab[k]] = c[k] !== undefined ? c[k] : '';
        filas.push(o);
    }
    return filas;
}

function leerJSON(ruta, fallback = null) {
    try {
        if (!fs.existsSync(ruta)) return fallback;
        return JSON.parse(fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) { return fallback; }
}

function escribirJSON(ruta, obj) {
    fs.mkdirSync(path.dirname(ruta), { recursive: true });
    const tmp = `${ruta}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, ruta);
}

function media(arr) {
    const a = (arr || []).filter(v => Number.isFinite(v));
    return a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
}

function varianza(arr) {
    const a = (arr || []).filter(v => Number.isFinite(v));
    if (a.length < 2) return 0;
    const m = media(a);
    return a.reduce((s, v) => s + (v - m) * (v - m), 0) / (a.length - 1);
}

function desviacion(arr) { return Math.sqrt(Math.max(varianza(arr), 0)); }

/** log(n!) por suma directa; n entero >= 0. Cacheado. */
const _logFact = [0];
function logGamma(n) {
    const k = Math.max(0, Math.round(n));
    for (let i = _logFact.length; i <= k; i++) _logFact[i] = _logFact[i - 1] + Math.log(i);
    return _logFact[k];
}

function softmax(z) {
    const m = Math.max(...z);
    const e = z.map(v => Math.exp(v - m));
    const s = e.reduce((a, b) => a + b, 0) || 1;
    return e.map(v => Math.max(v / s, EPS));
}

function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }
function finito(v, fallback = 0) { return Number.isFinite(v) ? v : fallback; }

/** Log-loss multiclase. preds = [[p0,p1,p2],...], etiquetas = [0|1|2,...]. */
function logLoss(preds, etiquetas) {
    let s = 0, n = 0;
    for (let i = 0; i < etiquetas.length; i++) {
        const p = preds[i];
        if (!p) continue;
        s += -Math.log(Math.max(p[etiquetas[i]] ?? EPS, EPS));
        n++;
    }
    return n ? s / n : NaN;
}

/** Brier multiclase (suma de (p - onehot)^2). */
function brier(preds, etiquetas) {
    let s = 0, n = 0;
    for (let i = 0; i < etiquetas.length; i++) {
        const p = preds[i];
        if (!p) continue;
        let e = 0;
        for (let k = 0; k < 3; k++) {
            const t = k === etiquetas[i] ? 1 : 0;
            e += (p[k] - t) ** 2;
        }
        s += e; n++;
    }
    return n ? s / n : NaN;
}

/** Intervalo de confianza 95% de la MEDIA de una serie de rendimientos (en %). */
function ic95(valores) {
    const a = (valores || []).filter(Number.isFinite);
    if (a.length < 2) return [NaN, NaN];
    const m = media(a);
    const se = desviacion(a) / Math.sqrt(a.length);
    return [+(m - 1.96 * se).toFixed(3), +(m + 1.96 * se).toFixed(3)];
}

/** Normaliza un vector de probabilidades (recorta negativos, suma 1). */
function normalizar(v) {
    const p = v.map(x => Math.max(finito(x, 0), 0));
    const s = p.reduce((a, b) => a + b, 0);
    return s > 0 ? p.map(x => x / s) : [1 / 3, 1 / 3, 1 / 3];
}

/** Probabilidades implícitas 1X2 sin overround. */
function implied1X2(h, d, a) {
    const H = num(h), D = num(d), A = num(a);
    if (!H || !D || !A || H <= 1 || D <= 1 || A <= 1) return null;
    const inv = [1 / H, 1 / D, 1 / A];
    const s = inv.reduce((x, y) => x + y, 0);
    return { p: inv.map(v => v / s), overround: s };
}

/** Poisson con corrección Dixon-Coles (tau) para marcadores bajos. */
function tauDC(x, y, l, m, rho) {
    if (x === 0 && y === 0) return 1 - l * m * rho;
    if (x === 0 && y === 1) return 1 + l * rho;
    if (x === 1 && y === 0) return 1 + m * rho;
    if (x === 1 && y === 1) return 1 - rho;
    return 1;
}

/** Matriz de marcadores exacta (0..maxGoles) con Dixon-Coles. Devuelve {matriz, pL,pE,pV,...}. */
function matrizDixonColes(lambdaL, lambdaV, rho = 0, maxGoles = 10) {
    const l = clamp(finito(lambdaL, 1.25), 0.05, 8);
    const m = clamp(finito(lambdaV, 1.25), 0.05, 8);
    const r = clamp(finito(rho, 0), -0.35, 0.35);
    const M = [];
    let pL = 0, pE = 0, pV = 0, over25 = 0, btts = 0;
    for (let i = 0; i <= maxGoles; i++) {
        M[i] = [];
        for (let j = 0; j <= maxGoles; j++) {
            const pi = Math.exp(-l + i * Math.log(l) - logGamma(i));
            const pj = Math.exp(-m + j * Math.log(m) - logGamma(j));
            const tau = Math.max(tauDC(i, j, l, m, r), 0.05);
            const p = pi * pj * tau;
            M[i][j] = p;
            if (i > j) pL += p; else if (i === j) pE += p; else pV += p;
            if (i + j > 2.5) over25 += p;
            if (i > 0 && j > 0) btts += p;
        }
    }
    const tot = pL + pE + pV;
    return {
        matriz: M,
        p: normalizar([pL, pE, pV]),
        pOver25: clamp(over25 / (tot || 1), 0, 1),
        pBtts: clamp(btts / (tot || 1), 0, 1),
        masa: tot
    };
}

/** Construye la distribución conjunta 6-dim (resultado × Over/Under 2.5) desde la matriz. */
function joint6(matriz) {
    const j = [0, 0, 0, 0, 0, 0]; // t=0 Over, t=1 Under ; r=0 L,1 E,2 V
    for (let i = 0; i < matriz.length; i++) {
        for (let k = 0; k < matriz[i].length; k++) {
            const r = i > k ? 0 : (i === k ? 1 : 2);
            const t = (i + k > 2.5) ? 0 : 1;
            j[3 * t + r] += matriz[i][k];
        }
    }
    return normalizar(j);
}

/** Reemplaza el marginal 1X2 de una joint 6-dim conservando P(Over|resultado). */
function reconstruirJoint(j6, pNuevo) {
    const j = Array.isArray(j6) && j6.length === 6 ? normalizar(j6) : normalizar([1, 1, 1, 1, 1, 1]);
    const out = new Array(6).fill(0);
    for (let r = 0; r < 3; r++) {
        const masa = j[r] + j[3 + r];
        const condOver = masa > 1e-9 ? j[r] / masa : 0.5;
        out[r] = pNuevo[r] * condOver;
        out[3 + r] = pNuevo[r] * (1 - condOver);
    }
    return normalizar(out);
}

module.exports = {
    EPS, num, fecha, iso, leerCSV, leerJSON, escribirJSON,
    media, varianza, desviacion, logGamma, softmax, clamp, finito,
    logLoss, brier, ic95, normalizar, implied1X2, tauDC,
    matrizDixonColes, joint6, reconstruirJoint
};
