/**
 * ORQUESTADOR DE ENTRENAMIENTO REAL  ·  `node ia/entrenar.js`
 * ==========================================================
 * Pipeline (todo con datos reales de backtest/datos/*.csv, cero dependencias):
 *
 *  A) Rejilla MLE Dixon-Coles (halflife × L2)  -> elegida por log-loss OOS
 *  B) Rejilla ventana de forma                 -> elegida por log-loss
 *  C) Rejilla de la regresión logística       -> elegida por log-loss
 *  D) Ajuste del cerebro cuántico + peso de mezcla -> elegido por log-loss
 *  E) WALK-FORWARD FINAL sobre temporadas HOLDOUT NUNCA vistas en A-D
 *     y comparación directa contra la cuota de CIERRE de Pinnacle.
 *
 * REGLAS ANTI-MAQUILLAJE:
 *  - Ningún hiperparámetro se fija "porque sí": se elige por validación.
 *  - Las temporadas de selección (2122/2223/2324) NO se usan para el veredicto.
 *  - El gate se decide SÓLO en el holdout (2425/2526/2627).
 *  - Las cuotas de cierre de Pinnacle son EXCLUSIVAMENTE benchmark, nunca feature.
 *  - Las features rolling nunca miran el partido actual (ver feature_store.js).
 *  - Si el modelo no supera al mercado, el gate lo RECHAZA y el agente debe
 *    operar en modo experimental/paper. El aviso es visible en /hoy y /radar;
 *    el gate no bloquea automáticamente las jugadas.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

const U = require('./util');
const { RUTAS, GRID, UMBRAL, TEMPORADAS_CALENTAMIENTO, MAX_COMBINACIONES } = require('./config');
const PARAM = require('./parametros');
const DC = require('./fit_dixon_coles');
const ML = require('./modelo_ml');

// Módulos escritos por agentes paralelos: carga perezosa y degradación honesta.
let FS = null;
try { FS = require('./feature_store'); } catch (e) { console.error('[FATAL] feature_store:', e.message); }

const TEMP_SELECCION = ['2122', '2223', '2324'];
const TEMP_HOLDOUT = ['2425', '2526', '2627'];
const UMBRAL_EV = 0.03;

const t0 = performance.now();
const t = () => `[${((performance.now() - t0) / 1000).toFixed(1)}s]`;
const clave = p => `${p.liga}|${p.temp}|${p.fechaISO}|${p.local}|${p.visita}|${p.hg}-${p.ag}`;

function temporadas(partidos) {
    return [...new Set(partidos.map(p => String(p.temp)))].sort();
}

function selSet(arr) { return new Set(arr); }

/** Probabilidades de cierre de Pinnacle normalizadas (benchmark). */
function pCierre(p) {
    const c = p.cierrePinnacle;
    if (!c || !c.H || !c.D || !c.A) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

function pApertura(p) {
    const c = p.cuotasApertura;
    if (!c || !c.H || !c.D || !c.A) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

/**
 * Predicciones Dixon-Coles FUERA DE MUESTRA por corte estacional.
 * Para cada temporada t se ajusta el modelo SÓLO con t' < t y se predice t.
 * Devuelve { preds: Map<clave, pred>, cortes: Map<temp, ligas> }.
 */
function oosDC(partidos, cfg) {
    const temps = temporadas(partidos);
    const preds = new Map(), cortes = new Map();
    for (let i = 1; i < temps.length; i++) {
        const temp = temps[i];
        const train = partidos.filter(p => String(p.temp) < temp);
        if (train.length < 100) continue;
        const ligas = DC.ajustarTodasLasLigas(train, cfg);
        cortes.set(temp, ligas);
        for (const p of partidos) {
            if (String(p.temp) !== temp || !ligas[p.liga]) continue;
            preds.set(clave(p), DC.predecir(ligas[p.liga], p.local, p.visita));
        }
    }
    return { preds, cortes };
}

function logLossSobre(partidos, preds, tempsSet) {
    const P = [], Y = [];
    for (const p of partidos) {
        if (!tempsSet.has(String(p.temp))) continue;
        const r = preds.get(clave(p));
        if (!r) continue;
        P.push(r.p); Y.push(p.y);
    }
    return { n: P.length, logLoss: U.logLoss(P, Y) };
}

const reconstruirJoint = U.reconstruirJoint;

/** Construye las filas de entrenamiento ML (usa predicciones DC fuera de muestra). */
function filasML(partidos, preds, hastaTemp = null, soloTemp = null) {
    const out = [];
    for (const p of partidos) {
        const temp = String(p.temp);
        if (hastaTemp !== null && !(temp < hastaTemp)) continue;
        if (soloTemp !== null && temp !== soloTemp) continue;
        const r = preds.get(clave(p));
        if (!r || p.calentamiento) continue;
        out.push({
            p, predDC: r,
            x: ML.vector(p, r), y: p.y,
            j6: r.joint6
        });
    }
    return out;
}

/** Log-loss de una capa ML sobre un conjunto de filas. */
function evaluarML(modelo, filas) {
    const P = [], Y = [];
    for (const f of filas) {
        P.push(ML.predecir(modelo, f.x));
        Y.push(f.y);
    }
    return { n: P.length, logLoss: U.logLoss(P, Y), preds: P, etiquetas: Y };
}

// ------------------------------------------------------------------ MÉTRICAS FINALES
function metricasFinales(filas, predsFinales, nombre) {
    const P = [], Y = [], PC = [], rowsCierre = [];
    const beneficios = [];
    let apostadas = 0, ganadas = 0;

    for (let i = 0; i < filas.length; i++) {
        const f = filas[i], p = f.p, pf = predsFinales[i];
        if (!pf) continue;
        P.push(pf); Y.push(f.y);
        const pc = pCierre(p);
        if (pc) { PC.push(pc); rowsCierre.push(i); }

        const ca = p.cuotasApertura;
        if (ca && ca.H && ca.D && ca.A) {
            const cuotas = [ca.H, ca.D, ca.A];
            let mejor = -1, mejorK = -1;
            for (let k = 0; k < 3; k++) {
                const ev = pf[k] * cuotas[k] - 1;
                if (ev > mejor) { mejor = ev; mejorK = k; }
            }
            if (mejor >= UMBRAL_EV) {
                apostadas++;
                const gana = f.y === mejorK;
                if (gana) ganadas++;
                beneficios.push((gana ? cuotas[mejorK] - 1 : -1) * 100);
            }
        }
    }

    // Comparación JUSTA: modelo y Pinnacle sobre exactamente las mismas filas
    const Pm = rowsCierre.map(i => P[i]);
    const Ym = rowsCierre.map(i => Y[i]);

    const hayCierre = PC.length > 0;
    const r = {
        nombre,
        n: P.length,
        nConCierre: PC.length,
        // Sin cuotas de cierre no hay comparación justa: null, NO un NaN silencioso.
        logLossModelo: hayCierre ? U.logLoss(Pm, Ym) : null,
        logLossPinnacle: hayCierre ? U.logLoss(PC, Ym) : null,
        brierModelo: hayCierre ? U.brier(Pm, Ym) : null,
        brierPinnacle: hayCierre ? U.brier(PC, Ym) : null,
        logLossApertura: null,
        apuestas: apostadas,
        aciertoPct: apostadas ? +(100 * ganadas / apostadas).toFixed(2) : null,
        yieldPct: apostadas ? +(U.media(beneficios)).toFixed(3) : null,
        yieldIC95: beneficios.length > 1 ? U.ic95(beneficios) : [NaN, NaN],
        gananciaUnidades: +(beneficios.reduce((a, b) => a + b, 0) / 100).toFixed(2)
    };
    const PA = [], YA = [];
    for (let i = 0; i < filas.length; i++) {
        const pa = pApertura(filas[i].p);
        if (pa) { PA.push(pa); YA.push(filas[i].y); }
    }
    r.logLossApertura = U.logLoss(PA, YA);
    return r;
}

// ------------------------------------------------------------------ PIPELINE
function ejecutar() {
    if (!FS) throw new Error('feature_store.js no disponible');
    if (AVISO_QC) console.warn(`${t()} [AVISO] cerebro cuántico no disponible (${AVISO_QC}); se evalúa solo la capa clásica.`);

    console.log(`\n${t()} ===== ENTRENAMIENTO REAL · Agente Deportivo =====`);
    console.log(`${t()} Principio: todo hiperparámetro se elige por validación; el veredicto se decide en holdout intacto.\n`);

    // ---------------- A) MLE Dixon-Coles
    console.log(`${t()} [A] Rejilla MLE Dixon-Coles (halflife × L2)...`);
    const storeBase = FS.construirFeatureStore({ ventana: 10, forzar: false });
    const partidosBase = storeBase.partidos;
    console.log(`${t()}     ${partidosBase.length} partidos · ${storeBase.stats.porLiga ? Object.keys(storeBase.stats.porLiga).length : '?'} ligas · ${storeBase.stats.calentamiento} en calentamiento`);

    const selSetT = selSet(TEMP_SELECCION);
    let mejorDC = null;
    const combosDC = [];
    for (const h of GRID.halflifeDias) for (const l of GRID.l2DC) combosDC.push({ halflifeDias: h, l2: l });
    for (const c of combosDC) {
        const cfg = { ...c, iteraciones: 130 };
        const { preds } = oosDC(partidosBase, cfg);
        const m = logLossSobre(partidosBase, preds, selSetT);
        console.log(`${t()}     halflife=${c.halflifeDias}d l2=${c.l2} -> logLoss OOS ${m.logLoss.toFixed(4)} (n=${m.n})`);
        if (!mejorDC || m.logLoss < mejorDC.logLoss) mejorDC = { ...c, logLoss: m.logLoss, n: m.n };
    }
    const cfgDC = { halflifeDias: mejorDC.halflifeDias, l2: mejorDC.l2, iteraciones: 260 };
    console.log(`${t()} [A] GANADOR: halflife=${cfgDC.halflifeDias}d, l2=${cfgDC.l2} (logLoss ${mejorDC.logLoss.toFixed(4)})\n`);

    const oos = oosDC(partidosBase, cfgDC);
    const dcSel = logLossSobre(partidosBase, oos.preds, selSetT);
    console.log(`${t()}     Dixon-Coles OOS en selección: ${dcSel.logLoss.toFixed(4)} (n=${dcSel.n})`);

    // ---------------- B+C) ventana de forma + hiperparámetros ML
    console.log(`\n${t()} [B/C] Rejilla de ventana e hiperparámetros ML (entrena <2324, valida en 2324)...`);
    let mejor = null;
    let evaluados = 0;
    const splitTrainTemp = '2324';
    for (const ventana of GRID.ventana) {
        const store = FS.construirFeatureStore({ ventana, forzar: false });
        const train = filasML(store.partidos, oos.preds, splitTrainTemp);
        const test = filasML(store.partidos, oos.preds, null, splitTrainTemp);
        if (train.length < 200 || test.length < 200) {
            console.warn(`${t()}     ventana=${ventana}: muy pocas filas, se omite`);
            continue;
        }
        for (const lr of GRID.lrML) for (const ep of GRID.epocasML) for (const l2 of GRID.l2ML) {
            if (evaluados >= MAX_COMBINACIONES) break;
            evaluados++;
            const modelo = ML.entrenar(train, { lr, epocas: ep, l2 });
            const m = evaluarML(modelo, test);
            if (!mejor || m.logLoss < mejor.logLoss) {
                mejor = { ventana, lr, epocas: ep, l2ML: l2, logLoss: m.logLoss, n: m.n };
            }
        }
    }
    if (!mejor) throw new Error('La rejilla no produjo ningún modelo válido');
    console.log(`${t()} [B/C] GANADOR: ventana=${mejor.ventana} lr=${mejor.lr} epocas=${mejor.epocas} l2ML=${mejor.l2ML} -> logLoss ${mejor.logLoss.toFixed(4)} (n=${mejor.n}, ${evaluados} combinaciones)\n`);

    const storeFinal = FS.construirFeatureStore({ ventana: mejor.ventana, forzar: false });
    const partidos = storeFinal.partidos;

    const CFG = {
        ventana: mejor.ventana,
        halflifeDias: cfgDC.halflifeDias,
        l2DC: cfgDC.l2,
        iteracionesDC: cfgDC.iteraciones,
        lrML: mejor.lr, epocasML: mejor.epocas, l2ML: mejor.l2ML,
        umbralEV: UMBRAL_EV,
        temporadasSeleccion: TEMP_SELECCION,
        temporadasHoldout: TEMP_HOLDOUT
    };

    // ---------------- D) WALK-FORWARD FINAL EN HOLDOUT INTACTO
    console.log(`${t()} [D] WALK-FORWARD FINAL sobre holdout intacto (${TEMP_HOLDOUT.join(', ')})...`);
    const todasFilas = [];
    const todasPreds = [];
    const detalleFolds = [];
    for (const temp of TEMP_HOLDOUT) {
        const train = filasML(partidos, oos.preds, temp);
        const test = filasML(partidos, oos.preds, null, temp);
        if (!test.length) continue;
        const modelo = ML.entrenar(train, { lr: CFG.lrML, epocas: CFG.epocasML, l2: CFG.l2ML });
        const predsFold = test.map(f => U.normalizar(ML.predecir(modelo, f.x)));
        const m = metricasFinales(test, predsFold, temp);
        detalleFolds.push({ temp, n: m.n, logLossModelo: m.logLossModelo, logLossPinnacle: m.logLossPinnacle, yieldPct: m.yieldPct });
        const f4 = v => Number.isFinite(v) ? v.toFixed(4) : 's/d (sin cuotas de cierre)';
        console.log(`${t()}     ${temp}: n=${m.n} logLoss modelo=${f4(m.logLossModelo)} pinnacle=${f4(m.logLossPinnacle)} yield=${m.yieldPct}%`);
        test.forEach((f, i) => { todasFilas.push(f); todasPreds.push(predsFold[i]); });
    }

    const M = metricasFinales(todasFilas, todasPreds, 'HOLDOUT');
    M.detalleFolds = detalleFolds;
    M.logLossDixonColes = (() => {
        const P = [], Y = [];
        for (const f of todasFilas) {
            const r = oos.preds.get(clave(f.p));
            if (r) { P.push(r.p); Y.push(f.y); }
        }
        return U.logLoss(P, Y);
    })();

    console.log(`\n${t()} ===== VEREDICTO (holdout, nunca visto en la selección) =====`);
    console.log(`${t()}   n=${M.n} (con cuota de cierre: ${M.nConCierre})`);
    console.log(`${t()}   log-loss Dixon-Coles : ${M.logLossDixonColes.toFixed(4)}`);
    console.log(`${t()}   log-loss MODELO      : ${M.logLossModelo.toFixed(4)}`);
    console.log(`${t()}   log-loss PINNACLE    : ${M.logLossPinnacle.toFixed(4)}   <- benchmark`);
    console.log(`${t()}   Brier modelo/pin.    : ${M.brierModelo.toFixed(4)} / ${M.brierPinnacle.toFixed(4)}`);
    console.log(`${t()}   Apuestas EV>=${UMBRAL_EV}: ${M.apuestas} · acierto ${M.aciertoPct}% · yield ${M.yieldPct}% · IC95 [${M.yieldIC95.join(', ')}]`);

    // ---------------- Modelo de producción (ajuste con TODA la historia)
    console.log(`\n${t()} Ajustando parámetros de producción con toda la historia...`);
    const ligasProd = DC.ajustarTodasLasLigas(partidos, cfgDC);
    const filasProd = filasML(partidos, oos.preds, null, null);
    const mlProd = ML.entrenar(filasProd, { lr: CFG.lrML, epocas: CFG.epocasML, l2: CFG.l2ML });

    const candidato = {
        version: '3.0.0-ia-real',
        generadoEn: new Date().toISOString(),
        aprobado: false,
        config: CFG,
        ligas: ligasProd,
        ml: mlProd,
        metricas: M,
        gate: { pasado: false, motivo: 'Pendiente' }
    };
    PARAM.escribirCandidato(candidato);
    U.escribirJSON(RUTAS.informe, { generadoEn: candidato.generadoEn, config: CFG, metricas: M });

    const prom = PARAM.promover();
    console.log(`\n${t()} GATE: ${prom.promovido ? '✅ APROBADO' : '❌ RECHAZADO'}`);
    console.log(`${t()} Motivo: ${prom.motivo}`);
    if (!prom.promovido) {
        console.log(`${t()} El agente en vivo quedará en modo SIN EDGE: no recomendará apuestas.`);
        console.log(`${t()} (Esto es el comportamiento correcto: el sistema puede decir "no hay ventaja".)`);
    }
    console.log(`${t()} Informe: ${RUTAS.informe}`);
    console.log(`${t()} FIN en ${((performance.now() - t0) / 1000).toFixed(1)}s\n`);
    return { metricas: M, gate: prom, config: CFG };
}

if (require.main === module) {
    try { ejecutar(); }
    catch (e) { console.error('[ERROR]', e.stack); process.exitCode = 1; }
}

module.exports = {
    ejecutar, oosDC, metricasFinales, filasML, evaluarML,
    reconstruirJoint, pCierre, pApertura, clave,
    TEMP_SELECCION, TEMP_HOLDOUT, UMBRAL_EV
};
