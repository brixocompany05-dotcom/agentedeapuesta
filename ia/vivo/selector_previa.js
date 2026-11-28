'use strict';

/**
 * SELECTOR Y ESCÁNER PRE-PARTIDO (/HOY)
 * =====================================
 * Evalúa partidos programados antes del pitazo inicial (1X2, 1X/X2, DNB,
 * BTTS, Totales y 1T) con calibración de mercado y prioridad de ligas.
 */

const U = require('../util');
const ODDS = require('../odds_feed');
const FIVE_DOLLAR = require('./five_dollar_cliente');
const ARMADOR = require('./armador_tickets');
const BANCA = require('./banca_kelly');
const CLIMA = require('./clima_estadio');
const PLANTILLA_XG = require('./plantilla_xg');
const FOTMOB = require('./fotmob_cliente');
const IA_TR = require('./ia_tiempo_real');
const MODO_OP = require('../modo_operacion');
const {
    obtenerPartidosGlobal,
    obtenerResumenEnVivoESPN,
    obtenerTablaLigaESPN,
    combinarCuotasConFiveDollar,
    obtenerFormaEquipoESPN,
    calcularH2HDesdeFormas,
    etiquetaLigaVisible,
    esLigaUniversitaria
} = require('./espn_cliente');
const {
    estimarFuerzaBase,
    calcularEstadoEnVivo,
    calibrarLambdasPreviaConTotales,
    evaluarHandicapAsiatico,
    evaluarTotalAsiatico
} = require('./modelo_estado');
const { calcularMejorInclinacion } = require('./selector_vivo');
const RANKING = require('../ranking_jugadas');

/**
 * Calibración honesta de probabilidades pre-partido (encogimiento empírico).
 * Corrige la sobreconfianza medida en histórico real (+9.4 pp en OVER_1.5 y
 * mayor varianza en OVER_2.5 / BTTS) para que tanto el filtro de tickets como
 * la probabilidad mostrada al usuario reflejen la realidad sin maquillaje.
 */
function calibrarProbPreviaHonesta(clave, probRaw, opts = {}) {
    const p = Number(probRaw);
    if (!Number.isFinite(p)) return 0;
    const cl = String(clave || '').toUpperCase();
    let cal = p;
    if (cl === 'OVER_1.5') {
        cal = p > 0.72 ? 0.72 + (p - 0.72) * 0.70 : p;
    } else if (cl === 'OVER_2.5' || cl === 'UNDER_2.5') {
        cal = p > 0.50 ? 0.50 + (p - 0.50) * 0.75 : p;
    } else if (cl === 'GOL_L_0.5' || cl === 'GOL_V_0.5') {
        cal = p > 0.72 ? 0.72 + (p - 0.72) * 0.74 : p;
    } else if (cl === 'BTTS_SI' || cl === 'BTTS_NO') {
        cal = p > 0.52 ? 0.52 + (p - 0.52) * 0.76 : p;
    } else if (cl === '1X' || cl === 'X2') {
        cal = p > 0.66 ? 0.66 + (p - 0.66) * 0.92 : p;
    } else {
        cal = p > 0.50 ? 0.50 + (p - 0.50) * 0.90 : p;
    }

    // Si el calibrador walk-forward pre-partido ya validó out-of-sample (n >= 80), aplicar Platt real
    let calWf = opts?.calibracionOverride || null;
    if (!calWf && !process.env.NODE_TEST_CONTEXT) {
        try {
            const PREV_AP = require('../previa_aprendizaje');
            calWf = PREV_AP.obtenerCalibracionPreviaActiva?.() || null;
        } catch (_) {}
    }
    if (calWf?.validado && calWf.platt) {
        try {
            const PREV_AP = require('../previa_aprendizaje');
            const pPlatt = PREV_AP.aplicarPlattPrevia(p, calWf.platt);
            // Mezcla suave 60% Platt aprendido + 40% curva base segura para estabilidad
            cal = 0.60 * pPlatt + 0.40 * cal;
        } catch (_) {}
    }
    return +U.clamp(cal, 0.05, 0.94).toFixed(4);
}

/**
 * Excluye ligas juveniles, reservas, universitarias y amistosos de los tickets
 * automáticos de /hoy (alta varianza y poca fiabilidad estadística).
 */
function esPartidoAptoParaTicketPrevia(p) {
    if (!p) return false;
    const ligaId = String(p.ligaId || '');
    const ligaNombre = String(p.ligaNombre || '');
    if (esLigaUniversitaria(ligaId, ligaNombre)) return false;
    const s = `${ligaId} ${ligaNombre}`.toLowerCase();
    if (/\b(u17|u18|u19|u20|u21|u23|sub[-\s]?\d+|youth|juvenil|reserve|reservas|premier league 2|friendly|amistoso|club\.friendly)\b/.test(s)) {
        return false;
    }
    return true;
}

/**
 * Detecta si la cuota real del mercado se movió bruscamente EN CONTRA de nuestra
 * jugada desde la apertura (caída de prob implícita >= 6.5 pp), señal típica de
 * baja filtrada o dinero sharp en contra.
 */
function detectarMovimientoCuotaContra(clave, cuotas) {
    if (!clave || !cuotas?.apertura) return { contra: false, detalle: null };
    const ap = cuotas.apertura;
    const c = String(clave).toUpperCase();
    let cOpen = null, cNow = null, etiq = '';

    if (c.startsWith('AH_L_')) {
        const mismaLinea = ap.spreadLinea !== null && cuotas.spreadLinea !== null &&
            Math.abs(Number(ap.spreadLinea) - Number(cuotas.spreadLinea)) < 0.05;
        if (mismaLinea && Number(ap.spreadLocal) > 1.05 && Number(cuotas.spreadLocal) > 1.05) {
            cOpen = Number(ap.spreadLocal); cNow = Number(cuotas.spreadLocal); etiq = 'AH Local';
        } else {
            cOpen = Number(ap.H); cNow = Number(cuotas.H); etiq = 'Local';
        }
    } else if (c.startsWith('AH_V_')) {
        const mismaLinea = ap.spreadLinea !== null && cuotas.spreadLinea !== null &&
            Math.abs(Number(ap.spreadLinea) - Number(cuotas.spreadLinea)) < 0.05;
        if (mismaLinea && Number(ap.spreadVisita) > 1.05 && Number(cuotas.spreadVisita) > 1.05) {
            cOpen = Number(ap.spreadVisita); cNow = Number(cuotas.spreadVisita); etiq = 'AH Visita';
        } else {
            cOpen = Number(ap.A); cNow = Number(cuotas.A); etiq = 'Visita';
        }
    } else if (['L', '1X', 'DNB_L', 'GOL_L_0.5', 'HT_L'].includes(c)) {
        cOpen = Number(ap.H); cNow = Number(cuotas.H); etiq = 'Local';
    } else if (['V', 'X2', 'DNB_V', 'GOL_V_0.5', 'HT_V'].includes(c)) {
        cOpen = Number(ap.A); cNow = Number(cuotas.A); etiq = 'Visita';
    } else if (c === 'BTTS_SI') {
        if (Number(ap.bttsSi) > 1.05 && Number(cuotas.bttsSi) > 1.05) {
            cOpen = Number(ap.bttsSi); cNow = Number(cuotas.bttsSi); etiq = 'BTTS Sí';
        } else {
            cOpen = Number(ap.Over); cNow = Number(cuotas.Over); etiq = 'Over';
        }
    } else if (c === 'BTTS_NO') {
        if (Number(ap.bttsNo) > 1.05 && Number(cuotas.bttsNo) > 1.05) {
            cOpen = Number(ap.bttsNo); cNow = Number(cuotas.bttsNo); etiq = 'BTTS No';
        } else {
            cOpen = Number(ap.Under); cNow = Number(cuotas.Under); etiq = 'Under';
        }
    } else if (c.startsWith('OVER_')) {
        cOpen = Number(ap.Over); cNow = Number(cuotas.Over); etiq = 'Over';
    } else if (c.startsWith('UNDER_')) {
        cOpen = Number(ap.Under); cNow = Number(cuotas.Under); etiq = 'Under';
    }
    if (!(cOpen > 1.05 && cNow > 1.05)) return { contra: false, detalle: null };
    const dropProb = (1 / cOpen) - (1 / cNow);
    if (dropProb >= 0.065) {
        return {
            contra: true,
            dropProb: +dropProb.toFixed(4),
            detalle: `Cuota ${etiq} subió fuerte (${cOpen.toFixed(2)} -> ${cNow.toFixed(2)}): dinero en contra.`
        };
    }
    return { contra: false, dropProb: +dropProb.toFixed(4), detalle: null };
}

/**
 * Selector exclusivo PRE-PARTIDO (antes del pitazo inicial):
 * Evalúa 1X2, Doble Oportunidad, DNB, Ambos Equipos Anotan (BTTS Sí/No),
 * Totales (Over/Under) y 1er Tiempo (1T), exigiendo datos reales previos o cuotas.
 */
function seleccionarJugadaPrevia({ info, estado, formaL = null, formaV = null, modoTicket = false }) {
    const pjL = formaL?.pj || 0;
    const pjV = formaV?.pj || 0;
    const pjTot = pjL + pjV;
    const tieneCuotasReales = Boolean(
        (info?.cuotas?.H > 1.01 && info?.cuotas?.A > 1.01) ||
        (info?.cuotas?.Over > 1.01 && info?.cuotas?.Under > 1.01)
    );
    const faltaHistorialUnLado = (formaL !== null || formaV !== null) && (pjL < 3 || pjV < 3);
    const faltaMuestraSinCuotas = !tieneCuotasReales && (pjTot < 10 || (formaL !== null && pjL < 5) || (formaV !== null && pjV < 5));
    if ((!tieneCuotasReales && (pjTot < 4 || faltaHistorialUnLado)) || faltaMuestraSinCuotas) {
        return {
            operar: false,
            decision: 'SIN DATOS PREVIOS SUFICIENTES',
            jugada: null,
            alternativa: null,
            motivos: ['No hay cuotas pre-partido ni historial suficiente de ambos equipos en ESPN para dar una jugada fiable.']
        };
    }

    const deltaSinCuotas = tieneCuotasReales ? 0 : 0.03;
    const empBtts = (Number.isFinite(formaL?.tasaBtts) && Number.isFinite(formaV?.tasaBtts))
        ? 0.5 * (formaL.tasaBtts + formaV.tasaBtts)
        : null;
    const empOver15 = (Number.isFinite(formaL?.tasaOver15) && Number.isFinite(formaV?.tasaOver15))
        ? 0.5 * (formaL.tasaOver15 + formaV.tasaOver15)
        : null;
    const empOver25 = (Number.isFinite(formaL?.tasaOver25) && Number.isFinite(formaV?.tasaOver25))
        ? 0.5 * (formaL.tasaOver25 + formaV.tasaOver25)
        : null;

    const local = info.local?.nombre || 'Local';
    const visita = info.visitante?.nombre || 'Visitante';
    const p = estado?.probs || {};
    const h = estado?.ht || null;
    const c = info.cuotas || null;
    const lamL = U.finito(estado?.lambdaBaseL ?? estado?.lambdaVivoL, 1.30);
    const lamV = U.finito(estado?.lambdaBaseV ?? estado?.lambdaVivoV, 1.05);
    const der = (c && c.H > 1.01 && c.D > 1.01 && c.A > 1.01)
        ? (() => { try { return ODDS.derivarDe1X2(c); } catch { return null; } })()
        : null;

    const pBaseMercadoPrevia = (clave) => {
        const k = String(clave || '');
        if (k === 'L') return 0.44;
        if (k === 'V') return 0.40;
        if (k === 'OVER_2.5') return 0.49;
        if (k === 'UNDER_2.5') return 0.51;
        if (k === 'BTTS_SI' || k === 'BTTS_NO') return 0.50;
        if (k === 'HT_L' || k === 'HT_V') return 0.41;
        if (k === 'HT_E') return 0.42;
        if (k === 'DNB_L' || k === 'DNB_V') return 0.57;
        if (k === '1X' || k === 'X2') return 0.66;
        if (k === 'GOL_L_0.5' || k === 'GOL_V_0.5') return 0.72;
        if (k === 'OVER_1.5') return 0.73;
        if (k === 'HT_OVER_0.5') return 0.66;
        return 0.55;
    };

    const candidatos = [];
    const bloqueosPrevia = [];
    const climaSevero = Boolean(info?.clima?.penalizaOver);
    const impLes = info?.impactoLesiones || null;
    // Si tenemos cruce de lesiones con plantilla ESPN, pesa titulares/estrellas/arquero e ignora suplentes irrelevantes;
    // si no, cae al conteo crudo de bajasMasivas (>= 3 bajas confirmadas).
    const bajaCriticaL = impLes
        ? Boolean(impLes.bajaCriticaL && !impLes.soloSuplentesL)
        : Boolean(info?.lesionesPrevia?.bajasMasivasL);
    const bajaCriticaV = impLes
        ? Boolean(impLes.bajaCriticaV && !impLes.soloSuplentesV)
        : Boolean(info?.lesionesPrevia?.bajasMasivasV);
    const faltaArqueroL = Boolean(impLes?.faltaArqueroL);
    const faltaArqueroV = Boolean(impLes?.faltaArqueroV);
    const bajasL = info?.lesionesPrevia?.bajasL?.length || 0;
    const bajasV = info?.lesionesPrevia?.bajasV?.length || 0;
    const esPartidoCopa = /\b(champions|europa|conference|libertadores|sudamericana|copa|cup|pokal|coupe|ta[cç]a)\b/i.test(`${info?.ligaId || ''} ${info?.ligaNombre || ''}`);
    const copaCercaL = !esPartidoCopa && formaL?.proximoTorneoImportante && formaL.proximoTorneoImportante.dias <= 3.5 ? formaL.proximoTorneoImportante : null;
    const copaCercaV = !esPartidoCopa && formaV?.proximoTorneoImportante && formaV.proximoTorneoImportante.dias <= 3.5 ? formaV.proximoTorneoImportante : null;

    if (climaSevero) bloqueosPrevia.push(`Clima adverso en estadio (${info.clima.resumen}): mercados de goles vetados.`);
    if (bajaCriticaL) {
        const nomCritL = [...(impLes?.L?.estrellasFuera || []), impLes?.L?.arqueroTitularFuera].filter(Boolean);
        bloqueosPrevia.push(nomCritL.length
            ? `Baja crítica en ${local}: ${nomCritL.join(', ')} fuera.`
            : `${local} llega con ${bajasL || impLes?.L?.titularesFuera || 3} bajas relevantes confirmadas.`);
    }
    if (bajaCriticaV) {
        const nomCritV = [...(impLes?.V?.estrellasFuera || []), impLes?.V?.arqueroTitularFuera].filter(Boolean);
        bloqueosPrevia.push(nomCritV.length
            ? `Baja crítica en ${visita}: ${nomCritV.join(', ')} fuera.`
            : `${visita} llega con ${bajasV || impLes?.V?.titularesFuera || 3} bajas relevantes confirmadas.`);
    }
    if (copaCercaL) bloqueosPrevia.push(`Riesgo de rotación en ${local}: juega ${copaCercaL.liga} en ${copaCercaL.dias} días.`);
    if (copaCercaV) bloqueosPrevia.push(`Riesgo de rotación en ${visita}: juega ${copaCercaV.liga} en ${copaCercaV.dias} días.`);

    // Estudio contextual completo: cruza sede (Local en casa / Visita fuera), rachas de goles, H2H y fatiga
    const ctxL = formaL?.splitCasa?.pj >= 4 ? formaL.splitCasa : formaL;
    const ctxV = formaV?.splitFuera?.pj >= 4 ? formaV.splitFuera : formaV;
    const gfEstL = Number.isFinite(ctxL?.gf) ? ctxL.gf : (Number.isFinite(formaL?.gfMedio) ? formaL.gfMedio : null);
    const gcEstL = Number.isFinite(ctxL?.gc) ? ctxL.gc : (Number.isFinite(formaL?.gcMedio) ? formaL.gcMedio : null);
    const gfEstV = Number.isFinite(ctxV?.gf) ? ctxV.gf : (Number.isFinite(formaV?.gfMedio) ? formaV.gfMedio : null);
    const gcEstV = Number.isFinite(ctxV?.gc) ? ctxV.gc : (Number.isFinite(formaV?.gcMedio) ? formaV.gcMedio : null);
    const gfEspCtx = (gfEstL !== null && gcEstV !== null && gfEstV !== null && gcEstL !== null)
        ? +(0.5 * (gfEstL + gcEstV) + 0.5 * (gfEstV + gcEstL)).toFixed(2)
        : null;
    const ratePair = (k) => {
        const a = Number.isFinite(ctxL?.[k]) ? ctxL[k] : (Number.isFinite(formaL?.[k]) ? formaL[k] : null);
        const b = Number.isFinite(ctxV?.[k]) ? ctxV[k] : (Number.isFinite(formaV?.[k]) ? formaV[k] : null);
        return { a, b, avg: (a !== null && b !== null) ? +((a + b) / 2).toFixed(2) : null };
    };
    const rO25 = ratePair('tasaOver25');
    const rO35 = ratePair('tasaOver35');
    const rBttsCtx = ratePair('tasaBtts');
    const rAnote = ratePair('tasaAnote');
    const rArcoCero = ratePair('tasaArcoCero');
    const h2hMatch = info?.h2h || null;

    const evaluarEstudioCoherenciaPrevia = (clave, evVal) => {
        const clU = String(clave || '').toUpperCase();
        const tieneMuestra = (formaL?.pj || 0) >= 6 && (formaV?.pj || 0) >= 6;
        let ajuste = 0;
        let resumen = null;

        if (clU.startsWith('OVER_')) {
            const lin = Number(clU.slice(5));
            const gfDirectSum = (gfEstL !== null && gfEstV !== null) ? +(gfEstL + gfEstV).toFixed(2) : null;
            if (tieneMuestra && Number.isFinite(lin) && lin >= 2.20) {
                // Dos ataques sin gol (< 1.85 GF combinados y ninguno >= 1.25 GF) no justifican Over >= 2.25
                if (gfDirectSum !== null && gfDirectSum < 1.85 && Math.max(gfEstL || 0, gfEstV || 0) < 1.25) {
                    return { coherente: false, ajuste: 0, razon: `Ataques insuficientes para Over ${lin} (${gfEstL}+${gfEstV}=${gfDirectSum} GF propios).` };
                }
            }
            if (tieneMuestra && Number.isFinite(lin) && lin >= 3.0) {
                if ((rO25.avg !== null && rO25.avg < 0.52) ||
                    (rO35.avg !== null && rO35.avg < 0.25 && (rO25.avg ?? 0.55) < 0.65) ||
                    (gfEspCtx !== null && gfEspCtx < 2.65) ||
                    (gfDirectSum !== null && gfDirectSum < 2.40) ||
                    (rAnote.a !== null && rAnote.b !== null && Math.min(rAnote.a, rAnote.b) < 0.45 && Math.max(gfEstL || 0, gfEstV || 0) < 2.10)) {
                    return { coherente: false, ajuste: 0, razon: `Estudio previo insuficiente para Over ${lin} (ritmo real ${gfEspCtx ?? '-'} GF esp., Over 2.5 ${rO25.avg !== null ? Math.round(rO25.avg * 100) + ' pct' : '-'}).` };
                }
            } else if (tieneMuestra && Number.isFinite(lin) && lin >= 2.75) {
                if ((rO25.avg !== null && rO25.avg < 0.52) ||
                    (rO25.a !== null && rO25.b !== null && Math.min(rO25.a, rO25.b) < 0.42 && (rO35.avg ?? 0.40) < 0.36) ||
                    (gfDirectSum !== null && gfDirectSum < 2.35 && (rO25.avg ?? 0.55) < 0.60) ||
                    (gfEspCtx !== null && gfEspCtx < 2.55)) {
                    return { coherente: false, ajuste: 0, razon: `Tendencia previa (${rO25.avg !== null ? Math.round(rO25.avg * 100) + ' pct' : '-'} Over 2.5, ${gfDirectSum ?? '-'} GF) no respalda Over ${lin}.` };
                }
            } else if (tieneMuestra && Number.isFinite(lin) && lin >= 2.45) {
                if (rO25.avg !== null && rO25.avg < 0.42 && (gfEspCtx === null || gfEspCtx < 2.35)) {
                    return { coherente: false, ajuste: 0, razon: `Partidos previos cerrados (${Math.round(rO25.avg * 100)} pct Over 2.5) contradicen Over ${lin}.` };
                }
            }
            if ((rO25.avg ?? 0) >= 0.62 && (gfEspCtx ?? 0) >= 2.75 && Math.min(rAnote.a ?? 0.7, rAnote.b ?? 0.7) >= 0.60) {
                ajuste += 0.024;
                resumen = `Estudio goles: ${Math.round(rO25.avg * 100)} pct Over 2.5 en su sede y media combinada ${gfEspCtx} goles.`;
            }
        } else if (clU.startsWith('UNDER_')) {
            const lin = Number(clU.slice(6));
            if (tieneMuestra && Number.isFinite(lin) && lin <= 2.75) {
                if (rO25.avg !== null && rO25.avg >= 0.65 && (gfEspCtx === null || gfEspCtx >= 2.85)) {
                    return { coherente: false, ajuste: 0, razon: `Tendencia muy goleadora (${Math.round(rO25.avg * 100)} pct Over 2.5, ${gfEspCtx ?? '-'} GF esp.) vuelve riesgoso Under ${lin}.` };
                }
            }
            if (rO25.avg !== null && rO25.avg <= 0.42 && (gfEspCtx === null || gfEspCtx <= 2.25)) {
                ajuste += 0.022;
                resumen = `Estudio Under: solo ${Math.round(rO25.avg * 100)} pct Over 2.5 previo y ${gfEspCtx ?? '-'} goles esperados por sede.`;
            }
        } else if (clU === 'BTTS_SI') {
            if (tieneMuestra) {
                if ((rBttsCtx.avg !== null && rBttsCtx.avg < 0.42) ||
                    (rAnote.a !== null && rAnote.a < 0.50) ||
                    (rAnote.b !== null && rAnote.b < 0.50)) {
                    return { coherente: false, ajuste: 0, razon: `Estudio BTTS: falta consistencia de gol en ambos lados (${rAnote.a ?? '-'} / ${rAnote.b ?? '-'} anotando).` };
                }
            }
            if ((rBttsCtx.avg ?? 0) >= 0.60 && (rAnote.a ?? 0) >= 0.65 && (rAnote.b ?? 0) >= 0.65) {
                ajuste += 0.024;
                resumen = `Estudio BTTS: ${Math.round(rBttsCtx.avg * 100)} pct Ambos Anotan previo en su condición.`;
            }
        } else if (clU === 'BTTS_NO') {
            if (tieneMuestra && (rBttsCtx.avg ?? 0) >= 0.62 && (rAnote.a ?? 0.7) >= 0.70 && (rAnote.b ?? 0.7) >= 0.70) {
                return { coherente: false, ajuste: 0, razon: `Ambos equipos anotan con demasiada frecuencia (${Math.round(rBttsCtx.avg * 100)} pct BTTS).` };
            }
            if (Math.max(rArcoCero.a ?? 0, rArcoCero.b ?? 0) >= 0.42) {
                ajuste += 0.018;
            }
        } else if (['L', 'DNB_L'].includes(clU) || (clU.startsWith('AH_L_') && Number(clU.slice(5)) <= 0)) {
            if (formaL?.splitCasa?.pj >= 4 && Number.isFinite(formaL.splitCasa.ppg) &&
                formaL.splitCasa.gf < 1.0 && formaL.splitCasa.ppg < 1.25 &&
                (formaV?.splitFuera?.ppg ?? 1.0) >= 1.35) {
                return { coherente: false, ajuste: 0, razon: `${local} promedia poco en casa (${formaL.splitCasa.ppg} pts/PJ) frente a un visitante sólido fuera.` };
            }
            if (formaL?.fatigado && !formaV?.fatigado && Number(formaV?.diasDescanso) >= 5.0) {
                if (evVal !== null && evVal < 0.045) {
                    return { coherente: false, ajuste: 0, razon: `${local} llega fatigado (${formaL.diasDescanso}d descanso) con margen EV muy justo.` };
                }
                ajuste -= 0.022;
            }
            if (h2hMatch?.total >= 2) {
                if (h2hMatch.victoriasV - h2hMatch.victoriasL >= 2) ajuste -= 0.020;
                else if (h2hMatch.victoriasL - h2hMatch.victoriasV >= 2) {
                    ajuste += 0.016;
                    resumen = `Estudio sede + H2H (${h2hMatch.resumen || `${h2hMatch.victoriasL}-${h2hMatch.empates}-${h2hMatch.victoriasV}`}) respaldan a ${local}.`;
                }
            }
        } else if (['V', 'DNB_V'].includes(clU) || (clU.startsWith('AH_V_') && Number(clU.slice(5)) <= 0)) {
            if (formaV?.splitFuera?.pj >= 4 && Number.isFinite(formaV.splitFuera.ppg) &&
                formaV.splitFuera.gf < 1.0 && formaV.splitFuera.ppg < 1.15 &&
                (formaL?.splitCasa?.ppg ?? 1.2) >= 1.55) {
                return { coherente: false, ajuste: 0, razon: `${visita} suma poco fuera (${formaV.splitFuera.ppg} pts/PJ) ante local fuerte en su estadio.` };
            }
            if (formaV?.fatigado && !formaL?.fatigado && Number(formaL?.diasDescanso) >= 5.0) {
                if (evVal !== null && evVal < 0.045) {
                    return { coherente: false, ajuste: 0, razon: `${visita} llega fatigado (${formaV.diasDescanso}d descanso) con margen EV muy justo.` };
                }
                ajuste -= 0.022;
            }
            if (h2hMatch?.total >= 2) {
                if (h2hMatch.victoriasL - h2hMatch.victoriasV >= 2) ajuste -= 0.020;
                else if (h2hMatch.victoriasV - h2hMatch.victoriasL >= 2) {
                    ajuste += 0.016;
                    resumen = `Estudio sede + H2H (${h2hMatch.resumen || `${h2hMatch.victoriasL}-${h2hMatch.empates}-${h2hMatch.victoriasV}`}) respaldan a ${visita}.`;
                }
            }
        }

        return { coherente: true, ajuste, resumen };
    };

    const candidatosTodos = []; // Fase 2: todos los candidatos evaluados con su bloqueo
    const addCand = (cand, prob, cuotaDirecta = null, bonusUtilidad = 0, optsCand = {}) => {
        const reg = (bloqueo) => candidatosTodos.push({
            clave: cand.clave,
            tipo: cand.tipo || null,
            mercado: cand.mercado || cand.jugadaLimpia || cand.clave,
            jugadaLimpia: cand.jugadaLimpia || cand.mercado || cand.clave,
            prob: Number(prob) || 0,
            cuota: Number.isFinite(Number(cuotaDirecta)) && Number(cuotaDirecta) > 1.01 ? Number(cuotaDirecta) : null,
            ev: Number.isFinite(Number(optsCand?.evOverride)) ? Number(optsCand.evOverride) : null,
            cuotaEsLive: false,
            bloqueo: bloqueo || null
        });
        if (!Number.isFinite(prob) || prob <= 0) return;
        const cl = String(cand.clave || '').toUpperCase();

        // Filtro 1: Clima severo (tormenta/lluvia intensa/viento fuerte) veta mercados de goles
        if (climaSevero && (cl.startsWith('OVER_') || cl === 'BTTS_SI' || cl.startsWith('GOL_'))) { reg('Clima severo: mercados de goles vetados.'); return; }

        // Filtro 2: Bajas críticas (estrella / arquero titular / >=2 titulares o >=3 sin plantilla) veta ir a favor
        if (bajaCriticaL && (['L', 'DNB_L', 'HT_L', 'GOL_L_0.5'].includes(cl) || cl.startsWith('AH_L_'))) { reg('Baja crítica local: vetado ir a favor del local.'); return; }
        if (bajaCriticaV && (['V', 'DNB_V', 'HT_V', 'GOL_V_0.5'].includes(cl) || cl.startsWith('AH_V_'))) { reg('Baja crítica visitante: vetado ir a favor del visitante.'); return; }
        if (bajaCriticaL && cl === '1X' && prob < 0.86) { reg('Baja crítica local y 1X por debajo de 0.86.'); return; }
        if (bajaCriticaV && cl === 'X2' && prob < 0.86) { reg('Baja crítica visitante y X2 por debajo de 0.86.'); return; }
        if ((faltaArqueroL || faltaArqueroV) && (cl.startsWith('UNDER_') || cl === 'BTTS_NO')) { reg('Arquero titular fuera: vetado Under/BTTS No.'); return; }

        // Filtro 3: Copa/Torneo internacional en <= 3.0 días veta ganador directo/1T del equipo que rota
        let penalRotacion = 0;
        if (copaCercaL && (['L', 'HT_L', 'DNB_L', '1X', 'GOL_L_0.5'].includes(cl) || cl.startsWith('AH_L_'))) {
            if (copaCercaL.dias <= 3.0 && ['L', 'HT_L'].includes(cl)) { reg(`Copa en ${copaCercaL.dias} días: rotation del local veta ganador/1T.`); return; }
            penalRotacion -= 0.05;
        }
        if (copaCercaV && (['V', 'HT_V', 'DNB_V', 'X2', 'GOL_V_0.5'].includes(cl) || cl.startsWith('AH_V_'))) {
            if (copaCercaV.dias <= 3.0 && ['V', 'HT_V'].includes(cl)) { reg(`Copa en ${copaCercaV.dias} días: rotation del visitante veta ganador/1T.`); return; }
            penalRotacion -= 0.05;
        }

        // Filtro 4: Movimiento brusco de cuota apertura -> actual EN CONTRA veta la trampa
        const mov = detectarMovimientoCuotaContra(cl, c);
        if (mov.contra) {
            bloqueosPrevia.push(mov.detalle);
            reg(mov.detalle);
            return;
        }

        const cNum = Number(cuotaDirecta);
        const tieneCuota = Number.isFinite(cNum) && cNum > 1.01;
        // Piso anti-cuota baja: exige cuota >= 1.45 tanto en análisis suelto como en tickets
        const pisoCuota = 1.45;
        if (tieneCuota && cNum < pisoCuota) { reg(`Cuota ${cNum.toFixed(2)} < 1.45.`); return; }
        const pCal = optsCand?.yaCalibrado ? +U.clamp(prob, 0.05, 0.94).toFixed(4) : calibrarProbPreviaHonesta(cand.clave, prob);
        // Si la API no entregó cuota directa para este mercado (ej. OVER_1.5 / GOL_0.5),
        // descartar apuestas ultra-probables (> 0.72) porque su cuota real suele ser 1.07-1.32.
        if (!tieneCuota && pCal > 0.72) { reg('Sin cuota real y probabilidad > 0.72 (cuota implícita demasiado baja).'); return; }

        const pBase = pBaseMercadoPrevia(cand.clave);
        const lift = +(pCal - pBase).toFixed(4);
        // Sin cuota real de casa, exigir ventaja real positiva sobre la tasa base del mercado
        if (!tieneCuota && lift < 0.01) { reg('Sin cuota real y sin ventaja sobre la tasa base del mercado.'); return; }
        const cuotaRef = tieneCuota ? cNum : +U.clamp(0.95 / Math.max(pCal, 0.35), 1.45, 2.80).toFixed(2);
        let ajusteValor = (Number(bonusUtilidad) || 0) + penalRotacion;
        let ev = null;
        if (tieneCuota) {
            ev = Number.isFinite(Number(optsCand?.evOverride))
                ? +Number(optsCand.evOverride).toFixed(4)
                : +(pCal * cNum - 1).toFixed(4);
            // Exigir ventaja esperada positiva real (>= +2%): nunca operar con EV negativo
            if (ev < 0.02) { reg(`EV ${(ev * 100).toFixed(1)} pct < 2 pct.`); return; }
            // Anti-trampa cuota baja frágil: cuotas 1.45-1.60 necesitan margen >= +3.5% para resistir varianza
            if (cNum <= 1.60 && ev < 0.035 && !String(cand.clave || '').startsWith('GOL_')) { reg(`Cuota ${cNum.toFixed(2)} con margen EV ${(ev * 100).toFixed(1)} pct < 3.5 pct.`); return; }
            // Guardia ante divergencia extrema (> +24 pp sobre consenso sharp) típica de noticia oculta ya descontada
            let pMktNV = null;
            const clU = String(cand.clave || '').toUpperCase();
            if (clU === 'L' && c?.H > 1.01 && c?.D > 1.01 && c?.A > 1.01) {
                const s = (1 / c.H) + (1 / c.D) + (1 / c.A);
                pMktNV = (1 / c.H) / s;
            } else if (clU === 'V' && c?.H > 1.01 && c?.D > 1.01 && c?.A > 1.01) {
                const s = (1 / c.H) + (1 / c.D) + (1 / c.A);
                pMktNV = (1 / c.A) / s;
            } else if (clU === 'BTTS_SI' && c?.bttsSi > 1.01 && c?.bttsNo > 1.01) {
                pMktNV = BANCA.probsSinVigPar(c.bttsSi, c.bttsNo)?.pA ?? null;
            } else if (clU === 'BTTS_NO' && c?.bttsSi > 1.01 && c?.bttsNo > 1.01) {
                pMktNV = BANCA.probsSinVigPar(c.bttsSi, c.bttsNo)?.pB ?? null;
            }
            if (pMktNV !== null && (pCal - pMktNV) > 0.24 && ev > 0.25) {
                const d = `Divergencia sospechosa vs sharp en ${cand.jugadaLimpia}.`;
                bloqueosPrevia.push(d);
                reg(d);
                return;
            }
            ajusteValor += U.clamp(0.65 * ev, 0, 0.24);
            // Priorizar tasa real de acierto (>= 57%) con cuota sólida sobre volados 50/50
            if (pCal >= 0.57 && !String(cand.clave || '').startsWith('GOL_')) {
                ajusteValor += U.clamp(0.20 * (pCal - 0.54), 0, 0.036);
            } else if (pCal < 0.54) {
                ajusteValor -= 0.035;
            }
            // Bono suave para el rango dulce de cuotas rentables (1.55 - 2.35)
            if (cNum >= 1.55 && cNum <= 2.35) ajusteValor += 0.030;
        } else {
            const evEst = +(pCal * cuotaRef - 1).toFixed(4);
            ajusteValor += U.clamp(0.25 * (lift + evEst), -0.04, 0.08);
        }
        const coh = evaluarEstudioCoherenciaPrevia(cand.clave, ev);
        if (!coh.coherente) {
            if (coh.razon) bloqueosPrevia.push(coh.razon);
            reg(coh.razon || 'Incoherencia con el estudio previo.');
            return;
        }
        ajusteValor += coh.ajuste;
        // Score por valor real (EV + ventaja sobre tasa base + coherencia de estudio previo)
        const scoreUtilidad = 0.60 + 0.90 * lift + ajusteValor;
        candidatos.push({
            ...cand,
            prob: pCal,
            probBruta: +prob.toFixed(4),
            probRef: pCal,
            liftPrevia: lift,
            cuotaMercado: tieneCuota ? +cNum.toFixed(2) : null,
            cuotaEstimada: tieneCuota ? null : cuotaRef,
            cuotaEsLive: false,
            ev,
            razonEstudio: coh.resumen || null,
            score: +scoreUtilidad.toFixed(4)
        });
        reg(null); // aprobado por el modelo (sin bloqueo)
    };

    // 1. Ganador directo 1X2 (permite desde ~48% con cuota >= 1.45 y valor real)
    if (p.L >= (0.48 + deltaSinCuotas)) {
        addCand({
            clave: 'L', tipo: '1X2',
            mercado: `${local} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${local}`,
            explicacion: `Ganas si ${local} gana el partido al final de los 90 minutos.`
        }, p.L, c?.H, 0.04);
    }
    if (p.V >= (0.48 + deltaSinCuotas)) {
        addCand({
            clave: 'V', tipo: '1X2',
            mercado: `${visita} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${visita}`,
            explicacion: `Ganas si ${visita} gana el partido al final de los 90 minutos.`
        }, p.V, c?.A, 0.04);
    }

    // 2. Doble Oportunidad y Sin Empate (DNB): solo cuando la cuota derivada es >= 1.45 (evita 1X de 1.12)
    if (p['1X'] >= (0.64 + deltaSinCuotas) && der?.m1X >= 1.45) {
        addCand({
            clave: '1X', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${local} o Empate (Doble Oportunidad 1X)`,
            jugadaLimpia: `${local} o Empate (1X)`,
            explicacion: `Ganas si ${local} gana o si el partido termina empatado.`
        }, p['1X'], der?.m1X, 0.02);
    }
    if (p.X2 >= (0.64 + deltaSinCuotas) && der?.mX2 >= 1.45) {
        addCand({
            clave: 'X2', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${visita} o Empate (Doble Oportunidad X2)`,
            jugadaLimpia: `${visita} o Empate (X2)`,
            explicacion: `Ganas si ${visita} gana o si el partido termina empatado.`
        }, p.X2, der?.mX2, 0.02);
    }
    if (p.dnbL >= (0.58 + deltaSinCuotas)) {
        addCand({
            clave: 'DNB_L', tipo: 'DNB',
            mercado: `${local} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${local}; si empatan te devuelven el importe.`
        }, p.dnbL, der?.dnbL, 0.03);
    }
    if (p.dnbV >= (0.58 + deltaSinCuotas)) {
        addCand({
            clave: 'DNB_V', tipo: 'DNB',
            mercado: `${visita} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${visita}; si empatan te devuelven el importe.`
        }, p.dnbV, der?.dnbV, 0.03);
    }

    // 2B. Equipo anota +0.5 goles (solo en rangos donde no sea cuota 1.07-1.25 de súper-favorito)
    const pGolLocal = +(1 - Math.exp(-Math.max(lamL, 0.05))).toFixed(4);
    const pGolVisita = +(1 - Math.exp(-Math.max(lamV, 0.05))).toFixed(4);
    if (pGolLocal >= 0.66 && pGolLocal <= 0.74 && lamL >= 1.15 && (formaL?.gfMedio ?? lamL) >= 1.10 && (p.L || 0) < 0.55) {
        addCand({
            clave: 'GOL_L_0.5', tipo: 'GOL_EQUIPO',
            mercado: `${local} anota Más de 0.5 Goles`,
            jugadaLimpia: `${local} anota al menos 1 gol (+0.5)`,
            explicacion: `Aciertas si ${local} convierte al menos 1 gol en los 90 minutos, sin importar el resultado final.`
        }, pGolLocal, null, 0.01);
    }
    const splitFueraVOk = !(formaV?.splitFuera?.pj >= 4 && Number.isFinite(formaV.splitFuera.gf) && formaV.splitFuera.gf < 1.35);
    if (splitFueraVOk && pGolVisita >= 0.66 && pGolVisita <= 0.74 && lamV >= 1.15 && (formaV?.gfMedio ?? lamV) >= 1.15 && (p.V || 0) < 0.55) {
        addCand({
            clave: 'GOL_V_0.5', tipo: 'GOL_EQUIPO',
            mercado: `${visita} anota Más de 0.5 Goles`,
            jugadaLimpia: `${visita} anota al menos 1 gol (+0.5)`,
            explicacion: `Aciertas si ${visita} convierte al menos 1 gol en los 90 minutos, sin importar el resultado final.`
        }, pGolVisita, null, 0.01);
    }

    // 3. Ambos Equipos Anotan (BTTS Sí / No): usa cuota real si está disponible (5DollarFootballAPI)
    const bttsEmpOk = tieneCuotasReales || empBtts === null || empBtts >= 0.54;
    if (Number.isFinite(p.btts) && p.btts >= (0.56 + deltaSinCuotas) && lamL >= 1.15 && lamV >= 1.05 && bttsEmpOk) {
        addCand({
            clave: 'BTTS_SI', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (Sí)',
            jugadaLimpia: 'Ambos Equipos Anotan (Sí)',
            explicacion: 'Aciertas si ambos equipos anotan al menos 1 gol en el partido.'
        }, p.btts, c?.bttsSi ?? null, 0.03);
    } else if (Number.isFinite(p.btts) && (1 - p.btts) >= (0.60 + deltaSinCuotas) && Math.min(lamL, lamV) <= 0.85) {
        addCand({
            clave: 'BTTS_NO', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (No)',
            jugadaLimpia: 'Ambos Equipos Anotan (No)',
            explicacion: 'Aciertas si al menos uno de los dos equipos termina con 0 goles.'
        }, 1 - p.btts, c?.bttsNo ?? null, 0.02);
    }

    // 4. Totales Over / Under: prioriza Over/Under 2.5 (cuotas 1.55-2.20) y Over 1.5 solo con cuota real >= 1.45
    const cOver25 = (c?.Over25 > 1.01) ? c.Over25
        : (c?.totalesPorLinea?.['2.5']?.Over > 1.01 ? c.totalesPorLinea['2.5'].Over
            : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Over : null));
    const cUnder25 = (c?.Under25 > 1.01) ? c.Under25
        : (c?.totalesPorLinea?.['2.5']?.Under > 1.01 ? c.totalesPorLinea['2.5'].Under
            : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Under : null));
    const over25EmpOk = tieneCuotasReales || empOver25 === null || empOver25 >= 0.52;
    if (p.over25 >= (tieneCuotasReales ? 0.52 : 0.57) && over25EmpOk) {
        addCand({
            clave: 'OVER_2.5', tipo: 'TOTALES',
            mercado: 'Más de 2.5 Goles',
            jugadaLimpia: 'Más de 2.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 3 o más goles en el partido.'
        }, p.over25, cOver25, 0.04);
    }
    if (p.under25 >= (tieneCuotasReales ? 0.54 : 0.59)) {
        addCand({
            clave: 'UNDER_2.5', tipo: 'TOTALES',
            mercado: 'Menos de 2.5 Goles',
            jugadaLimpia: 'Menos de 2.5 Goles',
            explicacion: 'Aciertas si el partido termina con 2 goles o menos en total.'
        }, p.under25, cUnder25, 0.03);
    }
    const cOver15 = (c?.Over15 > 1.01) ? c.Over15
        : (c?.totalesPorLinea?.['1.5']?.Over > 1.01 ? c.totalesPorLinea['1.5'].Over
            : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 1.5) < 0.05 && c?.Over > 1.01 ? c.Over : null));
    if (cOver15 && cOver15 >= 1.45 && p.over15 >= 0.64) {
        addCand({
            clave: 'OVER_1.5', tipo: 'TOTALES',
            mercado: 'Más de 1.5 Goles',
            jugadaLimpia: 'Más de 1.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 2 o más goles en el partido.'
        }, p.over15, cOver15, 0.02);
    }

    // 4B. Totales alternativos / Asiáticos de 5Dollar o DraftKings (1.75 .. 3.5) cuando ofrecen cuota real >= 1.45 y +EV
    const mapaTotPre = { ...(c?.totalesPorLinea || {}) };
    if (Number.isFinite(c?.lineaTotales) && (c?.Over > 1.01 || c?.Under > 1.01)) {
        const kLinPre = String(Number(c.lineaTotales));
        if (!mapaTotPre[kLinPre]) mapaTotPre[kLinPre] = { Over: c.Over || null, Under: c.Under || null };
    }
    if (Object.keys(mapaTotPre).length) {
        for (const [linStr, par] of Object.entries(mapaTotPre)) {
            const lin = Number(linStr);
            if (!Number.isFinite(lin) || Math.abs(lin - 2.5) < 0.05 || Math.abs(lin - 1.5) < 0.05) continue;
            if (lin < 1.75 || lin > 3.55) continue;
            if (par?.Over >= 1.45) {
                const evOver = evaluarTotalAsiatico(estado, 'OVER', lin, par.Over);
                if (evOver && evOver.probEfectiva >= 0.52 && evOver.ev >= 0.02) {
                    const pShrunk = calibrarProbPreviaHonesta('OVER_2.5', evOver.probEfectiva);
                    const evAdj = +(evOver.ev + (pShrunk - evOver.probEfectiva) * par.Over).toFixed(4);
                    if (evAdj >= 0.02) {
                        addCand({
                            clave: `OVER_${lin}`, tipo: 'TOTALES',
                            mercado: `Más de ${lin} Goles${Number.isInteger(lin * 2) ? '' : ' (Asiático)'}`,
                            jugadaLimpia: `Más de ${lin} Goles${Number.isInteger(lin * 2) ? '' : ' (Asiático)'}`,
                            explicacion: `Línea real de goles (> ${lin}) con valor esperado positivo frente a la cuota.`
                        }, pShrunk, par.Over, 0.04, { yaCalibrado: true, evOverride: evAdj });
                    }
                }
            }
            if (par?.Under >= 1.45) {
                const evUnder = evaluarTotalAsiatico(estado, 'UNDER', lin, par.Under);
                if (evUnder && evUnder.probEfectiva >= 0.54 && evUnder.ev >= 0.02) {
                    const pShrunk = calibrarProbPreviaHonesta('UNDER_2.5', evUnder.probEfectiva);
                    const evAdj = +(evUnder.ev + (pShrunk - evUnder.probEfectiva) * par.Under).toFixed(4);
                    if (evAdj >= 0.02) {
                        addCand({
                            clave: `UNDER_${lin}`, tipo: 'TOTALES',
                            mercado: `Menos de ${lin} Goles${Number.isInteger(lin * 2) ? '' : ' (Asiático)'}`,
                            jugadaLimpia: `Menos de ${lin} Goles${Number.isInteger(lin * 2) ? '' : ' (Asiático)'}`,
                            explicacion: `Línea real Under (< ${lin}) con valor esperado positivo frente a la cuota.`
                        }, pShrunk, par.Under, 0.035, { yaCalibrado: true, evOverride: evAdj });
                    }
                }
            }
        }
    }

    // 4C. Hándicap Asiático real (5Dollar/ESPN: -0.25, 0.0, +0.5, -0.75, +0.25, etc.)
    if (Number.isFinite(Number(c?.spreadLinea))) {
        const sL = Number(c.spreadLinea);
        if (Math.abs(sL) <= 1.5) {
            const noVigAh = BANCA.probsSinVigPar(c.spreadLocal, c.spreadVisita);
            if (Number(c.spreadLocal) >= 1.45) {
                const ahL = evaluarHandicapAsiatico(estado, 'L', sL, c.spreadLocal);
                const divL = noVigAh ? (ahL.probEfectiva - noVigAh.pA) : 0;
                if (ahL && ahL.probEfectiva >= 0.52 && ahL.ev >= 0.02 && divL <= 0.16) {
                    const etiq = sL > 0 ? `+${sL}` : `${sL}`;
                    addCand({
                        clave: `AH_L_${sL}`, tipo: 'HANDICAP_ASIATICO',
                        mercado: `${local} (${etiq} Hándicap Asiático)`,
                        jugadaLimpia: `${local} (${etiq} HA)`,
                        explicacion: `Hándicap asiático ${etiq} a favor de ${local} con cobertura de empate/medio reembolso según línea.`
                    }, ahL.probEfectiva, c.spreadLocal, 0.04, { yaCalibrado: true, evOverride: ahL.ev });
                }
            }
            if (Number(c.spreadVisita) >= 1.45) {
                const sV = -sL;
                const ahV = evaluarHandicapAsiatico(estado, 'V', sL, c.spreadVisita);
                const divV = noVigAh ? (ahV.probEfectiva - noVigAh.pB) : 0;
                if (ahV && ahV.probEfectiva >= 0.52 && ahV.ev >= 0.02 && divV <= 0.16) {
                    const etiq = sV > 0 ? `+${sV}` : `${sV}`;
                    addCand({
                        clave: `AH_V_${sV}`, tipo: 'HANDICAP_ASIATICO',
                        mercado: `${visita} (${etiq} Hándicap Asiático)`,
                        jugadaLimpia: `${visita} (${etiq} HA)`,
                        explicacion: `Hándicap asiático ${etiq} a favor de ${visita} con cobertura de empate/medio reembolso según línea.`
                    }, ahV.probEfectiva, c.spreadVisita, 0.04, { yaCalibrado: true, evOverride: ahV.ev });
                }
            }
        }
    }

    // 5. 1er Tiempo (1T): ganador 1T paga cuotas altas (1.80 - 2.60)
    if (h) {
        if (h.pL >= 0.48 && p.L >= 0.54) {
            addCand({
                clave: 'HT_L', tipo: 'PRIMER_TIEMPO',
                mercado: `${local} — Ganador 1er Tiempo (1T)`,
                jugadaLimpia: `Gana ${local} el 1er Tiempo (1T)`,
                explicacion: `Aciertas si ${local} se va ganando al término de la primera mitad.`
            }, h.pL, null, 0.02);
        }
        if (h.pV >= 0.48 && p.V >= 0.54) {
            addCand({
                clave: 'HT_V', tipo: 'PRIMER_TIEMPO',
                mercado: `${visita} — Ganador 1er Tiempo (1T)`,
                jugadaLimpia: `Gana ${visita} el 1er Tiempo (1T)`,
                explicacion: `Aciertas si ${visita} se va ganando al término de la primera mitad.`
            }, h.pV, null, 0.02);
        }
    }

    if (!process.env.NODE_TEST_CONTEXT) {
        try {
            const PREV_AP = require('../previa_aprendizaje');
            const bonosPrev = PREV_AP.obtenerBonosMercadoPrevia();
            for (const cand of candidatos) {
                const b = PREV_AP.bucketMercadoPrevia(cand.clave);
                if (b && Number.isFinite(bonosPrev[b])) {
                    cand.score = +(cand.score + bonosPrev[b]).toFixed(4);
                }
            }
        } catch (e) {}
    }

    // Tanto en análisis suelto como en /hoy (tickets), ordena por valor esperado (score = EV + lift + cuota rentable)
    candidatos.sort((a, b) => {
        if (modoTicket) {
            const htA = String(a.clave || '').startsWith('HT_') ? 1 : 0;
            const htB = String(b.clave || '').startsWith('HT_') ? 1 : 0;
            if (htA !== htB) return htA - htB;
            const cA = Number(a.cuotaMercado) >= 1.45 ? 1 : 0;
            const cB = Number(b.cuotaMercado) >= 1.45 ? 1 : 0;
            if (cA !== cB) return cB - cA;
        }
        return b.score - a.score;
    });
    if (!candidatos.length) {
        const inclinacion = calcularMejorInclinacion(info, estado);
        return {
            operar: false,
            decision: 'PREVIA SIN VALOR REAL',
            jugada: null,
            inclinacion,
            alternativa: null,
            motivos: ['No hay mercado con cuota rentable (>= 1.45) y ventaja estadística clara.'],
            candidatosTodos,
            bloqueosModelo: bloqueosPrevia.slice(0, 10),
            scoreInterno: 0
        };
    }

    const principal = candidatos[0];
    const esBttsO1T = (cand) => cand.tipo === 'BTTS' || cand.tipo === 'PRIMER_TIEMPO';
    const alternativa = modoTicket
        ? (candidatos
            // Plan B JAMÁS repite la jugada ni el mismo tipo de mercado que Plan A; prioriza mercados con cuota real verificada >= 1.45
            .filter(x => x.clave !== principal.clave && x.tipo !== principal.tipo && !String(x.clave || '').startsWith('HT_') && Number(x.prob) >= 0.48)
            .sort((a, b) => {
                const cA = Number(a.cuotaMercado) >= 1.45 ? 1 : 0;
                const cB = Number(b.cuotaMercado) >= 1.45 ? 1 : 0;
                if (cA !== cB) return cB - cA;
                return b.score - a.score;
            })[0] || null)
        : (candidatos.find(x => x.clave !== principal.clave && x.tipo !== principal.tipo && esBttsO1T(x))
            || candidatos.find(x => x.clave !== principal.clave && x.tipo !== principal.tipo)
            || null);

    const motivos = [];
    if (formaL?.pj || formaV?.pj) {
        motivos.push(`Forma reciente: ${local} promedia ${formaL?.gfMedio ?? '-'} GF / ${formaL?.gcMedio ?? '-'} GC (${formaL?.pj || 0} PJ) y ${visita} ${formaV?.gfMedio ?? '-'} GF / ${formaV?.gcMedio ?? '-'} GC (${formaV?.pj || 0} PJ).`);
    }
    if (info?.tabla?.local?.rank && info?.tabla?.visita?.rank) {
        motivos.push(`Tabla: ${local} #${info.tabla.local.rank} vs ${visita} #${info.tabla.visita.rank}.`);
    }
    if (c?.H && c?.A) {
        const totTxt = (c.lineaTotales && c.Over) ? ` · Over ${c.lineaTotales} a ${c.Over}` : '';
        motivos.push(`Mercado previo (${c.proveedor || 'casa'}): ${local} ${c.H} · Empate ${c.D} · ${visita} ${c.A}${totTxt}.`);
    }
    if (principal.razonEstudio) {
        motivos.push(principal.razonEstudio);
    }
    if (bloqueosPrevia.length) {
        motivos.push(`Filtro contextual: ${bloqueosPrevia[0]}`);
    }

    return {
        operar: true,
        decision: 'JUGADA PRE-PARTIDO',
        jugada: principal,
        alternativa,
        candidatosTop: candidatos.slice(0, 4),
        candidatosTodos,
        bloqueosModelo: bloqueosPrevia.slice(0, 10),
        motivos,
        scoreInterno: +principal.score.toFixed(3)
    };
}

function aplicarImpactoLesionesSobreBase(base, imp, amortiguacion = 1.0) {
    if (!base || !imp) return;
    const rawMultL = (imp.L?.factorAtaque || 1) * (imp.V?.factorDefensaRival || 1);
    const rawMultV = (imp.V?.factorAtaque || 1) * (imp.L?.factorDefensaRival || 1);
    const multL = 1 + amortiguacion * (rawMultL - 1);
    const multV = 1 + amortiguacion * (rawMultV - 1);
    base.lambdaBaseL = +U.clamp(base.lambdaBaseL * multL, 0.35, 3.6).toFixed(3);
    base.lambdaBaseV = +U.clamp(base.lambdaBaseV * multV, 0.35, 3.6).toFixed(3);
}

function aplicarContextoFotMobYTabla(info, fm, tablaExt, plantillaL, plantillaV) {
    if (!info) return null;
    if (fm) {
        if (!info.arbitro && fm.arbitro?.nombre) info.arbitro = fm.arbitro.nombre;
        if (!info.arbitroStats && fm.arbitro) info.arbitroStats = fm.arbitro;
        if (!info.bajasFotMob && (fm.unavailableL?.length || fm.unavailableV?.length)) {
            info.bajasFotMob = { L: fm.unavailableL || [], V: fm.unavailableV || [] };
        }
        if (!info.fotmobInsights && Array.isArray(fm.insights) && fm.insights.length) {
            info.fotmobInsights = fm.insights;
        }
    }
    if (tablaExt && (!info.tabla?.local || !info.tabla?.visita)) {
        info.tabla = {
            local: info.tabla?.local || tablaExt.local || null,
            visita: info.tabla?.visita || tablaExt.visita || null,
            motivacion: info.tabla?.motivacion || tablaExt.motivacion || null
        };
    }
    if (!info.impactoLesiones && info.bajasFotMob && typeof PLANTILLA_XG.extraerBajasDesdeFotMob === 'function') {
        const impFM = PLANTILLA_XG.extraerBajasDesdeFotMob(info.bajasFotMob.L, info.bajasFotMob.V, plantillaL, plantillaV);
        if (impFM && ((impFM.bajasL?.length || 0) > 0 || (impFM.bajasV?.length || 0) > 0)) {
            if (!info.lesionesPrevia) {
                info.lesionesPrevia = {
                    bajasL: impFM.bajasL,
                    bajasV: impFM.bajasV,
                    bajasMasivasL: Boolean(impFM.bajasMasivasL),
                    bajasMasivasV: Boolean(impFM.bajasMasivasV),
                    dudasL: [],
                    dudasV: []
                };
            }
            info.impactoLesiones = impFM;
            return impFM;
        }
    }
    return null;
}

/**
 * Análisis pre-partido real con forma reciente ESPN, tabla y cuotas previas.
 * Nunca escribe en predicciones_ia ni observaciones_vivo (separado del live).
 */
/**
 * Forma ESPN con reintento y marca honesta de fallo.
 * Un error de red NO es lo mismo que "equipo sin historial": si falla tras el
 * reintento se marca `formaDesconocida` para no mostrar un falso "0 PJ".
 */
async function obtenerFormaConReintento(teamId) {
    try {
        return await obtenerFormaEquipoESPN(teamId, 10);
    } catch (_) {
        try {
            await new Promise(r => setTimeout(r, 700));
            return await obtenerFormaEquipoESPN(teamId, 10);
        } catch (__) {
            return { pj: 0, gfMedio: null, gcMedio: null, formaDesconocida: true };
        }
    }
}

async function analizarPartidoPrevia(partidoBase, opts = {}) {
    const ligaBase = partidoBase.ligaId || '';
    const esSlugCortoLiga = s => /^[a-z]{2,6}\.[a-z0-9._-]+$/i.test(String(s || ''));
    const cargarPlantilla = !opts.omitirPlantillaEnPool;
    let [formaL, formaV, resumen, plantillaL, plantillaV] = await Promise.all([
        obtenerFormaConReintento(partidoBase.local?.id),
        obtenerFormaConReintento(partidoBase.visitante?.id),
        (!partidoBase.esPreviaDirecta && partidoBase.id)
            ? obtenerResumenEnVivoESPN(partidoBase.id, {
                usarFiveDollar: opts.usarFiveDollar ?? !opts.silencioso,
                usarFotMob: opts.usarFotMob ?? !opts.silencioso,
                omitirExtrasLentos: Boolean(opts.silencioso),
                soloFiveDollarCache: Boolean(opts.soloFiveDollarCache)
            }).catch(() => null)
            : Promise.resolve(null),
        (cargarPlantilla && esSlugCortoLiga(ligaBase) && partidoBase.local?.id)
            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaBase, partidoBase.local.id).catch(() => null)
            : Promise.resolve(null),
        (cargarPlantilla && esSlugCortoLiga(ligaBase) && partidoBase.visitante?.id)
            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaBase, partidoBase.visitante.id).catch(() => null)
            : Promise.resolve(null)
    ]);

    const ligaResuelta = resumen?.ligaId || ligaBase;
    if (cargarPlantilla && esSlugCortoLiga(ligaResuelta) && ligaResuelta !== ligaBase) {
        const [pL2, pV2] = await Promise.all([
            (!plantillaL && (resumen?.local?.id || partidoBase.local?.id))
                ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaResuelta, resumen?.local?.id || partidoBase.local?.id).catch(() => null)
                : Promise.resolve(plantillaL),
            (!plantillaV && (resumen?.visitante?.id || partidoBase.visitante?.id))
                ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaResuelta, resumen?.visitante?.id || partidoBase.visitante?.id).catch(() => null)
                : Promise.resolve(plantillaV)
        ]);
        plantillaL = pL2 || plantillaL;
        plantillaV = pV2 || plantillaV;
    }

    const info = {
        partidoId: String(partidoBase.id),
        ligaId: resumen?.ligaId || partidoBase.ligaId || 'soccer',
        ligaNombre: resumen?.ligaNombre || partidoBase.ligaNombre || 'Fútbol',
        estado: resumen?.estado || partidoBase.estado || 'Previa antes del partido',
        fecha: partidoBase.fecha || null,
        esEnVivo: false,
        esFinal: false,
        esPrevia: true,
        esPreviaDirecta: Boolean(partidoBase.esPreviaDirecta),
        minuto: 0,
        telemetriaDisponible: false,
        local: { id: partidoBase.local?.id, nombre: resumen?.local?.nombre || partidoBase.local?.nombre || 'Local', goles: 0, rojas: 0 },
        visitante: { id: partidoBase.visitante?.id, nombre: resumen?.visitante?.nombre || partidoBase.visitante?.nombre || 'Visitante', goles: 0, rojas: 0 },
        cuotas: resumen?.cuotas || null,
        alineaciones: resumen?.alineaciones || null,
        tabla: resumen?.tabla || null,
        ultimos5: resumen?.ultimos5 || null,
        sede: resumen?.sede || null,
        arbitro: resumen?.arbitro || null,
        arbitroStats: resumen?.arbitroStats || null,
        bajasFotMob: resumen?.bajasFotMob || null,
        fotmobInsights: resumen?.fotmobInsights || null,
        news: resumen?.news || null,
        injuriesRaw: resumen?.injuriesRaw || null,
        xgHistorico: (plantillaL || plantillaV) ? {
            xGFL: plantillaL?.xGF ?? null,
            xGAL: plantillaL?.xGA ?? null,
            xGFV: plantillaV?.xGF ?? null,
            xGAV: plantillaV?.xGA ?? null
        } : null
    };

    if (!opts.silencioso && !process.env.NODE_TEST_CONTEXT && (!info.arbitroStats || !info.tabla?.local || !info.tabla?.visita)) {
        const [fmDirecto, tablaDirecta] = await Promise.all([
            (!info.arbitroStats && !info.bajasFotMob)
                ? FOTMOB.obtenerDatosPartidoFotMob(info.local.nombre, info.visitante.nombre, { esEnVivo: false, fecha: info.fecha }).catch(() => null)
                : Promise.resolve(null),
            ((!info.tabla?.local || !info.tabla?.visita) && esSlugCortoLiga(info.ligaId))
                ? obtenerTablaLigaESPN(info.ligaId, info.local.id, info.local.nombre, info.visitante.id, info.visitante.nombre).catch(() => null)
                : Promise.resolve(null)
        ]);
        aplicarContextoFotMobYTabla(info, fmDirecto, tablaDirecta, plantillaL, plantillaV);
    }

    const baseCruda = estimarFuerzaBase({
        ligaId: info.ligaId,
        local: info.local.nombre,
        visita: info.visitante.nombre,
        formaL,
        formaV,
        cuotas: info.cuotas,
        tabla: info.tabla || null,
        xgL: plantillaL || null,
        xgV: plantillaV || null
    });
    const base = calibrarLambdasPreviaConTotales(baseCruda, info.cuotas, { ligaId: info.ligaId, ligaNombre: info.ligaNombre });

    // Ajuste real por rotación fuerte confirmada (>= 5 cambios) y ausencia de estrella/arquero en el XI confirmado o noticias previas ($0 ESPN)
    if (info.alineaciones?.disponible) {
        if (info.alineaciones.rotacionFuerteL && !info.alineaciones.rotacionFuerteV) {
            base.lambdaBaseL = +(base.lambdaBaseL * 0.88).toFixed(3);
            base.lambdaBaseV = +(base.lambdaBaseV * 1.08).toFixed(3);
        } else if (info.alineaciones.rotacionFuerteV && !info.alineaciones.rotacionFuerteL) {
            base.lambdaBaseV = +(base.lambdaBaseV * 0.88).toFixed(3);
            base.lambdaBaseL = +(base.lambdaBaseL * 1.08).toFixed(3);
        }
        const impactoXI = PLANTILLA_XG.detectarAusenciasClaveEnXI(info.alineaciones, plantillaL, plantillaV);
        if (impactoXI) {
            info.impactoLesiones = impactoXI;
            aplicarImpactoLesionesSobreBase(base, impactoXI, 1.0);
        }
    } else if ((info.news?.length || info.injuriesRaw?.length) && typeof PLANTILLA_XG.extraerBajasDesdeNoticiasESPN === 'function') {
        const impactoNews = PLANTILLA_XG.extraerBajasDesdeNoticiasESPN(
            { news: { articles: info.news }, injuries: info.injuriesRaw },
            plantillaL,
            plantillaV,
            { localNombre: info.local.nombre, visitaNombre: info.visitante.nombre }
        );
        if (impactoNews) {
            info.lesionesPrevia = {
                bajasL: impactoNews.bajasL || [],
                bajasV: impactoNews.bajasV || [],
                bajasMasivasL: Boolean(impactoNews.bajasMasivasL),
                bajasMasivasV: Boolean(impactoNews.bajasMasivasV),
                dudasL: impactoNews.dudasL || [],
                dudasV: impactoNews.dudasV || []
            };
            if ((impactoNews.bajasL?.length || 0) > 0 || (impactoNews.bajasV?.length || 0) > 0) {
                info.impactoLesiones = impactoNews;
                // Si el mercado 1X2 ya está cotizado, amortiguar 50% el recorte de lambda para no duplicar noticias ya descontadas en cuota
                aplicarImpactoLesionesSobreBase(base, impactoNews, info.cuotas?.completo1X2 ? 0.50 : 1.0);
            }
        }
    }
    if (!info.impactoLesiones && info.bajasFotMob) {
        const impFM = aplicarContextoFotMobYTabla(info, null, null, plantillaL, plantillaV);
        if (impFM) {
            aplicarImpactoLesionesSobreBase(base, impFM, info.cuotas?.completo1X2 ? 0.50 : 1.0);
        }
    }

    // Ajuste suave por asimetría real de descanso / calendario (<= 3.3 días vs >= 5.5 días)
    if (formaL?.fatigado && Number(formaV?.diasDescanso) >= 5.5 && (formaV?.partidos14d || 0) <= 2) {
        base.lambdaBaseL = +(base.lambdaBaseL * 0.95).toFixed(3);
        base.lambdaBaseV = +(base.lambdaBaseV * 1.03).toFixed(3);
    } else if (formaV?.fatigado && Number(formaL?.diasDescanso) >= 5.5 && (formaL?.partidos14d || 0) <= 2) {
        base.lambdaBaseV = +(base.lambdaBaseV * 0.95).toFixed(3);
        base.lambdaBaseL = +(base.lambdaBaseL * 1.03).toFixed(3);
    }

    const estado = calcularEstadoEnVivo({
        minuto: 0,
        golesLocal: 0,
        golesVisita: 0,
        telemetriaDisponible: false,
        lambdaBaseL: base.lambdaBaseL,
        lambdaBaseV: base.lambdaBaseV,
        rho: base.rho,
        formaL,
        formaV,
        tabla: info.tabla,
        cuotasPre: info.cuotas
    });
    estado.lambdaBaseL = base.lambdaBaseL;
    estado.lambdaBaseV = base.lambdaBaseV;
    info.h2h = calcularH2HDesdeFormas(formaL, formaV, info.local?.id, info.visitante?.id, info.local?.nombre, info.visitante?.nombre);

    // Mezclar 75% distribución Poisson/Dixon-Coles con 25% frecuencia empírica real (priorizando sede Casa/Visita si hay >=4 PJ)
    if (estado.probs && (formaL?.pj || 0) >= 5 && (formaV?.pj || 0) >= 5) {
        const tasaMix = (k) => {
            const lVal = (formaL?.splitCasa?.pj >= 4 && Number.isFinite(formaL.splitCasa[k])) ? 0.5 * formaL[k] + 0.5 * formaL.splitCasa[k] : formaL[k];
            const vVal = (formaV?.splitFuera?.pj >= 4 && Number.isFinite(formaV.splitFuera[k])) ? 0.5 * formaV[k] + 0.5 * formaV.splitFuera[k] : formaV[k];
            return (Number.isFinite(lVal) && Number.isFinite(vVal)) ? 0.5 * (lVal + vVal) : null;
        };
        const empBtts = tasaMix('tasaBtts');
        if (empBtts !== null && Number.isFinite(estado.probs.btts)) {
            estado.probs.btts = +(0.75 * estado.probs.btts + 0.25 * empBtts).toFixed(4);
        }
        const empO25 = tasaMix('tasaOver25');
        if (empO25 !== null && Number.isFinite(estado.probs.over25)) {
            estado.probs.over25 = +(0.75 * estado.probs.over25 + 0.25 * empO25).toFixed(4);
            estado.probs.under25 = +(1 - estado.probs.over25).toFixed(4);
        }
        const empO15 = tasaMix('tasaOver15');
        if (empO15 !== null && Number.isFinite(estado.probs.over15)) {
            estado.probs.over15 = +(0.75 * estado.probs.over15 + 0.25 * empO15).toFixed(4);
            estado.probs.under15 = +(1 - estado.probs.over15).toFixed(4);
        }
    }

    if (estado.ht) {
        const h = estado.ht;
        const diffHT = (h.pL || 0) - (h.pV || 0);
        if (diffHT >= 0.08 && h.pGolAntesDescanso >= 0.68) {
            h.marcadorHT = '1-0';
        } else if (diffHT <= -0.08 && h.pGolAntesDescanso >= 0.68) {
            h.marcadorHT = '0-1';
        } else if (h.pGolAntesDescanso >= 0.78 && base.lambdaBaseL >= 1.65 && base.lambdaBaseV >= 1.55) {
            h.marcadorHT = '1-1';
        } else {
            h.marcadorHT = '0-0';
        }
    }

    const seleccion = seleccionarJugadaPrevia({ info, estado, formaL, formaV, modoTicket: Boolean(opts.modoTicket) });
    if (!process.env.NODE_TEST_CONTEXT && !info.esPreviaDirecta) {
        try {
            const PREV_AP = require('../previa_aprendizaje');
            const oficialPrev = PREV_AP.obtenerPronosticoPreviaOficial
                ? PREV_AP.obtenerPronosticoPreviaOficial(info.partidoId)
                : null;
            const pisoCuotaOficial = 1.45;
            const esCuotaBasuraVieja = oficialPrev &&
                (Number(oficialPrev.cuota) > 1.0 && Number(oficialPrev.cuota) < pisoCuotaOficial);
            if (oficialPrev && oficialPrev.clave_jugada && oficialPrev.mercado && !esCuotaBasuraVieja) {
                seleccion.operar = true;
                seleccion.decision = 'JUGADA PRE-PARTIDO OFICIAL';
                seleccion.jugada = {
                    clave: oficialPrev.clave_jugada,
                    tipo: PREV_AP.bucketMercadoPrevia(oficialPrev.clave_jugada) || 'PREVIA',
                    mercado: oficialPrev.mercado,
                    jugadaLimpia: oficialPrev.mercado,
                    cuotaMercado: Number.isFinite(Number(oficialPrev.cuota)) ? Number(oficialPrev.cuota) : null,
                    prob: Number.isFinite(Number(oficialPrev.prob_modelo)) ? Number(oficialPrev.prob_modelo) : 0.65,
                    esJugadaBloqueada: true
                };
            } else if (!opts.silencioso && opts.registrarOficial !== false && seleccion?.operar && seleccion?.jugada) {
                PREV_AP.registrarPronosticoPrevia({ esPrevia: true, info, base, formaL, formaV, estado, seleccion });
            }
        } catch (e) {}
    }
    const resultado = { esPrevia: true, info, base, formaL, formaV, plantillaL, plantillaV, estado, seleccion };
    try { resultado.candidatosGuardados = RANKING.guardarCandidatos(resultado, { fase: 'PREVIA' }); } catch (_) { resultado.candidatosGuardados = 0; }
    return resultado;
}

function resumenTresPreguntasPrevia(analisis) {
    const { info, estado, formaL, formaV } = analisis;
    const p = estado?.probs || {};
    const h = estado?.ht || null;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const lamL = estado.lambdaBaseL ?? estado.lambdaVivoL ?? 1.2;
    const lamV = estado.lambdaBaseV ?? estado.lambdaVivoV ?? 1.0;

    // Guardia anti-basura: si NO hay cuotas de mercado que anclen el modelo, una
    // lectura direccional requiere muestra mínima (>= 3 PJ) del equipo involucrado.
    // Con cuotas reales la lectura queda anclada al precio y no se degrada.
    const sinCuotasMercado = !(Number(info?.cuotas?.H) > 1.01 && Number(info?.cuotas?.A) > 1.01);
    const muestraInsuficiente = (forma) => sinCuotasMercado &&
        (Boolean(forma?.formaDesconocida) || (Number(forma?.pj) || 0) < 3);
    const notaMuestra = (forma, nombre) =>
        `(muestra insuficiente de ${nombre}: ${forma?.formaDesconocida ? 'sin datos' : `${forma?.pj || 0} PJ`} · sin cuotas de mercado)`;
    const hayMuestraInsuficiente = muestraInsuficiente(formaL) || muestraInsuficiente(formaV);
    const marNeutro = (p.btts >= 0.52 || p.over25 >= 0.52) ? '1-1' : '0-0';

    // 1. Quién gana (FT) + marcador final coherente
    let quienGana = 'Duelo parejo en 90 min (sin ganador claro)';
    let marFT = estado.marcadorMasProbable || '1-1';
    let [ftL, ftV] = String(marFT).split('-').map(Number);
    if (!Number.isFinite(ftL) || !Number.isFinite(ftV)) { ftL = 1; ftV = 1; }

    const favL = p.L >= 0.55 || (p.L - p.V >= 0.11 && p.L >= 0.42);
    const favV = p.V >= 0.55 || (p.V - p.L >= 0.11 && p.V >= 0.42);

    let ladoFT = 'EMPATE';
    if (favL && muestraInsuficiente(formaL)) {
        quienGana = `Sin señal clara ${notaMuestra(formaL, loc)}`;
        marFT = marNeutro;
    } else if (favV && muestraInsuficiente(formaV)) {
        quienGana = `Sin señal clara ${notaMuestra(formaV, vis)}`;
        marFT = marNeutro;
    } else if (p.L >= 0.55) {
        quienGana = `Favorito claro ${loc} a ganar`;
        ladoFT = 'L';
        if (ftL <= ftV) marFT = p.btts >= 0.54 ? '2-1' : (lamL >= 2.0 ? '2-0' : '1-0');
    } else if (p.V >= 0.55) {
        quienGana = `Favorito claro ${vis} a ganar`;
        ladoFT = 'V';
        if (ftV <= ftL) marFT = p.btts >= 0.54 ? '1-2' : (lamV >= 2.0 ? '0-2' : '0-1');
    } else if (p.L - p.V >= 0.11 && p.L >= 0.42) {
        quienGana = `Ligera ventaja ${loc} (${loc} o Empate 1X)`;
        ladoFT = 'L';
        if (ftL <= ftV) marFT = p.btts >= 0.52 ? '2-1' : '1-0';
    } else if (p.V - p.L >= 0.11 && p.V >= 0.42) {
        quienGana = `Ligera ventaja ${vis} (${vis} o Empate X2)`;
        ladoFT = 'V';
        if (ftV <= ftL) marFT = p.btts >= 0.52 ? '1-2' : '0-1';
    } else {
        marFT = (p.btts >= 0.52 || p.over25 >= 0.52) ? '1-1' : '0-0';
    }

    // 2. Ambos equipos marcan (BTTS): solo opinar cuando hay ventaja real (evita 50/50)
    let bttsTexto = `Sin señal clara (no operar BTTS · ${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)} xG)`;
    if (!hayMuestraInsuficiente) {
        if (p.btts >= 0.66 && lamL >= 1.25 && lamV >= 1.15) {
            bttsTexto = `SÍ (${loc} ${lamL.toFixed(2)} y ${vis} ${lamV.toFixed(2)} xG)`;
        } else if ((1 - p.btts) >= 0.68 && Math.min(lamL, lamV) <= 0.72) {
            const debil = lamL < lamV ? loc : vis;
            bttsTexto = `NO (${debil} con baja producción: ${Math.min(lamL, lamV).toFixed(2)} xG)`;
        }
    }

    // 3. Primera mitad (1T): solo proyectar ganador 1T cuando hay brecha real muy clara
    let htTexto = 'Sin señal clara en 1T (evitar 1er tiempo)';
    if (h && !hayMuestraInsuficiente) {
        const diffHT = h.pL - h.pV;
        if (diffHT >= 0.18 && ladoFT !== 'V' && h.pGolAntesDescanso >= 0.72) {
            htTexto = `Ventaja clara de ${loc} al descanso (1-0)`;
        } else if (diffHT <= -0.18 && ladoFT !== 'L' && h.pGolAntesDescanso >= 0.72) {
            htTexto = `Ventaja clara de ${vis} al descanso (0-1)`;
        } else if (h.pGolAntesDescanso <= 0.52) {
            htTexto = '1T cerrado (0-0 probable · evitar 1er tiempo)';
        }
    }

    return { quienGana, marFT, bttsTexto, htTexto };
}

function formatearAnalisisPrevia(analisis) {
    const { info, formaL, formaV, seleccion } = analisis;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visitante';
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const r3 = resumenTresPreguntasPrevia(analisis);
    const gate = MODO_OP.apuestasPermitidas();

    let msg = `📅 <b>MODO: PRE-PARTIDO</b>\n` +
        `<b>${gate.permitido ? 'PRONÓSTICO PRE-PARTIDO' : 'ANÁLISIS PRE-PARTIDO'}</b>\n` +
        `<b>${loc} vs ${vis}</b> (${ligaVis} | ${info.estado || 'Programado'})\n`;

    if (info.cuotas?.H && info.cuotas?.A) {
        const totL = info.cuotas.lineaTotales && info.cuotas.Over ? ` | O/U ${info.cuotas.lineaTotales}: ${info.cuotas.Over}/${info.cuotas.Under}` : '';
        msg += `Cuotas: ${loc} ${info.cuotas.H} | Empate ${info.cuotas.D} | ${vis} ${info.cuotas.A}${totL}\n`;
    }
    if (info.alineaciones?.disponible && (info.alineaciones.rotacionFuerteL || info.alineaciones.rotacionFuerteV)) {
        const rotPartes = [];
        if (info.alineaciones.rotacionFuerteL) rotPartes.push(`${loc} ${info.alineaciones.cambiosL} cambios`);
        if (info.alineaciones.rotacionFuerteV) rotPartes.push(`${vis} ${info.alineaciones.cambiosV} cambios`);
        msg += `Alineación (rotación): ${rotPartes.join(' | ')}\n`;
    }

    const basePartes = [];
    const formaTxt = (forma, nombre) => {
        if (forma?.formaDesconocida) return `${nombre} (forma no disponible)`;
        const split = (forma?.pjCasa >= 3 && Number.isFinite(forma?.gfCasa)) ? `, Casa ${forma.gfCasa}/${forma.gcCasa}`
            : (forma?.pjFuera >= 3 && Number.isFinite(forma?.gfFuera)) ? `, Visita ${forma.gfFuera}/${forma.gcFuera}` : '';
        return `${nombre} (${forma?.pj || 0} PJ: ${forma?.gfMedio ?? '-'} GF/${forma?.gcMedio ?? '-'} GC${split})`;
    };
    if ((formaL?.pj || 0) > 0 || (formaV?.pj || 0) > 0 || formaL?.formaDesconocida || formaV?.formaDesconocida) {
        basePartes.push(`${formaTxt(formaL, loc)} vs ${formaTxt(formaV, vis)}`);
    }
    if (info.tabla?.local?.rank && info.tabla?.visita?.rank) {
        const mot = info.tabla?.motivacion ? ` · ${info.tabla.motivacion}` : '';
        basePartes.push(`Tabla #${info.tabla.local.rank} vs #${info.tabla.visita.rank}${mot}`);
    } else if ((formaL?.pjTemporada || 0) >= 6 && (formaV?.pjTemporada || 0) >= 6 && Number.isFinite(formaL?.ppgTemporada) && Number.isFinite(formaV?.ppgTemporada)) {
        basePartes.push(`Temporada: ${loc} ${formaL.ppgTemporada} pts/PJ vs ${vis} ${formaV.ppgTemporada} pts/PJ`);
    }
    if (info.arbitroStats?.nombre || info.arbitro) {
        const arbNom = info.arbitroStats?.nombre || info.arbitro;
        const arbTa = Number.isFinite(info.arbitroStats?.amarillasPorPartido) ? ` (${info.arbitroStats.amarillasPorPartido} TA/p)` : '';
        basePartes.push(`Árbitro: ${arbNom}${arbTa}`);
    }
    if ((info.bajasFotMob?.L?.length || 0) + (info.bajasFotMob?.V?.length || 0) > 0) {
        basePartes.push(`Bajas: ${loc} ${info.bajasFotMob?.L?.length || 0} / ${vis} ${info.bajasFotMob?.V?.length || 0}`);
    }
    if (info.h2h?.resumen) {
        basePartes.push(info.h2h.resumen);
    }
    if (basePartes.length) {
        msg += `<b>Base:</b> ${basePartes.join(' · ')}\n`;
    }

    msg += `<b>1. ¿Quién gana? (Final FT):</b> ${r3.quienGana} (${r3.marFT})\n` +
        `<b>2. ¿Ambos equipos marcan? (BTTS):</b> ${r3.bttsTexto}\n` +
        `<b>3. ¿Cómo queda la 1.ª mitad? (1T):</b> ${r3.htTexto}\n`;

    let riesgoNivel = 'MEDIO';
    if (!seleccion?.operar) riesgoNivel = 'ALTO';
    else if (seleccion.jugada?.cuotaMercado && !info.esPreviaDirecta && (formaL?.pj >= 6 && formaV?.pj >= 6)) riesgoNivel = 'BAJO';

    if (seleccion?.operar && seleccion?.jugada) {
        const j = seleccion.jugada;
        const cTxt = j.cuotaMercado ? ` | Ref. ${Number(j.cuotaMercado).toFixed(2)}` : '';
        msg += `<b>${gate.permitido ? 'JUGADA PRE-PARTIDO' : 'ANÁLISIS (SIN APUESTA RECOMENDADA)'}:</b> ${j.jugadaLimpia}${cTxt} | Riesgo: ${riesgoNivel}\n`;
        if (gate.permitido && j.cuotaMercado >= 1.45 && Number(j.ev) >= 0.02) {
            const cfgBanca = BANCA.obtenerBancaUsuario();
            const sk = BANCA.calcularKellyStake(j.prob, j.cuotaMercado, {
                evMin: 0.02, evOverride: Number(j.ev), banca: cfgBanca.monto, moneda: cfgBanca.moneda, maxPct: cfgBanca.maxPctSimple
            });
            if (sk?.apto) {
                msg += `${BANCA.formatearStakeTexto({ ...sk, cuotaTotal: j.cuotaMercado })}\n`;
            }
        }
        if (seleccion.alternativa) {
            const altC = seleccion.alternativa.cuotaMercado ? ` (Ref. ${Number(seleccion.alternativa.cuotaMercado).toFixed(2)})` : '';
            msg += `<b>Alternativa:</b> ${seleccion.alternativa.jugadaLimpia}${altC}\n`;
        }
        if (seleccion.lecturaIA || seleccion.razonIA || seleccion.riesgosIA) {
            msg += [
                seleccion.lecturaIA ? `🤖 <b>MiMo:</b> ${seleccion.lecturaIA}\n` : '',
                seleccion.razonIA ? `<b>Por qué:</b> ${seleccion.razonIA}\n` : '',
                seleccion.riesgosIA ? `<b>Riesgo:</b> ${seleccion.riesgosIA}${seleccion.confianzaIA ? ` · Confianza ${seleccion.confianzaIA}` : ''}\n` : ''
            ].filter(Boolean).join('');
            if (seleccion.origen === 'RESCATE_IA') msg += `🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>\n`;
        } else if (seleccion.razonIA) {
            msg += `<b>IA MiMo en tiempo real:</b> ${seleccion.razonIA}\n`;
        } else if (seleccion.iaFallo) {
            msg += `⚠️ <i>Respondido sin auditoría IA (${seleccion.iaFalloMotivo || 'no disponible'}).</i>\n`;
        }
    } else if (seleccion?.inclinacion) {
        const inc = seleccion.inclinacion;
        // Es solo una inclinación (el filtro no la aprobó): NO usar la etiqueta de jugada
        // oficial para no contradecir al ranking que dice SIN JUGADA.
        msg += `<b>Inclinación del modelo (no recomendada):</b> ${inc.jugadaLimpia} | Riesgo: ALTO\n`;
    } else {
        msg += `<b>Estado:</b> Sin datos suficientes para pronosticar.\n`;
    }

    const rankingTxt = RANKING.formatearRanking(analisis);
    if (rankingTxt) msg += `\n${rankingTxt}\n`;

    return msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1');
}

function prioridadLigaPrevia(ligaId, ligaNombre) {
    if (esLigaUniversitaria(ligaId, ligaNombre)) return 4;
    const s = `${ligaId || ''} ${ligaNombre || ''}`.toLowerCase();
    if (/\b(u17|u19|u20|u21|u23|sub[-\s]?\d+|youth|juvenil|reserve|reservas|premier league 2)\b/.test(s)) return 3;
    if (/^(eng\.1|esp\.1|ita\.1|ger\.1|fra\.1|ned\.1|por\.1|bra\.1|arg\.1|mex\.1|usa\.1|tur\.1|gre\.1|bel\.1|sco\.1|sui\.1|aut\.1|rus\.1|per\.1|col\.1|chi\.1|ecu\.1|uru\.1|par\.1|bol\.1|ven\.1|jpn\.1|kor\.1|ksa\.1|aus\.1|eng\.2|esp\.2|ita\.2|ger\.2|fra\.2|bra\.2|uefa\.champions|uefa\.europa|uefa\.europa\.conf|conmebol\.libertadores|conmebol\.sudamericana|concacaf\.champions|afc\.champions|fifa\.world|uefa\.nations|conmebol\.america|uefa\.euro)$/i.test(String(ligaId || ''))) {
        return 1;
    }
    return 2;
}

function construirTicketsPrevia(oportunidades = [], opts = {}) {
    const gate = MODO_OP.apuestasPermitidas();
    if (!gate.permitido && opts.permitirSinGate !== true) return [];
    return ARMADOR.construirTickets(oportunidades, {
        exigirCuotaReal: opts.exigirCuotaReal !== false,
        prioridadLigaFn: prioridadLigaPrevia,
        dbOverride: opts.dbOverride || null,
        bancaConfig: opts.bancaConfig || null,
        evitarMismaFamilia: opts.evitarMismaFamilia !== false
    });
}

function avisoGatePrevia() {
    try {
        const est = require('../parametros').estado();
        return est?.aprobado
            ? ''
            : '⚠️ <i>Modelo no aprobado por el gate de validación (sin edge demostrado). Modo experimental.</i>\n\n';
    } catch (_) {
        return '';
    }
}

function formatearTicketsPrevia(tickets = [], totalProgramados = 0, totalEvaluados = 0) {
    const gate = MODO_OP.apuestasPermitidas();
    if (!gate.permitido) {
        return `${avisoGatePrevia()}📅 <b>TICKETS DE HOY</b> (0 de ${totalProgramados})\n` +
            `No se arman tickets: ${gate.motivo}\n` +
            `<i>El sistema puede seguir analizando partidos, pero no recomienda apuestas hasta que el gate pase.</i>`;
    }
    if (!Array.isArray(tickets) || !tickets.length) {
        return `${avisoGatePrevia()}📅 <b>TICKETS DE HOY</b> (0 de ${totalProgramados})\n` +
            `Se evaluaron ${totalEvaluados} partidos programados, pero ninguno superó el filtro de valor (>= 1.45).\n` +
            `<i>No armo tickets con cuotas basura ni relleno.</i>`;
    }

    const riesgoPalabra = (prob) => {
        const p = Number(prob) || 0;
        if (p >= 0.65) return 'Bajo';
        if (p >= 0.52) return 'Medio';
        return 'Alto';
    };
    const riesgoTicket = (probConj) => {
        const p = Number(probConj) || 0;
        if (p >= 0.40) return 'BAJO-MEDIO';
        if (p >= 0.24) return 'MEDIO';
        return 'ALTO';
    };

    const formatearPata = (idx, info, jugadaObj, seleccion = null) => {
        const partido = `${info.local?.nombre || 'Local'} vs ${info.visitante?.nombre || 'Visita'}`;
        const jugada = jugadaObj?.jugadaLimpia || '-';
        const p100 = Math.round((Number(jugadaObj?.prob) || 0) * 100);
        const riesgo = riesgoPalabra(jugadaObj?.prob);
        const cVal = Number(jugadaObj?.cuotaMercado ?? jugadaObj?.cuota);
        const cuotaTxt = (Number.isFinite(cVal) && cVal > 1.01)
            ? ` · Cuota <b>${cVal.toFixed(2)}</b>`
            : (Number.isFinite(Number(jugadaObj?.cuotaEstimada)) ? ` · Cuota ref. ~${Number(jugadaObj.cuotaEstimada).toFixed(2)}` : '');
        // Fase 7: análisis de MiMo por pata.
        const analisisIA = seleccion ? [
            seleccion.lecturaIA ? `\n   🤖 <b>MiMo:</b> ${seleccion.lecturaIA}` : '',
            seleccion.razonIA ? `\n   <b>Por qué:</b> ${seleccion.razonIA}` : '',
            seleccion.riesgosIA ? `\n   <b>Riesgo:</b> ${seleccion.riesgosIA}${seleccion.confianzaIA ? ` · Confianza ${seleccion.confianzaIA}` : ''}` : '',
            seleccion.origen === 'RESCATE_IA' ? `\n   🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>` : ''
        ].filter(Boolean).join('') : '';
        return `<b>${idx}. ${partido}</b>\n` +
            `   🎯 ${jugada}\n` +
            `   📈 Probabilidad: <b>${p100}/100</b> · Riesgo: <b>${riesgo}</b>${cuotaTxt}${analisisIA}`;
    };

    const totalJugadas = tickets.reduce((s, t) => s + t.patas.length, 0);
    let msg = avisoGatePrevia() + `📅 <b>TICKETS DE HOY</b> · ${tickets.length} ticket${tickets.length === 1 ? '' : 's'} (${totalJugadas} jugada${totalJugadas === 1 ? '' : 's'})\n\n`;

    for (const tk of tickets) {
        const patasA = [];
        const patasB = [];
        let probConjB = 1;

        tk.patas.forEach((a, i) => {
            const j = a.seleccion.jugada;
            patasA.push(formatearPata(i + 1, a.info, j, a.seleccion));

            const alt = a.seleccion.alternativa;
            const esDistintaA = Boolean(
                alt && alt.jugadaLimpia && Number(alt.prob) >= 0.48 &&
                alt.clave !== j.clave &&
                (!alt.tipo || !j.tipo || alt.tipo !== j.tipo) &&
                alt.jugadaLimpia !== j.jugadaLimpia
            );
            if (esDistintaA) {
                const pB = Number(alt.prob);
                probConjB *= U.clamp(pB, 0.35, 0.85);
                patasB.push(formatearPata(i + 1, a.info, alt));
            }
        });

        const cTotTxt = tk.cuotaTotal
            ? ` · Cuota total: <b>${tk.cuotaTotal.toFixed(2)}</b>`
            : (tk.cuotaEstimadaTotal ? ` · Cuota est.: <b>~${tk.cuotaEstimadaTotal.toFixed(2)}</b>` : '');
        const rA = riesgoTicket(tk.probConjunta);
        const stakeLinea = tk.stake ? `\n${BANCA.formatearStakeTexto(tk.stake)}` : '';

        msg += `<b>${tk.titulo} · Plan A</b>\n` +
            `📊 Probabilidad del ticket: <b>~${tk.probSobre100}/100</b> · Riesgo: <b>${rA}</b>${cTotTxt}${stakeLinea}\n\n` +
            patasA.join('\n\n') + '\n';

        if (patasB.length) {
            const probBSobre100 = Math.round(probConjB * 100);
            const rB = riesgoTicket(probConjB);
            const resumenB = patasB.length >= 2
                ? `📊 Probabilidad Plan B (${patasB.length} jugadas): <b>~${probBSobre100}/100</b> · Riesgo: <b>${rB}</b>`
                : `📊 Probabilidad Plan B (1 jugada): <b>~${probBSobre100}/100</b> · Riesgo: <b>${riesgoPalabra(probConjB).toUpperCase()}</b>`;
            msg += `\n<b>↪️ ${tk.titulo} · Plan B (Alternativa)</b>\n` +
                `${resumenB}\n\n` +
                patasB.join('\n\n') + '\n';
        }

        msg += '\n';
    }

    return msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1');
}

async function escanearPreviaHoy(maxAnalizar = 8, opts = {}) {
    let todos = [];
    let errorApiHoy = null;
    if (Array.isArray(opts.todosOverride)) {
        todos = opts.todosOverride;
    } else {
        try {
            todos = await obtenerPartidosGlobal({ soloEnVivo: false, incluirProximas24h: true });
        } catch (e) {
            errorApiHoy = e?.message || 'Error consultando ESPN';
        }
    }
    if (errorApiHoy) {
        return {
            totalProgramados: 0,
            oportunidades: [],
            tickets: [],
            todos: [],
            errorApi: errorApiHoy,
            texto: `⚠️ <b>TICKETS DE HOY · FALLO TEMPORAL DE API</b>\nNo se pudo consultar la programación de ESPN (${errorApiHoy}).\nReintenta en unos segundos; nunca invento cuotas ni partidos.`
        };
    }
    let ligasBloqueadas = opts?.ligasBloqueadasOverride instanceof Set ? opts.ligasBloqueadasOverride : new Set();
    if (!opts?.ligasBloqueadasOverride && !process.env.NODE_TEST_CONTEXT) {
        try {
            const PREV_AP = require('../previa_aprendizaje');
            const gate = PREV_AP.obtenerAutoGatingLigasPrevia?.();
            if (gate?.ligasBloqueadas instanceof Set) ligasBloqueadas = gate.ligasBloqueadas;
        } catch (_) {}
    }
    const programados = todos
        .filter(p => p && !p.esEnVivo && !p.esFinal && esPartidoAptoParaTicketPrevia(p) && !ligasBloqueadas.has(String(p.ligaId || '').toLowerCase().trim()))
        .sort((a, b) => {
            const pA = prioridadLigaPrevia(a.ligaId, a.ligaNombre);
            const pB = prioridadLigaPrevia(b.ligaId, b.ligaNombre);
            if (pA !== pB) return pA - pB;
            return (a.fecha instanceof Date ? a.fecha.getTime() : 0) - (b.fecha instanceof Date ? b.fecha.getTime() : 0);
        });

    if (!programados.length) {
        return {
            totalProgramados: 0,
            oportunidades: [],
            tickets: [],
            todos,
            texto: `📅 <b>TICKETS DE HOY</b>\nSin partidos programados pendientes en ESPN.`
        };
    }

    // Precalentar lista diaria de 5DollarFootballAPI (1 sola llamada) para conocer cobertura antes de filtrar
    if (!process.env.NODE_TEST_CONTEXT) {
        await FIVE_DOLLAR.obtenerFixturesHoy({ soloEnVivo: false }).catch(() => []);
    }

    const poolSize = Math.min(programados.length, Math.max(maxAnalizar * 4, 48));
    const objetivos = programados.slice(0, poolSize);
    const analizadosPool = [];
    const fallosPreviaLista = [];
    const batchSize = 12;
    for (let i = 0; i < objetivos.length; i += batchSize) {
        const lote = objetivos.slice(i, i + batchSize);
        const resLote = await Promise.all(lote.map(async (p) => {
            let errUlt = null;
            for (let t = 0; t < 2; t++) {
                try {
                    const r = await analizarPartidoPrevia(p, {
                        silencioso: true,
                        usarFiveDollar: false,
                        omitirPlantillaEnPool: true,
                        modoTicket: true
                    });
                    if (r) return r;
                    errUlt = new Error('respuesta vacía');
                } catch (e) {
                    errUlt = e;
                    if (!process.env.NODE_TEST_CONTEXT) {
                        console.error(`[HOY] Error analizando ${p?.local?.nombre || p?.id} (intento ${t + 1}):`, e?.message || e);
                    }
                }
            }
            fallosPreviaLista.push(`${p?.local?.nombre || 'Local'} vs ${p?.visitante?.nombre || 'Visita'}: ${String(errUlt?.message || 'sin respuesta').slice(0, 80)}`);
            return null;
        }));
        analizadosPool.push(...resLote.filter(Boolean));
    }

    const baseOrden = analizadosPool
        .filter(a => a.seleccion?.operar && a.seleccion?.jugada && Number(a.seleccion.jugada.prob) >= 0.46 && !/^HT_/i.test(String(a.seleccion.jugada.clave || '')))
        .sort((a, b) => {
            // Priorizar SIEMPRE partidos cuya jugada elegida ya tiene cuota real verificada +EV (evita desplazar picks reales con cuota: null)
            const realA = (Number(a.seleccion?.jugada?.cuotaMercado) >= 1.45 && Number.isFinite(Number(a.seleccion?.jugada?.ev))) ? 1 : 0;
            const realB = (Number(b.seleccion?.jugada?.cuotaMercado) >= 1.45 && Number.isFinite(Number(b.seleccion?.jugada?.ev))) ? 1 : 0;
            if (realA !== realB) return realB - realA;
            const evA = Number.isFinite(Number(a.seleccion?.jugada?.ev)) ? Number(a.seleccion.jugada.ev) : ((a.seleccion?.scoreInterno || 0) - 0.70);
            const evB = Number.isFinite(Number(b.seleccion?.jugada?.ev)) ? Number(b.seleccion.jugada.ev) : ((b.seleccion?.scoreInterno || 0) - 0.70);
            if (Math.abs(evB - evA) > 0.015) return evB - evA;
            const tA = prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre);
            const tB = prioridadLigaPrevia(b.info?.ligaId, b.info?.ligaNombre);
            if (tA !== tB) return tA - tB;
            return (b.seleccion?.scoreInterno || 0) - (a.seleccion?.scoreInterno || 0);
        });

    const maxFin = Math.max(14, Number(maxAnalizar) || 14);
    const finalistasBase = [];
    const idsFin = new Set();
    // 1) Incluir primero todos los candidatos que YA tienen cuota real verificada >= 1.45 y +EV
    for (const a of baseOrden) {
        if (finalistasBase.length >= maxFin) break;
        const tieneCuotaReal = Number(a.seleccion?.jugada?.cuotaMercado) >= 1.45 && Number.isFinite(Number(a.seleccion?.jugada?.ev));
        if (!tieneCuotaReal) continue;
        const pid = String(a.info?.partidoId || '');
        if (pid) idsFin.add(pid);
        finalistasBase.push(a);
    }
    // 2) Complementar hasta maxFin con partidos prioritarios (Top 5 / UEFA primero) con cobertura real en 5Dollar
    if (!process.env.NODE_TEST_CONTEXT && finalistasBase.length < maxFin) {
        const candidatos5D = analizadosPool
            .filter(a => a?.info?.partidoId && !idsFin.has(String(a.info.partidoId)) && prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre) <= 2)
            .sort((a, b) => prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre) - prioridadLigaPrevia(b.info?.ligaId, b.info?.ligaNombre));
        for (const a of candidatos5D) {
            if (finalistasBase.length >= maxFin) break;
            const pid = String(a.info.partidoId);
            const en5D = await FIVE_DOLLAR.buscarFixtureMatch(a.info?.local?.nombre, a.info?.visitante?.nombre, { soloCache: true }).catch(() => null);
            if (en5D) {
                idsFin.add(pid);
                finalistasBase.push(a);
            }
        }
    }
    // 3) Solo si aún quedan cupos libres (< maxFin), completar con baseOrden restante (útil en tests offline sin 5Dollar)
    if (finalistasBase.length < maxFin) {
        for (const a of baseOrden) {
            if (finalistasBase.length >= maxFin) break;
            const pid = String(a.info?.partidoId || '');
            if (pid && idsFin.has(pid)) continue;
            if (pid) idsFin.add(pid);
            finalistasBase.push(a);
        }
    }

    // Verificación final paralela sobre finalistas: xG histórico ESPN + tablas + FotMob (árbitro/bajas/insights) + Open-Meteo clima + 5Dollar
    const oportunidades = [];
    const esSlugFin = s => /^[a-z]{2,6}\.[a-z0-9._-]+$/i.test(String(s || ''));
    for (let i = 0; i < finalistasBase.length; i += 6) {
        const loteFin = finalistasBase.slice(i, i + 6);
        await Promise.all(loteFin.map(async (cand) => {
            if (!process.env.NODE_TEST_CONTEXT) {
                try {
                    const ligaF = cand.info?.ligaId || '';
                    const idLF = cand.info?.local?.id, idVF = cand.info?.visitante?.id;
                    const tieneCobertura5D = Boolean(await FIVE_DOLLAR.buscarFixtureMatch(cand.info?.local?.nombre, cand.info?.visitante?.nombre, { soloCache: true }).catch(() => null));
                    const [climaRes, c5Res, pLFin, pVFin, fmFin, tablaFin] = await Promise.all([
                        cand.info?.sede?.ciudad
                            ? CLIMA.obtenerClimaEstadio({
                                ciudad: cand.info.sede.ciudad,
                                pais: cand.info.sede.pais || '',
                                fecha: cand.info.fecha
                            }).catch(() => null)
                            : Promise.resolve(null),
                        tieneCobertura5D
                            ? FIVE_DOLLAR.obtenerCuotasMatch(cand.info?.local?.nombre, cand.info?.visitante?.nombre, { esEnVivo: false }).catch(() => null)
                            : Promise.resolve(null),
                        (!cand.plantillaL && esSlugFin(ligaF) && idLF)
                            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaF, idLF).catch(() => null)
                            : Promise.resolve(cand.plantillaL || null),
                        (!cand.plantillaV && esSlugFin(ligaF) && idVF)
                            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaF, idVF).catch(() => null)
                            : Promise.resolve(cand.plantillaV || null),
                        (!cand.info?.arbitroStats && !cand.info?.bajasFotMob)
                            ? FOTMOB.obtenerDatosPartidoFotMob(cand.info?.local?.nombre, cand.info?.visitante?.nombre, { esEnVivo: false, fecha: cand.info?.fecha }).catch(() => null)
                            : Promise.resolve(null),
                        ((!cand.info?.tabla?.local || !cand.info?.tabla?.visita) && esSlugFin(ligaF))
                            ? obtenerTablaLigaESPN(ligaF, idLF, cand.info?.local?.nombre, idVF, cand.info?.visitante?.nombre).catch(() => null)
                            : Promise.resolve(null)
                    ]);
                    if (climaRes) cand.info.clima = climaRes;
                    if (c5Res) cand.info.cuotas = combinarCuotasConFiveDollar(cand.info.cuotas, c5Res);
                    if (pLFin) cand.plantillaL = pLFin;
                    if (pVFin) cand.plantillaV = pVFin;
                    const impFM = aplicarContextoFotMobYTabla(cand.info, fmFin, tablaFin, cand.plantillaL, cand.plantillaV);
                    const requiereRecalc = Boolean((pLFin || pVFin) && !cand.info.xgHistorico) || Boolean(impFM) || Boolean(tablaFin);
                    if (requiereRecalc) {
                        if (pLFin || pVFin) {
                            cand.info.xgHistorico = { xGFL: cand.plantillaL?.xGF ?? null, xGAL: cand.plantillaL?.xGA ?? null, xGFV: cand.plantillaV?.xGF ?? null, xGAV: cand.plantillaV?.xGA ?? null };
                        }
                        cand.base = calibrarLambdasPreviaConTotales(
                            estimarFuerzaBase({
                                ligaId: cand.info.ligaId, local: cand.info.local.nombre, visita: cand.info.visitante.nombre,
                                formaL: cand.formaL, formaV: cand.formaV, cuotas: cand.info.cuotas,
                                tabla: cand.info.tabla || null, xgL: cand.plantillaL || null, xgV: cand.plantillaV || null
                            }),
                            cand.info.cuotas,
                            { ligaId: cand.info.ligaId, ligaNombre: cand.info.ligaNombre }
                        );
                        if (cand.info.impactoLesiones) {
                            aplicarImpactoLesionesSobreBase(cand.base, cand.info.impactoLesiones, cand.info.cuotas?.completo1X2 ? 0.50 : 1.0);
                        }
                        cand.estado = calcularEstadoEnVivo({
                            minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
                            lambdaBaseL: cand.base.lambdaBaseL, lambdaBaseV: cand.base.lambdaBaseV,
                            rho: cand.base.rho, formaL: cand.formaL, formaV: cand.formaV,
                            tabla: cand.info.tabla, cuotasPre: cand.info.cuotas
                        });
                        cand.estado.lambdaBaseL = cand.base.lambdaBaseL;
                        cand.estado.lambdaBaseV = cand.base.lambdaBaseV;
                    }
                    if (climaRes || c5Res || pLFin || pVFin || fmFin || tablaFin) {
                        cand.seleccion = seleccionarJugadaPrevia({
                            info: cand.info, estado: cand.estado, formaL: cand.formaL, formaV: cand.formaV, modoTicket: true
                        });
                    }
                } catch (_) {}
            }
            // Fase 3: se envían TODOS los finalistas a MiMo, incluso los descartados por el modelo (para rescate).
            oportunidades.push(cand);
        }));
    }
    // Fase 3: añadir el resto de partidos analizados que no fueron finalistas, para que MiMo reciba el 100 %.
    const yaEnvia = new Set(oportunidades.map(o => String(o?.info?.partidoId || '')));
    for (const a of analizadosPool) {
        const pid = String(a?.info?.partidoId || '');
        if (pid && yaEnvia.has(pid)) continue;
        if (a?.info && a?.seleccion) {
            oportunidades.push(a);
            if (pid) yaEnvia.add(pid);
        }
    }
    const oportunidadesIA = await IA_TR.auditarBatchPrevia(oportunidades, opts);
    const tickets = construirTicketsPrevia(oportunidadesIA);

    const PREV_AP = (!process.env.NODE_TEST_CONTEXT && opts.registrarOficial !== false) ? require('../previa_aprendizaje') : null;
    const BDQ = (!process.env.NODE_TEST_CONTEXT && opts.registrarOficial !== false) ? require('../../base_datos_quant') : null;
    if (PREV_AP || BDQ) {
        for (const tk of tickets) {
            try { BDQ?.registrarTicketArmado?.(tk, { origen: 'HOY' }); } catch (_) {}
            for (const a of tk.patas) {
                try { PREV_AP?.registrarPronosticoPrevia?.(a); } catch (e) {}
            }
        }
    }

    const falloIAOp = oportunidadesIA.find(o => o?.seleccion?.iaFallo);
    const notaSinIA = falloIAOp
        ? `\n\n⚠️ <i>Respondido sin auditoría IA MiMo (${falloIAOp.seleccion.iaFalloMotivo || 'no disponible'}); validado solo por modelo matemático.</i>`
        : '';
    const notaFallosPrevia = fallosPreviaLista.length > 0
        ? `\n\n⚠️ <i>${fallosPreviaLista.length} partido(s) programado(s) fallaron en ESPN tras reintento (${fallosPreviaLista.slice(0, 2).join(' | ')}).</i>`
        : '';
    const texto = formatearTicketsPrevia(tickets, programados.length, analizadosPool.length) + notaSinIA + notaFallosPrevia;

    return {
        totalProgramados: programados.length,
        oportunidades: oportunidadesIA,
        tickets,
        fallidosCount: fallosPreviaLista.length,
        todos,
        texto
    };
}

module.exports = {
    calibrarProbPreviaHonesta,
    esPartidoAptoParaTicketPrevia,
    seleccionarJugadaPrevia,
    analizarPartidoPrevia,
    resumenTresPreguntasPrevia,
    formatearAnalisisPrevia,
    prioridadLigaPrevia,
    detectarMovimientoCuotaContra,
    construirTicketsPrevia,
    formatearTicketsPrevia,
    escanearPreviaHoy
};
