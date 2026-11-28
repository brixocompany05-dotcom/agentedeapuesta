'use strict';

/**
 * RECOLECTOR Y CALIBRADOR ML EN VIVO ($0 TOKENS IA)
 * =================================================
 * Captura snapshots en vivo de partidos con telemetría en curso (para nutrir
 * `observaciones_vivo` y Turso) y cierra partidos finalizados para activar los
 * modelos walk-forward (`MEMORIA_CASOS`, `calibrador_vivo` y `previa_aprendizaje`).
 */

const ESPN = require('./vivo/espn_cliente');
const { calcularEstadoEnVivo, estimarFuerzaBase, calibrarLambdasPreviaConTotales } = require('./vivo/modelo_estado');
const MEMORIA_CASOS = require('./memoria_casos');
const CALIBRADOR_VIVO = require('./calibrador_vivo');
const EVENTOS_VIVO = require('./eventos_vivo');
const FOTMOB = require('./vivo/fotmob_cliente');
let MOTOR_1X2 = null;
try { MOTOR_1X2 = require('./ml/motor_1x2'); } catch (_) { MOTOR_1X2 = null; }

function guardarObservacionTelemetria(info, estado, delta = null, base = null, dbOverride = null, fotmobLiveStats = null) {
    if (!info?.partidoId || !info?.esEnVivo || !info?.telemetriaDisponible || !estado) return false;
    if ((estado.minuto || 0) < 10 || (estado.minuto || 0) > 84) return false;
    let mlPred = null;
    try {
        if (MOTOR_1X2) {
            const fmXgL = (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.xgL))) ? Number(fotmobLiveStats.xgL) : null;
            const fmXgV = (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.xgV))) ? Number(fotmobLiveStats.xgV) : null;
            mlPred = MOTOR_1X2.predecir1X2Hibrido({
                minuto: estado.minuto,
                goles_l: info.local?.goles || 0,
                goles_v: info.visitante?.goles || 0,
                rojas_l: info.local?.rojas || 0,
                rojas_v: info.visitante?.rojas || 0,
                xg_l: fmXgL !== null ? fmXgL : estado.xgVivoL,
                xg_v: fmXgV !== null ? fmXgV : estado.xgVivoV,
                xgot_l: fotmobLiveStats?.xgotL ?? null,
                xgot_v: fotmobLiveStats?.xgotV ?? null,
                sot_l: info.statsL?.shotsOnTarget ?? null,
                sot_v: info.statsV?.shotsOnTarget ?? null,
                tiros_l: info.statsL?.totalShots ?? null,
                tiros_v: info.statsV?.totalShots ?? null,
                shots_in_box_l: fotmobLiveStats?.shotsInBoxL ?? null,
                shots_in_box_v: fotmobLiveStats?.shotsInBoxV ?? null,
                inside_box_l: Number.isFinite(estado.shotsInsideBoxL) ? estado.shotsInsideBoxL : (info.contextoVivo?.tirosAreaL || 0),
                inside_box_v: Number.isFinite(estado.shotsInsideBoxV) ? estado.shotsInsideBoxV : (info.contextoVivo?.tirosAreaV || 0),
                touches_box_l: fotmobLiveStats?.touchesBoxL ?? null,
                touches_box_v: fotmobLiveStats?.touchesBoxV ?? null,
                opp_half_passes_l: fotmobLiveStats?.oppHalfPassesL ?? null,
                opp_half_passes_v: fotmobLiveStats?.oppHalfPassesV ?? null,
                pre_h: info.cuotas?.H ?? null,
                pre_d: info.cuotas?.D ?? null,
                pre_a: info.cuotas?.A ?? null,
                live_h: info.cuotas?.live?.H ?? null,
                live_d: info.cuotas?.live?.D ?? null,
                live_a: info.cuotas?.live?.A ?? null
            });
        }
    } catch (_) { mlPred = null; }
    try {
        MEMORIA_CASOS.guardarObservacionVivo({
            partidoId: info.partidoId,
            ligaId: info.ligaId,
            ligaNombre: info.ligaNombre,
            local: info.local?.nombre,
            visita: info.visitante?.nombre,
            minuto: estado.minuto,
            golesL: info.local?.goles || 0,
            golesV: info.visitante?.goles || 0,
            statsL: info.statsL,
            statsV: info.statsV,
            rojasL: info.local?.rojas || 0,
            rojasV: info.visitante?.rojas || 0,
            delta,
            cambiosOfL: estado.balanceCambiosL || 0,
            cambiosOfV: estado.balanceCambiosV || 0,
            presionRec10L: estado.presionRec10L || 0,
            presionRec10V: estado.presionRec10V || 0,
            xgRealL: estado.usaXGReal ? estado.xgRealL : null,
            xgRealV: estado.usaXGReal ? estado.xgRealV : null,
            xgL: estado.xgVivoL,
            xgV: estado.xgVivoV,
            insideBoxL: Number.isFinite(estado.shotsInsideBoxL) ? estado.shotsInsideBoxL : (info.contextoVivo?.tirosAreaL || 0),
            insideBoxV: Number.isFinite(estado.shotsInsideBoxV) ? estado.shotsInsideBoxV : (info.contextoVivo?.tirosAreaV || 0),
            esXgReal: Boolean(estado.usaXGReal),
            xgotL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.xgotL))) ? Number(fotmobLiveStats.xgotL) : null,
            xgotV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.xgotV))) ? Number(fotmobLiveStats.xgotV) : null,
            shotsInBoxL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.shotsInBoxL))) ? Number(fotmobLiveStats.shotsInBoxL) : null,
            shotsInBoxV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.shotsInBoxV))) ? Number(fotmobLiveStats.shotsInBoxV) : null,
            bigChancesL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.bigChancesL))) ? Number(fotmobLiveStats.bigChancesL) : null,
            bigChancesV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.bigChancesV))) ? Number(fotmobLiveStats.bigChancesV) : null,
            bigChancesMissedL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.bigChancesMissedL))) ? Number(fotmobLiveStats.bigChancesMissedL) : null,
            bigChancesMissedV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.bigChancesMissedV))) ? Number(fotmobLiveStats.bigChancesMissedV) : null,
            oppHalfPassesL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.oppHalfPassesL))) ? Number(fotmobLiveStats.oppHalfPassesL) : null,
            oppHalfPassesV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.oppHalfPassesV))) ? Number(fotmobLiveStats.oppHalfPassesV) : null,
            touchesBoxL: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.touchesBoxL))) ? Number(fotmobLiveStats.touchesBoxL) : null,
            touchesBoxV: (fotmobLiveStats && Number.isFinite(Number(fotmobLiveStats.touchesBoxV))) ? Number(fotmobLiveStats.touchesBoxV) : null,
            fuenteCuotaLive: (info.cuotas && info.cuotas.fuenteLive) ? String(info.cuotas.fuenteLive) : null,
            cuotaH: info.cuotas?.live?.H ?? info.cuotas?.H ?? null,
            cuotaD: info.cuotas?.live?.D ?? info.cuotas?.D ?? null,
            cuotaA: info.cuotas?.live?.A ?? info.cuotas?.A ?? null,
            cuotaOver: info.cuotas?.live?.Over ?? info.cuotas?.Over ?? null,
            cuotaUnder: info.cuotas?.live?.Under ?? info.cuotas?.Under ?? null,
            // `guardarObservacionVivo` lee `obs.cuotas.live`; sin esto las filas
            // del colector quedaban con live_h/live_d/live_a en null y no servían
            // para calibrar contra el mercado.
            cuotas: info.cuotas || null,
            lambdaBaseL: base?.lambdaBaseL ?? null,
            lambdaBaseV: base?.lambdaBaseV ?? null,
            lambdaVivoL: estado.lambdaVivoL ?? null,
            lambdaVivoV: estado.lambdaVivoV ?? null,
            probGolPoisson: estado.probs?.alMenosUnGolMas ?? null,
            prob1X2Poisson: estado.probs ? [estado.probs.L, estado.probs.E, estado.probs.V] : null,
            mlPL: mlPred ? mlPred.pLocal : null,
            mlPD: mlPred ? mlPred.pEmpate : null,
            mlPV: mlPred ? mlPred.pVisita : null,
            mlEvMax: mlPred ? mlPred.mejorEv : null,
            mlMercadoTop: mlPred ? mlPred.mejorMercado : null
        }, dbOverride);
        return true;
    } catch (_) {
        return false;
    }
}

async function ejecutarCicloRecoleccion({ maxEnVivo = 12, cerrarPendientesFn = null } = {}) {
    if (process.env.NODE_TEST_CONTEXT) return { ok: true, omitidoTest: true };
    let capturados = 0;
    let eventosGuardados = 0;
    let cerrados = 0;

    try {
        const vivos = await ESPN.obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []);
        const filtrados = vivos
            .filter(p => !ESPN.esLigaUniversitaria(p.ligaId, p.ligaNombre) && !ESPN.esCategoriaJuvenilOReserva(p.ligaId, p.ligaNombre, p.local, p.visitante))
            .slice(0, maxEnVivo);

        for (let i = 0; i < filtrados.length; i += 4) {
            const lote = filtrados.slice(i, i + 4);
            await Promise.all(lote.map(async (p) => {
                try {
                    // Necesitamos cuota live real para calibrar. Antes se pedía
                    // solo caché y por eso casi no se guardaban precios live.
                    const info = await ESPN.obtenerResumenEnVivoESPN(p.id, { usarFiveDollar: true, soloFiveDollarCache: false });
                    if (!info?.esEnVivo || !info?.telemetriaDisponible) return;
                    const baseCruda = estimarFuerzaBase({
                        ligaId: info.ligaId,
                        local: info.local.nombre,
                        visita: info.visitante.nombre,
                        cuotas: info.cuotas,
                        tabla: info.tabla
                    });
                    const base = calibrarLambdasPreviaConTotales(baseCruda, info.cuotas, { ligaId: info.ligaId, ligaNombre: info.ligaNombre });
                    const delta = MEMORIA_CASOS.calcularDeltaReciente(info.partidoId, info.minuto, info.statsL, info.statsV);
                    const estado = calcularEstadoEnVivo({
                        ligaId: info.ligaId,
                        minuto: info.minuto,
                        esTiempoAnadido: info.esTiempoAnadido,
                        golesLocal: info.local.goles,
                        golesVisita: info.visitante.goles,
                        statsL: info.statsL,
                        statsV: info.statsV,
                        rojasLocal: info.local.rojas,
                        rojasVisita: info.visitante.rojas,
                        telemetriaDisponible: info.telemetriaDisponible,
                        lambdaBaseL: base.lambdaBaseL,
                        lambdaBaseV: base.lambdaBaseV,
                        rho: base.rho,
                        delta,
                        cuotasLive: info.cuotas?.live || null,
                        cuotasPre: info.cuotas || null,
                        tabla: info.tabla,
                        alineaciones: info.alineaciones,
                        contextoVivo: info.contextoVivo,
                        eliminatoria: info.eliminatoria
                    });
                    // FotMob ya vino en el ciclo (caché 90s poblado por ESPN);
                    // reutilizar ese caché sin disparar request extra a la red.
                    let fotmobLive = null;
                    try {
                        const fm = await FOTMOB.obtenerDatosPartidoFotMob(info.local.nombre, info.visitante.nombre, { esEnVivo: true });
                        fotmobLive = (fm && fm.liveStats) || null;
                    } catch (_) { fotmobLive = null; }
                    if (guardarObservacionTelemetria(info, estado, delta, base, null, fotmobLive)) capturados++;
                    // Los eventos se guardan aunque el minuto quede fuera de la
                    // ventana de entrenamiento (10-84): un penal al 5' también cuenta.
                    try {
                        eventosGuardados += EVENTOS_VIVO.guardarDesdeInfo(info, estado) || 0;
                    } catch (_) {}
                } catch (_) {}
            }));
        }
    } catch (_) {}

    if (typeof cerrarPendientesFn === 'function') {
        cerrados = await cerrarPendientesFn(15).catch(() => 0);
    }

    let mlActualizado = false;
    try {
        const resObs = MEMORIA_CASOS.resumenObservaciones();
        if ((resObs.cerradas || 0) >= 60 && (resObs.partidosCerrados || 0) >= 25) {
            if (typeof MEMORIA_CASOS.entrenarValidarWalkForward === 'function') {
                MEMORIA_CASOS.entrenarValidarWalkForward();
                mlActualizado = true;
            }
            if (typeof CALIBRADOR_VIVO.calibrarWalkForward === 'function') {
                CALIBRADOR_VIVO.calibrarWalkForward();
            }
        }
    } catch (_) {}

    return { ok: true, capturados, eventosGuardados, cerrados, mlActualizado };
}

module.exports = {
    guardarObservacionTelemetria,
    ejecutarCicloRecoleccion
};
