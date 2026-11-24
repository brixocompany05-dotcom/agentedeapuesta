'use strict';

/**
 * SELECTOR Y ESCÁNER PRE-PARTIDO (/HOY)
 * =====================================
 * Evalúa partidos programados antes del pitazo inicial (1X2, 1X/X2, DNB,
 * BTTS, Totales y 1T) con calibración de mercado y prioridad de ligas.
 */

const U = require('../util');
const ODDS = require('../odds_feed');
const API_FOOTBALL = require('./api_football');
const CLIMA = require('./clima_estadio');
const PLANTILLA_XG = require('./plantilla_xg');
const {
    obtenerPartidosGlobal,
    obtenerResumenEnVivoESPN,
    obtenerFormaEquipoESPN,
    calcularH2HDesdeFormas,
    etiquetaLigaVisible,
    esLigaUniversitaria
} = require('./espn_cliente');
const {
    estimarFuerzaBase,
    calcularEstadoEnVivo,
    calibrarLambdasPreviaConTotales
} = require('./modelo_estado');
const { calcularMejorInclinacion } = require('./selector_vivo');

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

    if (['L', '1X', 'DNB_L', 'GOL_L_0.5', 'HT_L'].includes(c)) {
        cOpen = Number(ap.H); cNow = Number(cuotas.H); etiq = 'Local';
    } else if (['V', 'X2', 'DNB_V', 'GOL_V_0.5', 'HT_V'].includes(c)) {
        cOpen = Number(ap.A); cNow = Number(cuotas.A); etiq = 'Visita';
    } else if (c.startsWith('OVER_') || c === 'BTTS_SI') {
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

    const addCand = (cand, prob, cuotaDirecta = null, bonusUtilidad = 0) => {
        if (!Number.isFinite(prob) || prob <= 0) return;
        const cl = String(cand.clave || '').toUpperCase();

        // Filtro 1: Clima severo (tormenta/lluvia intensa/viento fuerte) veta mercados de goles
        if (climaSevero && (cl.startsWith('OVER_') || cl === 'BTTS_SI' || cl.startsWith('GOL_'))) return;

        // Filtro 2: Bajas críticas (estrella / arquero titular / >=2 titulares o >=3 sin plantilla) veta ir a favor
        if (bajaCriticaL && ['L', 'DNB_L', 'HT_L', 'GOL_L_0.5'].includes(cl)) return;
        if (bajaCriticaV && ['V', 'DNB_V', 'HT_V', 'GOL_V_0.5'].includes(cl)) return;
        if (bajaCriticaL && cl === '1X' && prob < 0.86) return;
        if (bajaCriticaV && cl === 'X2' && prob < 0.86) return;
        if ((faltaArqueroL || faltaArqueroV) && (cl.startsWith('UNDER_') || cl === 'BTTS_NO')) return;

        // Filtro 3: Copa/Torneo internacional en <= 3.0 días veta ganador directo/1T del equipo que rota
        let penalRotacion = 0;
        if (copaCercaL && ['L', 'HT_L', 'DNB_L', '1X', 'GOL_L_0.5'].includes(cl)) {
            if (copaCercaL.dias <= 3.0 && ['L', 'HT_L'].includes(cl)) return;
            penalRotacion -= 0.05;
        }
        if (copaCercaV && ['V', 'HT_V', 'DNB_V', 'X2', 'GOL_V_0.5'].includes(cl)) {
            if (copaCercaV.dias <= 3.0 && ['V', 'HT_V'].includes(cl)) return;
            penalRotacion -= 0.05;
        }

        // Filtro 4: Movimiento brusco de cuota apertura -> actual EN CONTRA veta la trampa
        const mov = detectarMovimientoCuotaContra(cl, c);
        if (mov.contra) {
            bloqueosPrevia.push(mov.detalle);
            return;
        }

        const cNum = Number(cuotaDirecta);
        const tieneCuota = Number.isFinite(cNum) && cNum > 1.01;
        // Piso anti-cuota ridícula: en modo ticket (combinadas de alta certeza) admite desde 1.15; en análisis suelto 1.35
        const pisoCuota = modoTicket ? 1.15 : 1.35;
        if (tieneCuota && cNum < pisoCuota) return;
        const pCal = calibrarProbPreviaHonesta(cand.clave, prob);
        const pBase = pBaseMercadoPrevia(cand.clave);
        const lift = +(pCal - pBase).toFixed(4);
        let ajusteValor = (Number(bonusUtilidad) || 0) + penalRotacion;
        let ev = null;
        if (tieneCuota) {
            ev = +(pCal * cNum - 1).toFixed(4);
            ajusteValor += U.clamp(0.32 * ev, -0.05, 0.12);
        } else if (pCal > 0.78) {
            ajusteValor -= 0.35 * (pCal - 0.78);
        }
        // Score por ventaja real sobre tasa base del mercado (calibrada honestamente)
        const scoreUtilidad = 0.60 + 1.15 * lift + ajusteValor;
        candidatos.push({
            ...cand,
            prob: pCal,
            probBruta: +prob.toFixed(4),
            probRef: pCal,
            liftPrevia: lift,
            cuotaMercado: tieneCuota ? +cNum.toFixed(2) : null,
            cuotaEsLive: false,
            ev,
            score: +scoreUtilidad.toFixed(4)
        });
    };

    // 1. Ganador directo 1X2 (cuando el favorito tiene ventaja real y su cuota es operable >= 1.35)
    if (p.L >= (0.56 + deltaSinCuotas)) {
        addCand({
            clave: 'L', tipo: '1X2',
            mercado: `${local} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${local}`,
            explicacion: `Ganas si ${local} gana el partido al final de los 90 minutos.`
        }, p.L, c?.H, 0.03);
    }
    if (p.V >= (0.56 + deltaSinCuotas)) {
        addCand({
            clave: 'V', tipo: '1X2',
            mercado: `${visita} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${visita}`,
            explicacion: `Ganas si ${visita} gana el partido al final de los 90 minutos.`
        }, p.V, c?.A, 0.03);
    }

    // 2. Doble Oportunidad y Sin Empate (DNB): mercado más sólido de /hoy (86.4% real en 1X)
    if (p['1X'] >= (0.78 + deltaSinCuotas) && (modoTicket || p.L < 0.53)) {
        addCand({
            clave: '1X', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${local} o Empate (Doble Oportunidad 1X)`,
            jugadaLimpia: `${local} o Empate (1X)`,
            explicacion: `Ganas si ${local} gana o si el partido termina empatado.`
        }, p['1X'], der?.m1X, 0.03);
    }
    if (p.X2 >= (0.78 + deltaSinCuotas) && (modoTicket || p.V < 0.53)) {
        addCand({
            clave: 'X2', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${visita} o Empate (Doble Oportunidad X2)`,
            jugadaLimpia: `${visita} o Empate (X2)`,
            explicacion: `Ganas si ${visita} gana o si el partido termina empatado.`
        }, p.X2, der?.mX2, 0.03);
    }
    if (p.dnbL >= (0.70 + deltaSinCuotas) && (modoTicket || p.L < 0.58)) {
        addCand({
            clave: 'DNB_L', tipo: 'DNB',
            mercado: `${local} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${local}; si empatan te devuelven el importe.`
        }, p.dnbL, der?.dnbL, 0.01);
    }
    if (p.dnbV >= (0.70 + deltaSinCuotas) && (modoTicket || p.V < 0.58)) {
        addCand({
            clave: 'DNB_V', tipo: 'DNB',
            mercado: `${visita} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${visita}; si empatan te devuelven el importe.`
        }, p.dnbV, der?.dnbV, 0.01);
    }

    // 2B. Equipo favorito anota +0.5 goles (alta certeza cuando ataca fuerte sin depender de que gane el partido;
    //     mantiene p.L < 0.72 para evitar cuotas 1.04 de súper-favorito donde OVER_1.5 o 1X/L es mucho mejor)
    const pGolLocal = +(1 - Math.exp(-Math.max(lamL, 0.05))).toFixed(4);
    const pGolVisita = +(1 - Math.exp(-Math.max(lamV, 0.05))).toFixed(4);
    if (pGolLocal >= (0.86 + (tieneCuotasReales ? 0 : 0.02)) && lamL >= 1.95 && (formaL?.gfMedio ?? lamL) >= 1.60 && (p.L || 0) < 0.72) {
        addCand({
            clave: 'GOL_L_0.5', tipo: 'GOL_EQUIPO',
            mercado: `${local} anota Más de 0.5 Goles`,
            jugadaLimpia: `${local} anota al menos 1 gol (+0.5)`,
            explicacion: `Aciertas si ${local} convierte al menos 1 gol en los 90 minutos, sin importar el resultado final.`
        }, pGolLocal, null, 0.03);
    }
    if (pGolVisita >= (0.86 + (tieneCuotasReales ? 0 : 0.02)) && lamV >= 1.95 && (formaV?.gfMedio ?? lamV) >= 1.60 && (p.V || 0) < 0.72) {
        addCand({
            clave: 'GOL_V_0.5', tipo: 'GOL_EQUIPO',
            mercado: `${visita} anota Más de 0.5 Goles`,
            jugadaLimpia: `${visita} anota al menos 1 gol (+0.5)`,
            explicacion: `Aciertas si ${visita} convierte al menos 1 gol en los 90 minutos, sin importar el resultado final.`
        }, pGolVisita, null, 0.03);
    }

    // 3. Ambos Equipos Anotan (BTTS Sí / No): modo francotirador (solo en casos extremos, históricamente 50.7% si se laxaba)
    const bttsEmpOk = tieneCuotasReales || empBtts === null || empBtts >= 0.62;
    if (Number.isFinite(p.btts) && p.btts >= (0.68 + deltaSinCuotas) && lamL >= 1.35 && lamV >= 1.25 && bttsEmpOk) {
        addCand({
            clave: 'BTTS_SI', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (Sí)',
            jugadaLimpia: 'Ambos Equipos Anotan (Sí)',
            explicacion: 'Aciertas si ambos equipos anotan al menos 1 gol en el partido.'
        }, p.btts, null, 0.01);
    } else if (Number.isFinite(p.btts) && (1 - p.btts) >= (0.70 + deltaSinCuotas) && Math.min(lamL, lamV) <= 0.70) {
        addCand({
            clave: 'BTTS_NO', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (No)',
            jugadaLimpia: 'Ambos Equipos Anotan (No)',
            explicacion: 'Aciertas si al menos uno de los dos equipos termina con 0 goles.'
        }, 1 - p.btts, null, 0.01);
    }

    // 4. Totales Over / Under: en modoTicket permite OVER_1.5 también cuando el partido es muy goleador (p.over25 >= 0.62)
    const cOver25 = (c?.Over25 > 1.01) ? c.Over25 : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Over : null);
    const cUnder25 = (c?.Under25 > 1.01) ? c.Under25 : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Under : null);
    const over15EmpOk = tieneCuotasReales || empOver15 === null || empOver15 >= 0.78;
    const over25EmpOk = tieneCuotasReales || empOver25 === null || empOver25 >= 0.60;
    if (p.over15 >= (tieneCuotasReales ? 0.80 : 0.86) && (modoTicket || (p.over25 || 0) < 0.62) && over15EmpOk) {
        addCand({
            clave: 'OVER_1.5', tipo: 'TOTALES',
            mercado: 'Más de 1.5 Goles',
            jugadaLimpia: 'Más de 1.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 2 o más goles en el partido.'
        }, p.over15, null, 0.02);
    }
    if (p.over25 >= (tieneCuotasReales ? 0.59 : 0.65) && over25EmpOk) {
        addCand({
            clave: 'OVER_2.5', tipo: 'TOTALES',
            mercado: 'Más de 2.5 Goles',
            jugadaLimpia: 'Más de 2.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 3 o más goles en el partido.'
        }, p.over25, cOver25, 0.03);
    }
    if (p.under25 >= (0.66 + deltaSinCuotas)) {
        addCand({
            clave: 'UNDER_2.5', tipo: 'TOTALES',
            mercado: 'Menos de 2.5 Goles',
            jugadaLimpia: 'Menos de 2.5 Goles',
            explicacion: 'Aciertas si el partido termina con 2 goles o menos en total.'
        }, p.under25, cUnder25, 0.02);
    }

    // 5. 1er Tiempo (1T): bloqueado HT_OVER_0.5 pre-partido (28.6% real); solo Ganador 1T en favorito muy superior (sin inflar prob)
    if (h) {
        if (h.pL >= 0.56 && p.L >= 0.66) {
            addCand({
                clave: 'HT_L', tipo: 'PRIMER_TIEMPO',
                mercado: `${local} — Ganador 1er Tiempo (1T)`,
                jugadaLimpia: `Gana ${local} el 1er Tiempo (1T)`,
                explicacion: `Aciertas si ${local} se va ganando al término de la primera mitad.`
            }, h.pL, null, 0.02);
        }
        if (h.pV >= 0.56 && p.V >= 0.66) {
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

    if (modoTicket) {
        // En /hoy (tickets combinados) prima la certeza calibrada real sobre cazar cuota:
        // jamás descartar un OVER_1.5 (85%) o 1X (86%) porque un Gana Local (63%) tenga más lift.
        // Además, si el partido es claramente abierto y goleador (línea >= 3.0 o Over 2.5 <= 1.65 y
        // ambos equipos anotan >= 1.10 GF), prefiere OVER_1.5 sobre GOL_L/V_0.5 (cubre sorpresa 0-2 y paga mejor).
        const partidoAbiertoGoleador = Boolean(
            (p.over15 || 0) >= 0.87 &&
            Math.min(lamL, lamV) >= 1.00 &&
            (formaL?.gfMedio ?? lamL) >= 1.10 &&
            (formaV?.gfMedio ?? lamV) >= 1.10 &&
            ((Number(c?.lineaTotales) >= 3.0) || (Number(cOver25) > 1.01 && Number(cOver25) <= 1.65))
        );
        const effProbTicket = (cand) => {
            let pr = Number(cand.prob) || 0;
            if (partidoAbiertoGoleador && cand.clave === 'OVER_1.5') pr += 0.06;
            return pr;
        };
        candidatos.sort((a, b) => {
            const htA = String(a.clave || '').startsWith('HT_') ? 1 : 0;
            const htB = String(b.clave || '').startsWith('HT_') ? 1 : 0;
            if (htA !== htB) return htA - htB;
            const eA = effProbTicket(a);
            const eB = effProbTicket(b);
            if (Math.abs(eB - eA) > 0.015) return eB - eA;
            return b.score - a.score;
        });
    } else {
        candidatos.sort((a, b) => b.score - a.score);
    }
    if (!candidatos.length) {
        const inclinacion = calcularMejorInclinacion(info, estado);
        return {
            operar: false,
            decision: 'PREVIA CERRADA · RIESGO ALTO',
            jugada: null,
            inclinacion,
            alternativa: null,
            motivos: ['Partido parejo antes del pitazo; si decides entrar, usa stake mínimo o valida en vivo.']
        };
    }

    const principal = candidatos[0];
    const esBttsO1T = (cand) => cand.tipo === 'BTTS' || cand.tipo === 'PRIMER_TIEMPO';
    const alternativa = modoTicket
        ? (candidatos
            // Regla estricta: Plan B JAMÁS repite la jugada ni el mismo tipo de mercado que Plan A
            .filter(x => x.clave !== principal.clave && x.tipo !== principal.tipo && !String(x.clave || '').startsWith('HT_') && Number(x.prob) >= 0.74)
            .sort((a, b) => (Number(b.prob) || 0) - (Number(a.prob) || 0))[0] || null)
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
    if (bloqueosPrevia.length) {
        motivos.push(`Filtro contextual: ${bloqueosPrevia[0]}`);
    }

    return {
        operar: true,
        decision: 'JUGADA PRE-PARTIDO',
        jugada: principal,
        alternativa,
        motivos,
        scoreInterno: +principal.score.toFixed(3)
    };
}

/**
 * Análisis pre-partido real con forma reciente ESPN, tabla y cuotas previas.
 * Nunca escribe en predicciones_ia ni observaciones_vivo (separado del live).
 */
async function analizarPartidoPrevia(partidoBase, opts = {}) {
    const ligaBase = partidoBase.ligaId || '';
    const [formaL, formaV, resumen, plantillaL, plantillaV] = await Promise.all([
        obtenerFormaEquipoESPN(partidoBase.local?.id, 10).catch(() => ({ pj: 0, gfMedio: null, gcMedio: null })),
        obtenerFormaEquipoESPN(partidoBase.visitante?.id, 10).catch(() => ({ pj: 0, gfMedio: null, gcMedio: null })),
        (!partidoBase.esPreviaDirecta && partidoBase.id)
            ? obtenerResumenEnVivoESPN(partidoBase.id, { usarTheOdds: opts.usarTheOdds ?? !opts.silencioso }).catch(() => null)
            : Promise.resolve(null),
        (ligaBase && partidoBase.local?.id)
            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaBase, partidoBase.local.id).catch(() => null)
            : Promise.resolve(null),
        (ligaBase && partidoBase.visitante?.id)
            ? PLANTILLA_XG.obtenerPlantillaXGESPN(ligaBase, partidoBase.visitante.id).catch(() => null)
            : Promise.resolve(null)
    ]);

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
        xgHistorico: (plantillaL || plantillaV) ? {
            xGFL: plantillaL?.xGF ?? null,
            xGAL: plantillaL?.xGA ?? null,
            xGFV: plantillaV?.xGF ?? null,
            xGAV: plantillaV?.xGA ?? null
        } : null
    };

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

    // Ajuste real por rotación fuerte confirmada en alineaciones (>= 5 cambios vs último XI)
    if (info.alineaciones?.disponible) {
        if (info.alineaciones.rotacionFuerteL && !info.alineaciones.rotacionFuerteV) {
            base.lambdaBaseL = +(base.lambdaBaseL * 0.88).toFixed(3);
            base.lambdaBaseV = +(base.lambdaBaseV * 1.08).toFixed(3);
        } else if (info.alineaciones.rotacionFuerteV && !info.alineaciones.rotacionFuerteL) {
            base.lambdaBaseV = +(base.lambdaBaseV * 0.88).toFixed(3);
            base.lambdaBaseL = +(base.lambdaBaseL * 1.08).toFixed(3);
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

    // Mezclar 75% distribución Poisson/Dixon-Coles con 25% frecuencia empírica real de los últimos partidos de ambos clubes
    if (estado.probs && (formaL?.pj || 0) >= 5 && (formaV?.pj || 0) >= 5) {
        if (Number.isFinite(formaL.tasaBtts) && Number.isFinite(formaV.tasaBtts) && Number.isFinite(estado.probs.btts)) {
            const empBtts = 0.5 * (formaL.tasaBtts + formaV.tasaBtts);
            estado.probs.btts = +(0.75 * estado.probs.btts + 0.25 * empBtts).toFixed(4);
        }
        if (Number.isFinite(formaL.tasaOver25) && Number.isFinite(formaV.tasaOver25) && Number.isFinite(estado.probs.over25)) {
            const empO25 = 0.5 * (formaL.tasaOver25 + formaV.tasaOver25);
            estado.probs.over25 = +(0.75 * estado.probs.over25 + 0.25 * empO25).toFixed(4);
            estado.probs.under25 = +(1 - estado.probs.over25).toFixed(4);
        }
        if (Number.isFinite(formaL.tasaOver15) && Number.isFinite(formaV.tasaOver15) && Number.isFinite(estado.probs.over15)) {
            const empO15 = 0.5 * (formaL.tasaOver15 + formaV.tasaOver15);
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
            const pisoCuotaOficial = opts.modoTicket ? 1.15 : 1.35;
            const esCuotaBasuraVieja = oficialPrev && /^(1X|X2)$/.test(String(oficialPrev.clave_jugada || '')) &&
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
    return resultado;
}

function resumenTresPreguntasPrevia(analisis) {
    const { info, estado } = analisis;
    const p = estado?.probs || {};
    const h = estado?.ht || null;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visitante';
    const lamL = estado.lambdaBaseL ?? estado.lambdaVivoL ?? 1.2;
    const lamV = estado.lambdaBaseV ?? estado.lambdaVivoV ?? 1.0;

    // 1. Quién gana (FT) + marcador final coherente
    let quienGana = 'Duelo parejo en 90 min (sin ganador claro)';
    let marFT = estado.marcadorMasProbable || '1-1';
    let [ftL, ftV] = String(marFT).split('-').map(Number);
    if (!Number.isFinite(ftL) || !Number.isFinite(ftV)) { ftL = 1; ftV = 1; }

    let ladoFT = 'EMPATE';
    if (p.L >= 0.55) {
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
    if (p.btts >= 0.66 && lamL >= 1.25 && lamV >= 1.15) {
        bttsTexto = `SÍ (${loc} ${lamL.toFixed(2)} y ${vis} ${lamV.toFixed(2)} xG)`;
    } else if ((1 - p.btts) >= 0.68 && Math.min(lamL, lamV) <= 0.72) {
        const debil = lamL < lamV ? loc : vis;
        bttsTexto = `NO (${debil} con baja producción: ${Math.min(lamL, lamV).toFixed(2)} xG)`;
    }

    // 3. Primera mitad (1T): solo proyectar ganador 1T cuando hay brecha real muy clara
    let htTexto = 'Sin señal clara en 1T (evitar 1er tiempo)';
    if (h) {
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

    let msg = `<b>PRONÓSTICO PRE-PARTIDO</b>\n` +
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
    if ((formaL?.pj || 0) > 0 || (formaV?.pj || 0) > 0) {
        const splitL = (formaL?.pjCasa >= 3 && Number.isFinite(formaL.gfCasa)) ? `, Casa ${formaL.gfCasa}/${formaL.gcCasa}` : '';
        const splitV = (formaV?.pjFuera >= 3 && Number.isFinite(formaV.gfFuera)) ? `, Visita ${formaV.gfFuera}/${formaV.gcFuera}` : '';
        basePartes.push(`${loc} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC${splitL}) vs ${vis} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC${splitV})`);
    }
    if (info.tabla?.local?.rank && info.tabla?.visita?.rank) {
        basePartes.push(`Tabla #${info.tabla.local.rank} vs #${info.tabla.visita.rank}`);
    } else if ((formaL?.pjTemporada || 0) >= 6 && (formaV?.pjTemporada || 0) >= 6 && Number.isFinite(formaL?.ppgTemporada) && Number.isFinite(formaV?.ppgTemporada)) {
        basePartes.push(`Temporada: ${loc} ${formaL.ppgTemporada} pts/PJ vs ${vis} ${formaV.ppgTemporada} pts/PJ`);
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
        msg += `<b>JUGADA PRE-PARTIDO:</b> ${j.jugadaLimpia}${cTxt} | Riesgo: ${riesgoNivel}\n`;
        if (seleccion.alternativa) {
            const altC = seleccion.alternativa.cuotaMercado ? ` (Ref. ${Number(seleccion.alternativa.cuotaMercado).toFixed(2)})` : '';
            msg += `<b>Alternativa:</b> ${seleccion.alternativa.jugadaLimpia}${altC}\n`;
        }
    } else if (seleccion?.inclinacion) {
        const inc = seleccion.inclinacion;
        msg += `<b>JUGADA PRE-PARTIDO:</b> ${inc.jugadaLimpia} | Riesgo: ALTO\n`;
    } else {
        msg += `<b>Estado:</b> Sin datos suficientes para pronosticar.\n`;
    }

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

function construirTicketsPrevia(oportunidades = []) {
    const lista = Array.isArray(oportunidades)
        ? oportunidades.filter(a => a?.seleccion?.operar && a?.seleccion?.jugada && a?.info)
        : [];
    if (!lista.length) return [];

    // 1. Deduplicar por partidoId y filtrar mercados con piso real de certeza para combinadas
    //    (jamás meter un 1X2 de 56%, Over 2.5 de 59% ni 1T en un ticket combinado)
    const vistos = new Set();
    const aptos = [];
    for (const a of lista) {
        const pid = String(a.info.partidoId || `${a.info.local?.nombre}_${a.info.visitante?.nombre}`);
        if (vistos.has(pid)) continue;
        vistos.add(pid);
        const j = a.seleccion.jugada;
        const cl = String(j?.clave || '').toUpperCase();
        const prob = Number(j?.prob);
        if (!Number.isFinite(prob) || prob < 0.74) continue;
        if (cl.startsWith('HT_')) continue;
        aptos.push(a);
    }
    if (!aptos.length) return [];

    // 2. Ordenar por probabilidad calibrada real (no por si trae cuota escrita) + prioridad de liga
    aptos.sort((a, b) => {
        const pA = Number(a.seleccion?.jugada?.prob) || 0;
        const pB = Number(b.seleccion?.jugada?.prob) || 0;
        if (Math.abs(pB - pA) > 0.015) return pB - pA;
        const tA = prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre);
        const tB = prioridadLigaPrevia(b.info?.ligaId, b.info?.ligaNombre);
        if (tA !== tB) return tA - tB;
        return (b.seleccion?.scoreInterno || 0) - (a.seleccion?.scoreInterno || 0);
    });

    const resumirTicket = (titulo, nivel, patas) => {
        const probConjunta = patas.reduce((acc, a) => {
            const p = Number(a.seleccion?.jugada?.prob);
            return acc * U.clamp(Number.isFinite(p) ? p : 0.78, 0.50, 0.94);
        }, 1);
        const todasConCuota = patas.every(a => Number(a.seleccion?.jugada?.cuotaMercado) > 1.01);
        const cuotaTotal = todasConCuota
            ? +patas.reduce((acc, a) => acc * Number(a.seleccion.jugada.cuotaMercado), 1).toFixed(2)
            : null;
        return {
            titulo,
            nivel,
            patas,
            probConjunta: +probConjunta.toFixed(4),
            probSobre100: Math.round(probConjunta * 100),
            cuotaTotal
        };
    };

    // Ticket 1 Seguro exige piso duro >= 0.78 en cada pata
    const seguros = aptos.filter(a => Number(a.seleccion?.jugada?.prob) >= 0.78);
    if (!seguros.length) {
        if (aptos.length === 1) {
            return Number(aptos[0].seleccion?.jugada?.prob) >= 0.76
                ? [resumirTicket('🥈 SELECCIÓN DEL DÍA', 'COMBINADO', aptos.slice(0, 1))]
                : [];
        }
        return [resumirTicket('🥈 TICKET · COMBINADO', 'COMBINADO', aptos.slice(0, 5))];
    }

    // Selector diversificado anti-correlación: sin sacrificar calidad real, prefiere mezclar
    // ligas y tipos de mercado distintos dentro de un mismo ticket cuando las probs son cercanas.
    const elegirDiversificadas = (pool, k) => {
        const disponibles = pool.slice();
        const elegidas = [];
        while (elegidas.length < k && disponibles.length > 0) {
            let bestIdx = 0;
            let bestScore = -Infinity;
            for (let idx = 0; idx < disponibles.length; idx++) {
                const cand = disponibles[idx];
                const p = Number(cand.seleccion?.jugada?.prob) || 0;
                const liga = String(cand.info?.ligaId || '').toLowerCase();
                const clave = String(cand.seleccion?.jugada?.clave || '').toUpperCase();
                const mismaLiga = elegidas.filter(e => String(e.info?.ligaId || '').toLowerCase() === liga).length;
                const mismaClave = elegidas.filter(e => String(e.seleccion?.jugada?.clave || '').toUpperCase() === clave).length;
                const sc = p - (0.018 * mismaLiga) - (0.012 * mismaClave);
                if (sc > bestScore) {
                    bestScore = sc;
                    bestIdx = idx;
                }
            }
            elegidas.push(disponibles.splice(bestIdx, 1)[0]);
        }
        return elegidas;
    };

    if (aptos.length === 1) {
        return [resumirTicket('🥇 SELECCIÓN ÚNICA DEL DÍA', 'SEGURO', seguros.slice(0, 1))];
    }
    if (aptos.length <= 3) {
        return [resumirTicket('🥇 TICKET 1 · SEGURO', 'SEGURO', elegirDiversificadas(seguros, seguros.length))];
    }
    if (aptos.length === 4) {
        const t1 = elegirDiversificadas(seguros, Math.min(2, seguros.length));
        const t1Set = new Set(t1);
        const resto = aptos.filter(x => !t1Set.has(x));
        const out = [resumirTicket('🥇 TICKET 1 · SEGURO', 'SEGURO', t1)];
        if (resto.length >= 2) out.push(resumirTicket('🥈 TICKET 2 · ALTERNATIVO', 'COMBINADO', elegirDiversificadas(resto, 2)));
        return out;
    }
    // 5+ partidos aptos: Ticket 1 Seguro (hasta 3 diversificados de >=0.78) + Ticket 2 Combinado (siguientes 2 a 5, sin repetir)
    const t1 = elegirDiversificadas(seguros, Math.min(3, seguros.length));
    const t1Set = new Set(t1);
    const resto = aptos.filter(x => !t1Set.has(x));
    const out = [resumirTicket('🥇 TICKET 1 · SEGURO', 'SEGURO', t1)];
    if (resto.length >= 2) {
        out.push(resumirTicket('🥈 TICKET 2 · COMBINADO', 'COMBINADO', elegirDiversificadas(resto, 5)));
    }
    return out;
}

function formatearTicketsPrevia(tickets = [], totalProgramados = 0, totalEvaluados = 0) {
    if (!Array.isArray(tickets) || !tickets.length) {
        return `📅 <b>TICKETS DE HOY</b> (0 de ${totalProgramados})\n` +
            `Se evaluaron ${totalEvaluados} partidos programados, pero ninguno superó el filtro estricto.\n` +
            `<i>No armo tickets con relleno cuando no hay ventaja real.</i>`;
    }

    const sinAcento = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const trunc = (s, max) => {
        const t = sinAcento(s);
        return t.length > max ? t.slice(0, max) : t;
    };
    const limpiarEquipo = (nombre, max = 6) => {
        const raw = sinAcento(nombre);
        if (/^Manchester City$/i.test(raw)) return trunc('ManCity', max);
        if (/^Manchester United$/i.test(raw)) return trunc('ManUtd', max);
        if (/^Real Madrid$/i.test(raw)) return trunc('Madrid', max);
        if (/^Real Betis$/i.test(raw)) return trunc('Betis', max);
        if (/^RB Leipzig$/i.test(raw)) return trunc('Leipz', max);
        const limpio = raw
            .replace(/^(FC|CF|AC|SC|AS|CD|CA|UD|SD|FK|SK|NK|BK|IF|SV|RB)\s+/i, '')
            .replace(/\s+(FC|CF|SC|United|City|Rotterdam|Eindhoven|Town|Athletic|North End|Wanderers|Linz|Athens|Bratislava)$/i, '')
            .trim();
        return trunc(limpio || raw || '-', max);
    };
    const jugadaLegible = (j, info) => {
        const cl = String(j?.clave || '');
        if (cl === '1X') return `${limpiarEquipo(info.local.nombre, 7)} 1X`;
        if (cl === 'X2') return `${limpiarEquipo(info.visitante.nombre, 7)} X2`;
        if (cl === 'DNB_L') return `${limpiarEquipo(info.local.nombre, 6)} DNB`;
        if (cl === 'DNB_V') return `${limpiarEquipo(info.visitante.nombre, 6)} DNB`;
        if (cl === 'GOL_L_0.5') return `${limpiarEquipo(info.local.nombre, 5)} +0.5`;
        if (cl === 'GOL_V_0.5') return `${limpiarEquipo(info.visitante.nombre, 5)} +0.5`;
        if (cl === 'OVER_1.5') return 'Mas 1.5';
        if (cl === 'OVER_2.5') return 'Mas 2.5';
        if (cl === 'UNDER_2.5') return 'Menos 2.5';
        return trunc(j?.jugadaLimpia || '-', 10);
    };
    const riesgoLetra = (prob) => (Number(prob) >= 0.82 ? 'B' : 'M');
    const riesgoTicket = (probConj) => {
        const p = Number(probConj) || 0;
        if (p >= 0.60) return 'BAJO';
        if (p >= 0.45) return 'MEDIO';
        return 'ALTO';
    };

    // Tabla ASCII pura (<= 36 caracteres de ancho): alineación perfecta en Telegram Web y móvil (cero desfasaje)
    const construirTablaAscii = (headers, rows, anchosFijos) => {
        const anchos = headers.map((h, col) =>
            Math.max(anchosFijos[col] || h.length, h.length, ...rows.map(r => String(r[col] ?? '').length))
        );
        const sep = anchos.map(w => '-'.repeat(w)).join('-+-');
        const linea = (vals) => vals.map((v, col) => String(v ?? '').padEnd(anchos[col])).join(' | ');
        return [linea(headers), sep, ...rows.map(r => linea(r))].join('\n');
    };

    const totalJugadas = tickets.reduce((s, t) => s + t.patas.length, 0);
    let msg = `📅 <b>TICKETS DE HOY</b> · ${tickets.length} ticket${tickets.length === 1 ? '' : 's'} (${totalJugadas} jugada${totalJugadas === 1 ? '' : 's'})\n\n`;

    for (const tk of tickets) {
        const filasA = [];
        const filasB = [];
        let probConjB = 1;

        tk.patas.forEach((a, i) => {
            const par = `${limpiarEquipo(a.info.local.nombre, 6)}-${limpiarEquipo(a.info.visitante.nombre, 6)}`;
            const j = a.seleccion.jugada;
            const pA = Number(j?.prob) || 0;
            const jugATxt = jugadaLegible(j, a.info);
            filasA.push([
                String(i + 1),
                par,
                jugATxt,
                `${Math.round(pA * 100)} ${riesgoLetra(pA)}`
            ]);

            const alt = a.seleccion.alternativa;
            const jugBTxt = alt ? jugadaLegible(alt, a.info) : '';
            const esDistintaA = Boolean(
                alt && alt.jugadaLimpia && Number(alt.prob) >= 0.74 &&
                alt.clave !== j.clave &&
                (!alt.tipo || !j.tipo || alt.tipo !== j.tipo) &&
                jugBTxt !== jugATxt
            );
            if (esDistintaA) {
                const pB = Number(alt.prob);
                probConjB *= U.clamp(pB, 0.50, 0.94);
                filasB.push([
                    String(i + 1),
                    par,
                    jugBTxt,
                    `${Math.round(pB * 100)} ${riesgoLetra(pB)}`
                ]);
            }
        });

        const tablaA = construirTablaAscii(['#', 'Partido', 'Plan A', 'P  R'], filasA, [1, 13, 10, 4]);
        const cTotTxt = tk.cuotaTotal ? ` · Cuota ${tk.cuotaTotal.toFixed(2)}` : '';
        const rA = riesgoTicket(tk.probConjunta);

        msg += `<b>${tk.titulo} · PLAN A</b>\n` +
            `📊 Prob. real estimada del ticket: <b>~${tk.probSobre100}/100</b> · Riesgo: <b>${rA}</b>${cTotTxt}\n` +
            `<pre>\n${tablaA}\n</pre>\n`;

        if (filasB.length) {
            const tablaB = construirTablaAscii(['#', 'Partido', 'Plan B', 'P  R'], filasB, [1, 13, 10, 4]);
            const probBSobre100 = Math.round(probConjB * 100);
            const rB = riesgoTicket(probConjB);
            const resumenB = filasB.length >= 2
                ? `📊 Prob. Plan B (${filasB.length} patas): <b>~${probBSobre100}/100</b> · Riesgo: <b>${rB}</b>`
                : `📊 Prob. Plan B (1 pata): <b>~${probBSobre100}/100</b> · Riesgo: <b>${probBSobre100 >= 82 ? 'BAJO' : 'MEDIO'}</b>`;
            msg += `\n<b>↪️ ${tk.titulo} · PLAN B (Alternativa)</b>\n` +
                `${resumenB}\n` +
                `<pre>\n${tablaB}\n</pre>\n`;
        }

        msg += '\n';
    }

    msg += `<i>P = Prob/100 · R: B=Bajo, M=Medio</i>`;
    return msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1');
}

async function escanearPreviaHoy(maxAnalizar = 8, opts = {}) {
    const todos = await obtenerPartidosGlobal({ soloEnVivo: false }).catch(() => []);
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

    const poolSize = Math.min(programados.length, Math.max(maxAnalizar * 4, 32));
    const objetivos = programados.slice(0, poolSize);
    const analizadosPool = [];
    const batchSize = 8;
    for (let i = 0; i < objetivos.length; i += batchSize) {
        const lote = objetivos.slice(i, i + batchSize);
        const resLote = (await Promise.all(lote.map(p => analizarPartidoPrevia(p, { silencioso: true, usarTheOdds: true, modoTicket: true }).catch(() => null)))).filter(Boolean);
        analizadosPool.push(...resLote);
    }

    const baseOrden = analizadosPool
        .filter(a => a.seleccion?.operar && a.seleccion?.jugada && Number(a.seleccion.jugada.prob) >= 0.74 && !/^HT_/i.test(String(a.seleccion.jugada.clave || '')))
        .sort((a, b) => {
            const pA = Number(a.seleccion?.jugada?.prob) || 0;
            const pB = Number(b.seleccion?.jugada?.prob) || 0;
            const segA = pA >= 0.78 ? 0 : 1;
            const segB = pB >= 0.78 ? 0 : 1;
            if (segA !== segB) return segA - segB;
            if (Math.abs(pB - pA) > 0.015) return pB - pA;
            const tA = prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre);
            const tB = prioridadLigaPrevia(b.info?.ligaId, b.info?.ligaNombre);
            if (tA !== tB) return tA - tB;
            const bonoCuotaA = Number(a.seleccion?.jugada?.cuotaMercado) > 1 ? 0.01 : 0;
            const bonoCuotaB = Number(b.seleccion?.jugada?.cuotaMercado) > 1 ? 0.01 : 0;
            return ((b.seleccion?.scoreInterno || 0) + bonoCuotaB) - ((a.seleccion?.scoreInterno || 0) + bonoCuotaA);
        });

    const finalistasBase = baseOrden.slice(0, Math.max(8, Number(maxAnalizar) || 8));

    // Verificación final gratuita SOLO sobre los finalistas:
    // 1) Open-Meteo clima real del estadio (ilimitado, sin clave)
    // 2) API-Football lesiones (/injuries, caché 6h, solo si sobra cuota >= 25)
    const oportunidades = [];
    for (const cand of finalistasBase) {
        if (!process.env.NODE_TEST_CONTEXT) {
            try {
                const [climaRes, lesionesRes] = await Promise.all([
                    cand.info?.sede?.ciudad
                        ? CLIMA.obtenerClimaEstadio({
                            ciudad: cand.info.sede.ciudad,
                            pais: cand.info.sede.pais || '',
                            fecha: cand.info.fecha
                        }).catch(() => null)
                        : Promise.resolve(null),
                    API_FOOTBALL.estaDisponible()
                        ? API_FOOTBALL.obtenerLesionesPreviaAF({
                            local: cand.info?.local?.nombre,
                            visita: cand.info?.visitante?.nombre,
                            fecha: cand.info?.fecha
                        }).catch(() => null)
                        : Promise.resolve(null)
                ]);
                let cambioCtx = false;
                if (climaRes) { cand.info.clima = climaRes; cambioCtx = true; }
                if (lesionesRes) {
                    cand.info.lesionesPrevia = lesionesRes;
                    const impacto = PLANTILLA_XG.evaluarImpactoLesiones(lesionesRes, cand.plantillaL || null, cand.plantillaV || null);
                    if (impacto) {
                        cand.info.impactoLesiones = impacto;
                        // Si falta una estrella goleadora o arquero titular, reajustar lambdas reales antes de decidir
                        const multL = (impacto.L?.factorAtaque || 1) * (impacto.V?.factorDefensaRival || 1);
                        const multV = (impacto.V?.factorAtaque || 1) * (impacto.L?.factorDefensaRival || 1);
                        if (Math.abs(multL - 1) >= 0.03 || Math.abs(multV - 1) >= 0.03) {
                            const lamLAdj = +U.clamp((cand.base?.lambdaBaseL || cand.estado?.lambdaBaseL || 1.3) * multL, 0.35, 3.4).toFixed(3);
                            const lamVAdj = +U.clamp((cand.base?.lambdaBaseV || cand.estado?.lambdaBaseV || 1.1) * multV, 0.35, 3.4).toFixed(3);
                            cand.estado = calcularEstadoEnVivo({
                                minuto: 0, golesLocal: 0, golesVisita: 0, telemetriaDisponible: false,
                                lambdaBaseL: lamLAdj, lambdaBaseV: lamVAdj, rho: cand.base?.rho ?? -0.04,
                                formaL: cand.formaL, formaV: cand.formaV, tabla: cand.info.tabla, cuotasPre: cand.info.cuotas
                            });
                            cand.estado.lambdaBaseL = lamLAdj;
                            cand.estado.lambdaBaseV = lamVAdj;
                        }
                    }
                    cambioCtx = true;
                }
                if (cambioCtx) {
                    cand.seleccion = seleccionarJugadaPrevia({
                        info: cand.info,
                        estado: cand.estado,
                        formaL: cand.formaL,
                        formaV: cand.formaV,
                        modoTicket: true
                    });
                }
            } catch (_) {}
        }
        if (cand.seleccion?.operar && cand.seleccion?.jugada) {
            oportunidades.push(cand);
        }
    }
    const tickets = construirTicketsPrevia(oportunidades);

    const PREV_AP = !process.env.NODE_TEST_CONTEXT ? require('../previa_aprendizaje') : null;
    if (PREV_AP) {
        for (const tk of tickets) {
            for (const a of tk.patas) {
                try { PREV_AP.registrarPronosticoPrevia(a); } catch (e) {}
            }
        }
    }

    const texto = formatearTicketsPrevia(tickets, programados.length, analizadosPool.length);

    return {
        totalProgramados: programados.length,
        oportunidades,
        tickets,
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
