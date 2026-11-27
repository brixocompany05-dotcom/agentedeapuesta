'use strict';

/**
 * EXPERIMENTO xG REAL (FOTMOB) + CONTEXTO
 * =======================================
 * Une el backfill de FotMob (xG, tiros, bajas, árbitro) con el feature store
 * pre-partido y mide si el xG real mejora el log-loss frente a:
 *  - ML base (DC + cuotas + forma + descanso)
 *  - ML + contexto
 *  - mercado
 *
 * Regla anti-lookahead: el xG del partido actual NUNCA se usa para ese partido.
 * Solo alimenta el historial de los partidos siguientes.
 *
 * Uso: node ia/experimento_xg.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('./util');
const FS = require('./feature_store');
const ENTRENAR = require('./entrenar');
const ML = require('./modelo_ml');
const { coincideNombre } = require('./vivo/espn_cliente');
const { calcularContexto, evaluar } = require('./experimento_contexto');

const UMBRAL_EV = 0.03;
const EPOCAS = Number(process.env.EXP_EPOCAS) > 0 ? Number(process.env.EXP_EPOCAS) : 160;
const TEST_TEMP = String(process.env.EXP_TEST_TEMP || '2627');
// Vacío = las 5 ligas. Ej: EXP_LIGA=I1 para Serie A.
const LIGA = process.env.EXP_LIGA ? String(process.env.EXP_LIGA).trim() : null;
const RUTA_FOTMOB = path.join(__dirname, '..', 'backtest', 'datos', 'fotmob_top5.json');
const MS_DIA = 86400000;

const LIGA_FOTMOB = {
    E0: ['ENG', 'Premier League'],
    SP1: ['ESP', 'LaLiga'],
    D1: ['GER', 'Bundesliga'],
    I1: ['ITA', 'Serie A'],
    F1: ['FRA', 'Ligue 1']
};

function pCierre(p) {
    const c = p?.cierrePinnacle;
    if (!c || !(c.H > 1 && c.D > 1 && c.A > 1)) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

function pApertura(p) {
    const f = p?.features;
    if (!f || !Number.isFinite(f.pL) || !Number.isFinite(f.pE) || !Number.isFinite(f.pV)) return null;
    return [f.pL, f.pE, f.pV];
}

function pCuotasApertura(p) {
    const c = p?.cuotasApertura;
    if (!c || !(c.H > 1.01 && c.D > 1.01 && c.A > 1.01)) return null;
    return [c.H, c.D, c.A];
}

function isoAdd(iso, dias) {
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
}

function construirMapaFotMob(fotmob) {
    const porFecha = new Map();
    for (const f of fotmob) {
        if (!f?.fechaISO || !f?.local || !f?.visitante) continue;
        if (!porFecha.has(f.fechaISO)) porFecha.set(f.fechaISO, []);
        porFecha.get(f.fechaISO).push(f);
    }
    return porFecha;
}

function buscarFotMob(p, porFecha) {
    const meta = LIGA_FOTMOB[p.liga];
    if (!meta) return null;
    const [pais, liga] = meta;
    const fechas = [p.fechaISO, isoAdd(p.fechaISO, -1), isoAdd(p.fechaISO, 1)];
    for (const fecha of fechas) {
        const lista = porFecha.get(fecha) || [];
        for (const f of lista) {
            if (String(f.pais).toUpperCase() !== pais) continue;
            if (String(f.liga).trim() !== liga) continue;
            if (!coincideNombre(f.local, p.local)) continue;
            if (!coincideNombre(f.visitante, p.visita)) continue;
            return f;
        }
    }
    return null;
}

function media(arr, def) {
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : def;
}

/** Barajado determinista para placebo (rompe la relación feature-resultado). */
function barajar(arr, seed = 12345) {
    const a = arr.slice();
    let s = seed >>> 0;
    for (let i = a.length - 1; i > 0; i--) {
        s = (s * 1664525 + 1013904223) >>> 0;
        const j = s % (i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

function construirFeaturesXg(partidos, mapa) {
    const hist = new Map(); // liga|equipo -> {xgFor:[], xgAg:[], bigFor:[], bigAg:[], box:[], n}
    const match = new Map(); // orden -> fotmob
    const features = new Map(); // orden -> {x:[...], nL,nV, tiene}

    const estado = (liga, equipo) => {
        const k = `${liga}|${equipo}`;
        if (!hist.has(k)) hist.set(k, { xgFor: [], xgAg: [], bigFor: [], bigAg: [], box: [], n: 0 });
        return hist.get(k);
    };

    const fechas = [...new Set(partidos.map(p => p.fechaISO))].sort();
    for (const fecha of fechas) {
        const grupo = partidos.filter(p => p.fechaISO === fecha);

        for (const p of grupo) {
            const f = buscarFotMob(p, mapa);
            if (f) match.set(p.orden, f);
            const eL = estado(p.liga, p.local);
            const eV = estado(p.liga, p.visita);
            const xgForL = media(eL.xgFor.slice(-5), 1.30);
            const xgAgL = media(eL.xgAg.slice(-5), 1.30);
            const xgForV = media(eV.xgFor.slice(-5), 1.30);
            const xgAgV = media(eV.xgAg.slice(-5), 1.30);
            const bigForL = media(eL.bigFor.slice(-5), 1.0);
            const bigForV = media(eV.bigFor.slice(-5), 1.0);
            const boxL = media(eL.box.slice(-5), 20);
            const boxV = media(eV.box.slice(-5), 20);
            const unavL = Array.isArray(f?.disponibles?.L) ? f.disponibles.L.length : 0;
            const unavV = Array.isArray(f?.disponibles?.V) ? f.disponibles.V.length : 0;
            const refYc = Number(f?.arbitro?.amarillasPorPartido) || 0;
            const refFouls = Number(f?.arbitro?.faltasPorPartido) || 0;

            features.set(p.orden, {
                x: [
                    +xgForL.toFixed(4), +xgAgL.toFixed(4), +xgForV.toFixed(4), +xgAgV.toFixed(4),
                    +(xgForL - xgAgV).toFixed(4), +(xgForV - xgAgL).toFixed(4),
                    +bigForL.toFixed(4), +bigForV.toFixed(4), +boxL.toFixed(2), +boxV.toFixed(2),
                    unavL, unavV, refYc, refFouls
                ],
                nL: eL.n,
                nV: eV.n,
                tiene: Boolean(f && f.xgL !== null && f.xgV !== null)
            });
        }

        // Actualizar historial recién después de la jornada.
        for (const p of grupo) {
            const f = match.get(p.orden);
            if (!f || f.xgL === null || f.xgV === null) continue;
            const eL = estado(p.liga, p.local);
            const eV = estado(p.liga, p.visita);
            eL.xgFor.push(Number(f.xgL)); eL.xgAg.push(Number(f.xgV));
            eV.xgFor.push(Number(f.xgV)); eV.xgAg.push(Number(f.xgL));
            eL.bigFor.push(Number(f.bigChancesL) || 0); eV.bigFor.push(Number(f.bigChancesV) || 0);
            eL.box.push(Number(f.touchesBoxL) || 0); eV.box.push(Number(f.touchesBoxV) || 0);
            eL.n++; eV.n++;
        }
    }

    return { features, match };
}

function main() {
    if (!fs.existsSync(RUTA_FOTMOB)) throw new Error(`Falta ${RUTA_FOTMOB}; corre ia/backfill_fotmob.js`);
    const fotmob = JSON.parse(fs.readFileSync(RUTA_FOTMOB, 'utf8'));
    const mapa = construirMapaFotMob(fotmob);

    const dbTemp = path.join(os.tmpdir(), `feature_store_xg_${process.pid}.sqlite`);
    const { partidos: todos } = FS.construirFeatureStore({ forzar: false, dbPath: dbTemp });
    const partidos = LIGA ? todos.filter(p => p.liga === LIGA) : todos;
    if (!partidos.length) throw new Error(`No hay partidos para liga=${LIGA}`);
    const cfg = { halflifeDias: 730, l2: 0.02, iteraciones: 260 };
    const { preds } = ENTRENAR.oosDC(partidos, cfg);
    const ctx = calcularContexto(partidos);
    const xg = construirFeaturesXg(partidos, mapa);

    const filas = [];
    let conMatch = 0;
    for (const p of partidos) {
        const pred = preds.get(ENTRENAR.clave(p));
        if (!pred) continue;
        const c = ctx.get(p.orden);
        const x = xg.features.get(p.orden);
        if (!c || !x) continue;
        if (x.tiene) conMatch++;
        if (!x.tiene || x.nL < 3 || x.nV < 3) continue;
        const xBase = ML.vector(p, pred);
        // Primeros 10: xG/tiros/área. Últimos 4: bajas y árbitro (posible ruido/fuga).
        const xgCore = x.x.slice(0, 10);
        filas.push({
            r: { p, y: p.y, pred },
            xBase,
            xCtx: [...xBase, ...c],
            xXgCore: [...xBase, ...c, ...xgCore],
            xXg: [...xBase, ...c, ...x.x]
        });
    }

    const train = filas.filter(f => String(f.r.p.temp) < TEST_TEMP);
    const test = filas.filter(f => String(f.r.p.temp) === TEST_TEMP);
    if (train.length < 200 || test.length < 30) {
        throw new Error(`Muestra insuficiente: train=${train.length} test=${test.length}`);
    }

    // Placebo: barajar SOLO bajas/árbitro (últimos 4 features de xXg).
    const extrasTrain = barajar(train.map(f => f.xXg.slice(-4)));
    train.forEach((f, i) => {
        f.xPlacebo = [...f.xXg.slice(0, -4), ...extrasTrain[i]];
    });
    const extrasTest = barajar(test.map(f => f.xXg.slice(-4)));
    test.forEach((f, i) => {
        f.xPlacebo = [...f.xXg.slice(0, -4), ...extrasTest[i]];
    });

    const mBase = ML.entrenar(train.map(f => ({ x: f.xBase, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });
    const mCtx = ML.entrenar(train.map(f => ({ x: f.xCtx, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });
    const mXgCore = ML.entrenar(train.map(f => ({ x: f.xXgCore, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });
    const mXg = ML.entrenar(train.map(f => ({ x: f.xXg, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });
    const mPlacebo = ML.entrenar(train.map(f => ({ x: f.xPlacebo, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });

    const salida = test.map(f => ({
        ...f,
        pBase: ML.predecir(mBase, f.xBase),
        pCtx: ML.predecir(mCtx, f.xCtx),
        pXgCore: ML.predecir(mXgCore, f.xXgCore),
        pXg: ML.predecir(mXg, f.xXg),
        pPlacebo: ML.predecir(mPlacebo, f.xPlacebo)
    }));

    const resultados = [
        evaluar('DC fundamental', salida, f => f.r.pred.p),
        evaluar('Mercado apertura', salida, f => pApertura(f.r.p)),
        evaluar('ML base', salida, f => f.pBase),
        evaluar('ML + contexto', salida, f => f.pCtx),
        evaluar('ML + contexto + xG (sin bajas/árbitro)', salida, f => f.pXgCore),
        evaluar('ML + contexto + xG', salida, f => f.pXg),
        evaluar('ML + xG placebo (bajas/árbitro barajados)', salida, f => f.pPlacebo),
        evaluar('ML xG core + mercado 50/50', salida, f => {
            const b = pApertura(f.r.p);
            return b ? ML.mezclar(f.pXgCore, b, 0.5) : f.pXgCore;
        }),
        evaluar('ML xG + mercado 50/50', salida, f => {
            const b = pApertura(f.r.p);
            return b ? ML.mezclar(f.pXg, b, 0.5) : f.pXg;
        })
    ];

    const Pc = [], Yc = [];
    for (const f of salida) {
        const pc = pCierre(f.r.p);
        if (pc) { Pc.push(pc); Yc.push(f.r.y); }
    }
    resultados.push({
        nombre: 'Mercado cierre (benchmark)',
        n: Pc.length,
        logLoss: Pc.length ? +U.logLoss(Pc, Yc).toFixed(5) : null,
        brier: Pc.length ? +U.brier(Pc, Yc).toFixed(5) : null,
        apuestas: 0,
        aciertoPct: null,
        yieldPct: null,
        yieldIC95: [null, null],
        clvMedioPct: null,
        bateCierrePct: null
    });

    const out = {
        generadoEn: new Date().toISOString(),
        liga: LIGA,
        fotmobPartidos: fotmob.length,
        partidosConXg: conMatch,
        filasConHistorial: filas.length,
        train: train.length,
        test: test.length,
        testTemp: TEST_TEMP,
        epocas: EPOCAS,
        resultados
    };
    const outPath = process.env.EXP_OUT
        ? path.resolve(process.env.EXP_OUT)
        : path.join(__dirname, LIGA ? `experimento_xg_${LIGA}.json` : 'experimento_xg.json');
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
    console.log(JSON.stringify(out, null, 2));
    try { fs.unlinkSync(dbTemp); } catch (_) {}
    return out;
}

if (require.main === module) {
    try { main(); } catch (e) {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    }
}

module.exports = { main, construirFeaturesXg, buscarFotMob };
