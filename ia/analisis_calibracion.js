/**
 * ANÁLISIS FORENSE DE LA PRECISIÓN · `node ia/analisis_calibracion.js`
 *
 * Responde con datos, no con relato, a: "¿en base a qué es tan acertivo?".
 * Sobre el MISMO holdout intacto del gate:
 *   1) Diferencia PAREADA de log-loss modelo vs Pinnacle con IC95 (¿es la
 *      desventaja real o ruido?).
 *   2) Curva de CALIBRACIÓN por deciles de probabilidad: probabilidad predicha
 *      vs frecuencia observada, para el modelo y para el mercado.
 *   3) Análisis de DISCREPANCIA: cuando el modelo más se aparta del mercado,
 *      ¿quién tiene razón? Aquí es donde un "prodigio" tendría que aparecer.
 *   4) Desglose por liga y por temporada.
 *   5) Yield por tramos de EV.
 *
 * No modifica ningún parámetro ni el gate. Solo lectura + cálculo.
 */
const U = require('./util');
const FS = require('./feature_store');
const ML = require('./modelo_ml');
const E = require('./entrenar');
const P = require('./parametros');
const { IA } = require('./config');
const path = require('path');

const f4 = v => Number.isFinite(v) ? +v.toFixed(4) : null;
const pct = v => Number.isFinite(v) ? +(v * 100).toFixed(2) : null;

function ejecutar() {
    const cand = P.leerCandidato();
    const cfg = cand.config;
    if (!cfg) throw new Error('No hay configuración entrenada. Ejecutá `node ia/entrenar.js` primero.');

    const { partidos } = FS.construirFeatureStore({ ventana: cfg.ventana, forzar: false });
    const oos = E.oosDC(partidos, {
        halflifeDias: cfg.halflifeDias, l2: cfg.l2DC, iteraciones: cfg.iteracionesDC
    });

    // Reconstruye EXACTAMENTE las predicciones del Stage E del gate.
    // (pesoCuantico=0 en el modelo entrenado => pFinal = pML)
    const filas = [];
    for (const temp of E.TEMP_HOLDOUT) {
        const train = E.filasML(partidos, oos.preds, temp);
        const test = E.filasML(partidos, oos.preds, null, temp);
        if (!test.length) continue;
        const modelo = ML.entrenar(train, { lr: cfg.lrML, epocas: cfg.epocasML, l2: cfg.l2ML });
        for (const f of test) {
            const p = U.normalizar(ML.predecir(modelo, f.x));
            filas.push({
                temp, liga: f.p.liga, y: f.y, p,
                pin: E.pCierre(f.p), ap: E.pApertura(f.p),
                cuotas: f.p.cuotasApertura
            });
        }
    }

    const conPin = filas.filter(r => r.pin);
    const ll = (preds, ys) => U.logLoss(preds, ys);

    // ---- 1) Diferencia PAREADA (cada partido es su propio control) ----
    const d = conPin.map(r => (-Math.log(Math.max(r.p[r.y], 1e-9))) - (-Math.log(Math.max(r.pin[r.y], 1e-9))));
    const mediaD = U.media(d);
    const seD = U.desviacion(d) / Math.sqrt(d.length);
    const ic = [mediaD - 1.96 * seD, mediaD + 1.96 * seD];
    const peores = d.filter(x => x > 0).length;

    // ---- 2) Calibración por deciles de la probabilidad máxima ----
    function curva(campo) {
        const buckets = Array.from({ length: 10 }, () => ({ n: 0, sumP: 0, aciertos: 0 }));
        for (const r of filas) {
            const v = r[campo];
            if (!v) continue;
            const k = Math.max(...[0, 1, 2].map(i => v[i]));
            const idx = Math.max(0, Math.min(9, Math.floor(k * 10)));
            const b = buckets[idx];
            b.n++; b.sumP += k;
            if (v.indexOf(k) === r.y) b.aciertos++;
        }
        return buckets.map((b, i) => ({
            tramo: `${i * 10}-${(i + 1) * 10}%`,
            n: b.n,
            predichaPct: b.n ? pct(b.sumP / b.n) : null,
            observadaPct: b.n ? pct(b.aciertos / b.n) : null,
            sesgoPp: b.n ? +(pct(b.sumP / b.n) - pct(b.aciertos / b.n)).toFixed(2) : null
        })).filter(b => b.n > 0);
    }

    // ---- 3) Discrepancia: ¿quién gana cuando el modelo disiente? ----
    const disc = conPin.map(r => ({
        r, delta: Math.max(...[0, 1, 2].map(k => Math.abs(r.p[k] - r.pin[k])))
    })).sort((a, b) => b.delta - a.delta);
    const grupos = [
        { nombre: 'Mayor discrepancia (20%)', xs: disc.slice(0, Math.floor(disc.length * 0.2)) },
        { nombre: 'Discrepancia media (60%)', xs: disc.slice(Math.floor(disc.length * 0.2), Math.floor(disc.length * 0.8)) },
        { nombre: 'Menor discrepancia (20%)', xs: disc.slice(Math.floor(disc.length * 0.8)) }
    ].map(g => ({
        nombre: g.nombre,
        n: g.xs.length,
        deltaMedio: +(U.media(g.xs.map(x => x.delta)) * 100).toFixed(2),
        logLossModelo: f4(ll(g.xs.map(x => x.r.p), g.xs.map(x => x.r.y))),
        logLossPinnacle: f4(ll(g.xs.map(x => x.r.pin), g.xs.map(x => x.r.y))),
        ventajaModeloPp: +(100 * (ll(g.xs.map(x => x.r.pin), g.xs.map(x => x.r.y)) - ll(g.xs.map(x => x.r.p), g.xs.map(x => x.r.y)))).toFixed(3)
    }));

    // ---- 4) Por liga ----
    const porLiga = {};
    for (const r of conPin) {
        (porLiga[r.liga] ||= []).push(r);
    }
    const ligas = Object.entries(porLiga).map(([liga, xs]) => ({
        liga, n: xs.length,
        logLossModelo: f4(ll(xs.map(x => x.p), xs.map(x => x.y))),
        logLossPinnacle: f4(ll(xs.map(x => x.pin), xs.map(x => x.y))),
        brierModelo: f4(U.brier(xs.map(x => x.p), xs.map(x => x.y))),
        brierPinnacle: f4(U.brier(xs.map(x => x.pin), xs.map(x => x.y)))
    })).sort((a, b) => a.liga.localeCompare(b.liga));

    // ---- 5) Yield por tramo de EV ----
    const evTramos = [
        { nombre: 'EV < 0', lo: -Infinity, hi: 0 },
        { nombre: 'EV 0-3%', lo: 0, hi: 0.03 },
        { nombre: 'EV 3-10%', lo: 0.03, hi: 0.10 },
        { nombre: 'EV >= 10%', lo: 0.10, hi: Infinity }
    ].map(t => {
        const ret = [];
        for (const r of filas) {
            const c = r.cuotas;
            if (!c || !c.H || !c.D || !c.A) continue;
            const arr = [c.H, c.D, c.A];
            let best = -Infinity, k = -1;
            for (let i = 0; i < 3; i++) { const ev = r.p[i] * arr[i] - 1; if (ev > best) { best = ev; k = i; } }
            if (best >= t.lo && best < t.hi) ret.push((r.y === k ? arr[k] - 1 : -1) * 100);
        }
        return {
            tramo: t.nombre, n: ret.length,
            yieldPct: ret.length ? +U.media(ret).toFixed(2) : null,
            ic95: ret.length > 1 ? U.ic95(ret) : null
        };
    });

    const out = {
        generadoEn: new Date().toISOString(),
        nTotal: filas.length,
        nConCuotaCierre: conPin.length,
        diferenciaPareada: {
            media: f4(mediaD), errorEstandar: f4(seD), ic95: ic.map(f4),
            interpretacion: ic[0] > 0 ? 'El modelo es PEOR que Pinnacle con significancia estadística'
                : ic[1] < 0 ? 'El modelo es MEJOR que Pinnacle con significancia estadística'
                    : 'NO hay diferencia estadísticamente significativa: empate técnico con el mercado',
            partidosDondeModeloPeor: peores, pctDondeModeloPeor: pct(peores / d.length)
        },
        calibracionModelo: curva('p'),
        calibracionPinnacle: curva('pin'),
        discrepancia: grupos,
        porLiga: ligas,
        yieldPorEV: evTramos,
        logLossGlobal: {
            modelo: f4(ll(conPin.map(r => r.p), conPin.map(r => r.y))),
            pinnacle: f4(ll(conPin.map(r => r.pin), conPin.map(r => r.y))),
            apertura: f4(ll(filas.filter(r => r.ap).map(r => r.ap), filas.filter(r => r.ap).map(r => r.y)))
        }
    };
    U.escribirJSON(path.join(IA, 'analisis_calibracion.json'), out);
    return out;
}

function imprimir(o) {
    console.log('\n===== ANÁLISIS FORENSE DE PRECISIÓN (holdout intacto) =====');
    console.log(`n=${o.nTotal} · con cuota de cierre=${o.nConCuotaCierre}`);
    console.log(`log-loss: modelo ${o.logLossGlobal.modelo} | Pinnacle ${o.logLossGlobal.pinnacle} | apertura ${o.logLossGlobal.apertura}`);
    const d = o.diferenciaPareada;
    console.log(`\n1) DIFERENCIA PAREADA modelo - Pinnacle: ${d.media}  IC95 [${d.ic95.join(', ')}]`);
    console.log(`   ${d.interpretacion}`);
    console.log(`   El modelo es peor en ${d.pctDondeModeloPeor}% de los partidos.`);

    console.log('\n2) CURVA DE CALIBRACIÓN (prob. del favorito predicha vs observada)');
    console.log('   Tramo     | modelo pred/obs (sesgo)      | Pinnacle pred/obs (sesgo)');
    const cm = o.calibracionModelo, cp = o.calibracionPinnacle;
    for (let i = 0; i < Math.max(cm.length, cp.length); i++) {
        const a = cm[i], b = cp[i];
        const fmt = x => x ? `${String(x.predichaPct).padStart(5)}/${String(x.observadaPct).padStart(5)} (${x.sesgoPp > 0 ? '+' : ''}${x.sesgoPp}) n=${x.n}` : '—';
        console.log(`   ${(a?.tramo || b?.tramo || '').padEnd(10)} | ${fmt(a).padEnd(30)} | ${fmt(b)}`);
    }

    console.log('\n3) ¿QUIÉN ACIERTA CUANDO EL MODELO DISIENTE DEL MERCADO?');
    for (const g of o.discrepancia)
        console.log(`   ${g.nombre.padEnd(26)} n=${String(g.n).padStart(4)} Δ=${String(g.deltaMedio).padStart(5)}pp | LL modelo ${g.logLossModelo} vs Pinnacle ${g.logLossPinnacle} | ventaja modelo ${g.ventajaModeloPp > 0 ? '+' : ''}${g.ventajaModeloPp}pp`);

    console.log('\n4) POR LIGA (log-loss modelo / Pinnacle)');
    for (const l of o.porLiga)
        console.log(`   ${l.liga.padEnd(5)} n=${String(l.n).padStart(4)}  ${l.logLossModelo} / ${l.logLossPinnacle}   Brier ${l.brierModelo} / ${l.brierPinnacle}`);

    console.log('\n5) YIELD POR TRAMO DE EV');
    for (const t of o.yieldPorEV)
        console.log(`   ${t.tramo.padEnd(12)} n=${String(t.n).padStart(4)}  yield ${t.yieldPct}%  IC95 ${t.ic95 ? '[' + t.ic95.join(', ') + ']' : 'n/d'}`);
    console.log(`\nInforme: ${path.join(IA, 'analisis_calibracion.json')}\n`);
}

if (require.main === module) imprimir(ejecutar());
module.exports = { ejecutar, imprimir };
