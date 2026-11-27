'use strict';

/**
 * DIAGNÓSTICO POR LIGA
 * ====================
 * Misma metodología para las 5 ligas, sin mezclar datos entre ellas:
 *  - Dixon-Coles walk-forward (entrena con temporadas anteriores).
 *  - ML base walk-forward (mismas features para todas).
 *  - Mercado apertura y cierre Pinnacle como benchmarks.
 *  - Mezcla ML + mercado apertura 50/50.
 *
 * Objetivo: elegir UNA liga para trabajar en serio, no cinco a medias.
 *
 * Uso: node ia/diagnostico_ligas.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const FS = require('./feature_store');
const ENTRENAR = require('./entrenar');
const ML = require('./modelo_ml');
const { evaluar } = require('./experimento_contexto');

const LIGAS = {
    E0: 'Premier League',
    SP1: 'LaLiga',
    D1: 'Bundesliga',
    I1: 'Serie A',
    F1: 'Ligue 1'
};

const HOLDOUT = ['2425', '2526', '2627'];
const EPOCAS = Number(process.env.EXP_EPOCAS) > 0 ? Number(process.env.EXP_EPOCAS) : 160;

function pCierre(p) {
    const c = p?.cierrePinnacle;
    if (!c || !(c.H > 1 && c.D > 1 && c.A > 1)) return null;
    return require('./util').implied1X2(c.H, c.D, c.A)?.p || null;
}

function pApertura(p) {
    const f = p?.features;
    if (!f || !Number.isFinite(f.pL) || !Number.isFinite(f.pE) || !Number.isFinite(f.pV)) return null;
    return [f.pL, f.pE, f.pV];
}

function redondear(x) {
    return Number.isFinite(x) ? +x.toFixed(5) : null;
}

function main() {
    const dbPath = path.join(os.tmpdir(), `diag_ligas_${process.pid}.sqlite`);
    const { partidos } = FS.construirFeatureStore({ forzar: false, dbPath });
    const salida = { generadoEn: new Date().toISOString(), holdout: HOLDOUT, ligas: [] };

    for (const [liga, nombre] of Object.entries(LIGAS)) {
        const ps = partidos.filter(p => p.liga === liga);
        const { preds } = ENTRENAR.oosDC(ps, { halflifeDias: 730, l2: 0.02, iteraciones: 260 });

        const filas = [];
        for (const p of ps) {
            const pred = preds.get(ENTRENAR.clave(p));
            if (!pred) continue;
            filas.push({ r: { p, y: p.y, pred }, x: ML.vector(p, pred) });
        }

        const porTemp = [];
        const testTodos = [];
        for (const temp of HOLDOUT) {
            const train = filas.filter(f => String(f.r.p.temp) < temp);
            const test = filas.filter(f => String(f.r.p.temp) === temp);
            if (train.length < 500 || test.length < 100) continue;

            const modelo = ML.entrenar(
                train.map(f => ({ x: f.x, y: f.r.y })),
                { lr: 0.15, epocas: EPOCAS, l2: 0.0005 }
            );
            const testSal = test.map(f => ({ ...f, pML: ML.predecir(modelo, f.x) }));

            const ml = evaluar('ML', testSal, f => f.pML);
            const ap = evaluar('Apertura', testSal, f => pApertura(f.r.p));
            const ci = evaluar('Cierre', testSal, f => pCierre(f.r.p));
            const bl = evaluar('Blend', testSal, f => {
                const b = pApertura(f.r.p);
                return b ? ML.mezclar(f.pML, b, 0.5) : f.pML;
            });

            porTemp.push({
                temp,
                n: test.length,
                ml: redondear(ml.logLoss),
                apertura: redondear(ap.logLoss),
                cierre: redondear(ci.logLoss),
                blend: redondear(bl.logLoss),
                deltaBlendCierre: redondear(bl.logLoss - ci.logLoss)
            });
            testTodos.push(...testSal);
        }

        const aggML = evaluar('ML', testTodos, f => f.pML);
        const aggAp = evaluar('Apertura', testTodos, f => pApertura(f.r.p));
        const aggCi = evaluar('Cierre', testTodos, f => pCierre(f.r.p));
        const aggBl = evaluar('Blend', testTodos, f => {
            const b = pApertura(f.r.p);
            return b ? ML.mezclar(f.pML, b, 0.5) : f.pML;
        });

        salida.ligas.push({
            liga,
            nombre,
            partidos: ps.length,
            filas: filas.length,
            nTest: testTodos.length,
            agregado: {
                ml: redondear(aggML.logLoss),
                apertura: redondear(aggAp.logLoss),
                cierre: redondear(aggCi.logLoss),
                blend: redondear(aggBl.logLoss),
                deltaMLCierre: redondear(aggML.logLoss - aggCi.logLoss),
                deltaBlendCierre: redondear(aggBl.logLoss - aggCi.logLoss),
                yieldBlend: aggBl.yieldPct,
                clvBlend: aggBl.clvMedioPct,
                apuestasBlend: aggBl.apuestas
            },
            porTemp
        });
    }

    salida.ligas.sort((a, b) => (a.agregado.deltaBlendCierre ?? 9) - (b.agregado.deltaBlendCierre ?? 9));

    const outPath = path.join(__dirname, 'diagnostico_ligas.json');
    fs.writeFileSync(outPath, JSON.stringify(salida, null, 2), 'utf8');

    console.log(`\nHoldout: ${HOLDOUT.join(', ')}\n`);
    console.log('Liga  Nombre           N     ML      Apertura Cierre   Blend   ΔBlend-Cierre');
    for (const l of salida.ligas) {
        const a = l.agregado;
        const fmt = v => (v === null ? '   -  ' : v.toFixed(5));
        console.log(
            `${l.liga.padEnd(4)}  ${l.nombre.padEnd(15)} ${String(l.nTest).padEnd(5)} ` +
            `${fmt(a.ml)}  ${fmt(a.apertura)}  ${fmt(a.cierre)}  ${fmt(a.blend)}  ${fmt(a.deltaBlendCierre)}`
        );
    }
    console.log(`\nGuardado en ${outPath}`);
    try { fs.unlinkSync(dbPath); } catch (_) {}
    return salida;
}

if (require.main === module) {
    try { main(); } catch (e) {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    }
}

module.exports = { main };
