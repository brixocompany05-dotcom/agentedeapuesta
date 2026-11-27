'use strict';

/**
 * GESTIÓN DE BANKROLL, QUITA DE MARGEN (NO-VIG) Y STAKE KELLY FRACCIONAL
 * =========================================================================
 * - Calcula probabilidad justa sin vig (overround) de casas de apuestas.
 * - Valida EV positivo real (o retorno esperado en líneas asiáticas / .25 / .75).
 * - Recomienda stake proporcional fraccional según la banca configurada por
 *   el usuario (`/banca <monto> [moneda]`), evitando apuestas ciegas o planas.
 */

const U = require('../util');

let DB_REF = null;
function dbModule() {
    if (!DB_REF) {
        try { DB_REF = require('../../base_datos_quant'); } catch (_) {}
    }
    return DB_REF;
}

const BANCA_DEFAULT = Object.freeze({
    monto: null,
    moneda: 'S/',
    kellyFraccion: 0.25,
    maxPctSimple: 0.035,
    maxPctCombo: 0.02,
    minPct: 0.005,
    actualizadoEl: null
});

const CLAVE_MEMORIA_BANCA = 'banca_usuario_config';

function normalizarMoneda(monedaRaw) {
    const m = String(monedaRaw || '').trim().toUpperCase();
    if (!m) return 'S/';
    if (['PEN', 'SOL', 'SOLES', 'S/', 'S'].includes(m)) return 'S/';
    if (['USD', 'US$', '$', 'DOLARES', 'DÓLARES'].includes(m)) return 'USD';
    if (['EUR', '€', 'EUROS'].includes(m)) return 'EUR';
    if (['MXN', 'COP', 'CLP', 'ARS', 'BRL', 'GBP'].includes(m)) return m;
    return String(monedaRaw).trim().slice(0, 5) || 'S/';
}

function obtenerBancaUsuario(dbOverride = null) {
    if (process.env.NODE_TEST_CONTEXT && !dbOverride) {
        return { ...BANCA_DEFAULT };
    }
    try {
        const mod = dbModule();
        if (dbOverride) {
            const row = dbOverride.prepare(`SELECT valor FROM memoria_usuario WHERE clave = ?`).get(CLAVE_MEMORIA_BANCA);
            if (row?.valor) return { ...BANCA_DEFAULT, ...JSON.parse(row.valor) };
        } else if (mod) {
            const cfg = mod.obtenerDatoUsuario(CLAVE_MEMORIA_BANCA, null);
            if (cfg && typeof cfg === 'object') return { ...BANCA_DEFAULT, ...cfg };
        }
    } catch (_) {}
    return { ...BANCA_DEFAULT };
}

function guardarBancaUsuario(monto, moneda = null, dbOverride = null) {
    const num = Number(monto);
    const limpio = {
        ...BANCA_DEFAULT,
        monto: (Number.isFinite(num) && num > 0) ? +num.toFixed(2) : null,
        moneda: moneda ? normalizarMoneda(moneda) : BANCA_DEFAULT.moneda,
        actualizadoEl: new Date().toISOString()
    };
    if (process.env.NODE_TEST_CONTEXT && !dbOverride) return limpio;
    try {
        if (dbOverride) {
            dbOverride.prepare(`
                INSERT INTO memoria_usuario (clave, valor, actualizado_el)
                VALUES (?, ?, ?)
                ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = excluded.actualizado_el
            `).run(CLAVE_MEMORIA_BANCA, JSON.stringify(limpio), limpio.actualizadoEl);
        } else {
            dbModule()?.guardarDatoUsuario(CLAVE_MEMORIA_BANCA, limpio);
        }
    } catch (_) {}
    return limpio;
}

function procesarComandoBanca(texto, dbOverride = null) {
    const t = String(texto || '').trim();
    if (/^\/?(?:banca|bankroll|bank)\s+(reset|borrar|off|0)\b/i.test(t)) {
        guardarBancaUsuario(null, null, dbOverride);
        return `💼 <b>BANCA REINICIADA</b>\nSe borró tu banca guardada. El bot mostrará el tamaño sugerido en unidades (pct de banca).\nUsa <code>/banca 200</code> si deseas montos exactos.`;
    }
    const m = t.match(/^\/?(?:banca|bankroll|bank)(?:\s+(\d+(?:[.,]\d+)?))?(?:\s+([a-zA-Z$\/€]{1,8}))?\s*$/i);
    if (!m) return null;
    if (!m[1]) {
        const cur = obtenerBancaUsuario(dbOverride);
        if (!cur.monto) {
            return `💼 <b>GESTIÓN DE BANCA</b>\n` +
                `Aún no tienes una banca configurada.\n` +
                `Escribe <code>/banca 200</code> (o <code>/banca 500 USD</code>) y calcularé el monto exacto por cada jugada y ticket según el criterio Kelly fraccional.`;
        }
        return `💼 <b>TU BANCA ACTIVA</b>\n` +
            `• Capital: <b>${cur.moneda} ${cur.monto.toFixed(2)}</b>\n` +
            `• Tope jugada simple: <b>${(cur.maxPctSimple * 100).toFixed(1)} pct</b> (${cur.moneda} ${(cur.monto * cur.maxPctSimple).toFixed(2)})\n` +
            `• Tope combo: <b>${(cur.maxPctCombo * 100).toFixed(1)} pct</b> (${cur.moneda} ${(cur.monto * cur.maxPctCombo).toFixed(2)})\n` +
            `<i>Actualiza en cualquier momento con</i> <code>/banca &lt;monto&gt;</code>.`;
    }
    const val = Number(m[1].replace(',', '.'));
    if (!Number.isFinite(val) || val < 1) {
        return `⚠️ Indica un monto válido mayor a 0 (ejemplo: <code>/banca 200</code>).`;
    }
    const prev = obtenerBancaUsuario(dbOverride);
    const mon = m[2] ? normalizarMoneda(m[2]) : (prev.moneda || 'S/');
    const saved = guardarBancaUsuario(val, mon, dbOverride);
    return `✅ <b>BANCA CONFIGURADA: ${saved.moneda} ${saved.monto.toFixed(2)}</b>\n` +
        `• Jugadas simples: entre <b>${saved.moneda} ${(saved.monto * 0.01).toFixed(2)}</b> y <b>${saved.moneda} ${(saved.monto * saved.maxPctSimple).toFixed(2)}</b>\n` +
        `• Combinados (3.00–7.00): entre <b>${saved.moneda} ${(saved.monto * 0.005).toFixed(2)}</b> y <b>${saved.moneda} ${(saved.monto * saved.maxPctCombo).toFixed(2)}</b>\n` +
        `<i>Cada /hoy, /ticket y /radar incluirá el stake exacto recomendado.</i>`;
}

/**
 * Elimina el overround (vig) de un mercado binario (Over/Under, BTTS, Hándicap).
 */
function probsSinVigPar(cuotaA, cuotaB) {
    const cA = Number(cuotaA);
    const cB = Number(cuotaB);
    if (!(cA > 1.01 && cB > 1.01)) return null;
    const invA = 1 / cA;
    const invB = 1 / cB;
    const suma = invA + invB;
    if (!(suma > 0)) return null;
    return {
        pA: +(invA / suma).toFixed(4),
        pB: +(invB / suma).toFixed(4),
        vigPct: +((suma - 1) * 100).toFixed(2)
    };
}

/**
 * Elimina el vig de un mercado 1X2 (Local / Empate / Visita).
 */
function probsSinVig1X2(H, D, A) {
    const cH = Number(H), cD = Number(D), cA = Number(A);
    if (!(cH > 1.01 && cD > 1.01 && cA > 1.01)) return null;
    const iH = 1 / cH, iD = 1 / cD, iA = 1 / cA;
    const suma = iH + iD + iA;
    return {
        L: +(iH / suma).toFixed(4),
        E: +(iD / suma).toFixed(4),
        V: +(iA / suma).toFixed(4),
        vigPct: +((suma - 1) * 100).toFixed(2)
    };
}

/**
 * Calcula el stake óptimo con Kelly fraccional acotado.
 * Soporta EV estándar (`prob * cuota - 1`) o `evOverride` (útil en líneas asiáticas con push / medio acierto).
 */
function calcularKellyStake(prob, cuota, opts = {}) {
    const p = Number(prob);
    const c = Number(cuota);
    if (!(p > 0 && p < 1 && c > 1.01)) return null;

    const fraccion = Number.isFinite(Number(opts.fraccion)) ? Number(opts.fraccion) : 0.25;
    const maxPct = Number.isFinite(Number(opts.maxPct)) ? Number(opts.maxPct) : 0.035;
    const minPct = Number.isFinite(Number(opts.minPct)) ? Number(opts.minPct) : 0.005;
    const evMin = Number.isFinite(Number(opts.evMin)) ? Number(opts.evMin) : 0.02;

    const b = c - 1;
    const ev = Number.isFinite(Number(opts.evOverride))
        ? Number(opts.evOverride)
        : +(p * c - 1).toFixed(4);

    if (ev < evMin) {
        return {
            apto: false,
            ev: +ev.toFixed(4),
            kellyBruto: 0,
            stakePct: 0,
            montoSugerido: 0,
            moneda: opts.moneda || 'S/',
            tieneBanca: Number(opts.banca) > 0
        };
    }

    // Para apuestas binarias f* = ev / b; cuando hay push o medio acierto con evOverride, ev / b es la cota conservadora equivalente
    const kellyBruto = Math.max(0, ev / b);
    const stakePct = +U.clamp(kellyBruto * fraccion, minPct, maxPct).toFixed(4);
    const bancaNum = Number(opts.banca);
    const tieneBanca = Number.isFinite(bancaNum) && bancaNum > 0;
    const montoSugerido = tieneBanca ? +Math.max(1, bancaNum * stakePct).toFixed(2) : null;

    return {
        apto: true,
        ev: +ev.toFixed(4),
        kellyBruto: +kellyBruto.toFixed(4),
        stakePct,
        stakePctTexto: `${(stakePct * 100).toFixed(1)} pct`,
        unidades: +(stakePct * 100).toFixed(2),
        montoSugerido,
        moneda: opts.moneda || 'S/',
        tieneBanca
    };
}

/**
 * Calcula EV y stake recomendado para un ticket combinado completo (2 a 4 patas).
 * Verifica la rentabilidad conjunta tras el efecto multiplicativo de las cuotas.
 */
function calcularStakeCombo(patas = [], opts = {}) {
    if (!Array.isArray(patas) || !patas.length) return null;

    let prodRetorno = 1;
    let cuotaTotal = 1;
    let probConjunta = 1;
    let todasConCuota = true;

    for (const op of patas) {
        const j = op?.seleccion?.jugada || op || {};
        const p = U.clamp(Number(j.prob ?? j.probModelo ?? 0.56), 0.30, 0.90);
        const c = Number(j.cuotaMercado ?? j.cuota);
        probConjunta *= p;
        if (Number.isFinite(c) && c > 1.01) {
            cuotaTotal *= c;
            const retLeg = Number.isFinite(Number(j.ev)) ? (1 + Number(j.ev)) : (p * c);
            prodRetorno *= Math.max(0.5, retLeg);
        } else {
            todasConCuota = false;
        }
    }

    const evConjunto = todasConCuota ? +(prodRetorno - 1).toFixed(4) : null;
    const cfgBanca = opts.bancaConfig || obtenerBancaUsuario(opts.dbOverride || null);
    const banca = Number.isFinite(Number(opts.banca)) ? Number(opts.banca) : cfgBanca.monto;
    const moneda = opts.moneda || cfgBanca.moneda || 'S/';

    if (!todasConCuota || !(cuotaTotal > 1.01)) {
        return {
            todasConCuota: false,
            cuotaTotal: null,
            probConjunta: +probConjunta.toFixed(4),
            evConjunto: null,
            stakePct: 0.01,
            stakePctTexto: '1.0 pct',
            montoSugerido: banca ? +(banca * 0.01).toFixed(2) : null,
            moneda,
            tieneBanca: Boolean(banca && banca > 0)
        };
    }

    const res = calcularKellyStake(probConjunta, cuotaTotal, {
        fraccion: patas.length >= 2 ? 0.14 : 0.25,
        maxPct: patas.length >= 2 ? cfgBanca.maxPctCombo : cfgBanca.maxPctSimple,
        minPct: patas.length >= 2 ? 0.005 : 0.01,
        evMin: patas.length >= 2 ? 0.025 : 0.02,
        evOverride: evConjunto,
        banca,
        moneda
    });

    return {
        todasConCuota: true,
        cuotaTotal: +cuotaTotal.toFixed(2),
        probConjunta: +probConjunta.toFixed(4),
        evConjunto,
        ...(res || {
            apto: false,
            stakePct: 0.005,
            stakePctTexto: '0.5 pct',
            montoSugerido: banca ? +(banca * 0.005).toFixed(2) : null,
            moneda,
            tieneBanca: Boolean(banca && banca > 0)
        })
    };
}

function formatearStakeTexto(stakeInfo) {
    if (!stakeInfo) return '';
    const pctTxt = stakeInfo.stakePctTexto || `${((stakeInfo.stakePct || 0.01) * 100).toFixed(1)} pct`;
    if (stakeInfo.tieneBanca && Number.isFinite(Number(stakeInfo.montoSugerido))) {
        const ret = (stakeInfo.cuotaTotal > 1.01)
            ? ` -> Retorno est.: <b>${stakeInfo.moneda} ${(stakeInfo.montoSugerido * stakeInfo.cuotaTotal).toFixed(2)}</b>`
            : '';
        return `💰 <b>Stake sugerido:</b> ${stakeInfo.moneda} ${stakeInfo.montoSugerido.toFixed(2)} (${pctTxt})${ret}`;
    }
    const refTxt = (stakeInfo.cuotaTotal > 1.01)
        ? ` (ref. S/ 10 -> S/ ${(10 * stakeInfo.cuotaTotal).toFixed(2)})`
        : '';
    return `💰 <b>Stake sugerido:</b> ${pctTxt} de tu banca${refTxt} <i>· /banca &lt;monto&gt;</i>`;
}

module.exports = {
    BANCA_DEFAULT,
    obtenerBancaUsuario,
    guardarBancaUsuario,
    procesarComandoBanca,
    probsSinVigPar,
    probsSinVig1X2,
    calcularKellyStake,
    calcularStakeCombo,
    formatearStakeTexto
};
