'use strict';

/**
 * EXPERIMENTO DE CONTEXTO PRE-PARTIDO
 * ==================================
 * ¿Cuánto aportan H2H, casa/fuera, tabla y congestión sobre el modelo actual?
 *
 * - Usa el feature store existente (DC + cuotas de apertura + forma + descanso).
 * - Agrega features de contexto calculadas SOLO con partidos anteriores.
 * - Entrena una regresión logística multinomial walk-forward por temporada.
 * - Compara: DC, mercado apertura, ML base y ML + contexto.
 * - Mide log-loss/Brier y una política de apuestas con EV>=3% + CLV.
 *
 * Uso: node ia/experimento_contexto.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('./util');
const FS = require('./feature_store');
const ENTRENAR = require('./entrenar');
const ML = require('./modelo_ml');

const UMBRAL_EV = 0.03;
const EPOCAS = Number(process.env.EXP_EPOCAS) > 0 ? Number(process.env.EXP_EPOCAS) : 140;
const MS_DIA = 86400000;

const NOMBRES_CTX = [
    'h2hPtsL', 'h2hGdL',
    'homePpgL', 'homeGfL', 'homeGaL',
    'awayPpgV', 'awayGfV', 'awayGaV',
    'rankL', 'rankV', 'ptsDiff', 'gdDiff',
    'congL', 'congV'
];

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

function claveH2H(liga, a, b) {
    const [x, y] = [String(a), String(b)].sort();
    return `${liga}|${x}|${y}`;
}

function claveEq(liga, equipo) {
    return `${liga}|${equipo}`;
}

function promedio(s, k) {
    return s && s.pj > 0 ? s[k] / s.pj : null;
}

function calcularContexto(partidos) {
    const hist = new Map();      // liga|equipo -> {home:{pj,pts,gf,ga}, away:{...}, fechas:[]}
    const h2h = new Map();       // liga|a|b -> [{local,visita,hg,ag,fecha}]
    const tablas = new Map();    // liga -> Map(equipo -> {pts,gf,ga})
    const ctx = new Map();       // indice -> [features]
    const fechas = [...new Set(partidos.map(p => p.fechaISO))].sort();

    const estadoEq = (liga, equipo) => {
        const k = claveEq(liga, equipo);
        if (!hist.has(k)) hist.set(k, {
            home: { pj: 0, pts: 0, gf: 0, ga: 0 },
            away: { pj: 0, pts: 0, gf: 0, ga: 0 },
            fechas: []
        });
        return hist.get(k);
    };

    const tablaLiga = (liga) => {
        if (!tablas.has(liga)) tablas.set(liga, new Map());
        return tablas.get(liga);
    };

    for (const fechaISO of fechas) {
        const grupo = partidos.filter(p => p.fechaISO === fechaISO);
        // 1) Calcular features con el estado ANTERIOR a la jornada.
        for (const p of grupo) {
            const liga = p.liga;
            const L = p.local, V = p.visita;
            const eL = estadoEq(liga, L);
            const eV = estadoEq(liga, V);

            const prevH2H = (h2h.get(claveH2H(liga, L, V)) || []).slice(-3);
            let ptsL = 0, gdL = 0;
            for (const m of prevH2H) {
                const esL = String(m.local) === String(L);
                const gf = esL ? m.hg : m.ag;
                const ga = esL ? m.ag : m.hg;
                ptsL += gf > ga ? 3 : (gf === ga ? 1 : 0);
                gdL += gf - ga;
            }
            if (prevH2H.length) { ptsL /= prevH2H.length; gdL /= prevH2H.length; }
            else { ptsL = 1; gdL = 0; }

            const tabla = tablaLiga(liga);
            const filasTabla = [...tabla.entries()].map(([equipo, s]) => ({
                equipo, pts: s.pts, gd: s.gf - s.ga, gf: s.gf
            })).sort((a, b) => (b.pts - a.pts) || (b.gd - a.gd) || (b.gf - a.gf));
            const rank = (eq) => {
                const i = filasTabla.findIndex(x => x.equipo === eq);
                return i >= 0 ? i + 1 : 10;
            };
            const stL = tabla.get(L) || { pts: 0, gf: 0, ga: 0 };
            const stV = tabla.get(V) || { pts: 0, gf: 0, ga: 0 };

            const cong = (equipo) => {
                const e = hist.get(claveEq(liga, equipo));
                if (!e) return 0;
                const t = p.fecha.getTime();
                return e.fechas.filter(f => f < t && (t - f) <= 14 * MS_DIA).length;
            };

            const pend = (s) => s ? s.pj : 0;
            const homePpg = pend(eL.home) >= 1 ? eL.home.pts / eL.home.pj : 1.0;
            const homeGf = pend(eL.home) >= 1 ? eL.home.gf / eL.home.pj : 1.25;
            const homeGa = pend(eL.home) >= 1 ? eL.home.ga / eL.home.pj : 1.25;
            const awayPpg = pend(eV.away) >= 1 ? eV.away.pts / eV.away.pj : 1.0;
            const awayGf = pend(eV.away) >= 1 ? eV.away.gf / eV.away.pj : 1.25;
            const awayGa = pend(eV.away) >= 1 ? eV.away.ga / eV.away.pj : 1.25;

            ctx.set(p.orden, [
                +ptsL.toFixed(4), +gdL.toFixed(4),
                +homePpg.toFixed(4), +homeGf.toFixed(4), +homeGa.toFixed(4),
                +awayPpg.toFixed(4), +awayGf.toFixed(4), +awayGa.toFixed(4),
                rank(L), rank(V),
                stL.pts - stV.pts,
                (stL.gf - stL.ga) - (stV.gf - stV.ga),
                cong(L), cong(V)
            ]);
        }

        // 2) Actualizar historiales recién después de calcular toda la jornada.
        for (const p of grupo) {
            const liga = p.liga, L = p.local, V = p.visita;
            const eL = estadoEq(liga, L), eV = estadoEq(liga, V);
            const ptsL = p.hg > p.ag ? 3 : (p.hg === p.ag ? 1 : 0);
            const ptsV = p.ag > p.hg ? 3 : (p.ag === p.hg ? 1 : 0);

            eL.home.pj++; eL.home.pts += ptsL; eL.home.gf += p.hg; eL.home.ga += p.ag;
            eV.away.pj++; eV.away.pts += ptsV; eV.away.gf += p.ag; eV.away.ga += p.hg;
            eL.fechas.push(p.fecha.getTime()); eV.fechas.push(p.fecha.getTime());

            const kH = claveH2H(liga, L, V);
            if (!h2h.has(kH)) h2h.set(kH, []);
            const arrH = h2h.get(kH);
            arrH.push({ local: L, visita: V, hg: p.hg, ag: p.ag, fecha: p.fecha.getTime() });
            if (arrH.length > 5) arrH.shift();

            const tabla = tablaLiga(liga);
            const aL = tabla.get(L) || { pts: 0, gf: 0, ga: 0 };
            const aV = tabla.get(V) || { pts: 0, gf: 0, ga: 0 };
            tabla.set(L, { pts: aL.pts + ptsL, gf: aL.gf + p.hg, ga: aL.ga + p.ag });
            tabla.set(V, { pts: aV.pts + ptsV, gf: aV.gf + p.ag, ga: aV.ga + p.hg });
        }
    }

    return ctx;
}

function evaluar(nombre, filas, getP) {
    const P = [], Y = [], rets = [], clvs = [];
    let aciertos = 0, apuestas = 0, bate = 0;

    for (const f of filas) {
        const p = getP(f);
        if (!p) continue;
        const pc = pCierre(f.r.p);
        if (pc) { P.push(p); Y.push(f.r.y); }

        const cuotas = pCuotasApertura(f.r.p);
        if (!cuotas) continue;
        let k = -1, evMax = -Infinity;
        for (let i = 0; i < 3; i++) {
            const ev = p[i] * cuotas[i] - 1;
            if (ev > evMax) { evMax = ev; k = i; }
        }
        if (evMax < UMBRAL_EV) continue;
        apuestas++;
        const gano = f.r.y === k;
        if (gano) aciertos++;
        rets.push(gano ? cuotas[k] - 1 : -1);
        const cc = f.r.p.cierrePinnacle;
        const cierre = cc ? (k === 0 ? cc.H : k === 1 ? cc.D : cc.A) : null;
        if (Number(cierre) > 1.01) {
            const clv = (cuotas[k] / Number(cierre) - 1) * 100;
            clvs.push(clv);
            if (clv > 0) bate++;
        }
    }

    const media = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
    const ic = U.ic95(rets.map(x => x * 100));
    return {
        nombre,
        n: P.length,
        logLoss: P.length ? +U.logLoss(P, Y).toFixed(5) : null,
        brier: P.length ? +U.brier(P, Y).toFixed(5) : null,
        apuestas,
        aciertoPct: apuestas ? +((aciertos / apuestas) * 100).toFixed(2) : null,
        yieldPct: rets.length ? +((media(rets) * 100)).toFixed(2) : null,
        yieldIC95: ic.map(v => Number.isFinite(v) ? +v.toFixed(2) : null),
        clvMedioPct: clvs.length ? +media(clvs).toFixed(2) : null,
        bateCierrePct: clvs.length ? +((bate / clvs.length) * 100).toFixed(1) : null
    };
}

function main() {
    const dbTemp = path.join(os.tmpdir(), `feature_store_exp_${process.pid}.sqlite`);
    const { partidos } = FS.construirFeatureStore({ forzar: false, dbPath: dbTemp });
    const cfg = { halflifeDias: 730, l2: 0.02, iteraciones: 260 };
    const { preds } = ENTRENAR.oosDC(partidos, cfg);
    const ctx = calcularContexto(partidos);

    const filas = [];
    for (const p of partidos) {
        const pred = preds.get(ENTRENAR.clave(p));
        if (!pred) continue;
        const extra = ctx.get(p.orden);
        if (!extra) continue;
        const xBase = ML.vector(p, pred);
        filas.push({
            r: { p, y: p.y, pred },
            xBase,
            xCtx: [...xBase, ...extra]
        });
    }

    const temps = [...new Set(filas.map(f => String(f.r.p.temp)))].sort();
    const salida = [];
    for (let i = 1; i < temps.length; i++) {
        const target = temps[i];
        const train = filas.filter(f => String(f.r.p.temp) < target);
        const test = filas.filter(f => String(f.r.p.temp) === target);
        if (train.length < 300 || test.length < 30) continue;

        const mBase = ML.entrenar(train.map(f => ({ x: f.xBase, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });
        const mCtx = ML.entrenar(train.map(f => ({ x: f.xCtx, y: f.r.y })), { lr: 0.15, epocas: EPOCAS, l2: 0.0005 });

        for (const f of test) {
            salida.push({
                ...f,
                pBase: ML.predecir(mBase, f.xBase),
                pCtx: ML.predecir(mCtx, f.xCtx)
            });
        }
        console.log(`[experimento] ${target}: train=${train.length} test=${test.length} base=${mBase?.logLossCalibracion?.toFixed(4)} ctx=${mCtx?.logLossCalibracion?.toFixed(4)}`);
    }

    const resultados = [
        evaluar('DC fundamental', salida, f => f.r.pred.p),
        evaluar('Mercado apertura', salida, f => pApertura(f.r.p)),
        evaluar('ML base', salida, f => f.pBase),
        evaluar('ML + contexto', salida, f => f.pCtx),
        evaluar('ML contexto + mercado 50/50', salida, f => {
            const a = f.pCtx, b = pApertura(f.r.p);
            return b ? ML.mezclar(a, b, 0.5) : a;
        })
    ];

    // Benchmark de cierre sobre las mismas filas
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
        partidos: partidos.length,
        filasEvaluadas: salida.length,
        epocas: EPOCAS,
        featuresContexto: NOMBRES_CTX,
        resultados
    };
    fs.writeFileSync(path.join(__dirname, 'experimento_contexto.json'), JSON.stringify(out, null, 2), 'utf8');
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

module.exports = { main, calcularContexto, evaluar, NOMBRES_CTX };
