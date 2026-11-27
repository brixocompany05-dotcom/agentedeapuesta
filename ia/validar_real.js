'use strict';

/**
 * VALIDADOR WALK-FORWARD SOBRE PARTIDOS REALES ACUMULADOS (TURSO + SQLITE)
 * =========================================================================
 * Cero mocks, cero datos sintéticos. Evalúa el motor en vivo y pre-partido
 * únicamente contra los partidos reales jugados y cerrados en ESPN que se
 * han acumulado en `observaciones_vivo`, `predicciones_ia` y `predicciones_previa`.
 */

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const envPath = path.join(RAIZ, '.env');
if (fs.existsSync(envPath)) {
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(l => {
        const m = l.match(/^([^#=]+)=(.*)$/);
        if (m && !process.env[m[1].trim()]) process.env[m[1].trim()] = m[2].trim();
    });
}

const TURSO = require('./turso_sync');
const VIVO = require('./vivo_global');
const CON = require('./conocimiento_vivo');
const PREV = require('./previa_aprendizaje');

async function ejecutarValidacionReal() {
    const db = require('../base_datos_quant').obtenerDB();
    if (TURSO.tursoConfigurado()) {
        await TURSO.hidratarDesdeTurso();
    }

    const snapsRows = db.prepare(`
        SELECT * FROM observaciones_vivo
        WHERE cerrado = 1 AND final_l IS NOT NULL AND final_v IS NOT NULL AND minuto BETWEEN 15 AND 83
        ORDER BY fecha ASC, minuto ASC
    `).all();

    const porPartido = new Map();
    for (const r of snapsRows) {
        const pid = String(r.partido_id);
        if (!porPartido.has(pid)) porPartido.set(pid, []);
        porPartido.get(pid).push(r);
    }

    const pids = Array.from(porPartido.keys());
    const corte70 = Math.floor(pids.length * 0.70);

    let oldTotal = 0, oldG = 0, oldP = 0;
    let newTotal = 0, newG = 0, newP = 0;
    let oosOldG = 0, oosOldP = 0, oosNewG = 0, oosNewP = 0;
    let profitUnidadesTotal = 0, profitUnidadesOOS = 0;
    let sumaCuotasTotal = 0, sumaCuotasOOS = 0;
    let omitidasSinCuotaReal = 0;
    let partidosSinLambdaBase = 0;
    const porMercado = {};

    pids.forEach((pid, idxPid) => {
        const snaps = porPartido.get(pid);
        const esOOS = idxPid >= corte70;
        const tieneLamBase = snaps.some(s => Number(s.lambda_base_l) > 0.2 && Number(s.lambda_base_v) > 0.2);
        if (!tieneLamBase) partidosSinLambdaBase++;
        let sinCuotaEnPartido = false;

        const snapOrig = snaps.find(s => s.jugada_clave && (Number(s.acierto_jugada) === 0 || Number(s.acierto_jugada) === 1));
        if (snapOrig) {
            oldTotal++;
            if (Number(snapOrig.acierto_jugada) === 1) { oldG++; if (esOOS) oosOldG++; }
            else { oldP++; if (esOOS) oosOldP++; }
        }

        let emitida = null;
        for (let i = 0; i < snaps.length; i++) {
            const s = snaps[i];
            const prev = i > 0 ? snaps[i - 1] : null;
            const delta = prev && (Number(s.minuto) - Number(prev.minuto)) >= 4 ? {
                disponible: true,
                deltaMin: Number(s.minuto) - Number(prev.minuto),
                deltaSotL: Math.max(0, (Number(s.sot_l) || 0) - (Number(prev.sot_l) || 0)),
                deltaSotV: Math.max(0, (Number(s.sot_v) || 0) - (Number(prev.sot_v) || 0)),
                deltaCornersL: Math.max(0, (Number(s.cor_l) || 0) - (Number(prev.cor_l) || 0)),
                deltaCornersV: Math.max(0, (Number(s.cor_v) || 0) - (Number(prev.cor_v) || 0))
            } : null;

            const num = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
            const min = Number(s.minuto) || 0;
            const gL = Number(s.goles_l) || 0, gV = Number(s.goles_v) || 0;
            const statsL = {
                shotsOnTarget: Number(s.sot_l) || 0,
                totalShots: Number(s.shots_l) || 0,
                wonCorners: Number(s.cor_l) || 0,
                possessionPct: num(s.pos_l) ?? 50,
                redCards: Number(s.rojas_l) || 0,
                effectiveClearance: Number(s.clr_l) || 0,
                blockedShots: Number(s.blk_l) || 0,
                saves: Number(s.saves_l) || 0
            };
            const statsV = {
                shotsOnTarget: Number(s.sot_v) || 0,
                totalShots: Number(s.shots_v) || 0,
                wonCorners: Number(s.cor_v) || 0,
                possessionPct: num(s.pos_v) ?? 50,
                redCards: Number(s.rojas_v) || 0,
                effectiveClearance: Number(s.clr_v) || 0,
                blockedShots: Number(s.blk_v) || 0,
                saves: Number(s.saves_v) || 0
            };
            // Solo pasamos xG explícito cuando la observación lo marca como real
            // (no cuando es un proxy estimado por el propio motor).
            if (Number(s.es_xg_real) === 1) {
                const xgLReal = num(s.xg_l);
                const xgVReal = num(s.xg_v);
                if (xgLReal !== null) statsL.expectedGoals = xgLReal;
                if (xgVReal !== null) statsV.expectedGoals = xgVReal;
            }
            const inBoxL = num(s.inside_box_l);
            const inBoxV = num(s.inside_box_v);
            if (inBoxL !== null && inBoxL > 0) statsL.shotsInsideBox = inBoxL;
            if (inBoxV !== null && inBoxV > 0) statsV.shotsInsideBox = inBoxV;
            const teleDisp = (statsL.shotsOnTarget + statsV.shotsOnTarget + statsL.totalShots + statsV.totalShots + statsL.wonCorners + statsV.wonCorners) > 0;
            // lambda_base_l/v es el lambda PRE-multiplicadores; lambda_vivo_l/v ya los incluye.
            // Usar lambda_vivo aquí volvería a aplicar los multiplicadores dentro del motor.
            const lamBaseL = num(s.lambda_base_l);
            const lamBaseV = num(s.lambda_base_v);
            const lamL = (lamBaseL !== null && lamBaseL > 0.2) ? lamBaseL : 1.35;
            const lamV = (lamBaseV !== null && lamBaseV > 0.2) ? lamBaseV : 1.15;
            // Sin forma histórica en el snapshot: se prefiere no inventarla.
            const formaL = null;
            const formaV = null;
            const liveH = num(s.live_h), liveD = num(s.live_d), liveA = num(s.live_a);
            const cuotasLive = (liveH > 1.01 && liveA > 1.01) ? {
                H: liveH, D: liveD, A: liveA,
                lineaTotales: num(s.live_linea), Over: num(s.live_over), Under: num(s.live_under)
            } : null;

            const est = VIVO.calcularEstadoEnVivo({
                ligaId: s.liga_id, minuto: min, golesLocal: gL, golesVisita: gV,
                statsL, statsV, telemetriaDisponible: teleDisp,
                lambdaBaseL: lamL, lambdaBaseV: lamV, rho: -0.04,
                delta, cuotasLive, formaL, formaV
            });
            const info = {
                partidoId: pid, ligaId: s.liga_id, ligaNombre: s.liga_id || 'Liga',
                minuto: min, estado: `${min}'`, esEnVivo: true, esFinal: false,
                telemetriaDisponible: teleDisp, calidadDatos: teleDisp ? 'ALTA' : 'BAJA',
                local: { nombre: s.local || 'Local', goles: gL, rojas: statsL.redCards },
                visitante: { nombre: s.visita || 'Visita', goles: gV, rojas: statsV.redCards },
                cuotas: cuotasLive ? { live: cuotasLive } : null
            };
            const sel = VIVO.seleccionarJugadaEnVivo({ info, estado: est, formaL, formaV, delta });
            if (sel.operar && sel.jugada) {
                const fgL = Number(s.final_l), fgV = Number(s.final_v);
                const ht = CON.inferirMarcadorHTDeSnapshots
                    ? CON.inferirMarcadorHTDeSnapshots({ prepare: () => ({ all: () => snaps }) }, pid, fgL, fgV)
                    : null;
                const ev = CON.evaluarJugadaReal({
                    clave: sel.jugada.clave,
                    mercado: sel.jugada.mercado,
                    gL: fgL, gV: fgV,
                    gL_HT: ht ? ht.gL_HT : null,
                    gV_HT: ht ? ht.gV_HT : null,
                    golesAlMomento: { local: gL, visitante: gV },
                    proximoGolScorer: s.primer_gol_resto === 'local' || s.primer_gol_resto === 'visitante' ? s.primer_gol_resto : null
                });
                if (ev === 'GANADA' || ev === 'PERDIDA') {
                    // Cero cuotas sintéticas: si no hay precio real, la jugada no entra al ROI.
                    const cuotaRef = Number(sel.jugada.cuotaMercado);
                    if (!(Number.isFinite(cuotaRef) && cuotaRef >= 1.35)) {
                        sinCuotaEnPartido = true;
                        continue;
                    }
                    emitida = { ev, tipo: sel.jugada.tipo, clave: sel.jugada.clave, cuotaRef };
                    break;
                }
            }
        }
        if (!emitida && sinCuotaEnPartido) omitidasSinCuotaReal++;

        if (emitida) {
            newTotal++;
            const deltaU = emitida.ev === 'GANADA' ? (emitida.cuotaRef - 1) : -1;
            profitUnidadesTotal += deltaU;
            sumaCuotasTotal += emitida.cuotaRef;
            if (esOOS) {
                profitUnidadesOOS += deltaU;
                sumaCuotasOOS += emitida.cuotaRef;
            }
            porMercado[emitida.tipo] = porMercado[emitida.tipo] || { g: 0, p: 0, profitU: 0 };
            porMercado[emitida.tipo].profitU = +(porMercado[emitida.tipo].profitU + deltaU).toFixed(2);
            if (emitida.ev === 'GANADA') {
                newG++; if (esOOS) oosNewG++;
                porMercado[emitida.tipo].g++;
            } else {
                newP++; if (esOOS) oosNewP++;
                porMercado[emitida.tipo].p++;
            }
        }
    });

    const prevResumen = PREV.resumenPreviaAuditoria(8, db);
    const oosNewTotal = oosNewG + oosNewP;
    const resultado = {
        snapshotsRealesCerrados: snapsRows.length,
        partidosRealesUnicos: pids.length,
        omitidasSinCuotaReal,
        partidosSinLambdaBase,
        limitaciones: [
            'Sin forma histórica por snapshot: el replay no incluye la forma previa real.',
            'Sin commentary/eventos minuto a minuto: solo stats agregadas del snapshot.',
            'Solo entran al ROI jugadas con cuota de mercado real >= 1.35.',
            'Si falta lambda_base, se usa un prior 1.35/1.15; ver partidosSinLambdaBase.'
        ],
        totalHistoricoReal: {
            anterior: { jugadas: oldTotal, aciertos: oldG, fallos: oldP, pct: +(100 * oldG / Math.max(oldTotal, 1)).toFixed(1) },
            actual: {
                jugadas: newTotal,
                aciertos: newG,
                fallos: newP,
                pct: +(100 * newG / Math.max(newTotal, 1)).toFixed(1),
                cuotaMedia: +(sumaCuotasTotal / Math.max(newTotal, 1)).toFixed(2),
                profitUnidades: +profitUnidadesTotal.toFixed(2),
                roiPct: +(100 * profitUnidadesTotal / Math.max(newTotal, 1)).toFixed(1)
            }
        },
        outOfSample30PctReciente: {
            partidosEvaluados: pids.length - corte70,
            anterior: { jugadas: oosOldG + oosOldP, aciertos: oosOldG, fallos: oosOldP, pct: +(100 * oosOldG / Math.max(oosOldG + oosOldP, 1)).toFixed(1) },
            actual: {
                jugadas: oosNewTotal,
                aciertos: oosNewG,
                fallos: oosNewP,
                pct: +(100 * oosNewG / Math.max(oosNewTotal, 1)).toFixed(1),
                cuotaMedia: +(sumaCuotasOOS / Math.max(oosNewTotal, 1)).toFixed(2),
                profitUnidades: +profitUnidadesOOS.toFixed(2),
                roiPct: +(100 * profitUnidadesOOS / Math.max(oosNewTotal, 1)).toFixed(1)
            }
        },
        porMercadoEnVivo: Object.fromEntries(
            Object.entries(porMercado).map(([k, v]) => [k, { ...v, pct: +(100 * v.g / Math.max(v.g + v.p, 1)).toFixed(1) }])
        ),
        previaHoyReales: {
            cerrados: prevResumen.cerrados,
            aciertosJugada: prevResumen.jugadaG,
            fallosJugada: prevResumen.jugadaP,
            pctJugada: +(100 * prevResumen.jugadaG / Math.max(prevResumen.jugadaG + prevResumen.jugadaP, 1)).toFixed(1)
        }
    };

    console.log(JSON.stringify(resultado, null, 2));
    return resultado;
}

if (require.main === module) {
    ejecutarValidacionReal().catch(err => {
        console.error(err);
        process.exit(1);
    });
}

module.exports = { ejecutarValidacionReal };
