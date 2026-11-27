/**
 * CONOCIMIENTO VIVO Y RETROALIMENTACIÓN CONTINUA
 * ==============================================
 * Recopila snapshots de partidos EN VIVO (tanto en consultas como en escaneo
 * silencioso), verifica los resultados reales al finalizar cada partido
 * (incluyendo Próximo Gol mediante eventos de ESPN), recalibra los pesos
 * tácticos del motor en vivo y enriquece el vocabulario futbolístico según lo
 * aprendido.
 *
 * Cero tickets, cero montos, cero bankroll, cero sermones.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');

const RUTA_CONOCIMIENTO = path.join(__dirname, 'conocimiento_vivo.json');

const DEFAULTS = {
    version: '1.0.0',
    actualizadoEn: null,
    totalSnapshots: 0,
    partidosCerrados: 0,
    partidosCerradosIds: [],
    estadisticasPorMercado: {
        PROX_GOL: { total: 0, aciertos: 0, push: 0 },
        GANADOR: { total: 0, aciertos: 0, push: 0 },
        DOBLE_OPORTUNIDAD: { total: 0, aciertos: 0, push: 0 },
        DNB: { total: 0, aciertos: 0, push: 0 },
        OVER: { total: 0, aciertos: 0, push: 0 },
        UNDER: { total: 0, aciertos: 0, push: 0 },
        EMPATE: { total: 0, aciertos: 0, push: 0 }
    },
    estadisticasPorSenal: {
        presionArcoFuerte: { total: 0, aciertos: 0 },
        dominanciaCorners: { total: 0, aciertos: 0 },
        tramoTemprano: { total: 0, aciertos: 0 },
        tramoMedio: { total: 0, aciertos: 0 },
        tramoTardio: { total: 0, aciertos: 0 },
        ventajaRoja: { total: 0, aciertos: 0 }
    },
    pesosAprendidos: {
        pesoSot: 4.0,
        pesoShots: 1.6,
        pesoCorners: 2.2,
        bonoMercado: {
            PROX_GOL: 0,
            GANADOR: 0,
            DOBLE_OPORTUNIDAD: 0,
            DNB: 0,
            OVER: 0,
            UNDER: 0,
            EMPATE: 0
        }
    },
    leccionesTacticas: [],
    vocabularioUsadoReciente: []
};

function clonarDefaults() {
    return JSON.parse(JSON.stringify(DEFAULTS));
}

function cargarConocimiento() {
    try {
        if (!fs.existsSync(RUTA_CONOCIMIENTO)) return clonarDefaults();
        const raw = JSON.parse(fs.readFileSync(RUTA_CONOCIMIENTO, 'utf8').replace(/^\uFEFF/, ''));
        const base = clonarDefaults();
        return {
            ...base,
            ...raw,
            estadisticasPorMercado: { ...base.estadisticasPorMercado, ...(raw.estadisticasPorMercado || {}) },
            estadisticasPorSenal: { ...base.estadisticasPorSenal, ...(raw.estadisticasPorSenal || {}) },
            pesosAprendidos: {
                ...base.pesosAprendidos,
                ...(raw.pesosAprendidos || {}),
                bonoMercado: {
                    ...base.pesosAprendidos.bonoMercado,
                    ...(raw.pesosAprendidos?.bonoMercado || {})
                }
            }
        };
    } catch (e) {
        return clonarDefaults();
    }
}

let FB_SYNC = null;
function fbSync() {
    if (!FB_SYNC) { try { FB_SYNC = require('./firebase_sync'); } catch (e) {} }
    return FB_SYNC;
}

function guardarConocimiento(c) {
    try {
        c.actualizadoEn = new Date().toISOString();
        if (Array.isArray(c.partidosCerradosIds) && c.partidosCerradosIds.length > 2000) {
            c.partidosCerradosIds = c.partidosCerradosIds.slice(-1500);
        }
        fs.writeFileSync(RUTA_CONOCIMIENTO, JSON.stringify(c, null, 2), 'utf8');
        fbSync()?.syncSistema('conocimiento_vivo', c);
    } catch (e) {}
}

function bucketMercado(clave, mercadoTexto) {
    const c = String(clave || '').toUpperCase();
    const m = String(mercadoTexto || '').toLowerCase();
    if (c.startsWith('PROX_GOL') || m.includes('próximo gol') || m.includes('proximo gol')) return 'PROX_GOL';
    if (c === 'DNB_L' || c === 'DNB_V' || m.includes('sin empate') || m.includes('dnb')) return 'DNB';
    if (c === '1X' || c === 'X2' || m.includes('doble oportunidad') || m.includes('o empate')) return 'DOBLE_OPORTUNIDAD';
    if (c.startsWith('GOL_L_') || c.startsWith('GOL_V_') || m.includes('anota más de 0.5') || m.includes('anota al menos 1 gol')) return 'OVER';
    if (c.startsWith('OVER') || c.startsWith('HT_OVER') || c === 'BTTS_SI' || m.includes('más de') || m.includes('mas de') || m.includes('ambos equipos anotan') || m.includes('ambos anotan')) return 'OVER';
    if (c.startsWith('UNDER') || c.startsWith('HT_UNDER') || m.includes('menos de')) return 'UNDER';
    if (c === 'E' || c === 'HT_E' || m === 'empate' || m.startsWith('empate')) return 'EMPATE';
    if (c === 'L' || c === 'V' || c === 'HT_L' || c === 'HT_V' || m.startsWith('gana ')) return 'GANADOR';
    return null;
}

/**
 * Evalúa puramente desde el resultado real si la jugada recomendada acertó.
 * Retorna 'GANADA' | 'PERDIDA' | 'PUSH' | null.
 */
function evaluarJugadaReal({ clave, mercado, local, visita, gL, gV, gL_HT = null, gV_HT = null, golesAlMomento, proximoGolScorer }) {
    const c = String(clave || '').toUpperCase();
    const m = String(mercado || '').toLowerCase();
    const esMercadoHT = c.startsWith('HT_') || m.includes('1.er tiempo') || m.includes('1er tiempo') || m.includes('(1t)');
    const rawL = esMercadoHT ? gL_HT : gL;
    const rawV = esMercadoHT ? gV_HT : gV;
    if (rawL === null || rawL === undefined || rawV === null || rawV === undefined) return esMercadoHT ? 'PUSH' : null;
    const gl = Number(rawL);
    const gv = Number(rawV);
    if (!Number.isFinite(gl) || !Number.isFinite(gv)) return esMercadoHT ? 'PUSH' : null;
    const nLoc = String(local || '').toLowerCase();
    const nVis = String(visita || '').toLowerCase();
    const locGana = gl > gv;
    const visGana = gv > gl;
    const empate = gl === gv;

    // 1. Próximo gol
    if (c.startsWith('PROX_GOL') || m.includes('próximo gol') || m.includes('proximo gol')) {
        const baseL = Number(golesAlMomento?.local);
        const baseV = Number(golesAlMomento?.visita ?? golesAlMomento?.visitante);
        if (!golesAlMomento || !Number.isFinite(baseL) || !Number.isFinite(baseV)) {
            return 'PUSH';
        }
        const dL = gl - baseL;
        const dV = gv - baseV;
        if (dL <= 0 && dV <= 0) return 'PERDIDA';
        const pideL = c === 'PROX_GOL_L' || (nLoc && m.includes(nLoc));
        const pideV = c === 'PROX_GOL_V' || (nVis && m.includes(nVis));
        if (dL > 0 && dV === 0) return pideL ? 'GANADA' : (pideV ? 'PERDIDA' : 'PUSH');
        if (dV > 0 && dL === 0) return pideV ? 'GANADA' : (pideL ? 'PERDIDA' : 'PUSH');
        if (proximoGolScorer === 'local') return pideL ? 'GANADA' : 'PERDIDA';
        if (proximoGolScorer === 'visitante') return pideV ? 'GANADA' : 'PERDIDA';
        return 'PUSH';
    }

    // 1B. Gol de equipo específico (+0.5 goles del local o del visitante)
    if (c === 'GOL_L_0.5' || (m.includes('anota') && nLoc && m.includes(nLoc) && (m.includes('0.5') || m.includes('al menos 1 gol')))) {
        return gl >= 1 ? 'GANADA' : 'PERDIDA';
    }
    if (c === 'GOL_V_0.5' || (m.includes('anota') && nVis && m.includes(nVis) && (m.includes('0.5') || m.includes('al menos 1 gol')))) {
        return gv >= 1 ? 'GANADA' : 'PERDIDA';
    }

    // 1C. Hándicap Asiático (entero, medio o cuarto: AH_L_-0.25, AH_V_+0.5, AH_L_-1.0, etc.)
    const mAh = c.match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
    if (mAh) {
        const lado = mAh[1];
        const h = Number(mAh[2]);
        const diff = lado === 'L' ? (gl - gv + h) : (gv - gl + h);
        if (Math.abs(diff) <= 0.01) return 'PUSH';
        if (Math.abs(diff - 0.25) <= 0.01) return 'MEDIA_GANADA';
        if (Math.abs(diff + 0.25) <= 0.01) return 'MEDIA_PERDIDA';
        return diff > 0 ? 'GANADA' : 'PERDIDA';
    }

    // 2. Over / Under líneas dinámicas (incluye líneas asiáticas .0, .25, .75 y HT_OVER / HT_UNDER)
    const resolverTotalLinea = (esOver, totalGoles, linea) => {
        const diff = esOver ? (totalGoles - linea) : (linea - totalGoles);
        if (Math.abs(diff) <= 0.01) return 'PUSH';
        if (Math.abs(diff - 0.25) <= 0.01) return 'MEDIA_GANADA';
        if (Math.abs(diff + 0.25) <= 0.01) return 'MEDIA_PERDIDA';
        return diff > 0 ? 'GANADA' : 'PERDIDA';
    };
    const matchMas = c.match(/^(?:HT_)?OVER_([\d.]+)$/) || m.match(/(?:más de|mas de|over)\s+(\d+(?:\.\d+)?)/i);
    if (matchMas) {
        return resolverTotalLinea(true, gl + gv, parseFloat(matchMas[1]));
    }
    const matchMenos = c.match(/^(?:HT_)?UNDER_([\d.]+)$/) || m.match(/(?:menos de|under)\s+(\d+(?:\.\d+)?)/i);
    if (matchMenos) {
        return resolverTotalLinea(false, gl + gv, parseFloat(matchMenos[1]));
    }

    // 3. DNB
    if (c === 'DNB_L' || c === 'DNB_V' || m.includes('sin empate') || m.includes('dnb')) {
        if (empate) return 'PUSH';
        const pideV = c === 'DNB_V' || (nVis && m.includes(nVis));
        return pideV ? (visGana ? 'GANADA' : 'PERDIDA') : (locGana ? 'GANADA' : 'PERDIDA');
    }

    // 4. Doble oportunidad
    if (c === '1X' || c === 'X2' || m.includes('doble oportunidad') || m.includes('o empate')) {
        const pideV = c === 'X2' || (nVis && m.includes(nVis));
        return pideV ? ((visGana || empate) ? 'GANADA' : 'PERDIDA') : ((locGana || empate) ? 'GANADA' : 'PERDIDA');
    }

    // 5. Empate (FT o 1T)
    if (c === 'E' || c === 'HT_E' || m === 'empate' || m.startsWith('empate')) {
        return empate ? 'GANADA' : 'PERDIDA';
    }

    // 6. Ambos equipos anotan (BTTS Sí / No) y Ganador directo (FT o 1T)
    if (c === 'BTTS_NO' || (m.includes('ambos') && /\(no\)|\bno\b/.test(m))) {
        return (gl === 0 || gv === 0) ? 'GANADA' : 'PERDIDA';
    }
    if (c === 'BTTS_SI' || m.includes('ambos equipos anotan') || m.includes('ambos anotan')) {
        return (gl >= 1 && gv >= 1) ? 'GANADA' : 'PERDIDA';
    }
    if (c === 'L' || c === 'HT_L') return locGana ? 'GANADA' : 'PERDIDA';
    if (c === 'V' || c === 'HT_V') return visGana ? 'GANADA' : 'PERDIDA';
    if (nVis && m.includes(nVis)) return visGana ? 'GANADA' : 'PERDIDA';
    if (nLoc && m.includes(nLoc)) return locGana ? 'GANADA' : 'PERDIDA';
    return null;
}

/**
 * Extrae del summary de ESPN qué equipo anotó el primer gol después del snapshot.
 */
function extraerProximoGolScorerDeSummary(summaryJson, localId, visitaId, golesAlMomento) {
    try {
        if (!summaryJson || !golesAlMomento) return null;
        const glMom = Number(golesAlMomento.local || 0);
        const gvMom = Number(golesAlMomento.visita ?? golesAlMomento.visitante ?? 0);
        const objetivoIdx = glMom + gvMom;
        const comp = summaryJson?.header?.competitions?.[0];
        const details = Array.isArray(comp?.details) ? comp.details : (Array.isArray(summaryJson?.keyEvents) ? summaryJson.keyEvents : []);
        const golesEventos = details
            .filter(d => {
                const txt = String(d?.type?.text || d?.text || '').toLowerCase();
                return d?.scoringPlay === true || txt.includes('goal');
            })
            .sort((a, b) => Number(a?.clock?.value || 0) - Number(b?.clock?.value || 0));

        const siguiente = golesEventos[objetivoIdx];
        if (!siguiente) return null;
        const tid = String(siguiente?.team?.id || '');
        if (localId && tid === String(localId)) return 'local';
        if (visitaId && tid === String(visitaId)) return 'visitante';
        return null;
    } catch (e) {
        return null;
    }
}

/**
 * Extrae del summary de ESPN el marcador al descanso (1T) si está disponible
 * en `linescores` o contando los goles del 1er período en `details` / `keyEvents`.
 */
function extraerMarcadorHTDeSummary(summaryJson, localId = null, visitaId = null) {
    try {
        if (!summaryJson) return null;
        const comp = summaryJson?.header?.competitions?.[0];
        const comps = Array.isArray(comp?.competitors) ? comp.competitors : [];
        const home = comps.find(c => c.homeAway === 'home') || comps[0];
        const away = comps.find(c => c.homeAway === 'away') || comps[1];
        const lsL = home?.linescores?.[0]?.value ?? home?.linescores?.[0]?.displayValue;
        const lsV = away?.linescores?.[0]?.value ?? away?.linescores?.[0]?.displayValue;
        if (lsL !== undefined && lsV !== undefined && Number.isFinite(Number(lsL)) && Number.isFinite(Number(lsV))) {
            return { gL_HT: Number(lsL), gV_HT: Number(lsV) };
        }
        const details = Array.isArray(comp?.details) ? comp.details : (Array.isArray(summaryJson?.keyEvents) ? summaryJson.keyEvents : []);
        if (!details.length) return null;
        const idL = String(localId || home?.team?.id || home?.id || '');
        const idV = String(visitaId || away?.team?.id || away?.id || '');
        if (!idL || !idV) return null;
        let gL = 0, gV = 0;
        for (const d of details) {
            const txt = String(d?.type?.text || d?.text || '').toLowerCase();
            if (!(d?.scoringPlay === true || txt.includes('goal'))) continue;
            const per = Number(d?.period?.number);
            const clk = Number(d?.clock?.value);
            const es1T = Number.isFinite(per) ? per === 1 : (Number.isFinite(clk) && clk <= 2760);
            if (!es1T) continue;
            const tid = String(d?.team?.id || '');
            if (tid === idL) gL++;
            else if (tid === idV) gV++;
        }
        return { gL_HT: gL, gV_HT: gV };
    } catch (e) {
        return null;
    }
}

function obtenerSnapshotsPartidoDB(db, partidoId) {
    const pts = [];
    if (!db || !partidoId) return pts;
    const pid = String(partidoId);
    try {
        const obs = db.prepare(`SELECT minuto, goles_l, goles_v FROM observaciones_vivo WHERE partido_id = ? ORDER BY minuto ASC`).all(pid);
        for (const o of obs) {
            const m = Number(o.minuto), gl = Number(o.goles_l), gv = Number(o.goles_v);
            if (Number.isFinite(m) && Number.isFinite(gl) && Number.isFinite(gv)) {
                pts.push({ minuto: m, gL: gl, gV: gv });
            }
        }
    } catch (e) {}
    try {
        const preds = db.prepare(`SELECT minuto, metadata_json FROM predicciones_ia WHERE partido_id = ? ORDER BY minuto ASC`).all(pid);
        for (const p of preds) {
            let meta = {};
            try { meta = JSON.parse(p.metadata_json || '{}'); } catch (e) {}
            const g = meta.golesAlMomento || meta.marcador || {};
            const m = Number(p.minuto), gl = Number(g.local), gv = Number(g.visita ?? g.visitante);
            if (Number.isFinite(m) && Number.isFinite(gl) && Number.isFinite(gv)) {
                pts.push({ minuto: m, gL: gl, gV: gv });
            }
        }
    } catch (e) {}
    pts.sort((a, b) => a.minuto - b.minuto);
    return pts;
}

/**
 * Infiere el marcador al descanso (1T) desde los snapshots guardados en BD
 * o del marcador final 0-0 cuando ESPN no provee `linescores`.
 */
function inferirMarcadorHTDeSnapshots(db, partidoId, gL_FT = null, gV_FT = null) {
    if (Number(gL_FT) === 0 && Number(gV_FT) === 0) return { gL_HT: 0, gV_HT: 0 };
    const pts = obtenerSnapshotsPartidoDB(db, partidoId);
    if (!pts.length) return null;
    const exact45 = pts.find(p => p.minuto === 45);
    if (exact45) return { gL_HT: exact45.gL, gV_HT: exact45.gV };
    const pre = [...pts].reverse().find(p => p.minuto >= 40 && p.minuto <= 45);
    const post = pts.find(p => p.minuto >= 46 && p.minuto <= 52);
    if (pre && post && pre.gL === post.gL && pre.gV === post.gV) {
        return { gL_HT: pre.gL, gV_HT: pre.gV };
    }
    const ventana = pts.filter(p => p.minuto >= 43 && p.minuto <= 49)
        .sort((a, b) => Math.abs(a.minuto - 45) - Math.abs(b.minuto - 45));
    if (ventana.length) return { gL_HT: ventana[0].gL, gV_HT: ventana[0].gV };
    return null;
}

/**
 * Infiere qué equipo anotó el próximo gol después de `golesAlMomento`
 * recorriendo la secuencia temporal de snapshots en BD.
 */
function inferirProximoGolDeSnapshots(db, partidoId, golesAlMomento) {
    if (!db || !partidoId || !golesAlMomento) return null;
    const baseL = Number(golesAlMomento.local);
    const baseV = Number(golesAlMomento.visita ?? golesAlMomento.visitante);
    if (!Number.isFinite(baseL) || !Number.isFinite(baseV)) return null;
    const pts = obtenerSnapshotsPartidoDB(db, partidoId);
    for (const p of pts) {
        const dL = p.gL - baseL;
        const dV = p.gV - baseV;
        if (dL > 0 && dV <= 0) return 'local';
        if (dV > 0 && dL <= 0) return 'visitante';
        if (dL > 0 && dV > 0) return null;
    }
    return null;
}

/**
 * Detecta si una jugada ya estaba resuelta (ganada o perdida) en el marcador
 * al momento mismo de emitirse (p. ej. OVER_1.5 cuando ya iban 1-1).
 */
function esJugadaYaResueltaAlEmitir(clave, mercado, golesAlMomento) {
    if (!golesAlMomento) return false;
    const gl = Number(golesAlMomento.local);
    const gv = Number(golesAlMomento.visita ?? golesAlMomento.visitante);
    if (!Number.isFinite(gl) || !Number.isFinite(gv)) return false;
    const c = String(clave || '').toUpperCase();
    const m = String(mercado || '').toLowerCase();
    const mOver = c.match(/^(?:HT_)?OVER_([\d.]+)$/) || m.match(/(?:más de|mas de|over)\s+(\d+(?:\.\d+)?)/i);
    if (mOver && (gl + gv) > parseFloat(mOver[1])) return true;
    const mUnder = c.match(/^(?:HT_)?UNDER_([\d.]+)$/) || m.match(/(?:menos de|under)\s+(\d+(?:\.\d+)?)/i);
    if (mUnder && (gl + gv) > parseFloat(mUnder[1])) return true;
    if ((c === 'BTTS_SI' || m.includes('ambos equipos anotan') || m.includes('ambos anotan')) && gl >= 1 && gv >= 1) return true;
    return false;
}

/**
 * Verifica si una cuota guardada en `predicciones_ia` corresponde en realidad a una
 * cuota pre-partido obsoleta (o congelada tras un gol) cuando el partido ya estaba
 * en minuto >= 10 o con goles en el marcador.
 */
function esCuotaPrePartidoObsoleta(fila, meta = null, dbOverride = null) {
    if (!fila) return false;
    const c = Number(fila.cuota);
    if (!(Number.isFinite(c) && c > 1.01 && c <= 15)) return false;
    let m = meta;
    if (!m) {
        try { m = JSON.parse(fila.metadata_json || '{}') || {}; } catch (e) { m = {}; }
    }
    const min = Number(fila.minuto) || 0;
    const gMom = m.golesAlMomento || m.marcador || {};
    const gl = Number(gMom.local) || 0;
    const gv = Number(gMom.visita ?? gMom.visitante) || 0;
    const golesTot = gl + gv;

    if (min < 10 && golesTot === 0) return false;

    const dc = (a, b) => (a > 1.01 && b > 1.01) ? (1 / (1 / a + 1 / b)) : null;
    const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.015;
    const preCands = [];
    let cj = {};

    if (fila.cuotas_json) {
        try {
            cj = JSON.parse(fila.cuotas_json) || {};
            for (const k of ['H', 'D', 'A', 'Over', 'Under', '1X', 'X2']) {
                if (Number(cj[k]) > 1.01) preCands.push(Number(cj[k]));
            }
            const d1 = dc(Number(cj.H), Number(cj.D));
            const d2 = dc(Number(cj.A), Number(cj.D));
            if (d1) preCands.push(d1);
            if (d2) preCands.push(d2);
        } catch (e) {}
    }

    const db = dbOverride;
    let liveCands = [];
    let preDB = null;
    if (db && fila.partido_id) {
        try {
            preDB = db.prepare(`SELECT pre_h, pre_d, pre_a FROM observaciones_vivo WHERE partido_id = ? AND pre_h > 1.01 LIMIT 1`).get(String(fila.partido_id));
            if (preDB) {
                const ph = Number(preDB.pre_h), pd = Number(preDB.pre_d), pa = Number(preDB.pre_a);
                preCands.push(ph, pd, pa);
                const d1 = dc(ph, pd), d2 = dc(pa, pd);
                if (d1) preCands.push(d1);
                if (d2) preCands.push(d2);
            }
            const refH = Number(preDB?.pre_h || cj.H || 0);
            const refD = Number(preDB?.pre_d || cj.D || 0);
            const refA = Number(preDB?.pre_a || cj.A || 0);
            const refO = Number(cj.Over || 0);
            const refU = Number(cj.Under || 0);
            const lives = db.prepare(`
                SELECT live_h, live_d, live_a, live_over, live_under
                FROM observaciones_vivo
                WHERE partido_id = ? AND ABS(minuto - ?) <= 6
            `).all(String(fila.partido_id), min);
            for (const l of lives) {
                const lh = Number(l.live_h), ld = Number(l.live_d), la = Number(l.live_a);
                const lo = Number(l.live_over), lu = Number(l.live_under);
                // Solo cuenta como feed live activo si al menos un precio cambió respecto a la apertura pre-partido
                const movio1X2 = (refH > 1 && lh > 1 && Math.abs(lh - refH) >= 0.01) ||
                                 (refD > 1 && ld > 1 && Math.abs(ld - refD) >= 0.01) ||
                                 (refA > 1 && la > 1 && Math.abs(la - refA) >= 0.01);
                const movioTot = (refO > 1 && lo > 1 && Math.abs(lo - refO) >= 0.01) ||
                                 (refU > 1 && lu > 1 && Math.abs(lu - refU) >= 0.01);
                if (movio1X2 || movioTot || (!refH && !refO)) {
                    for (const v of [lh, ld, la, lo, lu, dc(lh, ld), dc(la, ld)]) {
                        if (Number.isFinite(v) && v > 1.01) liveCands.push(v);
                    }
                }
            }
        } catch (e) {}
    }

    if (!preCands.length) {
        return m.cuotaEsLive === false;
    }
    const coincidePre = preCands.some(p => near(p, c));
    if (!coincidePre) {
        return m.cuotaEsLive === false;
    }

    // Si ya había goles marcados, una cuota idéntica a la pre-partido es obsoleta o congelada
    if (golesTot > 0) return true;
    // En 0-0 con min >= 10, es obsoleta salvo que el feed live se haya movido y respalde ese precio
    const coincideLive = liveCands.some(l => near(l, c));
    return !coincideLive;
}

function recalibrarPesosYLecciones(c) {
    // 1. Ajuste bayesiano SOLO por GANANCIA REAL (ROI con cuotas live verificadas, nunca por tasa sin precio ni cuota 1.65 ficticia)
    const mercados = Object.keys(c.estadisticasPorMercado);
    for (const k of mercados) {
        const st = c.estadisticasPorMercado[k];
        const decisivos = (st.total || 0) - (st.push || 0);
        if (decisivos < 5 || !Number.isFinite(st.plAcumulado) || (st.nConPl || 0) < 5) {
            c.pesosAprendidos.bonoMercado[k] = 0;
            continue;
        }
        const fuerza = Math.min(st.nConPl / 25, 1.0);
        const roiMedio = st.plAcumulado / st.nConPl;
        c.pesosAprendidos.bonoMercado[k] = +U.clamp(roiMedio * 0.35 * fuerza, -0.10, 0.10).toFixed(4);
    }

    // 2. Ajuste de peso de tiros al arco vs córners desde señales ganadoras
    const sArco = c.estadisticasPorSenal.presionArcoFuerte;
    const sCor = c.estadisticasPorSenal.dominanciaCorners;
    if (sArco && sArco.total >= 8) {
        const tArco = sArco.aciertos / sArco.total;
        const f = Math.min(sArco.total / 30, 1.0);
        c.pesosAprendidos.pesoSot = +U.clamp(4.0 + (tArco - 0.55) * 2.5 * f, 3.0, 5.5).toFixed(2);
    }
    if (sCor && sCor.total >= 8) {
        const tCor = sCor.aciertos / sCor.total;
        const f = Math.min(sCor.total / 30, 1.0);
        c.pesosAprendidos.pesoCorners = +U.clamp(2.2 + (tCor - 0.55) * 1.8 * f, 1.4, 3.4).toFixed(2);
    }

    // 3. Síntesis de lecciones tácticas reales para retroalimentación y vocabulario
    const lecciones = [];
    for (const k of mercados) {
        const st = c.estadisticasPorMercado[k];
        const decisivos = (st.total || 0) - (st.push || 0);
        if (decisivos >= 6) {
            const ratio = st.aciertos / decisivos;
            const nLive = st.nConPl || 0;
            const plTxt = nLive > 0 ? `, ${nLive} con cuota live (${st.plAcumulado >= 0 ? '+' : ''}${Number(st.plAcumulado || 0).toFixed(2)}u)` : ', sin muestra de cuota live';
            if (ratio >= 0.62) {
                lecciones.push(`Tasa de acierto en ${k}: ${st.aciertos} de ${decisivos}${plTxt}.`);
            } else if (ratio <= 0.44) {
                lecciones.push(`Baja efectividad reciente en ${k}: ${st.aciertos} aciertos de ${decisivos}${plTxt}.`);
            }
        }
    }
    for (const [senal, st] of Object.entries(c.estadisticasPorSenal)) {
        if (st.total >= 8) {
            const ratio = st.aciertos / st.total;
            if (ratio >= 0.62) {
                lecciones.push(`La señal ${senal} muestra correlación positiva (${st.aciertos}/${st.total}).`);
            }
        }
    }
    c.leccionesTacticas = lecciones.slice(0, 8);
}

function registrarSnapshotVivo() {
    const c = cargarConocimiento();
    c.totalSnapshots = (c.totalSnapshots || 0) + 1;
    guardarConocimiento(c);
}

/**
 * Cierra los snapshots guardados de un partido finalizado y alimenta
 * conocimiento_vivo.json con el desempeño real de la jugada y señales.
 */
function registrarCierrePartidoVivo({ partidoId, local, visita, gL, gV, gL_HT = null, gV_HT = null, proximoGolScorer = null, dbOverride = null }) {
    const pid = String(partidoId || '');
    if (!pid) return { ok: false, motivo: 'Sin partidoId' };

    const c = cargarConocimiento();
    if (c.partidosCerradosIds.includes(pid)) {
        return { ok: true, yaProcesado: true };
    }

    let db = dbOverride;
    let filas = [];
    try {
        db = db || require('../base_datos_quant').obtenerDB();
        filas = db.prepare(`
            SELECT id, partido_id, mercado, cuota, cuotas_json, aprobado, minuto, metadata_json
            FROM predicciones_ia
            WHERE partido_id = ? AND aprobado = 1 AND mercado IS NOT NULL
            ORDER BY minuto ASC
        `).all(pid);
    } catch (e) {
        return { ok: false, motivo: e.message };
    }

    if (!filas.length) {
        return { ok: true, sinJugadaOperable: true };
    }

    // Seleccionar la PRIMERA señal competitiva real que NO estuviera ya resuelta al emitirse
    const parseMeta = fila => {
        try { return JSON.parse(fila.metadata_json || '{}'); } catch (e) { return {}; }
    };
    const conMargen = filas
        .map(fila => {
            const m = parseMeta(fila);
            const mg = m.golesAlMomento || m.marcador || {};
            const diff = (Number.isFinite(Number(mg.local)) && Number.isFinite(Number(mg.visitante ?? mg.visita)))
                ? Math.abs(Number(mg.local) - Number(mg.visitante ?? mg.visita))
                : 0;
            const yaResuelta = esJugadaYaResueltaAlEmitir(m.claveJugada, fila.mercado, mg);
            return { fila, meta: m, diff, yaResuelta };
        })
        .filter(x => !x.yaResuelta);

    if (!conMargen.length) {
        c.partidosCerrados = (c.partidosCerrados || 0) + 1;
        c.partidosCerradosIds.push(pid);
        guardarConocimiento(c);
        return { ok: true, omitidoPorJugadaYaResuelta: true, partidosCerrados: c.partidosCerrados };
    }

    const competitiva = conMargen.find(x => x.diff <= 1) || conMargen[0];
    const f = competitiva.fila;
    const meta = competitiva.meta;

    // Si la única señal emitida ocurrió cuando ya iban >=2 goles de diferencia, no inflar
    // las estadísticas de aprendizaje del mercado con victorias triviales (ej: 3-0 al 70').
    if (competitiva.diff >= 2) {
        c.partidosCerrados = (c.partidosCerrados || 0) + 1;
        c.partidosCerradosIds.push(pid);
        guardarConocimiento(c);
        return { ok: true, omitidoPorGoleada: true, partidosCerrados: c.partidosCerrados };
    }

    const clave = meta.claveJugada || null;
    const golesAlMomento = meta.golesAlMomento || meta.marcador || null;
    let htL = gL_HT, htV = gV_HT;
    if ((htL === null || htL === undefined || htV === null || htV === undefined) && db) {
        const htInf = inferirMarcadorHTDeSnapshots(db, pid, gL, gV);
        if (htInf) { htL = htInf.gL_HT; htV = htInf.gV_HT; }
    }
    let scorer = proximoGolScorer;
    if (!scorer && db && golesAlMomento) {
        scorer = inferirProximoGolDeSnapshots(db, pid, golesAlMomento);
    }

    const res = evaluarJugadaReal({
        clave,
        mercado: f.mercado,
        local,
        visita,
        gL,
        gV,
        gL_HT: htL,
        gV_HT: htV,
        golesAlMomento,
        proximoGolScorer: scorer
    });

    if (!res) return { ok: true, evaluacion: null };

    const bucket = bucketMercado(clave, f.mercado);
    if (bucket && c.estadisticasPorMercado[bucket]) {
        const stM = c.estadisticasPorMercado[bucket];
        stM.total += 1;
        if (res === 'GANADA') stM.aciertos += 1;
        if (res === 'PUSH') stM.push += 1;
        if (res === 'GANADA' || res === 'PERDIDA') {
            const cReal = Number(f.cuota);
            // Prohibido inventar cuota 1.65 o usar cuota pre-partido obsoleta:
            // solo se acumula P/L cuando existe cuota live verificada.
            if (Number.isFinite(cReal) && cReal >= 1.15 && cReal <= 15 && !esCuotaPrePartidoObsoleta(f, meta, db)) {
                const deltaPl = res === 'GANADA' ? (cReal - 1) : -1;
                stM.plAcumulado = +((stM.plAcumulado || 0) + deltaPl).toFixed(3);
                stM.nConPl = (stM.nConPl || 0) + 1;
            }
        }
    }

    if (res === 'GANADA' || res === 'PERDIDA') {
        const gano = res === 'GANADA' ? 1 : 0;
        const sL = meta.statsL || {};
        const sV = meta.statsV || {};
        const sotDiff = Math.abs((Number(sL.shotsOnTarget) || 0) - (Number(sV.shotsOnTarget) || 0));
        const corDiff = Math.abs((Number(sL.wonCorners ?? sL.corners) || 0) - (Number(sV.wonCorners ?? sV.corners) || 0));
        const rL = Number(sL.redCards) || 0;
        const rV = Number(sV.redCards) || 0;
        const min = Number(f.minuto) || 0;

        if (sotDiff >= 3) {
            c.estadisticasPorSenal.presionArcoFuerte.total += 1;
            c.estadisticasPorSenal.presionArcoFuerte.aciertos += gano;
        }
        if (corDiff >= 3) {
            c.estadisticasPorSenal.dominanciaCorners.total += 1;
            c.estadisticasPorSenal.dominanciaCorners.aciertos += gano;
        }
        if (min >= 12 && min <= 35) {
            c.estadisticasPorSenal.tramoTemprano.total += 1;
            c.estadisticasPorSenal.tramoTemprano.aciertos += gano;
        } else if (min > 35 && min <= 65) {
            c.estadisticasPorSenal.tramoMedio.total += 1;
            c.estadisticasPorSenal.tramoMedio.aciertos += gano;
        } else if (min > 65) {
            c.estadisticasPorSenal.tramoTardio.total += 1;
            c.estadisticasPorSenal.tramoTardio.aciertos += gano;
        }
        if (rL !== rV) {
            c.estadisticasPorSenal.ventajaRoja.total += 1;
            c.estadisticasPorSenal.ventajaRoja.aciertos += gano;
        }
    }

    c.partidosCerrados = (c.partidosCerrados || 0) + 1;
    c.partidosCerradosIds.push(pid);
    recalibrarPesosYLecciones(c);
    guardarConocimiento(c);

    return { ok: true, bucket, resultado: res, partidosCerrados: c.partidosCerrados };
}

/**
 * Léxico táctico variado local (no repetitivo) + lecciones aprendidas.
 */
const FRASES_ASEDIO = [
    'está inclinando la cancha con llegadas limpias y remates entre los tres palos',
    'sostiene un asedio constante sobre el área rival generando ocasiones de alto peligro',
    'acumula volumen ofensivo real y obliga al arquero contrario a intervenir repetidamente',
    'impone ritmo vertical y pisa zona de definición con mucha mayor frecuencia'
];

const FRASES_RITMO_ABIERTO = [
    'El trámite está partido de ida y vuelta, con transiciones rápidas y defensas exigidas',
    'Ambos equipos dejan espacios entre líneas y generan llegadas claras en las dos áreas',
    'El ritmo del partido favorece el intercambio constante de golpes y jugadas de peligro'
];

const FRASES_CERRADO = [
    'El ritmo es espeso y las defensas neutralizan los espacios antes de pisar el área',
    'Partido trabado en mediocampo, sin profundidad ni remates francos al arco',
    'Escasa fluidez ofensiva en ambos frentes; predomina la contención táctica'
];

function elegirFraseSinRepetir(lista, infoId) {
    const c = cargarConocimiento();
    const seed = String(infoId || Date.now()).split('').reduce((s, ch) => s + ch.charCodeAt(0), 0);
    for (let i = 0; i < lista.length; i++) {
        const cand = lista[(seed + i) % lista.length];
        if (!c.vocabularioUsadoReciente.includes(cand)) {
            c.vocabularioUsadoReciente = [cand, ...c.vocabularioUsadoReciente].slice(0, 6);
            guardarConocimiento(c);
            return cand;
        }
    }
    return lista[seed % lista.length];
}

/**
 * Construye el dossier técnico completo con toda la telemetría profunda, Live Odds,
 * tabla, últimos 5 juegos y eventos clave para que el LLM razone con datos reales.
 */
function construirBloqueContextoProfundo(analisis) {
    const { info, estado, formaL, formaV, delta, casosSimilares, seleccion } = analisis || {};
    if (!info || !estado) return '';
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visitante';
    const lineas = [];

    lineas.push(`Partido: ${loc} ${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0} ${vis} (${info.ligaNombre || info.ligaId || 'Fútbol'}, ${info.estado || estado.minuto + "'"})`);
    if (info.telemetriaDisponible) {
        lineas.push(
            `En cancha: ${loc} [${estado.sotL} al arco, ${estado.shotsL} tiros, ${estado.blkV || 0} bloqueados por rival, ${estado.corL} córners, ${estado.clrL || 0} despejes, ${estado.ycL || 0} amarillas, ${estado.rojasL} rojas, ${estado.acrL || 0}/${estado.crsL || 0} centros] | ` +
            `${vis} [${estado.sotV} al arco, ${estado.shotsV} tiros, ${estado.blkL || 0} bloqueados por rival, ${estado.corV} córners, ${estado.clrV || 0} despejes, ${estado.ycV || 0} amarillas, ${estado.rojasV} rojas, ${estado.acrV || 0}/${estado.crsV || 0} centros]`
        );
    } else {
        lineas.push(
            `En cancha: SIN estadísticas en vivo de tiros/córners/posesión/despejes en ESPN ` +
            `(PROHIBIDO decir "0 tiros", "maneja la pelota" o inventar dominio; solo constan tarjetas: ` +
            `${loc} ${estado.ycL || 0} amarillas/${estado.rojasL} rojas vs ${vis} ${estado.ycV || 0} amarillas/${estado.rojasV} rojas).`
        );
    }

    const banderas = [];
    if (estado.muroDefensivoContraL) banderas.push(`Muro defensivo de ${vis}`);
    if (estado.muroDefensivoContraV) banderas.push(`Muro defensivo de ${loc}`);
    if (estado.posesionEsterilL) banderas.push(`Posesión estéril de ${loc}`);
    if (estado.posesionEsterilV) banderas.push(`Posesión estéril de ${vis}`);
    if (banderas.length) lineas.push(`Alertas de campo: ${banderas.join(' · ')}`);

    if (delta?.disponible) {
        lineas.push(`Ritmo últimos ${delta.deltaMin} min: ${loc} [${delta.deltaSotL} al arco, ${delta.deltaCorL} córners] vs ${vis} [${delta.deltaSotV} al arco, ${delta.deltaCorV} córners]`);
    }

    const c = info.cuotas;
    if (c?.live) {
        const l1x2 = c.live.completo1X2
            ? `1X2 vivo: ${loc} (L) ${c.live.H} / Empate ${c.live.D} / ${vis} (V) ${c.live.A}${c.completo1X2 ? ` (pre: ${loc} ${c.H} / Empate ${c.D} / ${vis} ${c.A})` : ''}`
            : '';
        const lou = c.live.completosTotales ? `O/U ${c.live.lineaTotales}: Over ${c.live.Over} / Under ${c.live.Under}` : '';
        lineas.push(`Mercado en vivo (${c.live.proveedor}): ${[l1x2, lou].filter(Boolean).join(' | ')}`);
    } else if (c?.completo1X2) {
        lineas.push(`Cuotas pre-partido (${c.proveedor}): ${loc} (L) ${c.H} / Empate ${c.D} / ${vis} (V) ${c.A}`);
    }

    const tL = info.tabla?.local, tV = info.tabla?.visita;
    if (tL?.rank || tV?.rank) {
        lineas.push(`Tabla: ${loc} #${tL?.rank ?? '-'} (${tL?.points ?? '-'} pts, dif ${tL?.diff ?? '-'}) vs ${vis} #${tV?.rank ?? '-'} (${tV?.points ?? '-'} pts, dif ${tV?.diff ?? '-'})`);
    }

    const uL = info.ultimos5?.local, uV = info.ultimos5?.visita;
    if (uL?.lista?.length || uV?.lista?.length) {
        const fmtU = (u, nom) => u?.lista?.length
            ? `${nom} [${u.racha}: ${u.lista.slice(0, 4).map(x => `${x.res} ${x.score} vs ${x.rival}`).join(', ')}]`
            : `${nom} s/d`;
        lineas.push(`Últimos juegos reales: ${fmtU(uL, loc)} | ${fmtU(uV, vis)}`);
    } else if (formaL?.pj || formaV?.pj) {
        lineas.push(`Forma reciente: ${loc} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC) vs ${vis} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC)`);
    }

    if (Array.isArray(info.eventosClave) && info.eventosClave.length) {
        lineas.push(`Eventos recientes: ${info.eventosClave.slice(-4).map(e => `${e.min} ${e.tipo}${e.equipo ? ` (${e.equipo})` : ''}`).join(' · ')}`);
    }
    try {
        const VIVO = require('./vivo_global');
        if (VIVO?.describirTendenciaModelo) {
            const tend = VIVO.describirTendenciaModelo(analisis);
            if (tend) lineas.push(`Proyección numérica del algoritmo: ${tend}`);
        }
    } catch (e) {}
    if (casosSimilares?.resumenTexto) lineas.push(casosSimilares.resumenTexto);
    if (seleccion?.motivos?.length) lineas.push(`Notas motor: ${seleccion.motivos.slice(0, 3).join(' | ')}`);
    return lineas.join('\n');
}

function sanitizarTextoTelegram(raw) {
    const txt = String(raw || '').trim();
    if (!txt || /bankroll|capital|presupuesto|apuesta responsable/i.test(txt)) return '';
    return txt
        .replace(/^```(?:json|html|markdown|md)?\s*/i, '')
        .replace(/```\s*$/i, '')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
        .replace(/__([^_\n]+)__/g, '<b>$1</b>')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/\s*\([^()\n]*%[^()\n]*\)/g, '')
        .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 pct')
        .replace(/%/g, '')
        .replace(/\s*@\s*/g, ' en ')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function decodificarCadenaJson(s) {
    return String(s || '')
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '')
        .replace(/\\t/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .trim();
}

function parsearRespuestaCriticaLLM(raw) {
    const limpio = String(raw || '').trim();
    if (!limpio) return { okJson: false, vetoContextual: false, razonVeto: '', respuesta: '' };

    const sinFence = limpio.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const candidatos = [sinFence];
    const match = sinFence.match(/\{[\s\S]*\}/);
    if (match && match[0] !== sinFence) candidatos.push(match[0]);

    for (const c of candidatos) {
        try {
            const obj = JSON.parse(c);
            if (obj && typeof obj === 'object' && typeof obj.respuesta === 'string' && obj.respuesta.trim()) {
                return {
                    okJson: true,
                    vetoContextual: obj.veto_contextual === true,
                    razonVeto: String(obj.razon_veto || '').trim(),
                    respuesta: obj.respuesta.trim()
                };
            }
        } catch (e) {}
    }

    // Rescate tolerante cuando el JSON tiene saltos de línea sin escapar o truncado menor
    const mResp = sinFence.match(/"respuesta"\s*:\s*"((?:[^"\\]|\\.)*)"?/s);
    if (mResp && mResp[1]) {
        const respRescatada = decodificarCadenaJson(mResp[1]).replace(/["}\s]+$/, '').trim();
        if (respRescatada.length >= 12) {
            const mVeto = sinFence.match(/"veto_contextual"\s*:\s*(true|false)/i);
            const mRazon = sinFence.match(/"razon_veto"\s*:\s*"((?:[^"\\]|\\.)*)"/s);
            return {
                okJson: true,
                vetoContextual: Boolean(mVeto && mVeto[1].toLowerCase() === 'true'),
                razonVeto: mRazon ? decodificarCadenaJson(mRazon[1]) : '',
                respuesta: respRescatada
            };
        }
    }

    // Nunca filtrar JSON roto o llaves crudas como texto final
    if (/^\s*\{/.test(sinFence) || /"veto_contextual"|"razon_veto"|"respuesta"\s*:/.test(sinFence)) {
        return { okJson: false, vetoContextual: false, razonVeto: '', respuesta: '' };
    }
    return { okJson: false, vetoContextual: false, razonVeto: '', respuesta: sinFence };
}

/**
 * Auditoría contextual + redacción humana en UNA sola llamada al LLM (Xiaomi MiMo v2.6 Flash):
 * Recibe toda la telemetría profunda, Live Odds, tabla y últimos juegos; si hay
 * candidata numérica puede aplicar veto contextual sólido (nunca inventa picks ni %).
 */
async function redactarConVocabularioInteligente(analisis, textoBaseLocal) {
    if (!analisis || !analisis.seleccion) return textoBaseLocal;
    try {
        const LLM = require('./llm_cliente');
        const cfg = LLM.cargarConfig ? LLM.cargarConfig() : null;
        if (!cfg || !cfg.activo || !cfg.apiKey) return textoBaseLocal;

        const { info, seleccion } = analisis;
        const c = cargarConocimiento();
        const lecciones = c.leccionesTacticas.length
            ? `Aprendizajes acumulados:\n- ${c.leccionesTacticas.join('\n- ')}`
            : '';

        const dossier = construirBloqueContextoProfundo(analisis);
        const veredicto = seleccion.operar
            ? `Candidato del motor numérico: ${seleccion.jugada.jugadaLimpia} (${seleccion.jugada.explicacion})`
            : `Dictamen previo del motor numérico: ${seleccion.decision}`;

        if (seleccion.operar) {
            const systemAuditor =
                `Eres un analista y auditor experto de fútbol en vivo hablando por Telegram en español natural. ` +
                `Evalúa el candidato numérico frente a TODA la evidencia real (despejes, bloqueos, Live Odds, tabla, últimos rivales, eventos clave). ` +
                `Si detectas una trampa o contradicción seria no cubierta (p. ej. lesión/VAR reciente, favorito venciendo pero asediado con Live Odds en contra, o muro defensivo extremo), pon "veto_contextual": true y explica brevemente por qué conviene esperar. ` +
                `Si la jugada es coherente con cancha y mercado, pon "veto_contextual": false y redáctala natural en 2 a 4 líneas corridas. ` +
                `Devuelve EXCLUSIVAMENTE JSON válido con formato {"veto_contextual": boolean, "razon_veto": string, "respuesta": string}. ` +
                `En "respuesta": PROHIBIDO usar el símbolo %, inventar estadísticas, cuotas o tickets, usar **asteriscos** o mencionar bankroll/dinero; usa SOLO <b>negritas</b> HTML cuando ayude.`;

            const prompt =
                `${dossier}\n\n${veredicto}\n` +
                (lecciones ? `\n${lecciones}\n` : '') +
                `\nResponde SOLO con el JSON solicitado.`;

            const resp = await Promise.race([
                LLM.responder(prompt, {
                    forzarTema: true,
                    soloContextoDado: true,
                    esfuerzo: 'alto',
                    maxTokens: 8192,
                    systemPrompt: systemAuditor
                }),
                new Promise(resolve => setTimeout(() => resolve({ ok: false, motivo: 'timeout_rapido' }), 55000))
            ]);

            if (!resp || !resp.ok || !resp.texto) return textoBaseLocal;
            const parsed = parsearRespuestaCriticaLLM(resp.texto);
            const respLimpia = sanitizarTextoTelegram(parsed.respuesta);
            if (!respLimpia) return textoBaseLocal;
            if (parsed.vetoContextual && parsed.razonVeto) {
                const razonLimpia = sanitizarTextoTelegram(parsed.razonVeto);
                if (razonLimpia) {
                    seleccion.operar = false;
                    seleccion.decision = 'VETADO POR AUDITORÍA CONTEXTUAL IA';
                    seleccion.jugada = null;
                    seleccion.alternativa = null;
                    seleccion.motivos = [`Auditoría contextual IA: ${razonLimpia}`, ...(seleccion.motivos || [])];
                }
            }
            return respLimpia;
        }

        const systemHumano =
            `Eres un amigo experto en fútbol en vivo hablando por Telegram en español natural. ` +
            `Habla directo, cercano y humano en 2 a 4 líneas corridas separando SIEMPRE dos cosas usando la evidencia entregada: ` +
            `1) qué escenario proyecta como más probable el algoritmo (empate, ganador o gol adicional según "Proyección numérica del algoritmo"), y ` +
            `2) por qué hoy conviene esperar o no apostar (falta de valor en cuota, cierre, equilibrio o falta de datos). ` +
            `Usa SOLO los datos entregados. NUNCA uses el símbolo %, NUNCA inventes datos/cuotas/dinero, ni uses **asteriscos**; usa SOLO <b>negritas</b> HTML suaves.`;

        const prompt =
            `Explícame qué proyecta el algoritmo como más probable para el partido y por qué recomienda esperar sin apostar:\n\n` +
            `${dossier}\n\n${veredicto}\n` +
            (lecciones ? `\n${lecciones}` : '');

        const resp = await Promise.race([
            LLM.responder(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                esfuerzo: 'alto',
                maxTokens: 8192,
                systemPrompt: systemHumano
            }),
            new Promise(resolve => setTimeout(() => resolve({ ok: false, motivo: 'timeout_rapido' }), 55000))
        ]);

        if (!resp || !resp.ok || !resp.texto) return textoBaseLocal;
        const parsedHumano = parsearRespuestaCriticaLLM(resp.texto);
        const limpio = sanitizarTextoTelegram(parsedHumano.respuesta || resp.texto);
        return limpio || textoBaseLocal;
    } catch (e) {
        return textoBaseLocal;
    }
}

/**
 * Respuesta humana conversacional con razonamiento real sobre partidos en vivo,
 * historial reciente del chat, predicciones guardadas y aprendizaje ML.
 */
async function responderConversacionHumana(textoUsuario, { vivos = [], analisisActivo = null, historialTurnos = [] } = {}) {
    const listaTexto = vivos.length
        ? vivos.slice(0, 15).map(p => `- ${p.local?.nombre} ${p.local?.goles}-${p.visitante?.goles} ${p.visitante?.nombre} (${p.estado}, ${p.ligaNombre})`).join('\n')
        : 'Ahora mismo no hay partidos jugándose en vivo en ESPN.';

    let contextoActivoTxt = '';
    if (analisisActivo?.info) {
        try {
            const dossierActivo = construirBloqueContextoProfundo(analisisActivo);
            const decTxt = analisisActivo.seleccion?.operar && analisisActivo.seleccion?.jugada
                ? `Jugada activa del motor: ${analisisActivo.seleccion.jugada.jugadaLimpia}`
                : `Dictamen actual del motor: ${analisisActivo.seleccion?.decision || 'ESPERAR'}`;
            contextoActivoTxt = `Partido activo que acabamos de revisar:\n${dossierActivo}\n${decTxt}`;
        } catch (e) {}
    }

    try {
        const LLM = require('./llm_cliente');
        const cfg = LLM.cargarConfig ? LLM.cargarConfig() : null;
        if (!cfg || !cfg.activo || !cfg.apiKey) {
            if (analisisActivo?.info) {
                const { info, seleccion } = analisisActivo;
                const jug = seleccion?.operar && seleccion?.jugada ? `Jugada activa: ${seleccion.jugada.jugadaLimpia}` : (seleccion?.decision || 'ESPERAR');
                return `Sobre <b>${info.local?.nombre} ${info.local?.goles}-${info.visitante?.goles} ${info.visitante?.nombre}</b> (${info.estado || info.minuto + "'"}): ${jug}.`;
            }
            return vivos.length
                ? `Ahora mismo hay ${vivos.length} partido(s) en vivo:\n${listaTexto}\n\nDime cuál quieres que revise a detalle o escríbeme /radar para ver dónde hay ventaja.`
                : 'Ahorita no hay partidos jugándose en vivo en ESPN. Apenas arranque alguno te lo analizo.';
        }

        let historial = '';
        if (Array.isArray(historialTurnos) && historialTurnos.length) {
            historial = historialTurnos
                .map(u => `Usuario: ${u.pregunta}\nTú respondiste: ${String(u.respuesta || '').replace(/<[^>]+>/g, '').slice(0, 260)}`)
                .join('\n---\n');
        }
        let ultimasPreds = '';
        try {
            const dbMod = require('../base_datos_quant');
            if (!historial) {
                const ult = dbMod.obtenerUltimasConversaciones(4) || [];
                if (ult.length) {
                    historial = ult.reverse()
                        .map(u => `Usuario: ${u.pregunta}\nTú respondiste: ${String(u.respuesta || '').replace(/<[^>]+>/g, '').slice(0, 260)}`)
                        .join('\n---\n');
                }
            }
            const db = dbMod.obtenerDB();
            const rowsP = db.prepare(`
                SELECT local, visita, mercado, aprobado, acierto, marcador_final
                FROM predicciones_ia
                ORDER BY id DESC LIMIT 5
            `).all();
            if (rowsP.length) {
                ultimasPreds = rowsP.map(r =>
                    `${r.local} vs ${r.visita} (${r.mercado || 'sin jugada'}, ${r.marcador_final ? `final ${r.marcador_final}, acierto=${r.acierto}` : 'en curso'})`
                ).join(' | ');
            }
        } catch (e) {}

        let aprendizajeTxt = '';
        try {
            const mc = require('./memoria_casos').resumenObservaciones();
            const c = cargarConocimiento();
            const estadoMl = mc.modeloWalkForward?.validadoWalkForward
                ? `ML Walk-Forward ACTIVO (log-loss ${mc.modeloWalkForward.logLossOutOfSample} vs base ${mc.modeloWalkForward.logLossBaseline})`
                : `ML en recolección (${mc.cerradas || 0}/60 obs cerradas, ${mc.partidosCerrados || 0}/25 partidos)`;
            aprendizajeTxt = `Aprendizaje actual: ${mc.totalObservaciones || 0} observaciones en vivo, ${mc.partidosCerrados || c.partidosCerrados || 0} partidos cerrados, ${estadoMl}, pesos (tiros al arco ${c.pesosAprendidos.pesoSot}, tiros ${c.pesosAprendidos.pesoShots}, córners ${c.pesosAprendidos.pesoCorners}).`;
        } catch (e) {}

        const systemHumano =
            `Eres un analista y amigo experto en apuestas de fútbol en vivo hablando por Telegram en español natural. ` +
            `Responde en 2 a 5 líneas corridas y humanas razonando de verdad con el usuario, sin frases robóticas. ` +
            `Usa SOLO los partidos reales en vivo, el partido activo recién analizado, el historial de chat, las predicciones recientes y el aprendizaje entregados aquí. ` +
            `Si el usuario pregunta por el partido que acaban de revisar, mantén coherencia total con su jugada activa sin contradecirte. ` +
            `REGLAS DURAS: PROHIBIDO escribir el símbolo %, inventar porcentajes de memoria, inventar partidos o cuotas, o hablar de dinero/bankroll. ` +
            `Usa SOLO <b>negritas</b> en HTML de Telegram, nunca **asteriscos**.`;

        const prompt =
            `Mensaje del usuario: "${textoUsuario}"\n\n` +
            (contextoActivoTxt ? `${contextoActivoTxt}\n\n` : '') +
            `Partidos EN VIVO en ESPN ahora mismo:\n${listaTexto}\n\n` +
            (ultimasPreds ? `Últimos análisis registrados: ${ultimasPreds}\n\n` : '') +
            (historial ? `Conversación reciente:\n${historial}\n\n` : '') +
            (aprendizajeTxt ? `${aprendizajeTxt}\n\n` : '') +
            `Responde de forma humana, directa y útil en Telegram HTML (puedes usar <b>negritas</b> suaves si ayuda a leer).`;

        const resp = await Promise.race([
            LLM.responder(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                esfuerzo: 'alto',
                maxTokens: 8192,
                systemPrompt: systemHumano
            }),
            new Promise(resolve => setTimeout(() => resolve({ ok: false, motivo: 'timeout_rapido' }), 55000))
        ]);

        if (resp && resp.ok && resp.texto && !/%/.test(resp.texto)) {
            return resp.texto.trim();
        }
    } catch (e) {}

    return vivos.length
        ? `Ahora mismo se están jugando ${vivos.length} partido(s) en vivo:\n${listaTexto}\n\nDime el nombre del que quieras revisar o pon <b>/radar</b> para buscar la mejor jugada.`
        : 'Ahora mismo no veo partidos jugándose en vivo en ESPN. Si quieres reviso /radar apenas empiece alguno.';
}

function formatearResumenAprendizaje() {
    const c = cargarConocimiento();
    let aa = null;
    try { aa = require('./auto_alimentacion').resumen(); } catch (e) {}
    let mc = null;
    try { mc = require('./memoria_casos').resumenObservaciones(); } catch (e) {}
    let bloqueAuditoria = '';
    try {
        const BT = require('./backtest_roi');
        const txtAud = BT.formatearAuditoriaTexto(BT.auditarSistemaCompleto());
        if (txtAud) bloqueAuditoria = `\n${txtAud}`;
    } catch (e) {}

    const lineasMercados = Object.entries(c.estadisticasPorMercado)
        .filter(([, s]) => s.total > 0)
        .map(([k, s]) => {
            const nLive = s.nConPl || 0;
            const plTxt = nLive > 0 ? ` · ${nLive} con cuota live (${s.plAcumulado >= 0 ? '+' : ''}${Number(s.plAcumulado || 0).toFixed(2)}u)` : '';
            return `• <b>${k}:</b> ${s.aciertos} aciertos / ${s.total - s.push} resueltas${s.push ? ` (${s.push} nulas)` : ''}${plTxt}`;
        });

    const textoMercados = lineasMercados.length
        ? lineasMercados.join('\n')
        : '• Aún acumulando partidos cerrados en esta nueva arquitectura en vivo.';

    const textoLecciones = c.leccionesTacticas.length
        ? c.leccionesTacticas.map(l => `• ${l}`).join('\n')
        : '• El motor irá sintetizando reglas tácticas conforme finalicen los partidos observados.';

    let estadoLLM = 'Léxico táctico local evolutivo';
    try {
        const cfg = require('./llm_cliente').cargarConfig();
        if (cfg.activo && cfg.apiKey) estadoLLM = `Léxico evolutivo + Xiaomi MiMo (${cfg.model})`;
    } catch (e) {}

    let bloqueIA = '';
    try {
        const AUD_IA = require('./auditoria_ia');
        bloqueIA = AUD_IA.formatearAuditoriaIATexto(AUD_IA.obtenerResumenAuditoriaIA());
    } catch (_) {}

    const mw = mc?.modeloWalkForward;
    const rep = mc?.reporteWalkForward;
    const estadoML = mw
        ? `Activo y validado [${mw.tipoGolGanador || 'LOGREG'}] (log-loss ${mw.logLossOutOfSample} vs Poisson ${mw.logLossBaseline}${mw.validado1X2 ? ` | 1X2: ${mw.logLoss1X2OutOfSample} vs ${mw.logLoss1X2Baseline}` : ''}, n=${mw.partidosDistintos} partidos)`
        : (rep && (mc?.cerradas || 0) >= 60 && (mc?.partidosCerrados || 0) >= 25
            ? `En espera de superar baseline justo de Poisson (gol: ${rep.logLossOutOfSample} vs ${rep.logLossBaseline} | 1X2: ${rep.logLoss1X2OutOfSample} vs ${rep.logLoss1X2Baseline}, n=${rep.partidosDistintos} partidos)`
            : `Recopilando muestra (${mc?.cerradas || 0}/60 observaciones cerradas y ${mc?.partidosCerrados || 0}/25 partidos para validar walk-forward)`);

    return `🧠 <b>ESTADO DE APRENDIZAJE Y RETROALIMENTACIÓN</b>\n\n` +
        `📡 <b>Observaciones minuto a minuto:</b> ${mc?.totalObservaciones ?? c.totalSnapshots ?? 0} (${mc?.partidosUnicos ?? 0} partidos distintos)\n` +
        `🏁 <b>Partidos cerrados con resultado real:</b> ${Math.max(c.partidosCerrados || 0, mc?.partidosCerrados || 0)} (BD global: ${aa?.predicciones ?? 0})\n` +
        `🤖 <b>Modelo ML Walk-Forward:</b> ${estadoML}\n` +
        `⚙️ <b>Pesos calibrados en cancha:</b> Tiros al arco ${c.pesosAprendidos.pesoSot} · Tiros ${c.pesosAprendidos.pesoShots} · Córners ${c.pesosAprendidos.pesoCorners}\n` +
        `🗣️ <b>Vocabulario y redacción:</b> ${estadoLLM}${bloqueAuditoria ? `\n${bloqueAuditoria}` : ''}${bloqueIA ? `\n\n${bloqueIA}` : ''}\n\n` +
        `📊 <b>Rendimiento por tipo de jugada:</b>\n${textoMercados}\n\n` +
        `💡 <b>Patrones aprendidos:</b>\n${textoLecciones}`;
}

module.exports = {
    RUTA_CONOCIMIENTO,
    cargarConocimiento,
    guardarConocimiento,
    bucketMercado,
    evaluarJugadaReal,
    extraerProximoGolScorerDeSummary,
    extraerMarcadorHTDeSummary,
    inferirMarcadorHTDeSnapshots,
    inferirProximoGolDeSnapshots,
    esJugadaYaResueltaAlEmitir,
    esCuotaPrePartidoObsoleta,
    registrarSnapshotVivo,
    registrarCierrePartidoVivo,
    elegirFraseSinRepetir,
    FRASES_ASEDIO,
    FRASES_RITMO_ABIERTO,
    FRASES_CERRADO,
    redactarConVocabularioInteligente,
    construirBloqueContextoProfundo,
    parsearRespuestaCriticaLLM,
    sanitizarTextoTelegram,
    responderConversacionHumana,
    formatearResumenAprendizaje
};
