/**
 * API DE PREDICCIÓN EN VIVO (lo que consume el agente)
 * =====================================================
 * Une las tres capas REALES:
 *   1) Dixon-Coles con parámetros ESTIMADOS por MLE (no constantes)
 *   2) Regresión logística calibrada (aprendida de 12.911 partidos)
 *   3) Cerebro cuántico: matriz de densidad + POVM + actualización de Lüders
 *      con evidencia en vivo (el estado CAMBIA con cada dato real)
 *
 * REGLAS:
 *  - SOLO usa cuotas REALES. Si no hay cuota real -> NO hay EV ni recomendación.
 *    (Antes se fabricaba la cuota con (1/p)*0.945.)
 *  - No existe "% de confianza". Solo probabilidades calibradas.
 *  - Si el gate rechazó el modelo, `recomendar=false` y se dice "sin edge".
 *  - Toda predicción se persiste para poder aprender del resultado real.
 */

const U = require('./util');
const DC = require('./fit_dixon_coles');
const ML = require('./modelo_ml');
const PARAM = require('./parametros');
const AA = require('./auto_alimentacion');

let QC = null;
try { QC = require('./cerebro_cuantico'); } catch (e) { /* degradación honesta */ }
let _crudos = null;

function crudos() {
    if (_crudos) return _crudos;
    try { _crudos = require('./feature_store').cargarPartidosCrudos(); }
    catch (e) { _crudos = []; }
    return _crudos;
}

function norm(s) {
    return String(s || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\b(fc|cf|sc|ac|club|de|del|la|el|real|cf|sd|ud)\b/g, ' ')
        .replace(/\s+/g, ' ').trim();
}

/** Empata nombres ESPN con nombres de football-data.co.uk. */
function emparejar(div, nombre) {
    const objetivo = norm(nombre);
    if (!objetivo) return null;
    const nombres = new Set();
    for (const r of crudos()) {
        if (r.liga !== div) continue;
        nombres.add(r.local); nombres.add(r.visita);
    }
    let mejor = null, mejorScore = 0;
    const tokO = new Set(objetivo.split(' ').filter(Boolean));
    for (const n of nombres) {
        const nn = norm(n);
        if (nn === objetivo) return n;
        const tokN = new Set(nn.split(' ').filter(Boolean));
        let inter = 0;
        for (const t of tokO) if (tokN.has(t)) inter++;
        const score = inter / Math.max(1, Math.min(tokO.size, tokN.size));
        if (score > mejorScore) { mejorScore = score; mejor = n; }
    }
    return mejorScore >= 0.5 ? mejor : null;
}

const NEUTRO = { gf: 1.25, ga: 1.25, sot: 4, sotContra: 4, cor: 5, xg: 1.2 };

/** Forma rolling REAL de un equipo (solo partidos YA jugados). */
function formaReciente(div, nombreEquipo, n = 10) {
    const filas = [];
    for (const r of crudos()) {
        if (r.liga !== div) continue;
        if (r.local !== nombreEquipo && r.visita !== nombreEquipo) continue;
        const esLocal = r.local === nombreEquipo;
        const hg = U.num(r.hg), ag = U.num(r.ag);
        if (hg === null || ag === null) continue;
        const hs = U.num(r.hs) ?? 0, as = U.num(r.as) ?? 0;
        const hst = U.num(r.hst) ?? 0, ast = U.num(r.ast) ?? 0;
        const hc = U.num(r.hc) ?? 0, ac = U.num(r.ac) ?? 0;
        filas.push({
            fecha: r.fecha instanceof Date ? r.fecha : U.fecha(r.fecha),
            gf: esLocal ? hg : ag, ga: esLocal ? ag : hg,
            sot: esLocal ? hst : ast, sotContra: esLocal ? ast : hst,
            cor: esLocal ? hc : ac,
            xg: esLocal
                ? 0.19 * hst + 0.05 * Math.max(hs - hst, 0) + 0.035 * hc
                : 0.19 * ast + 0.05 * Math.max(as - ast, 0) + 0.035 * ac
        });
    }
    filas.sort((a, b) => (a.fecha?.getTime() || 0) - (b.fecha?.getTime() || 0));
    const w = filas.slice(-n);
    if (!w.length) return { ...NEUTRO, n: 0, ultimaFecha: null };
    const m = k => U.media(w.map(x => U.finito(x[k], NEUTRO[k] ?? 0)));
    return {
        gf: m('gf'), ga: m('ga'), sot: m('sot'), sotContra: m('sotContra'),
        cor: m('cor'), xg: m('xg'), n: w.length,
        ultimaFecha: w[w.length - 1].fecha
    };
}

function construirFeatures(div, localCsv, visitaCsv, cuotasReales) {
    const L = formaReciente(div, localCsv), V = formaReciente(div, visitaCsv);
    const ahora = Date.now();
    const dias = d => d instanceof Date && !Number.isNaN(d.getTime())
        ? U.clamp((ahora - d.getTime()) / 86400000, 0, 60) : 7;
    const imp = cuotasReales?.H && cuotasReales?.D && cuotasReales?.A
        ? U.implied1X2(cuotasReales.H, cuotasReales.D, cuotasReales.A) : null;
    const p = imp?.p || [1 / 3, 1 / 3, 1 / 3];
    return {
        gfL: L.gf, gaL: L.ga, gfV: V.gf, gaV: V.ga,
        sotL: L.sot, sotV: V.sot, sotContraL: L.sotContra, sotContraV: V.sotContra,
        corL: L.cor, corV: V.cor, xgL: L.xg, xgV: V.xg, nL: L.n, nV: V.n,
        pL: p[0], pE: p[1], pV: p[2],
        overround: imp?.overround ?? 1, tieneCuotas: imp ? 1 : 0,
        diffGf: L.gf - V.ga, diffXg: L.xg - V.xg,
        diffSot: L.sot - V.sot, diffCor: L.cor - V.cor,
        descansoL: dias(L.ultimaFecha), descansoV: dias(V.ultimaFecha),
        _formaDisponible: L.n > 0 && V.n > 0
    };
}

function medir(rho, params) {
    if (!QC || !rho || !params) return null;
    try {
        const p = QC.medir1X2(rho, params);
        return Array.isArray(p) && p.length === 3 ? U.normalizar(p) : null;
    } catch (e) { return null; }
}

/**
 * Predicción principal.
 * @param {Object} req { ligaId, local, visita, cuotasReales:{H,D,A}, partidoId, minuto, marcador, metadata }
 */
function predecirPartido(req = {}) {
    // Los parámetros ESTIMADOS se usan siempre (son reales). La autorización
    // para RECOMENDAR depende exclusivamente del gate, no de que exista el modelo.
    const entrenado = PARAM.leerEntrenado();
    const aprobado = !!PARAM.leerActivos().aprobado;
    const activos = { ...entrenado, aprobado };
    const cfg = activos.config || {};
    const div = AA.divDe(req.ligaId || '');
    const L = activos.ligas?.[div];
    const cuotas = req.cuotasReales || null;
    const cuotaValida = !!(cuotas && cuotas.H > 1 && cuotas.D > 1 && cuotas.A > 1);

    if (!L || !activos.ml) {
        return {
            aprobado: false, recomendar: false, sinModelo: true,
            motivo: 'No hay modelo estimado para esta liga (ejecuta `node ia/entrenar.js`).',
            p: null
        };
    }

    const localCsv = emparejar(div, req.local) || req.local;
    const visitaCsv = emparejar(div, req.visita) || req.visita;
    const predDC = DC.predecir(L, localCsv, visitaCsv);
    const features = construirFeatures(div, localCsv, visitaCsv, cuotas);
    const x = ML.vector({ features }, predDC);
    const pML = ML.predecir(activos.ml, x);
    const joint = U.reconstruirJoint(predDC.joint6, pML);
    const rho = (QC && activos.cuantico) ? (() => { try { return QC.construirRho(joint, activos.cuantico); } catch (e) { return null; } })() : null;
    const pQ = medir(rho, activos.cuantico);
    const p = U.normalizar(ML.mezclar(pML, pQ || pML, cfg.pesoCuantico || 0));

    // --- ESTADO EN VIVO (Lüders) -------------------------------------------
    // La evidencia real (marcador, minuto, tiros, córners, rojas) actualiza la
    // matriz de densidad. NO está validada históricamente: no existe ningún
    // dataset en-juego. Por eso NO sustituye a `p` (la predicción validada),
    // sino que se guarda APARTE y marcada como no validada. Cada resultado real
    // permitirá medir `log_loss(p)` vs `log_loss(pVivo)`: un A/B acumulativo y
    // falsable de la capa cuántica en vivo.
    const leerStat = (s, ...nombres) => {
        if (!s) return 0;
        for (const n of nombres) { const v = U.num(s[n]); if (v !== null) return v; }
        return 0;
    };
    const minuto = Number(req.minuto) || 0;
    let pVivo = null, gananciaInfo = null;
    if (rho && QC && activos.cuantico && minuto > 0) {
        try {
            const marc = req.marcador || {};
            const evidencia = {
                golesLocal: U.num(marc.local) || 0,
                golesVisita: U.num(marc.visitante) || 0,
                minuto,
                tirosArcoL: leerStat(req.statsL, 'shotsOnTarget', 'Shots on Target', 'sOnTarget'),
                tirosArcoV: leerStat(req.statsV, 'shotsOnTarget', 'Shots on Target', 'sOnTarget'),
                cornersL: leerStat(req.statsL, 'corners', 'Corner Kicks', 'cornerKicks'),
                cornersV: leerStat(req.statsV, 'corners', 'Corner Kicks', 'cornerKicks'),
                rojasL: U.num(req.rojasLocal) || 0,
                rojasV: U.num(req.rojasVisita) || 0,
                lambdaL: predDC.lambdaL, lambdaV: predDC.lambdaV
            };
            const r = QC.actualizarConEvidencia(rho, evidencia, activos.cuantico);
            pVivo = U.normalizar(QC.medir1X2(r.rho, activos.cuantico));
            gananciaInfo = r.gananciaInfo;
        } catch (e) { /* no bloquea la predicción validada */ }
    }

    // EV con cuota REAL. Sin cuota real NO se calcula (antes se fabricaba).
    let mejor = null;
    if (cuotaValida) {
        const arr = [cuotas.H, cuotas.D, cuotas.A];
        for (let k = 0; k < 3; k++) {
            const ev = p[k] * arr[k] - 1;
            if (!mejor || ev > mejor.ev) mejor = { k, ev, cuota: arr[k] };
        }
    }
    const umbral = U.finito(cfg.umbralEV, 0.03);
    const recomendar = aprobado && cuotaValida && !!mejor && mejor.ev >= umbral;
    const motivo = !aprobado
        ? (activos.gate?.motivo || 'Modelo no aprobado por el gate de validación: sin ventaja demostrada.')
        : !cuotaValida ? 'Sin cuota REAL de mercado: no se puede calcular EV.'
            : !mejor || mejor.ev < umbral ? `EV ${mejor?.ev.toFixed(4)} por debajo del umbral ${umbral}: sin edge.`
                : 'EV positivo con modelo aprobado.';

    const resultado = {
        aprobado, recomendar, motivo,
        p, pDC: predDC.p, pML, pQ,
        lambdaL: predDC.lambdaL, lambdaV: predDC.lambdaV, rhoDC: predDC.rho,
        joint6: joint,
        ev: mejor ? +mejor.ev.toFixed(4) : null,
        mercado: mejor ? ['Local', 'Empate', 'Visita'][mejor.k] : null,
        mercadoNombre: mejor
            ? (mejor.k === 0 ? `${req.local} (Ganador Directo 1X2)`
                : mejor.k === 1 ? 'Empate (1X2)'
                    : `${req.visita} (Ganador Directo 1X2)`)
            : null,
        cuota: mejor?.cuota ?? null,
        cuotaReal: cuotaValida,
        formaDisponible: !!features._formaDisponible,
        equiposEmparejados: { local: localCsv, visita: visitaCsv },
        pVivo,
        pVivoNoValidado: !!pVivo,
        gananciaInfo,
        cuantico: { disponible: !!rho, descripcion: QC ? QC.describir() : null },
        parametros: { div, halflifeDias: cfg.halflifeDias, pesoCuantico: cfg.pesoCuantico },
        // rho se devuelve en memoria para la actualización de Lüders; NO se serializa a JSON
        _rho: rho
    };

    // El guardado es EXPLÍCITO y controlado por quien llama: así el centinela
    // decide qué snapshot queda registrado (uno por minuto), y las consultas
    // de solo lectura no ensucian la BD.
    if (req.guardar === true) {
        try {
            AA.guardarPrediccion({
                partidoId: req.partidoId, ligaId: req.ligaId,
                local: req.local, visita: req.visita,
                p, pDC: predDC.p, pML, pQ: pQ || pML,
                joint6: joint, cuotas,
                mercado: resultado.mercado, cuota: resultado.cuota,
                aprobado, motivo, minuto: req.minuto,
                metadata: {
                    formaDisponible: resultado.formaDisponible,
                    equipos: resultado.equiposEmparejados,
                    lambdaL: predDC.lambdaL, lambdaV: predDC.lambdaV, rhoDC: predDC.rho,
                    marcador: req.marcador || null,
                    statsL: req.statsL || null, statsV: req.statsV || null,
                    rojasLocal: req.rojasLocal || 0, rojasVisita: req.rojasVisita || 0,
                    estadoTexto: req.estadoTexto || null,
                    snapshot: req.snapshot || null,
                    // Estado en-vivo NO validado: se guarda para el A/B futuro.
                    pVivo, pVivoNoValidado: !!pVivo, gananciaInfo
                }
            });
            resultado.prediccionGuardada = true;
        } catch (e) { resultado.avisoPersistencia = e.message; resultado.prediccionGuardada = false; }
    }

    return resultado;
}

/**
 * AUTO-ALIMENTACIÓN EN TIEMPO REAL: la evidencia del partido actualiza el
 * ESTADO cuántico (regla de Lüders), no un contador. `gananciaInfo` (KL)
 * mide cuánto cambió realmente la predicción con el nuevo dato.
 */
function actualizarEnVivo(rho, evidencia, req = {}) {
    const activos = PARAM.leerEntrenado();
    if (!QC || !rho || !activos.cuantico) {
        return { disponible: false, p: null, motivo: 'Cerebro cuántico no disponible' };
    }
    try {
        const r = QC.actualizarConEvidencia(rho, evidencia, activos.cuantico);
        const p = U.normalizar(QC.medir1X2(r.rho, activos.cuantico));
        return {
            disponible: true, p, rho: r.rho,
            gananciaInfo: r.gananciaInfo, traza: r.traza,
            etiqueta: `Estado actualizado por evidencia real (KL=${Number(r.gananciaInfo || 0).toFixed(5)})`
        };
    } catch (e) { return { disponible: false, p: null, motivo: e.message }; }
}

function registrarResultado(datos) { return AA.registrarResultadoReal(datos); }

function estado() {
    const a = PARAM.estado();
    return {
        ...a,
        autoAlimentacion: AA.resumen(),
        cuantico: QC ? QC.describir() : 'No disponible',
        reglas: [
            'Solo cuotas reales (sin cuotas sintéticas)',
            'Sin % de confianza inventado',
            'El gate puede rechazar el modelo -> modo sin edge',
            'Cada predicción se guarda junto a su resultado real',
            'Los resultados reales re-estiman el modelo por MLE'
        ]
    };
}

module.exports = {
    predecirPartido, actualizarEnVivo, registrarResultado, estado,
    formaReciente, construirFeatures, emparejar, norm
};
