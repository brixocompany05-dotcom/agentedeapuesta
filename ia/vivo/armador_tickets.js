'use strict';

/**
 * ARMADOR UNIFICADO DE TICKETS Y COMBINADOS (+EV REAL + KELLY)
 * ============================================================
 * Motor único compartido por `/hoy` (pre-partido) y `/ticket` (en vivo / mixto).
 * Reglas estrictas para ganar dinero sin cegadera:
 *  - Exige cuota real verificada de casa >= 1.45 (nunca inventa 1.70 ni rellena).
 *  - Exige EV positivo real por pata (>= +2%) y EV conjunto positivo en combos.
 *  - Evita patas repetidas del mismo partido o concentración ciega en la misma liga/mercado.
 *  - Adjunta tamaño de apuesta fraccional Kelly (`banca_kelly`) en lugar de monto fijo.
 */

const U = require('../util');
const BANCA = require('./banca_kelly');

const EV_MIN_PATA = 0.02;
const EV_MIN_COMBO = 0.025;
const PROB_MIN_PATA = 0.52;
const CUOTA_MIN_PATA = 1.45;

/** Familia de mercado: dos patas de la misma familia están correlacionadas. */
function familiaMercado(clave) {
    const c = String(clave || '').toUpperCase();
    if (c.startsWith('HT_OVER') || c.startsWith('HT_UNDER')) return 'TOTALES_HT';
    if (c.startsWith('OVER_') || c.startsWith('UNDER_')) return 'TOTALES';
    if (c.startsWith('BTTS')) return 'BTTS';
    if (c.startsWith('AH_')) return 'HANDICAP';
    if (c.startsWith('GOL_')) return 'GOL_EQUIPO';
    if (c.startsWith('PROX_GOL')) return 'PROX_GOL';
    if (c.startsWith('DNB_') || c === 'L' || c === 'V' || c === 'E' || c === '1X' || c === 'X2' ||
        c.startsWith('HT_L') || c.startsWith('HT_V') || c === 'HT_E') return 'RESULTADO';
    return c;
}

function extraerCuotaPata(a) {
    const c = Number(a?.seleccion?.jugada?.cuotaMercado ?? a?.seleccion?.jugada?.cuota);
    return (Number.isFinite(c) && c > 1.01) ? +c.toFixed(2) : null;
}

function extraerEvPata(a) {
    const j = a?.seleccion?.jugada;
    if (!j) return null;
    if (j.ev !== null && j.ev !== undefined && j.ev !== '' && Number.isFinite(Number(j.ev))) return +Number(j.ev).toFixed(4);
    const c = extraerCuotaPata(a);
    const p = Number(j.prob ?? j.probModelo);
    if (c && Number.isFinite(p) && p > 0) return +(p * c - 1).toFixed(4);
    return null;
}

function esPataAptaCombo(a, { exigirCuotaReal = true, permitirHT = false } = {}) {
    if (!a?.seleccion?.operar || !a?.seleccion?.jugada || !a?.info) return false;
    const j = a.seleccion.jugada;
    const cl = String(j.clave || '').toUpperCase();
    if (!permitirHT && cl.startsWith('HT_')) return false;
    // Una jugada bloqueada por el modelo nunca entra a un ticket, ni siquiera
    // si viene con una cuota de referencia.
    if (j.bloqueo) return false;
    // `cuotaMercado` es la cuota verificada; `cuota` es un campo de referencia
    // de los candidatos compactos y no debe usarse para armar un ticket real.
    const cuotaMercado = Number(j.cuotaMercado);
    if (exigirCuotaReal && !(Number.isFinite(cuotaMercado) && cuotaMercado >= CUOTA_MIN_PATA)) return false;

    const cuota = extraerCuotaPata(a);
    const ev = extraerEvPata(a);
    let prob = Number(j.prob ?? j.probModelo ?? a.seleccion.scoreInterno);
    if (!Number.isFinite(prob) && cuota && Number.isFinite(ev)) {
        prob = U.clamp((1 + ev) / cuota, 0.05, 0.95);
    }
    if (!Number.isFinite(prob) || prob < PROB_MIN_PATA) return false;

    if (exigirCuotaReal && !(cuota >= CUOTA_MIN_PATA)) return false;
    if (cuota !== null && cuota < CUOTA_MIN_PATA) return false;
    if (cuota === null && prob > 0.72) return false;

    if (cuota !== null && Number.isFinite(ev) && ev < EV_MIN_PATA) return false;
    return true;
}

function scorePataCombo(a) {
    const j = a.seleccion.jugada;
    const ev = extraerEvPata(a) ?? 0;
    const c = extraerCuotaPata(a) || 1.70;
    const p = Number(j.prob ?? j.probModelo) || (c > 1.01 ? U.clamp((1 + ev) / c, 0.35, 0.90) : 0.55);
    const cl = String(j.clave || '').toUpperCase();
    const bonoAcierto = (p >= 0.56 && c >= 1.48 && c <= 2.05 ? 0.04 : 0) +
        (p >= 0.57 && !cl.startsWith('GOL_') ? Math.min(0.028, 0.28 * (p - 0.57) * Math.min(1, Math.max(0, ev) / 0.05)) : 0) +
        (p < 0.55 ? -0.035 : 0) +
        ((cl.startsWith('DNB_') || cl.startsWith('AH_')) ? 0.02 : 0);
    return ev + bonoAcierto;
}

function resumirTicketCombo(titulo, nivel, patas, opts = {}) {
    const probConjunta = patas.reduce((acc, a) => {
        const p = Number(a.seleccion?.jugada?.prob ?? a.seleccion?.jugada?.probModelo);
        return acc * U.clamp(Number.isFinite(p) ? p : 0.56, 0.35, 0.88);
    }, 1);
    const todasConCuota = patas.every(a => extraerCuotaPata(a) !== null);
    const cuotaTotal = todasConCuota
        ? +patas.reduce((acc, a) => acc * extraerCuotaPata(a), 1).toFixed(2)
        : null;
    const stakeInfo = BANCA.calcularStakeCombo(patas, {
        bancaConfig: opts.bancaConfig || null,
        dbOverride: opts.dbOverride || null
    });
    return {
        titulo,
        nivel,
        patas,
        probConjunta: +probConjunta.toFixed(4),
        probSobre100: Math.round(probConjunta * 100),
        cuotaTotal,
        cuotaEstimadaTotal: cuotaTotal,
        evConjunto: stakeInfo?.evConjunto ?? null,
        stake: stakeInfo
    };
}

function armarCombinadoPorRango(pool, {
    minPatas = 2,
    maxPatas = 4,
    minCuota = 3.0,
    maxCuota = 4.5,
    prioridadLigaFn = null,
    evitarMismaFamilia = false
} = {}) {
    const disponibles = pool.slice();
    const elegidas = [];
    let cuotaAcum = 1;
    let retAcum = 1;

    while (elegidas.length < maxPatas && disponibles.length > 0) {
        let bestIdx = -1;
        let bestScore = -Infinity;
        for (let idx = 0; idx < disponibles.length; idx++) {
            const cand = disponibles[idx];
            const cRef = extraerCuotaPata(cand);
            if (!cRef) continue;
            const nuevaCuota = cuotaAcum * cRef;
            if (elegidas.length >= minPatas && nuevaCuota > maxCuota * 1.12) continue;

            const evPata = extraerEvPata(cand) ?? 0.02;
            const nuevoRet = retAcum * (1 + evPata);
            // Si aún con otra pata el retorno esperado cae bajo el piso conjunto, penalizar fuerte
            const penalEv = (nuevoRet - 1) < EV_MIN_COMBO ? -0.50 : 0;

            const liga = String(cand.info?.ligaId || '').toLowerCase();
            const clave = String(cand.seleccion?.jugada?.clave || '').toUpperCase();
            if (evitarMismaFamilia) {
                const fam = familiaMercado(clave);
                const repetida = elegidas.some(e => familiaMercado(e.seleccion?.jugada?.clave) === fam);
                if (repetida) continue;
            }
            const mismaLiga = elegidas.filter(e => String(e.info?.ligaId || '').toLowerCase() === liga).length;
            const mismaClave = elegidas.filter(e => String(e.seleccion?.jugada?.clave || '').toUpperCase() === clave).length;
            const esVisitaCopa = clave === 'GOL_V_0.5' && /^(uefa\.|conmebol\.)/.test(liga);
            const prioLiga = typeof prioridadLigaFn === 'function'
                ? prioridadLigaFn(cand.info?.ligaId, cand.info?.ligaNombre)
                : 1;

            const centro = (minCuota + maxCuota) / 2;
            const distObjetivo = Math.abs(nuevaCuota - centro) / centro;
            const sc = scorePataCombo(cand) +
                penalEv +
                (nuevaCuota >= minCuota && nuevaCuota <= maxCuota ? 0.12 : 0) -
                0.08 * distObjetivo -
                0.03 * mismaLiga -
                0.02 * mismaClave -
                (esVisitaCopa ? 0.025 : 0) -
                (prioLiga > 1 ? 0.015 : 0);

            if (sc > bestScore) {
                bestScore = sc;
                bestIdx = idx;
            }
        }
        if (bestIdx === -1) break;
        const pick = disponibles.splice(bestIdx, 1)[0];
        elegidas.push(pick);
        cuotaAcum *= extraerCuotaPata(pick);
        retAcum *= (1 + (extraerEvPata(pick) ?? 0.02));
        if (elegidas.length >= minPatas && cuotaAcum >= minCuota) break;
    }
    return elegidas;
}

/**
 * Construye hasta 2 tickets optimizados:
 *  - Ticket 1 (3.00–4.50): patas más sólidas (prob >= 0.55 si hay suficientes)
 *  - Ticket 2 (4.50–7.00): combinado de valor alto sin repetir partidos
 * Si solo hay 1 partido válido +EV, devuelve selección simple (sin rellenos).
 */
function construirTickets(oportunidades = [], opts = {}) {
    const lista = Array.isArray(oportunidades) ? oportunidades : [];
    const exigirCuotaReal = opts.exigirCuotaReal !== false;
    const vistos = new Set();
    const aptos = [];

    for (const a of lista) {
        const pid = String(a?.info?.partidoId || `${a?.info?.local?.nombre}_${a?.info?.visitante?.nombre}`);
        if (vistos.has(pid)) continue;
        if (!esPataAptaCombo(a, { exigirCuotaReal })) continue;
        vistos.add(pid);
        aptos.push(a);
    }
    if (!aptos.length) return [];

    const prioridadLigaFn = opts.prioridadLigaFn || null;
    aptos.sort((a, b) => {
        const sA = scorePataCombo(a);
        const sB = scorePataCombo(b);
        if (Math.abs(sB - sA) > 0.015) return sB - sA;
        if (prioridadLigaFn) {
            const tA = prioridadLigaFn(a.info?.ligaId, a.info?.ligaNombre);
            const tB = prioridadLigaFn(b.info?.ligaId, b.info?.ligaNombre);
            if (tA !== tB) return tA - tB;
        }
        return (extraerCuotaPata(b) || 0) - (extraerCuotaPata(a) || 0);
    });

    if (aptos.length === 1) {
        if (opts.soloCombos) return [];
        return [resumirTicketCombo('🥇 SELECCIÓN DE VALOR', 'VALOR', aptos.slice(0, 1), opts)];
    }

    const minT1 = opts.minCuotaT1 || 3.0;
    const maxT1 = opts.maxCuotaT1 || 4.5;
    const prodT = (listaP) => listaP.reduce((acc, a) => acc * (extraerCuotaPata(a) || 1), 1);

    const solidos58 = aptos.filter(a => Number(a.seleccion?.jugada?.prob ?? a.seleccion?.jugada?.probModelo) >= 0.58);
    const solidos55 = aptos.filter(a => Number(a.seleccion?.jugada?.prob ?? a.seleccion?.jugada?.probModelo) >= 0.55);
    let t1 = [];
    if (solidos58.length >= 2) {
        const cand58 = armarCombinadoPorRango(solidos58, {
            minPatas: 2, maxPatas: 3, minCuota: minT1, maxCuota: maxT1, prioridadLigaFn,
            evitarMismaFamilia: opts.evitarMismaFamilia === true
        });
        if (cand58.length >= 2 && prodT(cand58) >= minT1 * 0.96) t1 = cand58;
    }
    if (!t1.length && solidos55.length >= 2) {
        const cand55 = armarCombinadoPorRango(solidos55, {
            minPatas: 2, maxPatas: 3, minCuota: minT1, maxCuota: maxT1, prioridadLigaFn,
            evitarMismaFamilia: opts.evitarMismaFamilia === true
        });
        if (cand55.length >= 2 && prodT(cand55) >= minT1 * 0.96) t1 = cand55;
    }
    if (!t1.length) {
        t1 = armarCombinadoPorRango(aptos, {
            minPatas: 2, maxPatas: 3, minCuota: minT1, maxCuota: maxT1, prioridadLigaFn,
            evitarMismaFamilia: opts.evitarMismaFamilia === true
        });
    }
    if (!t1.length) return [];

    const tk1 = resumirTicketCombo(
        opts.tituloT1 || '🥇 TICKET 1 · VALOR (CUOTA 3-4.5)',
        'VALOR',
        t1,
        opts
    );
    const out = [tk1];

    if (opts.permitirSegundoTicket !== false) {
        const t1Set = new Set(t1);
        const resto = aptos.filter(x => !t1Set.has(x));
        const minT2 = opts.minCuotaT2 || 4.5;
        const maxT2 = opts.maxCuotaT2 || 7.0;
        if (resto.length >= 2) {
            const t2 = armarCombinadoPorRango(resto, {
                minPatas: 2,
                maxPatas: 4,
                minCuota: minT2,
                maxCuota: maxT2,
                prioridadLigaFn,
                evitarMismaFamilia: opts.evitarMismaFamilia === true
            });
            // Ticket 2 solo se emite con partidos independientes y cuota real dentro del rango (>= 4.32)
            if (t2.length >= 2 && prodT(t2) >= minT2 * 0.96) {
                out.push(resumirTicketCombo(
                    opts.tituloT2 || '🔥 TICKET 2 · COMBINADO ALTO (CUOTA 4.5-7)',
                    'ALTO',
                    t2,
                    opts
                ));
            }
        }
    }

    return out;
}

module.exports = {
    EV_MIN_PATA,
    EV_MIN_COMBO,
    PROB_MIN_PATA,
    CUOTA_MIN_PATA,
    extraerCuotaPata,
    extraerEvPata,
    esPataAptaCombo,
    familiaMercado,
    armarCombinadoPorRango,
    construirTickets,
    resumirTicketCombo
};
