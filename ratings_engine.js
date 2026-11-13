/**
 * MOTOR DE RATINGS ONLINE (ATAQUE / DEFENSA)
 * Aprende de cada partido finalizado y predice lambdas para el próximo partido.
 * Inspirado en el modelo B del backtest, con actualización bayesiana simple.
 */

const fs = require('fs');
const path = require('path');

const RATINGS_FILE = path.join(__dirname, 'ratings.json');
const PROCESADOS_FILE = path.join(__dirname, 'ratings_procesados.json');
const DEFAULT_ATT = -0.12;
const DEFAULT_DEF = -0.12;
const K = 0.03;      // Tasa de aprendizaje de ratings
const K2 = 0.002;    // Tasa de aprendizaje de liga
const MIN_PARTIDOS = 5;

let state = null;
let procesados = null;

function cargarRatings() {
    if (state) return state;
    // Bootstrap con los parámetros ESTIMADOS por MLE sobre 12.911 partidos
    // reales: así los ratings online no arrancan vacíos y la rama de
    // predicción con ratings deja de estar muerta.
    if (!fs.existsSync(RATINGS_FILE)) {
        try { require('./ia/auto_alimentacion').bootstrapRatings(); } catch (e) {}
    }
    try {
        if (fs.existsSync(RATINGS_FILE)) {
            const raw = fs.readFileSync(RATINGS_FILE, 'utf8').replace(/^\uFEFF/, '');
            state = JSON.parse(raw);
            // Asegurar estructura mínima
            state.ligas = state.ligas || {};
            return state;
        }
    } catch (e) {
        console.error('[RATINGS] Error al cargar:', e.message);
    }
    state = { ligas: {} };
    guardarRatings();
    return state;
}

function guardarRatings() {
    try {
        fs.writeFileSync(RATINGS_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
        console.error('[RATINGS] Error al guardar:', e.message);
    }
}

function getLiga(ligaId) {
    const s = cargarRatings();
    if (!s.ligas[ligaId]) {
        s.ligas[ligaId] = { mu: Math.log(1.2), home: 0.22, equipos: {} };
    }
    return s.ligas[ligaId];
}

function getEquipo(ligaId, nombre) {
    const L = getLiga(ligaId);
    if (!L.equipos[nombre]) {
        L.equipos[nombre] = { att: DEFAULT_ATT, def: DEFAULT_DEF, n: 0 };
    }
    return L.equipos[nombre];
}

function tieneRatingsSuficientes(ligaId, nombre) {
    const L = getLiga(ligaId);
    const e = L.equipos[nombre];
    return !!e && e.n >= MIN_PARTIDOS;
}

function predecirLambdas(ligaId, local, visita) {
    const L = getLiga(ligaId);
    const h = getEquipo(ligaId, local);
    const a = getEquipo(ligaId, visita);
    const lambdaL = Math.exp(L.mu + L.home + h.att - a.def);
    const lambdaV = Math.exp(L.mu + a.att - h.def);
    return { lambdaL, lambdaV };
}

function actualizarRatings(ligaId, local, visita, gL, gV) {
    const L = getLiga(ligaId);
    const h = getEquipo(ligaId, local);
    const a = getEquipo(ligaId, visita);

    const { lambdaL, lambdaV } = predecirLambdas(ligaId, local, visita);
    const eh = gL - lambdaL;
    const ea = gV - lambdaV;

    h.att += K * eh;
    a.def -= K * eh;
    a.att += K * ea;
    h.def -= K * ea;

    L.mu += K2 * (eh + ea) / 2;
    L.home += K2 * (eh - ea) / 2;

    h.n++;
    a.n++;

    guardarRatings();
    return { lambdaL, lambdaV, eh, ea };
}

function obtenerResumenRatings(ligaId) {
    const L = getLiga(ligaId);
    const equipos = Object.entries(L.equipos)
        .map(([nombre, r]) => ({ nombre, att: +r.att.toFixed(3), def: +r.def.toFixed(3), n: r.n }))
        .sort((a, b) => (b.att - b.def) - (a.att - a.def));
    return {
        ligaId,
        mu: +L.mu.toFixed(3),
        home: +L.home.toFixed(3),
        equipos
    };
}

function cargarProcesados() {
    if (procesados) return procesados;
    try {
        if (fs.existsSync(PROCESADOS_FILE)) {
            const arr = JSON.parse(fs.readFileSync(PROCESADOS_FILE, 'utf8'));
            procesados = new Set(arr);
            return procesados;
        }
    } catch (e) {}
    procesados = new Set();
    guardarProcesados();
    return procesados;
}

function guardarProcesados() {
    try {
        fs.writeFileSync(PROCESADOS_FILE, JSON.stringify([...procesados], null, 2), 'utf8');
    } catch (e) {}
}

function actualizarRatingsDePartidosFinalizados(partidos) {
    const proc = cargarProcesados();
    let nuevos = 0;
    for (const p of partidos) {
        if (!p || !p.esFinal || !p.id) continue;
        if (proc.has(p.id)) continue;
        proc.add(p.id);
        try {
            actualizarRatings(p.ligaId, p.local.nombre, p.visitante.nombre, Number(p.local.goles) || 0, Number(p.visitante.goles) || 0);
            nuevos++;
        } catch (e) {}
    }
    if (nuevos > 0) guardarProcesados();
    return nuevos;
}

module.exports = {
    cargarRatings,
    guardarRatings,
    getLiga,
    getEquipo,
    tieneRatingsSuficientes,
    predecirLambdas,
    actualizarRatings,
    obtenerResumenRatings,
    cargarProcesados,
    actualizarRatingsDePartidosFinalizados
};
