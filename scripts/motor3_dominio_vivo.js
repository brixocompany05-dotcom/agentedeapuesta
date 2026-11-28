'use strict';

/**
 * MOTOR 3 · DOMINIO REAL DE CANCHA EN VIVO — scripts/motor3_dominio_vivo.js
 * =========================================================================
 * Módulo de REGLAS PURAS (sin I/O, sin red, sin estado global). 100% paper.
 * El runner (correr_motor3_paper.js) alimenta `evaluarDominioVivo` con
 * telemetría real (ESPN/FotMob/5Dollar) y las cuotas que devuelve
 * `derivarCuotasMotor3`, y persiste las señales disparadas para liquidación
 * flat 1u.
 *
 * Reglas (una sola señal por partido, en orden de prioridad G1 → D1 → X1):
 *   G1  Over Asiático +0.5/+0.75 sobre marcador actual
 *   D1  DNB equipo A (local)
 *   X1  Doble Oportunidad equipo A
 *
 * Filtros duros (antes de evaluar cualquier regla):
 *   · falta xG o tiros_area reales → descartar
 *   · |diff marcador| >= 2         → descartar
 *   · minuto > 74                  → descartar
 *   · sin cuota real del mercado   → descartar
 *
 * Ventana de escaneo: 45 <= minuto <= 74 (enVentanaMotor3), para no gastar
 * requests ni esperas en partidos donde ninguna regla puede disparar.
 *
 * Cuotas: siempre precios REALES y ejecutables (nunca de-vig).
 *   G1  líneas de goles in-play de bet365 (línea ABSOLUTA: se resta el
 *       marcador actual)                        → fuente_cuota "bet365_goal_line"
 *   D1  asian_handicap 0.0 in-play de bet365 (línea RELATIVA al marcador; con
 *       el partido empatado equivale a DNB)     → fuente_cuota "bet365_ah0"
 *       si no viene: dutching Home + Empate sobre 1X2
 *                                               → fuente_cuota "dutching_1x2"
 *   X1  dutching Home + Empate sobre 1X2        → fuente_cuota "dutching_1x2"
 *
 * Liquidación: liquidarSenalMotor3(senal, marcadorFinal) soporta GANADA /
 * PERDIDA / PUSH (DNB empatado y líneas enteras) y medias ganadas/perdidas
 * en líneas asiáticas .25/.75.
 */

const G1_MIN = 55, G1_MAX = 74;
const D1_MIN = 50, D1_MAX = 72;
const X1_MIN = 45, X1_MAX = 72;
const G1_CUOTA_MIN = 1.55, G1_CUOTA_MAX = 3.20;
const D1_CUOTA_MIN = 1.45, D1_CUOTA_MAX = 3.20;
const X1_CUOTA_MIN = 1.50, X1_CUOTA_MAX = 3.20;

/** Ventana en la que alguna regla puede disparar (unión de las 3). */
const VENTANA_MIN = Math.min(G1_MIN, D1_MIN, X1_MIN);
const VENTANA_MAX = Math.max(G1_MAX, D1_MAX, X1_MAX);

const FUENTES_CUOTA = Object.freeze({
    G1: 'bet365_goal_line',
    AH0: 'bet365_ah0',
    DUTCHING: 'dutching_1x2'
});

function diffMarcador(estado) {
    return (estado.goles_home ?? 0) - (estado.goles_away ?? 0);
}

/** Minuto dentro de la ventana 45–74 en la que alguna regla puede disparar. */
function enVentanaMotor3(minuto) {
    const m = Number(minuto);
    return Number.isFinite(m) && m >= VENTANA_MIN && m <= VENTANA_MAX;
}

// ----------------------------------------------------------------------------
// CUOTAS REALES
// ----------------------------------------------------------------------------

/** Cuota decimal válida (mismo criterio que el cliente 5Dollar). */
function esCuota(c) {
    if (c === null || c === undefined || c === '') return false;
    const n = Number(c);
    return Number.isFinite(n) && n > 1.01 && n < 1000;
}

/** bet365 es el único libro del plan: si el feed trajera otro, no se etiqueta como bet365. */
function esBet365(live) {
    return /bet\s*365/i.test(String(live?.proveedor || ''));
}

function precio(valor, fuente_cuota, libro) {
    const c = +Number(valor).toFixed(3);
    return esCuota(c) ? { cuota: c, fuente_cuota, libro } : null;
}

/**
 * Deriva las cuotas que consumen las reglas a partir de precios reales.
 *  - bet365:  bloque `live` normalizado por five_dollar_cliente (libro bet365)
 *  - mezclado: `cuotas.live` del bot, que prioriza las cuotas de ESPN/DraftKings
 *              sobre bet365 (por eso no se usa para G1 ni para AH 0)
 * Devuelve { over_asiatico, dnb_home, dnb_away, dx1_home, dx1_away, insumos }.
 * Cada precio: { cuota, fuente_cuota, libro } (+ linea / linea_abs en totales).
 */
function derivarCuotasMotor3({ bet365 = null, mezclado = null, golesHome = 0, golesAway = 0 } = {}) {
    const b365 = esBet365(bet365) ? bet365 : null;
    const m = mezclado || null;
    const gh = Number(golesHome) || 0;
    const ga = Number(golesAway) || 0;
    const completo1x2 = x => esCuota(x?.H) && esCuota(x?.D) && esCuota(x?.A);

    // 1X2 in-play completo: bet365 si viene; si no, el que arma el bot
    let uno = null;
    if (completo1x2(b365)) uno = { H: Number(b365.H), D: Number(b365.D), A: Number(b365.A), libro: 'bet365' };
    else if (completo1x2(m)) uno = { H: Number(m.H), D: Number(m.D), A: Number(m.A), libro: String(m.proveedor || 'desconocido') };

    // DNB: primero AH 0.0 de bet365 (línea relativa ⇒ solo vale DNB con el partido empatado)
    let dnbHome = null, dnbAway = null;
    const ah = b365 ? b365.spreadLinea : null;
    const hayAH0 = gh === ga && ah !== null && ah !== undefined && Number(ah) === 0 &&
        esCuota(b365.spreadLocal) && esCuota(b365.spreadVisita);
    if (hayAH0) {
        dnbHome = precio(Number(b365.spreadLocal), FUENTES_CUOTA.AH0, 'bet365');
        dnbAway = precio(Number(b365.spreadVisita), FUENTES_CUOTA.AH0, 'bet365');
    } else if (uno) {
        // Dutching real (ejecutable): (1 − 1/D) al equipo + 1/D al empate ⇒ el empate devuelve la unidad
        const alEmpate = 1 / uno.D;
        if (alEmpate < 1) {
            dnbHome = precio(uno.H * (1 - alEmpate), FUENTES_CUOTA.DUTCHING, uno.libro);
            dnbAway = precio(uno.A * (1 - alEmpate), FUENTES_CUOTA.DUTCHING, uno.libro);
        }
    }

    // Doble oportunidad: dutching real equipo + empate a retorno igual
    let dx1Home = null, dx1Away = null;
    if (uno) {
        dx1Home = precio(1 / (1 / uno.H + 1 / uno.D), FUENTES_CUOTA.DUTCHING, uno.libro);
        dx1Away = precio(1 / (1 / uno.A + 1 / uno.D), FUENTES_CUOTA.DUTCHING, uno.libro);
    }

    // Totales in-play de bet365: líneas ABSOLUTAS ⇒ relativa = línea − goles actuales
    let overAsiatico = null;
    if (b365) {
        const totalActual = gh + ga;
        const principal = (b365.lineaTotales !== null && b365.lineaTotales !== undefined && Number.isFinite(Number(b365.lineaTotales)))
            ? Number(b365.lineaTotales)
            : null;
        const lineas = new Map();
        for (const [clave, par] of Object.entries(b365.totalesPorLinea || {})) {
            const linea = Number(clave);
            if (Number.isFinite(linea) && par?.Over != null && esCuota(par.Over)) lineas.set(linea, Number(par.Over));
        }
        if (principal !== null && esCuota(b365.Over)) lineas.set(principal, Number(b365.Over));
        // +0.5/+0.75 sobre el marcador; prioridad línea principal, luego +0.5, luego +0.75
        const esPrincipal = linea => principal !== null && Math.abs(linea - principal) < 1e-6;
        const candidatas = [...lineas.entries()]
            .map(([linea, cuota]) => ({ linea: +(linea - totalActual).toFixed(2), linea_abs: linea, cuota }))
            .filter(c => Math.abs(c.linea - 0.5) < 1e-6 || Math.abs(c.linea - 0.75) < 1e-6)
            .sort((a, b) => (Number(esPrincipal(b.linea_abs)) - Number(esPrincipal(a.linea_abs))) || (a.linea - b.linea));
        if (candidatas.length) {
            overAsiatico = { ...candidatas[0], fuente_cuota: FUENTES_CUOTA.G1, libro: 'bet365' };
        }
    }

    return {
        over_asiatico: overAsiatico,
        dnb_home: dnbHome,
        dnb_away: dnbAway,
        dx1_home: dx1Home,
        dx1_away: dx1Away,
        // Insumos crudos para auditar un precio derivado después del hecho
        insumos: {
            uno_x_dos: uno,
            ah: (b365 && ah !== null && ah !== undefined) ? { linea: Number(ah), home: b365.spreadLocal ?? null, away: b365.spreadVisita ?? null } : null
        }
    };
}

// ----------------------------------------------------------------------------
// REGLAS
// ----------------------------------------------------------------------------

/** Filtros duros compartidos. Devuelve motivo de descarte o null si pasa. */
function filtroDuro(estado) {
    if (estado.xg_home == null || estado.xg_away == null) {
        return 'telemetría faltante (sin xG real)';
    }
    if (estado.tiros_area_home == null || estado.tiros_area_away == null) {
        return 'telemetría faltante (sin tiros al área reales)';
    }
    const diff = diffMarcador(estado);
    if (Math.abs(diff) >= 2) {
        const gh = estado.goles_home ?? 0, ga = estado.goles_away ?? 0;
        return `partido ${gh}-${ga} con |diff|=${Math.abs(diff)} >= 2`;
    }
    const min = Number(estado.minuto) || 0;
    if (min > VENTANA_MAX) {
        return `minuto ${min} > ${VENTANA_MAX}`;
    }
    return null;
}

/** G1: Over Asiático +0.5/+0.75 sobre marcador actual. */
function evaluarG1(estado, cuotas) {
    const oa = cuotas.over_asiatico;
    if (!oa || oa.linea == null || !esCuota(oa.cuota)) {
        return { disparo: false, motivo: 'sin cuota live real para Over Asiático (bet365 goal_line)' };
    }
    if (Math.abs(oa.linea - 0.5) > 1e-6 && Math.abs(oa.linea - 0.75) > 1e-6) {
        return { disparo: false, motivo: `línea relativa ${oa.linea} no es +0.5/+0.75` };
    }
    const min = Number(estado.minuto) || 0;
    const diff = diffMarcador(estado);
    const xgTotal = (estado.xg_home ?? 0) + (estado.xg_away ?? 0);
    const goles = (estado.goles_home ?? 0) + (estado.goles_away ?? 0);
    const areaTotal = (estado.tiros_area_home ?? 0) + (estado.tiros_area_away ?? 0);
    const clarasTotal = (estado.ocasiones_claras_home ?? 0) + (estado.ocasiones_claras_away ?? 0);
    const presionActiva = Boolean(estado.presion_home) || Boolean(estado.presion_away);

    const ok = min >= G1_MIN && min <= G1_MAX &&
        diff <= 1 &&
        xgTotal >= goles + 1.25 &&
        areaTotal >= 10 &&
        clarasTotal >= 2 &&
        presionActiva &&
        oa.cuota >= G1_CUOTA_MIN && oa.cuota <= G1_CUOTA_MAX;
    if (!ok) return { disparo: false, motivo: 'G1 no cumple' };
    return {
        disparo: true,
        regla: 'G1',
        mercado: 'Over Asiático (goles)',
        seleccion: `Over ${oa.linea} sobre ${goles} (marcador actual)`,
        linea: oa.linea,
        linea_abs: oa.linea_abs ?? null,
        cuota: Number(oa.cuota),
        fuente_cuota: oa.fuente_cuota ?? null,
        libro: oa.libro ?? null
    };
}

/** D1: DNB equipo A (local) dominando el empate. */
function evaluarD1(estado, cuotas) {
    const dnb = cuotas.dnb_home;
    if (!esCuota(dnb?.cuota)) {
        return { disparo: false, motivo: 'sin cuota real para DNB local' };
    }
    const cuota = Number(dnb.cuota);
    const min = Number(estado.minuto) || 0;
    const gh = estado.goles_home ?? 0, ga = estado.goles_away ?? 0;
    const empate = (gh === 0 && ga === 0) || (gh === 1 && ga === 1);
    const xgDiff = (estado.xg_home ?? 0) - (estado.xg_away ?? 0);
    const areaA = estado.tiros_area_home ?? 0;
    const areaB = estado.tiros_area_away ?? 0;
    const clarasA = estado.ocasiones_claras_home ?? 0;
    const clarasB = estado.ocasiones_claras_away ?? 0;
    const ok = min >= D1_MIN && min <= D1_MAX &&
        empate &&
        xgDiff >= 0.75 &&
        areaA >= 6 && areaA >= 2 * areaB &&
        clarasA >= clarasB + 1 &&
        (estado.rojas_home ?? 0) === 0 &&
        cuota >= D1_CUOTA_MIN && cuota <= D1_CUOTA_MAX;
    if (!ok) return { disparo: false, motivo: 'D1 no cumple' };
    return {
        disparo: true,
        regla: 'D1',
        mercado: 'DNB local',
        seleccion: `DNB ${estado.home}`,
        linea: null,
        cuota,
        fuente_cuota: dnb.fuente_cuota ?? null,
        libro: dnb.libro ?? null
    };
}

/** X1: Doble Oportunidad equipo A (local), perdiendo por exactamente 1. */
function evaluarX1(estado, cuotas) {
    const dx = cuotas.dx1_home;
    if (!esCuota(dx?.cuota)) {
        return { disparo: false, motivo: 'sin cuota real para Doble Oportunidad local' };
    }
    const cuota = Number(dx.cuota);
    const min = Number(estado.minuto) || 0;
    const gh = estado.goles_home ?? 0, ga = estado.goles_away ?? 0;
    const perdiendoPor1 = (ga - gh) === 1;
    const xgDiff = (estado.xg_home ?? 0) - (estado.xg_away ?? 0);
    const areaA = estado.tiros_area_home ?? 0;
    const clarasA = estado.ocasiones_claras_home ?? 0;
    const presionA = Boolean(estado.presion_home);
    const rojasB = estado.rojas_away ?? 0;

    const subcasoA = (rojasB >= 1) && (xgDiff >= 0.40 || presionA);
    const subcasoB = (xgDiff >= 0.90) && (areaA >= 7) && (clarasA >= 2) && presionA;
    const ok = min >= X1_MIN && min <= X1_MAX &&
        perdiendoPor1 &&
        cuota >= X1_CUOTA_MIN && cuota <= X1_CUOTA_MAX &&
        (subcasoA || subcasoB);
    if (!ok) return { disparo: false, motivo: 'X1 no cumple' };
    return {
        disparo: true,
        regla: 'X1',
        mercado: 'Doble Oportunidad local (1X)',
        seleccion: `1X ${estado.home}`,
        linea: null,
        cuota,
        fuente_cuota: dx.fuente_cuota ?? null,
        libro: dx.libro ?? null,
        subcaso: subcasoA ? 'A' : 'B'
    };
}

/**
 * Evalúa las 3 reglas en orden G1 → D1 → X1. Devuelve la primera señal
 * que dispare, o { disparo: false, motivo } con el motivo del filtro duro
 * o de la última regla evaluada.
 */
function evaluarDominioVivo(estadoPartido, cuotasLive) {
    const estado = estadoPartido || {};
    const cuotas = cuotasLive || {};

    const motivoFiltro = filtroDuro(estado);
    if (motivoFiltro) return { disparo: false, regla: null, motivo: motivoFiltro };

    for (const fn of [evaluarG1, evaluarD1, evaluarX1]) {
        const r = fn(estado, cuotas);
        if (r.disparo) return r;
    }
    return { disparo: false, regla: null, motivo: 'ninguna regla cumple' };
}

// ----------------------------------------------------------------------------
// LIQUIDACIÓN
// ----------------------------------------------------------------------------

/** Partes de una línea asiática de totales: entera/.5 → 1 parte; .25/.75 → 2 mitades. */
function partesLineaTotal(linea) {
    const f = Math.round((Math.abs(linea) % 0.5) * 100) / 100;
    if (Math.abs(f - 0.25) < 1e-6) {
        const b = Math.floor(linea * 2) / 2;
        return [[b, 0.5], [b + 0.5, 0.5]];
    }
    return [[linea, 1.0]];
}

function etiquetaLiquidacion(ret, winFrac, pushFrac) {
    if (winFrac >= 1) return 'GANADA';
    if (winFrac > 0) return ret > 1e-9 ? 'MEDIA_GANADA' : (ret < -1e-9 ? 'MEDIA_PERDIDA' : 'PUSH');
    if (pushFrac >= 1) return 'PUSH';
    if (pushFrac > 0) return 'MEDIA_PERDIDA';
    return 'PERDIDA';
}

/**
 * Liquida una señal del motor contra el marcador final. Flat 1u.
 * senal: { regla, mercado, seleccion, linea (relativa a marcador de disparo),
 *          cuota, marcador_disparo: {home, away} }
 * marcadorFinal: {home, away}
 * Devuelve { resultado, profit_u, detalle }.
 */
function liquidarSenalMotor3(senal, marcadorFinal) {
    if (!senal || !marcadorFinal || !(senal.cuota > 1.01)) {
        return { resultado: 'SIN_DATOS', profit_u: 0, detalle: 'señal o marcador inválido' };
    }
    const regla = senal.regla;
    const cuota = Number(senal.cuota);
    const gh = Number(marcadorFinal.home) || 0;
    const ga = Number(marcadorFinal.away) || 0;

    if (regla === 'G1') {
        // Over asiático de TOTALES: línea absoluta = marcador de disparo + línea relativa
        const disparoTotal = (Number(senal.marcador_disparo?.home) || 0) + (Number(senal.marcador_disparo?.away) || 0);
        const lineaAbs = disparoTotal + (Number(senal.linea) || 0);
        const totalFinal = gh + ga;
        let profit = 0, win = 0, push = 0, lose = 0;
        const detalle = [];
        for (const [h, w] of partesLineaTotal(lineaAbs)) {
            const diff = totalFinal - h;
            let parte;
            if (diff > 1e-9) { parte = { r: (cuota - 1) * w, res: 'ganada' }; }
            else if (diff < -1e-9) { parte = { r: -1 * w, res: 'perdida' }; }
            else { parte = { r: 0, res: 'push' }; }
            profit += parte.r;
            if (parte.res === 'ganada') win += w;
            else if (parte.res === 'push') push += w;
            else lose += w;
            detalle.push({ linea_parcial: h, res: parte.res, ret: +parte.r.toFixed(4) });
        }
        profit = +profit.toFixed(4);
        return { resultado: etiquetaLiquidacion(profit, win, push), profit_u: profit, detalle };
    }

    if (regla === 'D1') {
        // DNB local: empate = PUSH
        if (gh > ga) return { resultado: 'GANADA', profit_u: +(cuota - 1).toFixed(4), detalle: `${gh}-${ga} local gana` };
        if (gh === ga) return { resultado: 'PUSH', profit_u: 0, detalle: `${gh}-${ga} empate (DNB push)` };
        return { resultado: 'PERDIDA', profit_u: -1, detalle: `${gh}-${ga} visita gana` };
    }

    if (regla === 'X1') {
        // Doble oportunidad local (1X)
        if (gh >= ga) return { resultado: 'GANADA', profit_u: +(cuota - 1).toFixed(4), detalle: `${gh}-${ga} local no pierde` };
        return { resultado: 'PERDIDA', profit_u: -1, detalle: `${gh}-${ga} visita gana` };
    }

    return { resultado: 'SIN_DATOS', profit_u: 0, detalle: `regla desconocida: ${regla}` };
}

/** Clave de antiduplicado: un registro por partido+regla. */
function claveSenal(fixtureId, regla) {
    return `${String(fixtureId)}::${String(regla).toUpperCase()}`;
}

module.exports = {
    evaluarDominioVivo,
    derivarCuotasMotor3,
    enVentanaMotor3,
    liquidarSenalMotor3,
    claveSenal,
    partesLineaTotal,
    FUENTES_CUOTA,
    VENTANA: Object.freeze({ min: VENTANA_MIN, max: VENTANA_MAX }),
    LIMITES: {
        ventana: { min: VENTANA_MIN, max: VENTANA_MAX },
        G1: { min: G1_MIN, max: G1_MAX, cuotaMin: G1_CUOTA_MIN, cuotaMax: G1_CUOTA_MAX },
        D1: { min: D1_MIN, max: D1_MAX, cuotaMin: D1_CUOTA_MIN, cuotaMax: D1_CUOTA_MAX },
        X1: { min: X1_MIN, max: X1_MAX, cuotaMin: X1_CUOTA_MIN, cuotaMax: X1_CUOTA_MAX }
    }
};
