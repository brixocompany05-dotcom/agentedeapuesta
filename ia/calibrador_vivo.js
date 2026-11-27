/**
 * CALIBRADOR ESTADÍSTICO WALK-FORWARD EN VIVO
 * Optimiza los pesos del motor Poisson/Dixon-Coles (tiros al arco, tiros fuera,
 * córners, prior bayesiano kPrior, ritmo global y factores por liga) con
 * validación estricta fuera de muestra (70% pasado -> 30% futuro).
 *
 * Regla anti-sobreajuste: solo activa los pesos calibrados si superan de forma
 * verificable a los pesos base en el bloque futuro (out-of-sample).
 */

const fs = require('fs');
const path = require('path');

const RUTA_CALIBRACION = path.join(__dirname, 'calibracion_vivo.json');

const PESOS_DEFAULT = Object.freeze({
    pesoSot: 0.19,
    pesoNoArco: 0.05,
    pesoCorner: 0.035,
    kPrior: 0.45,
    factorRitmoGlobal: 1.0,
    factoresLiga: {}
});

let cacheArchivo = { ts: 0, data: null };

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function poissonPmf(k, lam) {
    if (lam <= 0) return k === 0 ? 1 : 0;
    let p = Math.exp(-lam);
    for (let i = 1; i <= k; i++) p = (p * lam) / i;
    return p;
}

function predecirMuestraConPesos(m, pesos) {
    const pSot = Number(pesos.pesoSot ?? PESOS_DEFAULT.pesoSot);
    const pNoArco = Number(pesos.pesoNoArco ?? PESOS_DEFAULT.pesoNoArco);
    const pCor = Number(pesos.pesoCorner ?? PESOS_DEFAULT.pesoCorner);
    const kPrior = Number(pesos.kPrior ?? PESOS_DEFAULT.kPrior);
    const fGlobal = Number(pesos.factorRitmoGlobal ?? 1.0);
    const fLiga = Number(pesos.factoresLiga?.[m.liga] ?? 1.0);

    const noArcoL = Math.max(m.shotsL - m.sotL, 0);
    const noArcoV = Math.max(m.shotsV - m.sotV, 0);
    const xgL = pSot * m.sotL + pNoArco * noArcoL + pCor * m.corL;
    const xgV = pSot * m.sotV + pNoArco * noArcoV + pCor * m.corV;

    const frac = clamp(m.min / 90, 0.12, 1.0);
    const xgEspL = Math.max(m.lamBaseL * frac, 0.18);
    const xgEspV = Math.max(m.lamBaseV * frac, 0.18);

    const pesoCancha = m.min < 20 ? 0.10 : clamp((m.min - 10) / 65, 0.10, 0.65);
    const ratioL = clamp((xgL + kPrior) / (xgEspL + kPrior), 0.58, 1.65);
    const ratioV = clamp((xgV + kPrior) / (xgEspV + kPrior), 0.58, 1.65);

    const multL = (1 - pesoCancha) + pesoCancha * ratioL;
    const multV = (1 - pesoCancha) + pesoCancha * ratioV;

    const rem = clamp((90 - m.min) / 90, 0.03, 1.0);
    const lamRemL = clamp(m.lamBaseL * multL * fGlobal * fLiga * rem, 0.02, 4.0);
    const lamRemV = clamp(m.lamBaseV * multV * fGlobal * fLiga * rem, 0.02, 4.0);

    const pSinGol = Math.exp(-(lamRemL + lamRemV));
    const pMasGol = clamp(1 - pSinGol, 0.01, 0.99);

    let pL = 0, pE = 0, pV = 0;
    for (let i = 0; i <= 6; i++) {
        const pi = poissonPmf(i, lamRemL);
        for (let j = 0; j <= 6; j++) {
            const prob = pi * poissonPmf(j, lamRemV);
            const fL = m.gL + i;
            const fV = m.gV + j;
            if (fL > fV) pL += prob;
            else if (fL === fV) pE += prob;
            else pV += prob;
        }
    }
    const s = pL + pE + pV || 1;
    return {
        pMasGol,
        pL: clamp(pL / s, 0.01, 0.98),
        pE: clamp(pE / s, 0.01, 0.98),
        pV: clamp(pV / s, 0.01, 0.98),
        lamRemTot: lamRemL + lamRemV
    };
}

function evaluarPesos(muestras, pesos) {
    if (!muestras.length) {
        return { n: 0, brierGol: 1, logLossGol: 10, brier1X2: 1, logLoss1X2: 10, scoreCompuesto: 10 };
    }
    let sumBG = 0, sumLLG = 0, sumB1X2 = 0, sumLL1X2 = 0;
    for (const m of muestras) {
        const pr = predecirMuestraConPesos(m, pesos);
        const yG = m.yMasGol;
        sumBG += (pr.pMasGol - yG) ** 2;
        sumLLG += -(yG * Math.log(pr.pMasGol) + (1 - yG) * Math.log(1 - pr.pMasGol));

        const vec = [pr.pL, pr.pE, pr.pV];
        for (let c = 0; c < 3; c++) {
            const yc = m.y1X2 === c ? 1 : 0;
            sumB1X2 += (vec[c] - yc) ** 2;
        }
        sumLL1X2 += -Math.log(Math.max(vec[m.y1X2], 0.01));
    }
    const n = muestras.length;
    const brierGol = sumBG / n;
    const logLossGol = sumLLG / n;
    const brier1X2 = sumB1X2 / n;
    const logLoss1X2 = sumLL1X2 / n;
    // Métrica compuesta honesta (pondera Log-Loss de gol adicional y 1X2 por igual)
    const scoreCompuesto = 0.50 * logLossGol + 0.50 * (logLoss1X2 / 2.0);
    return {
        n,
        brierGol: +brierGol.toFixed(5),
        logLossGol: +logLossGol.toFixed(5),
        brier1X2: +brier1X2.toFixed(5),
        logLoss1X2: +logLoss1X2.toFixed(5),
        scoreCompuesto: +scoreCompuesto.toFixed(5)
    };
}

function extraerMuestrasCalibracion(dbOverride = null) {
    let db = dbOverride;
    if (!db) {
        try { db = require('../base_datos_quant').obtenerDB(); } catch (e) { return []; }
    }
    if (!db) return [];

    let rows = [];
    try {
        rows = db.prepare(`
            SELECT partido_id, liga, minuto, marcador_final, metadata_json, COALESCE(fecha_analisis, fecha) AS ts
            FROM predicciones_ia
            WHERE marcador_final IS NOT NULL
              AND marcador_final LIKE '%-%'
              AND metadata_json IS NOT NULL
            ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
        `).all();
    } catch (e) {
        return [];
    }

    const vistos = new Set();
    const muestras = [];
    for (const r of rows) {
        const pid = String(r.partido_id || '');
        if (!pid || vistos.has(pid)) continue;
        let meta = {};
        try { meta = JSON.parse(r.metadata_json || '{}') || {}; } catch (_) { continue; }
        if (!meta.marcador || !meta.statsL || !meta.statsV) continue;
        if (meta.telemetriaDisponible === false) continue;

        const min = Number(r.minuto);
        if (!Number.isFinite(min) || min < 10 || min > 83) continue;
        const mf = String(r.marcador_final || '').match(/(\d+)\s*-\s*(\d+)/);
        if (!mf) continue;

        const fgL = Number(mf[1]);
        const fgV = Number(mf[2]);
        const gL = Number(meta.marcador.local ?? 0);
        const gV = Number(meta.marcador.visitante ?? meta.marcador.visita ?? 0);
        const golesRestReal = Math.max(0, (fgL + fgV) - (gL + gV));

        vistos.add(pid);
        muestras.push({
            partidoId: pid,
            liga: String(r.liga || 'global'),
            min,
            gL,
            gV,
            sotL: Number(meta.statsL.shotsOnTarget) || 0,
            sotV: Number(meta.statsV.shotsOnTarget) || 0,
            shotsL: Number(meta.statsL.totalShots) || 0,
            shotsV: Number(meta.statsV.totalShots) || 0,
            corL: Number(meta.statsL.wonCorners) || 0,
            corV: Number(meta.statsV.wonCorners) || 0,
            lamBaseL: clamp(Number(meta.lambdaBaseL) || 1.35, 0.35, 3.4),
            lamBaseV: clamp(Number(meta.lambdaBaseV) || 1.15, 0.35, 3.4),
            tieneLamBaseReal: Number.isFinite(Number(meta.lambdaBaseL)) && Number.isFinite(Number(meta.lambdaBaseV)),
            golesRestReal,
            yMasGol: golesRestReal > 0 ? 1 : 0,
            y1X2: fgL > fgV ? 0 : (fgL === fgV ? 1 : 2)
        });
    }

    try {
        const obsRows = db.prepare(`
            SELECT partido_id, liga_id, minuto, goles_l, goles_v, final_l, final_v,
                   sot_l, sot_v, shots_l, shots_v, cor_l, cor_v,
                   lambda_base_l, lambda_base_v
            FROM observaciones_vivo
            WHERE cerrado = 1 AND minuto BETWEEN 12 AND 82
            ORDER BY fecha ASC, minuto ASC
        `).all();
        for (const r of obsRows) {
            const pid = String(r.partido_id || '');
            if (!pid || vistos.has(pid)) continue;
            const shotsL = Number(r.shots_l) || 0, shotsV = Number(r.shots_v) || 0;
            const sotL = Number(r.sot_l) || 0, sotV = Number(r.sot_v) || 0;
            if (shotsL + shotsV + sotL + sotV === 0) continue;
            const fgL = Number(r.final_l), fgV = Number(r.final_v);
            if (!Number.isFinite(fgL) || !Number.isFinite(fgV)) continue;
            const gL = Number(r.goles_l) || 0, gV = Number(r.goles_v) || 0;
            const golesRestReal = Math.max(0, (fgL + fgV) - (gL + gV));
            const lamBaseL = Number(r.lambda_base_l);
            const lamBaseV = Number(r.lambda_base_v);
            const tieneLamBaseReal = Number.isFinite(lamBaseL) && Number.isFinite(lamBaseV)
                && lamBaseL > 0.2 && lamBaseV > 0.2;
            vistos.add(pid);
            muestras.push({
                partidoId: pid,
                liga: String(r.liga_id || 'global'),
                min: Number(r.minuto),
                gL,
                gV,
                sotL,
                sotV,
                shotsL,
                shotsV,
                corL: Number(r.cor_l) || 0,
                corV: Number(r.cor_v) || 0,
                lamBaseL: tieneLamBaseReal ? lamBaseL : 1.35,
                lamBaseV: tieneLamBaseReal ? lamBaseV : 1.15,
                tieneLamBaseReal,
                golesRestReal,
                yMasGol: golesRestReal > 0 ? 1 : 0,
                y1X2: fgL > fgV ? 0 : (fgL === fgV ? 1 : 2)
            });
        }
    } catch (_) {}

    return muestras;
}

function calcularFactoresLigaBayes(train, pesosBase) {
    const porLiga = new Map();
    for (const m of train) {
        const pr = predecirMuestraConPesos(m, { ...pesosBase, factoresLiga: {} });
        const acc = porLiga.get(m.liga) || { n: 0, real: 0, esp: 0 };
        acc.n++;
        acc.real += m.golesRestReal;
        acc.esp += pr.lamRemTot;
        porLiga.set(m.liga, acc);
    }
    const factores = {};
    const mShrink = 15;
    for (const [liga, acc] of porLiga.entries()) {
        if (acc.n < 15 || acc.esp <= 0.5) continue;
        const ratioCrudo = acc.real / acc.esp;
        const shrunk = (acc.n * ratioCrudo + mShrink * 1.0) / (acc.n + mShrink);
        factores[liga] = +clamp(shrunk, 0.84, 1.16).toFixed(3);
    }
    return factores;
}

function calibrarPesosWalkForward(dbOverride = null, opts = {}) {
    const minMuestras = Number(opts.minMuestras) || 150;
    const guardarArchivo = opts.guardarArchivo !== undefined
        ? Boolean(opts.guardarArchivo)
        : !process.env.NODE_TEST_CONTEXT;

    const muestras = Array.isArray(opts.muestrasOverride)
        ? opts.muestrasOverride
        : extraerMuestrasCalibracion(dbOverride);

    if (muestras.length < minMuestras) {
        const resInsuf = {
            actualizadoEn: new Date().toISOString(),
            nTotal: muestras.length,
            nTrain: 0,
            nTest: 0,
            validadoWalkForward: false,
            motivo: `Muestra insuficiente (${muestras.length}/${minMuestras} partidos únicos cerrados con stats).`,
            pesos: { ...PESOS_DEFAULT, factoresLiga: {} }
        };
        if (guardarArchivo) guardarCalibracionArchivo(resInsuf);
        return resInsuf;
    }

    const corte = Math.round(muestras.length * 0.70);
    const train = muestras.slice(0, corte);
    const test = muestras.slice(corte);

    // Búsqueda por coordenadas sobre TRAIN (2 pasadas)
    let mejor = { ...PESOS_DEFAULT, factoresLiga: {} };
    let mejorScoreTrain = evaluarPesos(train, mejor).scoreCompuesto;

    // Solo calibrar factorRitmoGlobal si >= 100 muestras tienen lambdaBaseL/V reales guardados
    // (evita inflar lambdas para compensar un prior genérico 1.35/1.15 en registros viejos).
    const nConLamReal = train.filter(m => m.tieneLamBaseReal).length;
    const grids = {
        ...(nConLamReal >= 100 ? { factorRitmoGlobal: [0.92, 0.96, 1.00, 1.04, 1.08] } : {}),
        pesoSot: [0.14, 0.17, 0.19, 0.22, 0.24],
        pesoNoArco: [0.03, 0.05, 0.07],
        pesoCorner: [0.02, 0.035, 0.05],
        kPrior: [0.30, 0.45, 0.65, 0.85]
    };

    for (let pasada = 0; pasada < 2; pasada++) {
        for (const [param, vals] of Object.entries(grids)) {
            let bestVal = mejor[param];
            for (const v of vals) {
                const cand = { ...mejor, [param]: v };
                const ev = evaluarPesos(train, cand);
                if (ev.scoreCompuesto < mejorScoreTrain - 1e-6) {
                    mejorScoreTrain = ev.scoreCompuesto;
                    bestVal = v;
                }
            }
            mejor[param] = bestVal;
        }
    }

    // Factores por liga con shrinkage empírico-bayesiano solo sobre TRAIN
    const candConLigas = {
        ...mejor,
        factoresLiga: calcularFactoresLigaBayes(train, mejor)
    };
    const evTrainConLigas = evaluarPesos(train, candConLigas);
    if (evTrainConLigas.scoreCompuesto < mejorScoreTrain) {
        mejor = candConLigas;
    }

    // Validación estricta OUT-OF-SAMPLE sobre el 30% más reciente (TEST)
    const evalBaseTest = evaluarPesos(test, PESOS_DEFAULT);
    const evalCandTest = evaluarPesos(test, mejor);

    const mejoraScore = +(evalBaseTest.scoreCompuesto - evalCandTest.scoreCompuesto).toFixed(5);
    const mejoraBrierGol = +(evalBaseTest.brierGol - evalCandTest.brierGol).toFixed(5);
    const mejoraLLGol = +(evalBaseTest.logLossGol - evalCandTest.logLossGol).toFixed(5);

    const validadoWalkForward = Boolean(
        test.length >= 45 &&
        mejoraScore >= 0.002 &&
        evalCandTest.brierGol <= evalBaseTest.brierGol + 0.0005 &&
        evalCandTest.logLossGol <= evalBaseTest.logLossGol + 0.001
    );

    const resultado = {
        actualizadoEn: new Date().toISOString(),
        nTotal: muestras.length,
        nTrain: train.length,
        nTest: test.length,
        validadoWalkForward,
        motivo: validadoWalkForward
            ? `Calibración aprobada fuera de muestra (score ${evalCandTest.scoreCompuesto} vs base ${evalBaseTest.scoreCompuesto}, mejora ${mejoraScore}).`
            : `Sin mejora suficiente fuera de muestra (cand ${evalCandTest.scoreCompuesto} vs base ${evalBaseTest.scoreCompuesto}); se mantienen pesos base.`,
        metricasOutOfSample: {
            base: evalBaseTest,
            calibrado: evalCandTest,
            mejoraScore,
            mejoraBrierGol,
            mejoraLLGol
        },
        pesos: validadoWalkForward ? mejor : { ...PESOS_DEFAULT, factoresLiga: {} },
        pesosCandidatos: mejor
    };

    if (guardarArchivo) guardarCalibracionArchivo(resultado);
    return resultado;
}

function guardarCalibracionArchivo(obj) {
    try {
        if (!obj?.validadoWalkForward) {
            const previo = cargarCalibracionArchivo();
            if (previo?.validadoWalkForward) return;
        }
        fs.writeFileSync(RUTA_CALIBRACION, JSON.stringify(obj, null, 2), 'utf8');
        cacheArchivo = { ts: Date.now(), data: obj };
        if (!process.env.NODE_TEST_CONTEXT) {
            try { require('./firebase_sync').syncSistema('calibracion_vivo', obj); } catch (_) {}
        }
    } catch (e) {}
}

function cargarCalibracionArchivo() {
    if (cacheArchivo.data && (Date.now() - cacheArchivo.ts) < 60 * 1000) {
        return cacheArchivo.data;
    }
    try {
        if (fs.existsSync(RUTA_CALIBRACION)) {
            const parsed = JSON.parse(fs.readFileSync(RUTA_CALIBRACION, 'utf8'));
            cacheArchivo = { ts: Date.now(), data: parsed };
            return parsed;
        }
    } catch (e) {}
    return null;
}

function obtenerPesosActivos() {
    if (process.env.NODE_TEST_CONTEXT) return PESOS_DEFAULT;
    const cal = cargarCalibracionArchivo();
    if (cal && cal.validadoWalkForward && cal.pesos) {
        return {
            pesoSot: Number(cal.pesos.pesoSot) || PESOS_DEFAULT.pesoSot,
            pesoNoArco: Number(cal.pesos.pesoNoArco) || PESOS_DEFAULT.pesoNoArco,
            pesoCorner: Number(cal.pesos.pesoCorner) || PESOS_DEFAULT.pesoCorner,
            kPrior: Number(cal.pesos.kPrior) || PESOS_DEFAULT.kPrior,
            factorRitmoGlobal: Number(cal.pesos.factorRitmoGlobal) || 1.0,
            factoresLiga: cal.pesos.factoresLiga || {},
            calibrado: true
        };
    }
    return { ...PESOS_DEFAULT, calibrado: false };
}

let cacheAutoGating = { ts: 0, data: null };

function bucketMercadoVivo(clave, mercadoTxt = '') {
    const c = String(clave || '').toUpperCase().trim();
    if (c) {
        if (c.startsWith('HT_OVER')) return 'HT_OVER';
        if (c.startsWith('HT_')) return 'HT_1X2';
        if (c.startsWith('OVER_')) return 'OVER';
        if (c.startsWith('UNDER_')) return 'UNDER';
        if (c === '1X' || c === 'X2') return 'DOBLE_OP';
        if (c.startsWith('DNB_')) return 'DNB';
        if (c === 'E') return 'EMPATE';
        if (c === 'L' || c === 'V') return '1X2';
        if (c.startsWith('BTTS')) return 'BTTS';
        if (c.startsWith('PROX_GOL')) return 'PROX_GOL';
    }
    const m = String(mercadoTxt || '').toLowerCase();
    if (!m) return null;
    if (m.includes('1er tiempo') || m.includes('(1t)')) return m.includes('más de') ? 'HT_OVER' : 'HT_1X2';
    if (m.includes('más de')) return 'OVER';
    if (m.includes('menos de')) return 'UNDER';
    if (m.includes('doble oportunidad') || m.includes('1x') || m.includes('x2')) return 'DOBLE_OP';
    if (m.includes('sin empate') || m.includes('dnb')) return 'DNB';
    if (m.startsWith('empate')) return 'EMPATE';
    if (m.includes('ambos')) return 'BTTS';
    if (m.includes('próximo gol')) return 'PROX_GOL';
    if (m.includes('1x2') || m.includes('ganador')) return '1X2';
    return null;
}

function franjaMinutoVivo(minuto) {
    const m = Number(minuto) || 0;
    if (m < 22) return 'F15_21';
    if (m < 35) return 'F22_34';
    if (m < 50) return 'F35_49';
    if (m < 70) return 'F50_69';
    return 'F70_89';
}

function obtenerAutoGatingMercadoMinuto(dbOverride = null, opts = {}) {
    const neutro = {
        celdas: {},
        evaluar: () => ({ deltaUmbral: 0, bonoScore: 0, vetado: false, tasaBayes: 0.72, n: 0 })
    };
    if (process.env.NODE_TEST_CONTEXT && !dbOverride) return neutro;
    if (!dbOverride && opts?.desde === undefined && cacheAutoGating.data && (Date.now() - cacheAutoGating.ts) < 60 * 1000) {
        return cacheAutoGating.data;
    }

    let db = dbOverride;
    if (!db) {
        try { db = require('../base_datos_quant').obtenerDB(); } catch (_) { return neutro; }
    }
    if (!db) return neutro;

    let desdeFecha = opts?.desde;
    if (desdeFecha === undefined) {
        if (dbOverride) {
            desdeFecha = null;
        } else {
            try { desdeFecha = require('./backtest_roi').FECHA_REINICIO_HISTORIAL || null; } catch (_) { desdeFecha = null; }
        }
    }
    const filtroIa = desdeFecha ? ` AND COALESCE(fecha_analisis, fecha) >= ?` : '';
    const filtroObs = desdeFecha ? ` AND fecha >= ?` : '';
    const paramsFecha = desdeFecha ? [desdeFecha] : [];

    const vistos = new Set();
    const celdasRaw = {};
    const registrarMuestra = (pid, bucket, franja, gano) => {
        if (!pid || !bucket || !franja) return;
        const kUnico = `${pid}|${bucket}|${franja}`;
        if (vistos.has(kUnico)) return;
        vistos.add(kUnico);
        const kCelda = `${bucket}|${franja}`;
        if (!celdasRaw[kCelda]) celdasRaw[kCelda] = { g: 0, n: 0 };
        celdasRaw[kCelda].n += 1;
        celdasRaw[kCelda].g += gano ? 1 : 0;
    };

    try {
        const rowsIa = db.prepare(`
            SELECT partido_id, minuto, mercado, acierto, metadata_json
            FROM predicciones_ia
            WHERE y_real IS NOT NULL AND aprobado = 1 AND acierto IN (0, 1) AND mercado IS NOT NULL${filtroIa}
            ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
        `).all(...paramsFecha);
        for (const r of rowsIa) {
            let cl = null;
            if (r.metadata_json) {
                try { cl = JSON.parse(r.metadata_json)?.claveJugada || null; } catch (_) {}
            }
            const bucket = bucketMercadoVivo(cl, r.mercado);
            const franja = franjaMinutoVivo(r.minuto);
            registrarMuestra(String(r.partido_id), bucket, franja, Number(r.acierto) === 1);
        }
    } catch (_) {}

    try {
        const rowsObs = db.prepare(`
            SELECT partido_id, minuto, jugada_clave, jugada_mercado, acierto_jugada
            FROM observaciones_vivo
            WHERE cerrado = 1 AND acierto_jugada IN (0, 1) AND (jugada_clave IS NOT NULL OR jugada_mercado IS NOT NULL)${filtroObs}
            ORDER BY fecha ASC, minuto ASC
        `).all(...paramsFecha);
        for (const r of rowsObs) {
            const bucket = bucketMercadoVivo(r.jugada_clave, r.jugada_mercado);
            const franja = franjaMinutoVivo(r.minuto);
            registrarMuestra(String(r.partido_id), bucket, franja, Number(r.acierto_jugada) === 1);
        }
    } catch (_) {}

    // Contracción Beta-Binomial neutra para cuotas de valor (prior m=6 alrededor de p0=0.58)
    const mPrior = 6;
    const p0 = 0.58;
    const celdas = {};
    for (const [k, st] of Object.entries(celdasRaw)) {
        const pBayes = (st.g + mPrior * p0) / (st.n + mPrior);
        const tasaEmp = st.g / Math.max(st.n, 1);
        let deltaUmbral = 0;
        if (st.n >= 5 && pBayes < 0.50) {
            deltaUmbral = +clamp((0.52 - pBayes) * 0.30, 0.01, 0.05).toFixed(4);
        } else if (st.n >= 6 && pBayes >= 0.64) {
            deltaUmbral = -clamp((pBayes - 0.62) * 0.15, 0, 0.025).toFixed(4);
        }
        const bonoScore = st.n >= 4
            ? +clamp((pBayes - p0) * 0.16, -0.04, 0.035).toFixed(4)
            : 0;
        const vetado = Boolean(st.n >= 10 && tasaEmp < 0.35 && pBayes < 0.45);
        celdas[k] = {
            n: st.n,
            g: st.g,
            tasaEmpirica: +tasaEmp.toFixed(4),
            tasaBayes: +pBayes.toFixed(4),
            deltaUmbral,
            bonoScore,
            vetado
        };
    }

    const res = {
        celdas,
        evaluar(clave, minuto, mercadoTxt = '') {
            const bucket = bucketMercadoVivo(clave, mercadoTxt);
            const franja = franjaMinutoVivo(minuto);
            const st = (bucket && franja) ? celdas[`${bucket}|${franja}`] : null;
            if (!st) return { bucket, franja, deltaUmbral: 0, bonoScore: 0, vetado: false, tasaBayes: p0, n: 0 };
            return { bucket, franja, ...st };
        }
    };
    if (!dbOverride) cacheAutoGating = { ts: Date.now(), data: res };
    return res;
}

if (require.main === module) {
    const res = calibrarPesosWalkForward(null, { guardarArchivo: true });
    console.log(JSON.stringify(res, null, 2));
}

module.exports = {
    RUTA_CALIBRACION,
    PESOS_DEFAULT,
    predecirMuestraConPesos,
    evaluarPesos,
    extraerMuestrasCalibracion,
    calibrarPesosWalkForward,
    cargarCalibracionArchivo,
    obtenerPesosActivos,
    bucketMercadoVivo,
    franjaMinutoVivo,
    obtenerAutoGatingMercadoMinuto
};
