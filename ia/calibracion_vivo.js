'use strict';

/**
 * CALIBRACIÓN DEL MODELO EN VIVO
 * ==============================
 * Usa `observaciones_vivo` (SQLite) para medir:
 *  - 1X2 del modelo vs cuota live (solo filas con cuota y resultado final).
 *  - Probabilidad de "al menos un gol más" vs goles restantes reales.
 *
 * Regla dura: con n < 100 no se ajusta ningún parámetro. Se reporta muestra
 * insuficiente. No se inventa calibración con 5 partidos.
 *
 * Uso: node ia/calibracion_vivo.js
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const U = require('./util');

const RUTA_DB = path.join(__dirname, '..', 'base_datos_quant.sqlite');
const RUTA_OUT = path.join(__dirname, 'calibracion_vivo_resumen.json');
const MIN_MUESTRA = 100;

function pmf(k, lam) {
    if (!(lam >= 0) || !Number.isFinite(lam)) return 0;
    let logp = -lam + k * Math.log(Math.max(lam, 1e-12));
    for (let i = 2; i <= k; i++) logp -= Math.log(i);
    return Math.exp(logp);
}

function poisson1x2(lambdaLocal, lambdaVisita, golesLocal = 0, golesVisita = 0, maxGoles = 9) {
    const L = Math.max(0, Number(lambdaLocal) || 0);
    const V = Math.max(0, Number(lambdaVisita) || 0);
    const gL = Math.max(0, Number(golesLocal) || 0);
    const gV = Math.max(0, Number(golesVisita) || 0);
    let pH = 0, pD = 0, pA = 0, pOver25 = 0, total = 0;
    for (let i = 0; i <= maxGoles; i++) {
        const pi = pmf(i, L);
        for (let j = 0; j <= maxGoles; j++) {
            const p = pi * pmf(j, V);
            const fL = gL + i, fV = gV + j;
            total += p;
            if (fL > fV) pH += p;
            else if (fL === fV) pD += p;
            else pA += p;
            if (fL + fV > 2.5) pOver25 += p;
        }
    }
    if (total > 0) { pH /= total; pD /= total; pA /= total; pOver25 /= total; }
    return { p: [pH, pD, pA], over25: pOver25 };
}

function probsMercado1x2(h, d, a) {
    const H = Number(h), D = Number(d), A = Number(a);
    if (!(H > 1.01 && D > 1.01 && A > 1.01)) return null;
    const ih = 1 / H, id = 1 / D, ia = 1 / A;
    const s = ih + id + ia;
    return [ih / s, id / s, ia / s];
}

function probsMercadoOver(over, under, linea) {
    const O = Number(over), U2 = Number(under), L = Number(linea);
    if (!(O > 1.01 && U2 > 1.01) || Math.abs(L - 2.5) > 0.01) return null;
    const io = 1 / O, iu = 1 / U2;
    return io / (io + iu);
}

function brierBin(probabilidades, resultados, bins = 5) {
    const filas = [];
    for (let b = 0; b < bins; b++) {
        const desde = b / bins, hasta = (b + 1) / bins;
        const idx = probabilidades.map((p, i) => (p >= desde && (b === bins - 1 ? p <= hasta : p < hasta) ? i : -1)).filter(i => i >= 0);
        if (!idx.length) continue;
        const pMedia = idx.reduce((s, i) => s + probabilidades[i], 0) / idx.length;
        const frec = idx.reduce((s, i) => s + resultados[i], 0) / idx.length;
        filas.push({ rango: `${desde.toFixed(2)}-${hasta.toFixed(2)}`, n: idx.length, probMedia: +pMedia.toFixed(4), frecuencia: +frec.toFixed(4) });
    }
    return filas;
}

function main() {
    if (!fs.existsSync(RUTA_DB)) throw new Error(`Falta ${RUTA_DB}`);
    const db = new DatabaseSync(RUTA_DB);
    const rows = db.prepare(`
        SELECT *
        FROM observaciones_vivo
        WHERE cerrado = 1 AND final_l IS NOT NULL AND final_v IS NOT NULL
        ORDER BY fecha, minuto
    `).all();

    const unoX2 = [];
    const siguienteGol = [];
    for (const r of rows) {
        const min = Math.max(0, Math.min(90, Number(r.minuto) || 0));
        const restante = Math.max(0, 90 - min) / 90;
        const lamL = (Number(r.lambda_vivo_l) || 0) * restante;
        const lamV = (Number(r.lambda_vivo_v) || 0) * restante;
        const gL = Number(r.goles_l) || 0, gV = Number(r.goles_v) || 0;
        const finalL = Number(r.final_l), finalV = Number(r.final_v);
        const modelo = poisson1x2(lamL, lamV, gL, gV);
        const y = finalL > finalV ? 0 : (finalL === finalV ? 1 : 2);

        const mercado = probsMercado1x2(r.live_h, r.live_d, r.live_a);
        if (mercado && min < 90) unoX2.push({ id: r.id, modelo: modelo.p, mercado, y });

        const golesRestantes = Number.isFinite(Number(r.goles_restantes_l)) && Number.isFinite(Number(r.goles_restantes_v))
            ? Number(r.goles_restantes_l) + Number(r.goles_restantes_v)
            : (finalL + finalV) - (gL + gV);
        const pGol = 1 - Math.exp(-(lamL + lamV));
        // Excluye filas al minuto 90 o sin lambdas: no hay "siguiente gol" que predecir.
        if (min < 90 && (lamL + lamV) > 0) siguienteGol.push({ id: r.id, p: pGol, y: golesRestantes > 0 ? 1 : 0 });
    }

    const salida = {
        generadoEn: new Date().toISOString(),
        muestraTotalCerrada: rows.length,
        muestra1X2ConCuotaLive: unoX2.length,
        muestraSiguienteGol: siguienteGol.length,
        minimoRequerido: MIN_MUESTRA,
        veredicto: rows.length < MIN_MUESTRA ? 'MUESTRA_INSUFICIENTE_NO_CALIBRAR' : 'CALIBRABLE',
        modelo: 'Poisson sobre lambda_vivo (proxy transparente del motor live)',
        nota: rows.length < MIN_MUESTRA
            ? 'No se ajusta nada con esta muestra. Se necesita recolección forward.'
            : 'Muestra suficiente para calibrar.',
        unoX2: null,
        siguienteGol: null
    };

    if (unoX2.length) {
        const P = unoX2.map(x => x.modelo), M = unoX2.map(x => x.mercado), Y = unoX2.map(x => x.y);
        salida.unoX2 = {
            n: unoX2.length,
            modelo: { logLoss: +U.logLoss(P, Y).toFixed(5), brier: +U.brier(P, Y).toFixed(5) },
            mercado: { logLoss: +U.logLoss(M, Y).toFixed(5), brier: +U.brier(M, Y).toFixed(5) },
            deltaLogLossModeloMenosMercado: +(U.logLoss(P, Y) - U.logLoss(M, Y)).toFixed(5)
        };
    }

    if (siguienteGol.length) {
        const p = siguienteGol.map(x => x.p), y = siguienteGol.map(x => x.y);
        const brierBinario = siguienteGol.reduce((s, x) => s + (x.p - x.y) ** 2, 0) / siguienteGol.length;
        salida.siguienteGol = {
            n: siguienteGol.length,
            brier: +brierBinario.toFixed(5),
            calibracion: brierBin(p, y, 4)
        };
    }

    fs.writeFileSync(RUTA_OUT, JSON.stringify(salida, null, 2), 'utf8');
    console.log(JSON.stringify(salida, null, 2));
    return salida;
}

if (require.main === module) {
    try { main(); } catch (e) {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    }
}

function estadoCalibracion() {
    try {
        if (!fs.existsSync(RUTA_OUT)) return null;
        return JSON.parse(fs.readFileSync(RUTA_OUT, 'utf8'));
    } catch (_) {
        return null;
    }
}

module.exports = { main, estadoCalibracion, poisson1x2, probsMercado1x2, probsMercadoOver, brierBin };
