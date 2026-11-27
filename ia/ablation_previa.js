'use strict';

/**
 * ABLACIÓN PRE-PARTIDO
 * ====================
 * Pregunta central: ¿el modelo fundamental aporta algo sobre el mercado?
 *
 * - Modelo: Dixon-Coles walk-forward, SIN cuotas como feature.
 * - Mercado: probabilidad implícita de cierre de Pinnacle.
 * - Mezclas: model_weight * modelo + (1 - model_weight) * mercado.
 * - Apuestas: se apuesta al outcome con mayor EV contra cuotas de apertura,
 *   solo si EV >= umbral. Se mide yield, acierto, CLV y % que bate el cierre.
 *
 * Uso: node ia/ablation_previa.js
 */

const U = require('./util');
const FS = require('./feature_store');
const ENTRENAR = require('./entrenar');

const UMBRAL_EV = 0.03;
const PESOS = [1.0, 0.75, 0.50, 0.25, 0.0]; // 1 = solo modelo, 0 = solo mercado

function pCierre(p) {
    const c = p?.cierrePinnacle;
    if (!c || !(c.H > 1 && c.D > 1 && c.A > 1)) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

function pMercado(p) {
    const c = p?.cuotasApertura;
    if (!c || !(c.H > 1 && c.D > 1 && c.A > 1)) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

function mezclar(modelo, mercado, wModelo) {
    const w = U.clamp(wModelo, 0, 1);
    return U.normalizar([
        w * modelo[0] + (1 - w) * mercado[0],
        w * modelo[1] + (1 - w) * mercado[1],
        w * modelo[2] + (1 - w) * mercado[2]
    ]);
}

function evaluar(preds, partidos, wModelo, nombre) {
    const P = [], Y = [];
    const retornos = [];
    const clvs = [];
    let aciertos = 0, apuestas = 0, conCierre = 0, bateCierre = 0;

    for (const p of partidos) {
        const pred = preds.get(ENTRENAR.clave(p));
        if (!pred) continue;
        const pc = pCierre(p);
        const pm = pMercado(p);
        if (!pc || !pm) continue;
        // Para apostar solo se puede usar la probabilidad de APERTURA
        // (lo que se sabía antes del partido). El cierre es solo benchmark.
        const pf = wModelo === 0 ? pm : mezclar(pred.p, pm, wModelo);
        P.push(pf); Y.push(p.y);
        conCierre++;

        const c = p.cuotasApertura;
        if (!c || !(c.H > 1.01 && c.D > 1.01 && c.A > 1.01)) continue;
        const cuotas = [c.H, c.D, c.A];
        let mejorK = -1, mejorEv = -Infinity;
        for (let k = 0; k < 3; k++) {
            const ev = pf[k] * cuotas[k] - 1;
            if (ev > mejorEv) { mejorEv = ev; mejorK = k; }
        }
        if (mejorEv < UMBRAL_EV) continue;
        apuestas++;
        const gano = p.y === mejorK;
        if (gano) aciertos++;
        retornos.push(gano ? cuotas[mejorK] - 1 : -1);
        const cc = p.cierrePinnacle;
        const cierreK = cc ? (mejorK === 0 ? cc.H : mejorK === 1 ? cc.D : cc.A) : null;
        if (Number(cierreK) > 1.01) {
            const clv = (cuotas[mejorK] / Number(cierreK) - 1) * 100;
            clvs.push(clv);
            if (clv > 0) bateCierre++;
        }
    }

    const media = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
    const ic = U.ic95(retornos.map(x => x * 100));
    return {
        nombre,
        wModelo,
        nConCierre: conCierre,
        logLoss: P.length ? +U.logLoss(P, Y).toFixed(5) : null,
        brier: P.length ? +U.brier(P, Y).toFixed(5) : null,
        apuestas,
        aciertoPct: apuestas ? +((aciertos / apuestas) * 100).toFixed(2) : null,
        yieldPct: retornos.length ? +((media(retornos) * 100)).toFixed(2) : null,
        yieldIC95: ic.map(v => Number.isFinite(v) ? +v.toFixed(2) : null),
        clvMedioPct: clvs.length ? +media(clvs).toFixed(2) : null,
        clvN: clvs.length,
        bateCierrePct: clvs.length ? +((bateCierre / clvs.length) * 100).toFixed(1) : null
    };
}

function main() {
    const crudos = FS.cargarPartidosCrudos();
    const partidos = crudos.map(p => ({
        ...p,
        y: p.hg > p.ag ? 0 : (p.hg === p.ag ? 1 : 2)
    }));
    const cfg = { halflifeDias: 730, l2: 0.02, iteraciones: 260 };
    const { preds } = ENTRENAR.oosDC(partidos, cfg);

    const resultados = PESOS.map(w => evaluar(preds, partidos, w, w === 1 ? 'modelo fundamental'
        : (w === 0 ? 'mercado apertura' : `mezcla ${Math.round(w * 100)}/${Math.round((1 - w) * 100)}`)));

    const Pc = [], Yc = [];
    for (const p of partidos) {
        if (!preds.has(ENTRENAR.clave(p))) continue;
        const pc = pCierre(p);
        if (!pc) continue;
        Pc.push(pc); Yc.push(p.y);
    }
    resultados.push({
        nombre: 'mercado cierre (benchmark)',
        wModelo: null,
        nConCierre: Pc.length,
        logLoss: Pc.length ? +U.logLoss(Pc, Yc).toFixed(5) : null,
        brier: Pc.length ? +U.brier(Pc, Yc).toFixed(5) : null,
        apuestas: 0,
        aciertoPct: null,
        yieldPct: null,
        yieldIC95: [null, null],
        clvMedioPct: null,
        clvN: 0,
        bateCierrePct: null
    });

    const salida = {
        generadoEn: new Date().toISOString(),
        partidos: partidos.length,
        partidosConPrediccion: new Set([...preds.keys()]).size,
        umbralEV: UMBRAL_EV,
        resultados
    };
    console.log(JSON.stringify(salida, null, 2));
    return salida;
}

if (require.main === module) {
    try { main(); } catch (e) {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    }
}

module.exports = { main, evaluar, mezclar };
