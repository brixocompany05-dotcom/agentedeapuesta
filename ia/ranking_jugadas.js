'use strict';

/**
 * RANKING DE JUGADAS
 * ==================
 * Toma TODOS los mercados evaluados por el agente y devuelve una lectura corta:
 *  - recomendada: la jugada oficial del agente (o SIN JUGADA)
 *  - más probable: la que más chance tiene de salir
 *  - mejor valor: la de mayor EV (aunque no sea la más probable)
 *  - alternativa: segunda opción razonable
 *
 * También guarda todos los candidatos en `candidatos_jugadas` para cerrarlos
 * con el resultado real y medir, por mercado, qué funciona y qué no.
 */

const U = require('./util');
const { asegurarTabla } = require('./esquema_candidatos');

const PISO_CUOTA = 1.45;

function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function slug(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'x';
}

function fbSync() {
    try { return require('./firebase_sync'); } catch (_) { return null; }
}

function etiquetaClave(clave, info = null) {
    const c = String(clave || '').toUpperCase();
    const loc = info?.local?.nombre || 'Local';
    const vis = info?.visitante?.nombre || 'Visita';
    if (c === 'L') return `Gana ${loc}`;
    if (c === 'E') return 'Empate';
    if (c === 'V') return `Gana ${vis}`;
    if (c === '1X') return `${loc} o empate`;
    if (c === 'X2') return `${vis} o empate`;
    if (c === 'DNB_L') return `${loc} sin empate (DNB)`;
    if (c === 'DNB_V') return `${vis} sin empate (DNB)`;
    if (c === 'BTTS_SI') return 'Ambos equipos anotan (Sí)';
    if (c === 'BTTS_NO') return 'Ambos equipos anotan (No)';
    if (c.startsWith('OVER_')) return `Más de ${c.slice(5)} goles`;
    if (c.startsWith('UNDER_')) return `Menos de ${c.slice(6)} goles`;
    if (c.startsWith('HT_OVER_')) return `Más de ${c.slice(8)} goles en 1T`;
    if (c.startsWith('HT_UNDER_')) return `Menos de ${c.slice(9)} goles en 1T`;
    if (c === 'HT_L') return `${loc} gana 1er tiempo`;
    if (c === 'HT_E') return 'Empate en 1er tiempo';
    if (c === 'HT_V') return `${vis} gana 1er tiempo`;
    if (c === 'PROX_GOL_L') return `Próximo gol ${loc}`;
    if (c === 'PROX_GOL_V') return `Próximo gol ${vis}`;
    if (c === 'GOL_L_0.5') return `${loc} anota`;
    if (c === 'GOL_V_0.5') return `${vis} anota`;
    const ah = c.match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
    if (ah) return `${ah[1] === 'L' ? loc : vis} hándicap ${ah[2]}`;
    return c || 'Mercado';
}

/**
 * Resuelve la cuota de un mercado SIN mezclar precios: en vivo usa solo el
 * feed live (misma regla que resolverCuotaDetalleParaMercado: si hay feed
 * live, o pasaron 10 min, o hubo goles, jamás caer al precio pre-partido).
 * ctx: { minuto, golesActuales } para aplicar la regla de obsolescencia.
 */
function cuotaParaClave(cuotas, clave, ctx = {}) {
    if (!cuotas) return null;
    const c = String(clave || '').toUpperCase();
    const n = (v) => (Number(v) > 1.01 ? Number(v) : null);

    const deFuente = (src) => {
        if (!src) return null;
        if (c === 'L') return n(src.H);
        if (c === 'E') return n(src.D);
        if (c === 'V') return n(src.A);
        if (c === 'BTTS_SI') return n(src.bttsSi) ?? n(src.BTTS_Si);
        if (c === 'BTTS_NO') return n(src.bttsNo) ?? n(src.BTTS_No);
        const m = c.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (m) {
            const lado = m[1];
            const linea = m[2];
            const porLinea = src.totalesPorLinea?.[linea];
            if (porLinea) return n(porLinea[lado === 'OVER' ? 'Over' : 'Under']);
            if (Number(src.lineaTotales) === Number(linea)) {
                return n(lado === 'OVER' ? src.Over : src.Under);
            }
            return null;
        }
        return null;
    };

    const golesAct = Number(ctx.golesActuales) || 0;
    const minAct = Number(ctx.minuto) || 0;
    const live = cuotas.live || null;
    const hayLive = !!(live && (n(live.H) || n(live.D) || n(live.A) || n(live.Over) || n(live.Under)));

    if (!hayLive) {
        // Sin feed live: el precio pre solo es válido al inicio del partido.
        if (minAct >= 10 || golesAct > 0) return null;
        return deFuente(cuotas);
    }

    // Detectar feed live congelado (repite exactamente la línea pre ya con goles).
    const live1X2Congelada = Boolean(
        golesAct > 0 && n(cuotas.H) && n(cuotas.D) && n(cuotas.A) &&
        n(live.H) && n(live.D) && n(live.A) &&
        Math.abs(Number(live.H) - Number(cuotas.H)) < 1e-3 &&
        Math.abs(Number(live.D) - Number(cuotas.D)) < 1e-3 &&
        Math.abs(Number(live.A) - Number(cuotas.A)) < 1e-3
    );
    const liveTotCongelada = Boolean(
        golesAct > 0 && Number.isFinite(Number(cuotas.lineaTotales)) && Number.isFinite(Number(live.lineaTotales)) &&
        Math.abs(Number(live.lineaTotales) - Number(cuotas.lineaTotales)) < 0.05 &&
        n(cuotas.Over) && n(cuotas.Under) && n(live.Over) && n(live.Under) &&
        Math.abs(Number(live.Over) - Number(cuotas.Over)) < 1e-3 &&
        Math.abs(Number(live.Under) - Number(cuotas.Under)) < 1e-3
    );
    if (live1X2Congelada && ['L', 'E', 'V', '1X', 'X2', 'DNB_L', 'DNB_V'].includes(c)) return null;
    if (liveTotCongelada && /^(OVER|UNDER)_/.test(c)) return null;
    return deFuente(live);
}

function fusionar(a, b) {
    return {
        ...a,
        ...b,
        clave: a.clave,
        mercado: (b.mercado && b.mercado.length > (a.mercado || '').length) ? b.mercado : a.mercado,
        prob: b.prob ?? a.prob,
        cuota: b.cuota ?? a.cuota,
        ev: b.ev ?? a.ev,
        edge: b.edge ?? a.edge,
        bloqueo: b.bloqueo || a.bloqueo || null,
        tipo: b.tipo || a.tipo || null
    };
}

function normalizarCandidato(c, info = null) {
    if (!c) return null;
    const clave = String(c.clave || c.claveJugada || '').toUpperCase();
    if (!clave) return null;
    const prob = num(c.prob ?? c.probModelo ?? c.probBruta ?? c.probabilidad);
    const ctxCuota = info?.esEnVivo ? {
        minuto: Number(info.minuto) || 0,
        golesActuales: (Number(info.local?.goles) || 0) + (Number(info.visitante?.goles) || 0)
    } : {};
    const cuota = num(c.cuotaMercado ?? c.cuota) ?? cuotaParaClave(info?.cuotas, clave, ctxCuota);
    const evDirecto = num(c.ev);
    const ev = evDirecto !== null
        ? evDirecto
        : (prob !== null && cuota !== null ? +(prob * cuota - 1).toFixed(4) : null);
    const implicita = cuota !== null ? +(1 / cuota).toFixed(4) : null;
    const edge = (prob !== null && implicita !== null) ? +(prob - implicita).toFixed(4) : null;
    const mercado = c.mercado || c.jugadaLimpia || etiquetaClave(clave, info);
    const bloqueo = c.bloqueo ? String(c.bloqueo) : null;
    return {
        clave,
        tipo: c.tipo || null,
        mercado,
        jugadaLimpia: c.jugadaLimpia || mercado,
        prob,
        cuota,
        probImplicita: implicita,
        ev,
        edge,
        bloqueo,
        elegible: Boolean(cuota !== null && cuota >= PISO_CUOTA && !bloqueo && prob !== null && prob > 0.02 && prob < 0.98)
    };
}

/**
 * Construye el ranking a partir de un `analisis` del agente.
 * No inventa cuotas: si un mercado no tiene precio, se queda sin cuota.
 */
function construirRanking(analisis = {}) {
    const info = analisis.info || {};
    const estado = analisis.estado || {};
    const seleccion = analisis.seleccion || {};
    const pool = [];

    const agregar = (c) => {
        const n = normalizarCandidato(c, info);
        if (n) pool.push(n);
    };

    if (Array.isArray(seleccion.candidatosTodos)) seleccion.candidatosTodos.forEach(agregar);
    if (Array.isArray(seleccion.candidatosTop)) seleccion.candidatosTop.forEach(agregar);
    if (seleccion.jugada) agregar(seleccion.jugada);
    if (seleccion.alternativa) agregar(seleccion.alternativa);
    if (seleccion.inclinacion) agregar(seleccion.inclinacion);

    // Mercados base: aunque el selector no los haya evaluado, existen en la
    // probabilidad del modelo. Se agregan solo si hay cuota real.
    const p = estado.probs;
    if (p) {
        const base = [
            ['L', p.L], ['E', p.E], ['V', p.V],
            ['BTTS_SI', p.btts], ['OVER_1.5', p.over15], ['UNDER_1.5', p.under15],
            ['OVER_2.5', p.over25], ['UNDER_2.5', p.under25],
            ['OVER_3.5', p.over35], ['UNDER_3.5', p.under35],
            ['DNB_L', p.dnbL], ['DNB_V', p.dnbV],
            ['1X', p['1X']], ['X2', p.X2]
        ];
        for (const [clave, prob] of base) {
            if (num(prob) !== null) agregar({ clave, prob });
        }
    }

    const porClave = new Map();
    for (const c of pool) {
        const prev = porClave.get(c.clave);
        porClave.set(c.clave, prev ? fusionar(prev, c) : c);
    }
    const candidatos = [...porClave.values()].filter(c => c.prob !== null);

    const conCuota = candidatos.filter(c => c.cuota !== null);
    const porProb = [...conCuota].sort((a, b) => b.prob - a.prob);
    const porEv = [...conCuota].filter(c => c.ev !== null).sort((a, b) => b.ev - a.ev);

    const masProbable = porProb[0] || null;
    const mejorValor = porEv[0] || null;
    const recomendada = seleccion.operar && seleccion.jugada
        ? normalizarCandidato(seleccion.jugada, info)
        : null;

    const alternativa = porProb
        .filter(c => c.clave !== masProbable?.clave && c.clave !== recomendada?.clave &&
            c.clave !== mejorValor?.clave && !c.bloqueo)
        .find(c => c.cuota >= PISO_CUOTA) || null;

    return {
        total: candidatos.length,
        recomendada,
        masProbable,
        mejorValor,
        alternativa,
        topProbabilidad: porProb.slice(0, 6),
        topValor: porEv.slice(0, 6),
        candidatos
    };
}

function formatearRanking(analisis = {}) {
    const r = construirRanking(analisis);
    if (!r.total) return '';
    const gateOk = (() => {
        try { return Boolean(require('./modo_operacion').apuestasPermitidas().apuestasPermitidas); }
        catch (_) { return false; }
    })();
    const pct = (v) => `${Math.round((Number(v) || 0) * 100)} pct`;
    const cuota = (v) => (v === null || v === undefined) ? 'sin cuota' : `cuota ${Number(v).toFixed(2)}`;
    const evTxt = (v) => {
        if (v === null || v === undefined) return 'EV n/d';
        const n = Number(v);
        return `EV ${n >= 0 ? '+' : ''}${(n * 100).toFixed(1)} pct`;
    };
    const linea = (etiqueta, c, extra = '') => {
        if (!c) return `${etiqueta}: <b>ninguna</b>`;
        return `${etiqueta}: <b>${esc(c.mercado)}</b> (${pct(c.prob)}, ${cuota(c.cuota)}${extra})`;
    };
    const recomendada = r.recomendada
        ? linea('Recomendada', r.recomendada)
        : 'Recomendada: <b>SIN JUGADA</b>';
    // Gate en RECHAZADO: los EV mostrados serían ruido (probabilidades del modelo
    // sin edge demostrado) — se ocultan hasta que el gate apruebe.
    const mejor = r.mejorValor
        ? (gateOk
            ? `${linea('Mejor valor', r.mejorValor, `, ${evTxt(r.mejorValor.ev)}`)}${r.mejorValor.ev > 0 ? '' : ' — no alcanza'}`
            : `${linea('Mejor valor', r.mejorValor)} — <i>EV oculto (Gate RECHAZADO)</i>`)
        : 'Mejor valor: <b>ninguna</b>';
    return [
        '🎯 <b>Ranking de jugadas</b>',
        recomendada,
        linea('Más probable', r.masProbable),
        mejor,
        linea('Alternativa', r.alternativa)
    ].join('\n');
}

function guardarCandidatos(analisis = {}, { fase = null, origen = null, dbOverride = null } = {}) {
    const info = analisis.info || {};
    if (!info.partidoId) return 0;
    if (!dbOverride && process.env.NODE_TEST_CONTEXT) return 0;
    try {
        const db = dbOverride || require('../base_datos_quant').obtenerDB();
        asegurarTabla(db);
        const r = construirRanking(analisis);
        if (!r.total) return 0;
        const faseFinal = fase || (info.esEnVivo ? 'VIVO' : 'PREVIA');
        const minuto = Number(analisis.estado?.minuto ?? info.minuto) || 0;
        const fecha = new Date().toISOString();
        const claveElegida = analisis.seleccion?.operar && analisis.seleccion?.jugada?.clave
            ? String(analisis.seleccion.jugada.clave).toUpperCase()
            : null;
        const stmt = db.prepare(`
            INSERT INTO candidatos_jugadas (
                id, partido_id, liga_id, liga_nombre, local, visita, fase, fecha, minuto,
                clave, mercado, prob, cuota, prob_implicita, ev, edge, bloqueo, elegida,
                marcador_momento_l, marcador_momento_v, metadata_json, creado_el
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(id) DO UPDATE SET
                prob=excluded.prob, cuota=excluded.cuota,
                prob_implicita=excluded.prob_implicita, ev=excluded.ev, edge=excluded.edge,
                bloqueo=excluded.bloqueo,
                elegida=MAX(candidatos_jugadas.elegida, excluded.elegida),
                metadata_json=excluded.metadata_json
        `);
        let guardados = 0;
        for (const c of r.candidatos) {
            if (c.cuota === null) continue;
            const id = [
                info.partidoId, faseFinal, minuto, slug(c.clave)
            ].join('_');
            const elegida = claveElegida === c.clave ? 1 : 0;
            const meta = {
                origen: origen || analisis.seleccion?.origen || null,
                decision: analisis.seleccion?.decision || null,
                telemetriaDisponible: Boolean(info.telemetriaDisponible),
                bloqueos: Array.isArray(analisis.seleccion?.bloqueosModelo)
                    ? analisis.seleccion.bloqueosModelo.slice(0, 5)
                    : []
            };
            const res = stmt.run(
                id, String(info.partidoId), info.ligaId || null, info.ligaNombre || null,
                info.local?.nombre || null, info.visitante?.nombre || null,
                faseFinal, fecha, minuto, c.clave, c.mercado, c.prob, c.cuota,
                c.probImplicita, c.ev, c.edge, c.bloqueo, elegida,
                Number(info.local?.goles) || 0, Number(info.visitante?.goles) || 0,
                JSON.stringify(meta), fecha
            );
            if (res.changes) guardados++;
        }
        if (!dbOverride) fbSync()?.syncCandidatosPartido(String(info.partidoId), db);
        return guardados;
    } catch (_) {
        return 0;
    }
}

function mapAcierto(outcome) {
    const o = String(outcome || '').toUpperCase();
    if (o === 'GANADA' || o === 'MEDIA_GANADA') return 1;
    if (o === 'PERDIDA' || o === 'MEDIA_PERDIDA') return 0;
    return null;
}

function cerrarCandidatosPartido({
    partidoId, local, visita, gL, gV, gL_HT = null, gV_HT = null,
    proximoGolScorer = null, dbOverride = null
} = {}) {
    if (!partidoId) return 0;
    try {
        const db = dbOverride || require('../base_datos_quant').obtenerDB();
        asegurarTabla(db);
        const pendientes = db.prepare(`
            SELECT * FROM candidatos_jugadas WHERE partido_id = ? AND cerrado = 0
        `).all(String(partidoId));
        if (!pendientes.length) return 0;

        const CV = require('./conocimiento_vivo');
        const AUD = require('./auditoria_ia');
        const stmt = db.prepare(`
            UPDATE candidatos_jugadas
            SET marcador_final_l=?, marcador_final_v=?, outcome=?, acierto=?, roi=?,
                cerrado=1, cerrado_el=?
            WHERE id=?
        `);
        const ahora = new Date().toISOString();
        let cerrados = 0;
        for (const r of pendientes) {
            const golesMom = {
                local: Number(r.marcador_momento_l) || 0,
                visita: Number(r.marcador_momento_v) || 0
            };
            const outcome = CV.evaluarJugadaReal({
                clave: r.clave,
                mercado: r.mercado,
                local, visita,
                gL, gV, gL_HT, gV_HT,
                golesAlMomento: golesMom,
                proximoGolScorer
            }) || 'SIN_DATO';
            const acierto = mapAcierto(outcome);
            const roi = (r.cuota !== null && r.cuota !== undefined)
                ? AUD.calcularRetornoUnidad(outcome, Number(r.cuota))
                : null;
            stmt.run(Number(gL), Number(gV), outcome, acierto, roi, ahora, r.id);
            cerrados++;
        }
        if (!dbOverride) fbSync()?.syncCandidatosPartido(String(partidoId), db);
        return cerrados;
    } catch (_) {
        return 0;
    }
}

function resumenMercados({ limite = 8, dbOverride = null } = {}) {
    const vacio = { total: 0, cerrados: 0, aciertos: 0, fallos: 0, tasaAciertoPct: null, porMercado: [] };
    try {
        const db = dbOverride || require('../base_datos_quant').obtenerDB();
        asegurarTabla(db);
        const global = db.prepare(`
            SELECT COUNT(*) AS total,
                   SUM(CASE WHEN cerrado=1 THEN 1 ELSE 0 END) AS cerrados,
                   SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS aciertos,
                   SUM(CASE WHEN acierto=0 THEN 1 ELSE 0 END) AS fallos
            FROM candidatos_jugadas
        `).get();
        const filas = db.prepare(`
            SELECT clave, MAX(mercado) AS mercado,
                   COUNT(*) AS n,
                   SUM(CASE WHEN cerrado=1 THEN 1 ELSE 0 END) AS cerrados,
                   SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS aciertos,
                   SUM(CASE WHEN acierto=0 THEN 1 ELSE 0 END) AS fallos,
                   AVG(CASE WHEN roi IS NOT NULL THEN roi END) AS roiMedio,
                   SUM(CASE WHEN roi IS NOT NULL THEN roi ELSE 0 END) AS roiTotal
            FROM candidatos_jugadas
            GROUP BY clave
            HAVING COUNT(*) > 0
            ORDER BY (CASE WHEN AVG(CASE WHEN roi IS NOT NULL THEN roi END) IS NULL THEN 1 ELSE 0 END),
                     AVG(CASE WHEN roi IS NOT NULL THEN roi END) DESC,
                     COUNT(*) DESC
            LIMIT ?
        `).all(Math.max(1, Number(limite) || 8));
        const porMercado = filas.map(f => {
            const resueltos = (Number(f.aciertos) || 0) + (Number(f.fallos) || 0);
            return {
                clave: f.clave,
                mercado: f.mercado || etiquetaClave(f.clave),
                n: Number(f.n) || 0,
                cerrados: Number(f.cerrados) || 0,
                aciertos: Number(f.aciertos) || 0,
                fallos: Number(f.fallos) || 0,
                resueltos,
                tasaAciertoPct: resueltos ? +(((Number(f.aciertos) || 0) / resueltos) * 100).toFixed(1) : null,
                roiMedio: f.roiMedio === null || f.roiMedio === undefined ? null : +Number(f.roiMedio).toFixed(3),
                roiTotal: f.roiTotal === null || f.roiTotal === undefined ? null : +Number(f.roiTotal).toFixed(2)
            };
        });
        const resueltosGlobal = (Number(global?.aciertos) || 0) + (Number(global?.fallos) || 0);
        return {
            total: Number(global?.total) || 0,
            cerrados: Number(global?.cerrados) || 0,
            aciertos: Number(global?.aciertos) || 0,
            fallos: Number(global?.fallos) || 0,
            tasaAciertoPct: resueltosGlobal
                ? +(((Number(global?.aciertos) || 0) / resueltosGlobal) * 100).toFixed(1)
                : null,
            porMercado,
            nota: 'Muestra pequeña = no concluyente. No es una recomendación de apuesta.'
        };
    } catch (_) {
        return vacio;
    }
}

function resumenMotor({ dias = 7, dbOverride = null } = {}) {
    const vacio = {
        dias, partidos: 0, candidatos: 0, cerrados: 0, pendientes: 0,
        aciertos: 0, fallos: 0, tasaAciertoPct: null, roiMedio: null,
        porFase: [], topMercados: [], vetos: { total: 0, evaluados: 0, acertados: 0 },
        eventos: 0, nota: 'Muestra pequeña = no concluyente.'
    };
    try {
        const db = dbOverride || require('../base_datos_quant').obtenerDB();
        asegurarTabla(db);
        const desde = new Date(Date.now() - Math.max(1, Number(dias) || 7) * 86400000).toISOString();
        const global = db.prepare(`
            SELECT COUNT(*) AS candidatos,
                   COUNT(DISTINCT partido_id) AS partidos,
                   SUM(CASE WHEN cerrado=1 THEN 1 ELSE 0 END) AS cerrados,
                   SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS aciertos,
                   SUM(CASE WHEN acierto=0 THEN 1 ELSE 0 END) AS fallos,
                   AVG(CASE WHEN roi IS NOT NULL THEN roi END) AS roiMedio
            FROM candidatos_jugadas WHERE fecha >= ?
        `).get(desde);
        const porFase = db.prepare(`
            SELECT fase, COUNT(DISTINCT partido_id) AS partidos, COUNT(*) AS candidatos,
                   SUM(CASE WHEN cerrado=1 THEN 1 ELSE 0 END) AS cerrados,
                   SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS aciertos,
                   SUM(CASE WHEN acierto=0 THEN 1 ELSE 0 END) AS fallos
            FROM candidatos_jugadas WHERE fecha >= ?
            GROUP BY fase ORDER BY candidatos DESC
        `).all(desde).map(f => {
            const resueltos = (Number(f.aciertos) || 0) + (Number(f.fallos) || 0);
            return {
                fase: f.fase,
                partidos: Number(f.partidos) || 0,
                candidatos: Number(f.candidatos) || 0,
                cerrados: Number(f.cerrados) || 0,
                aciertos: Number(f.aciertos) || 0,
                fallos: Number(f.fallos) || 0,
                tasaAciertoPct: resueltos ? +(((Number(f.aciertos) || 0) / resueltos) * 100).toFixed(1) : null
            };
        });
        const topMercados = db.prepare(`
            SELECT clave, MAX(mercado) AS mercado, COUNT(*) AS n,
                   SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS aciertos,
                   SUM(CASE WHEN acierto=0 THEN 1 ELSE 0 END) AS fallos,
                   AVG(CASE WHEN roi IS NOT NULL THEN roi END) AS roiMedio
            FROM candidatos_jugadas WHERE fecha >= ?
            GROUP BY clave
            HAVING SUM(CASE WHEN acierto IS NOT NULL THEN 1 ELSE 0 END) > 0
            ORDER BY AVG(CASE WHEN roi IS NOT NULL THEN roi END) DESC, COUNT(*) DESC
            LIMIT 3
        `).all(desde).map(m => {
            const resueltos = (Number(m.aciertos) || 0) + (Number(m.fallos) || 0);
            return {
                clave: m.clave,
                mercado: m.mercado || etiquetaClave(m.clave),
                n: Number(m.n) || 0,
                aciertos: Number(m.aciertos) || 0,
                fallos: Number(m.fallos) || 0,
                tasaAciertoPct: resueltos ? +(((Number(m.aciertos) || 0) / resueltos) * 100).toFixed(1) : null,
                roiMedio: m.roiMedio === null || m.roiMedio === undefined ? null : +Number(m.roiMedio).toFixed(3)
            };
        });

        let vetos = { total: 0, evaluados: 0, acertados: 0 };
        try {
            const v = db.prepare(`
                SELECT COUNT(*) AS total,
                       SUM(CASE WHEN veto_acertado IS NOT NULL THEN 1 ELSE 0 END) AS evaluados,
                       SUM(CASE WHEN veto_acertado = 1 THEN 1 ELSE 0 END) AS acertados
                FROM decisiones_ia WHERE tipo = 'VETO' AND creado_el >= ?
            `).get(desde);
            vetos = {
                total: Number(v?.total) || 0,
                evaluados: Number(v?.evaluados) || 0,
                acertados: Number(v?.acertados) || 0
            };
        } catch (_) {}

        let eventos = 0;
        try {
            eventos = Number(db.prepare('SELECT COUNT(*) AS n FROM eventos_vivo WHERE fecha >= ?').get(desde)?.n) || 0;
        } catch (_) {}

        const resueltos = (Number(global?.aciertos) || 0) + (Number(global?.fallos) || 0);
        const candidatos = Number(global?.candidatos) || 0;
        const cerrados = Number(global?.cerrados) || 0;
        return {
            dias: Number(dias) || 7,
            partidos: Number(global?.partidos) || 0,
            candidatos,
            cerrados,
            pendientes: Math.max(0, candidatos - cerrados),
            aciertos: Number(global?.aciertos) || 0,
            fallos: Number(global?.fallos) || 0,
            tasaAciertoPct: resueltos ? +(((Number(global?.aciertos) || 0) / resueltos) * 100).toFixed(1) : null,
            roiMedio: global?.roiMedio === null || global?.roiMedio === undefined ? null : +Number(global.roiMedio).toFixed(3),
            porFase,
            topMercados,
            vetos,
            eventos,
            nota: 'Muestra pequeña = no concluyente. No es una recomendación de apuesta.'
        };
    } catch (_) {
        return vacio;
    }
}

module.exports = {
    PISO_CUOTA,
    etiquetaClave,
    cuotaParaClave,
    normalizarCandidato,
    construirRanking,
    formatearRanking,
    guardarCandidatos,
    cerrarCandidatosPartido,
    resumenMercados,
    resumenMotor
};
