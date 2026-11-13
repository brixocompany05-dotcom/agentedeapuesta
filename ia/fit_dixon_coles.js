/**
 * AJUSTE POR MÁXIMA VEROSIMILITUD DEL MODELO DIXON-COLES
 * ======================================================
 * Sustituye TODAS las constantes quemadas del repo (rho=-0.11, lambda=1.25,
 * 0.55/0.45/0.14, factor_local=1.15, promedio_goles=2.45, K=0.03) por
 * parámetros ESTIMADOS de los 12.911 partidos reales.
 *
 * Modelo por liga:
 *   log λ_local     = mu + home + att[local] - def[visita]
 *   log λ_visitante = mu        + att[visita] - def[local]
 *   log P(x,y) = -λL + x·logλL - log(x!) - λV + y·logλV - log(y!) + log τ_DC(x,y,ρ)
 *
 *   τ_DC(0,0)=1-λLλVρ ; τ_DC(0,1)=1+λLρ ; τ_DC(1,0)=1+λVρ ; τ_DC(1,1)=1-ρ
 *
 * Objetivo: media PONDERADA (decaimiento temporal) del log-verosimilitud,
 *           menos regularización L2 sobre att/def.
 * Optimizador: AdaGrad (sin dependencias). ρ, mu y home también se estiman.
 * Identificabilidad: att y def se recentran cada iteración (mu absorbe la media).
 */

const { logGamma, clamp, finito, matrizDixonColes, joint6, normalizar, logLoss } = require('./util');
const { MAX_GOLES } = require('./config');

const INICIO = { mu: Math.log(1.30), home: 0.16, rho: -0.05 };
const LIMITES = {
    mu: [Math.log(0.55), Math.log(3.2)],
    home: [-0.55, 0.65],
    rho: [-0.30, 0.30],
    rating: [-1.6, 1.6]
};

function tauYDerivadas(x, y, lL, lV, rho) {
    if (x === 0 && y === 0) {
        const t = Math.max(1 - lL * lV * rho, 0.05);
        return { t, dlL: (-lL * lV * rho) / t, dlV: (-lL * lV * rho) / t, drho: (-lL * lV) / t };
    }
    if (x === 0 && y === 1) {
        const t = Math.max(1 + lL * rho, 0.05);
        return { t, dlL: (lL * rho) / t, dlV: 0, drho: (lL) / t };
    }
    if (x === 1 && y === 0) {
        const t = Math.max(1 + lV * rho, 0.05);
        return { t, dlL: 0, dlV: (lV * rho) / t, drho: (lV) / t };
    }
    if (x === 1 && y === 1) {
        const t = Math.max(1 - rho, 0.05);
        return { t, dlL: 0, dlV: 0, drho: (-1) / t };
    }
    return { t: 1, dlL: 0, dlV: 0, drho: 0 };
}

/**
 * Ajusta UNA liga.
 * @param {Array} filas Partidos con { fecha:Date, local, visita, hg, ag }
 * @param {Object} cfg { halflifeDias, l2, iteraciones }
 */
function ajustarLiga(filas, cfg = {}) {
    const halflife = Math.max(30, finito(cfg.halflifeDias, 365));
    const l2 = Math.max(0, finito(cfg.l2, 0.01));
    const iteraciones = Math.max(20, finito(cfg.iteraciones, 220));
    const lr = finito(cfg.lr, 0.18);

    const datos = (filas || []).filter(p =>
        p && p.fecha instanceof Date && !Number.isNaN(p.fecha.getTime()) &&
        Number.isFinite(p.hg) && Number.isFinite(p.ag) && p.local && p.visita
    );
    if (datos.length < 20) return null;

    const tRef = Math.max(...datos.map(p => p.fecha.getTime()));
    const pesos = datos.map(p => Math.pow(2, -(tRef - p.fecha.getTime()) / (halflife * 86400000)));
    const W = pesos.reduce((a, b) => a + b, 0) || 1;

    const equipos = new Set();
    datos.forEach(p => { equipos.add(p.local); equipos.add(p.visita); });
    const att = Object.create(null), def = Object.create(null);
    for (const e of equipos) { att[e] = 0; def[e] = 0; }

    let mu = INICIO.mu, home = INICIO.home, rho = INICIO.rho;
    const acc = Object.create(null);                 // AdaGrad
    const memo = () => ({ mu: 0, home: 0, rho: 0 });
    const acum = { mu: 0, home: 0, rho: 0 };
    const zero = o => { for (const k in o) o[k] = 0; };

    function grad() {
        const g = { mu: 0, home: 0, rho: 0 };
        const gAtt = Object.create(null), gDef = Object.create(null);
        for (const e of equipos) { gAtt[e] = 0; gDef[e] = 0; }

        for (let i = 0; i < datos.length; i++) {
            const p = datos[i], w = pesos[i] / W;
            const h = p.local, a = p.visita;
            const loglL = mu + home + att[h] - def[a];
            const loglV = mu + att[a] - def[h];
            const lL = clamp(Math.exp(loglL), 0.03, 9), lV = clamp(Math.exp(loglV), 0.03, 9);

            const t = tauYDerivadas(p.hg, p.ag, lL, lV, rho);
            const glL = p.hg - lL + t.dlL;      // d logP / d logλL
            const glV = p.ag - lV + t.dlV;      // d logP / d logλV

            g.mu   += w * (glL + glV);
            g.home += w * glL;
            g.rho  += w * t.drho;
            gAtt[h] += w * glL; gDef[a] -= w * glL;
            gAtt[a] += w * glV; gDef[h] -= w * glV;
        }
        // regularización L2 (escala independiente de n porque usamos media ponderada)
        for (const e of equipos) { gAtt[e] -= l2 * att[e]; gDef[e] -= l2 * def[e]; }
        g.rho -= l2 * 0.1 * rho;
        return { g, gAtt, gDef };
    }

    function paso(clave, valor, g, limite) {
        acum[clave] = (acum[clave] || 0) + g * g;
        const step = lr / Math.sqrt(acum[clave] + 1e-8);
        return clamp(valor + step * g, limite[0], limite[1]);
    }

    for (let it = 0; it < iteraciones; it++) {
        const { g, gAtt, gDef } = grad();
        mu = paso('mu', mu, g.mu, LIMITES.mu);
        home = paso('home', home, g.home, LIMITES.home);
        rho = paso('rho', rho, g.rho, LIMITES.rho);

        for (const e of equipos) {
            acc[`a:${e}`] = (acc[`a:${e}`] || 0) + gAtt[e] * gAtt[e];
            acc[`d:${e}`] = (acc[`d:${e}`] || 0) + gDef[e] * gDef[e];
            att[e] = clamp(att[e] + (lr / Math.sqrt(acc[`a:${e}`] + 1e-8)) * gAtt[e], ...LIMITES.rating);
            def[e] = clamp(def[e] + (lr / Math.sqrt(acc[`d:${e}`] + 1e-8)) * gDef[e], ...LIMITES.rating);
        }
        // recentrado para que mu sea identificable
        const es = [...equipos];
        const ma = es.reduce((s, e) => s + att[e], 0) / es.length;
        const md = es.reduce((s, e) => s + def[e], 0) / es.length;
        for (const e of es) { att[e] -= ma; def[e] -= md; }
        mu += ma - md;
    }

    // Verosimilitud media final (diagnóstico, NO se usa para decidir)
    let ll = 0;
    for (let i = 0; i < datos.length; i++) {
        const p = datos[i];
        const lL = clamp(Math.exp(mu + home + att[p.local] - def[p.visita]), 0.03, 9);
        const lV = clamp(Math.exp(mu + att[p.visita] - def[p.local]), 0.03, 9);
        const { t } = tauYDerivadas(p.hg, p.ag, lL, lV, rho);
        ll += (pesos[i] / W) * (-lL + p.hg * Math.log(lL) - logGamma(p.hg)
            - lV + p.ag * Math.log(lV) - logGamma(p.ag) + Math.log(t));
    }

    return {
        mu, home, rho, att: { ...att }, def: { ...def },
        n: datos.length, equipos: es_len(equipos), logLikMedia: ll,
        halflifeDias: halflife, l2
    };
}
function es_len(s) { return s.size; }

/** Ajusta todas las ligas presentes. Devuelve { [liga]: params }. */
function ajustarTodasLasLigas(partidos, cfg = {}) {
    const porLiga = new Map();
    for (const p of partidos) {
        if (!porLiga.has(p.liga)) porLiga.set(p.liga, []);
        porLiga.get(p.liga).push(p);
    }
    const out = {};
    for (const [liga, filas] of porLiga) {
        const r = ajustarLiga(filas, cfg);
        if (r) out[liga] = r;
    }
    return out;
}

/** Predice un partido con parámetros ya estimados. Equipos nuevos -> rating 0. */
function predecir(params, local, visita, cfg = {}) {
    const P = params || {};
    const mu = finito(P.mu, INICIO.mu), home = finito(P.home, INICIO.home), rho = finito(P.rho, 0);
    const a = P.att || {}, d = P.def || {};
    const lL = clamp(Math.exp(mu + home + finito(a[local], 0) - finito(d[visita], 0)), 0.05, 8);
    const lV = clamp(Math.exp(mu + finito(a[visita], 0) - finito(d[local], 0)), 0.05, 8);
    const dc = matrizDixonColes(lL, lV, rho, cfg.maxGoles || MAX_GOLES);
    return {
        lambdaL: +lL.toFixed(4), lambdaV: +lV.toFixed(4), rho,
        p: dc.p, pOver25: dc.pOver25, pBtts: dc.pBtts,
        joint6: joint6(dc.matriz), matriz: dc.matriz
    };
}

/** Predice un lote y devuelve log-loss in-sample (solo diagnóstico). */
function diagnosticar(ligas, partidos) {
    const preds = [], etiquetas = [];
    for (const p of partidos) {
        const L = ligas[p.liga];
        if (!L) continue;
        const r = predecir(L, p.local, p.visita);
        preds.push(r.p); etiquetas.push(p.y);
    }
    return { n: preds.length, logLoss: logLoss(preds, etiquetas) };
}

module.exports = {
    ajustarLiga, ajustarTodasLasLigas, predecir, diagnosticar,
    tauYDerivadas, INICIO, LIMITES
};
