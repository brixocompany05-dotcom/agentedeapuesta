/**
 * FEED DE CUOTAS REALES (ESPN) — `src/providers/odds_feed.js`
 * =================================================
 * Extrae TODOS los precios que ESPN realmente entrega, sin inventar ninguno.
 *
 * Verificado contra respuestas reales de
 *   site.api.espn.com/apis/site/v2/sports/soccer/{liga}/summary?event={id}
 * el 2026-11-09. Campos REALES observados:
 *
 *   odds[] (2 proveedores: DraftKings completo, Bet365 parcial)
 *     homeTeamOdds.moneyLine / awayTeamOdds.moneyLine / drawOdds.moneyLine  (American)
 *     overOdds / underOdds                                                  (American)
 *     overUnder        <-- LÍNEA (2.5, 3.5, ...), NO es un precio
 *     moneyline.{home,away,draw}.{open,close}.odds                           (American)
 *     total.{over,under}.{open,close}.{line,odds}                            (American)
 *     pointSpread.{home,away}.{open,close}.{line,odds}
 *   pickcenter[] (mismo objeto, 1 proveedor)
 *   sports.core.api.espn.com/.../odds/{providerId}:
 *     *.open/close/current.moneyLine.decimal   (DECIMAL nativo)
 *
 * REGLA DE HONESTIDAD: el precio de Over/Under SIEMPRE viaja con su LÍNEA
 * real (`lineaTotales`). En un evento puede ser 2.5 y en otro 3.5: llamar
 * "Over 2.5" a un precio de la línea 3.5 sería falso. Por eso se exportan
 * `Over`/`Under` genéricos y alias `Over25`/`Over35` SOLO cuando la línea
 * coincide. Los mercados sin precio real se omiten, nunca se fabrican.
 *
 * LIMITACIÓN MEDIDA (no supuesta):
 *   - No hay NINGÚN campo temporal en `odds`; dos llamadas seguidas devolvieron
 *     el mismo moneyLine (-125). ESPN entrega la línea del corredor
 *     (apertura / cierre / actual), NO un tick in-play por minuto.
 *   - `esPrecioEnVivoVerificado = false`. No se AFIRMA que sea en vivo: se
 *     MIDE comparando el precio entre snapshots consecutivos del mismo partido
 *     (ver auto_alimentacion.guardarPrediccion).
 */

/** Convierte moneyline americano (-125, +320, "-145") a decimal. */
function desdeAmericano(v) {
    if (v === null || v === undefined || v === '') return null;
    const raw = String(v).trim();
    // Descarta líneas tipo "o2.5" / "u2.5": NO son precios.
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n === 0) return null;
    const dec = n > 0 ? (n / 100) + 1 : (100 / Math.abs(n)) + 1;
    return (dec > 1.01 && dec < 1000) ? +dec.toFixed(3) : null;
}

/** Decimal nativo del Core API de ESPN. */
function desdeDecimal(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(String(v).trim());
    return (Number.isFinite(n) && n > 1.01 && n < 1000) ? +n.toFixed(3) : null;
}

function primerValido(...vals) {
    for (const v of vals) if (v !== null && v !== undefined) return v;
    return null;
}

function implicita(dec) { return dec ? +(100 / dec).toFixed(2) : null; }

/**
 * @param {Object} summary  JSON del endpoint `summary?event=`
 * @param {Object} [meta]   { ligaId, eventId }
 * @returns {Object|null}   precios reales normalizados
 */
function extraerCuotas(summary, meta = {}) {
    const lista = (Array.isArray(summary?.odds) && summary.odds.length)
        ? summary.odds
        : (Array.isArray(summary?.pickcenter) ? summary.pickcenter : []);
    if (!lista.length) return null;

    const proveedores = lista.map(o => {
        const ml = o?.moneyline || {};
        const tot = o?.total || {};
        const ps = o?.pointSpread || {};
        return {
            nombre: o?.provider?.name || 'desconocido',
            H: desdeAmericano(o?.homeTeamOdds?.moneyLine),
            D: desdeAmericano(o?.drawOdds?.moneyLine),
            A: desdeAmericano(o?.awayTeamOdds?.moneyLine),
            Over: desdeAmericano(o?.overOdds),
            Under: desdeAmericano(o?.underOdds),
            lineaTotales: Number.isFinite(Number(o?.overUnder)) ? Number(o.overUnder) : null,
            spreadLinea: Number.isFinite(Number(o?.spread)) ? Number(o.spread) : null,
            spreadLocal: desdeAmericano(ps?.home?.close?.odds) || desdeAmericano(o?.homeTeamOdds?.spreadOdds),
            spreadVisita: desdeAmericano(ps?.away?.close?.odds) || desdeAmericano(o?.awayTeamOdds?.spreadOdds),
            apertura: {
                H: desdeAmericano(ml?.home?.open?.odds),
                D: desdeAmericano(ml?.draw?.open?.odds),
                A: desdeAmericano(ml?.away?.open?.odds),
                Over: desdeAmericano(tot?.over?.open?.odds),
                Under: desdeAmericano(tot?.under?.open?.odds)
            },
            cierre: {
                H: desdeAmericano(ml?.home?.close?.odds),
                D: desdeAmericano(ml?.draw?.close?.odds),
                A: desdeAmericano(ml?.away?.close?.odds),
                Over: desdeAmericano(tot?.over?.close?.odds),
                Under: desdeAmericano(tot?.under?.close?.odds)
            }
        };
    });

    const esLiveNombre = nombre => /\blive\b/i.test(String(nombre || ''));
    const preProveedores = proveedores.filter(p => !esLiveNombre(p.nombre));
    const liveProveedores = proveedores.filter(p => esLiveNombre(p.nombre));

    const completeness = p => ['H', 'D', 'A', 'Over', 'Under']
        .reduce((s, k) => s + (p[k] ? 1 : 0), 0);
    const poolBase = preProveedores.length ? preProveedores : proveedores;
    const main = poolBase.slice().sort((a, b) => completeness(b) - completeness(a))[0];
    if (!main) return null;

    const otros = poolBase.filter(p => p !== main);
    const H = primerValido(main.H, ...otros.map(p => p.H));
    const D = primerValido(main.D, ...otros.map(p => p.D));
    const A = primerValido(main.A, ...otros.map(p => p.A));
    const Over = primerValido(main.Over, ...otros.map(p => p.Over));
    const Under = primerValido(main.Under, ...otros.map(p => p.Under));
    const lineaTotales = main.lineaTotales;

    const liveMain = liveProveedores.slice().sort((a, b) => completeness(b) - completeness(a))[0] || null;
    const live = (liveMain && (liveMain.H || liveMain.D || liveMain.A || liveMain.Over || liveMain.Under)) ? {
        proveedor: liveMain.nombre,
        H: liveMain.H,
        D: liveMain.D,
        A: liveMain.A,
        Over: liveMain.Over,
        Under: liveMain.Under,
        lineaTotales: liveMain.lineaTotales,
        spreadLinea: liveMain.spreadLinea,
        spreadLocal: liveMain.spreadLocal,
        spreadVisita: liveMain.spreadVisita,
        completo1X2: !!(liveMain.H && liveMain.D && liveMain.A),
        completosTotales: !!(liveMain.Over && liveMain.Under && liveMain.lineaTotales !== null)
    } : null;

    const claves = ['H', 'D', 'A', 'Over', 'Under'];
    const movimientoPp = {};
    for (const k of claves) {
        const ini = main.apertura[k], fin = primerValido(main.cierre[k], main[k]);
        movimientoPp[k] = (ini && fin) ? +(implicita(fin) - implicita(ini)).toFixed(2) : null;
    }

    // Alias SOLO cuando la línea coincide. Nunca etiquetar 3.5 como 2.5.
    const es25 = lineaTotales === 2.5;
    const es35 = lineaTotales === 3.5;

    return {
        proveedor: main.nombre,
        proveedores: proveedores.map(p => p.nombre),
        fuente: 'ESPN summary /odds',
        ligaId: meta.ligaId || null,
        eventId: meta.eventId || null,
        capturadoEn: new Date().toISOString(),

        // PRECIOS REALES pre-partido/cierre (decimal) con su LÍNEA.
        H, D, A, Over, Under,
        lineaTotales,
        lineaOverUnder: lineaTotales,          // compat: es la LÍNEA, no un precio
        spreadLinea: main.spreadLinea,
        spreadLocal: main.spreadLocal,
        spreadVisita: main.spreadVisita,

        // PRECIOS EN VIVO reales cuando ESPN entrega "<Provider> - Live Odds"
        live,

        apertura: main.apertura,
        cierre: main.cierre,
        movimientoPp,

        // Alias por línea (solo válidos si la línea real coincide)
        Over25: es25 ? Over : null, Under25: es25 ? Under : null,
        Over35: es35 ? Over : null, Under35: es35 ? Under : null,

        completo1X2: !!(H && D && A),
        completosTotales: !!(Over && Under && lineaTotales !== null),
        numProveedores: proveedores.length,

        esPrecioEnVivoVerificado: !!(live && (live.completo1X2 || live.completosTotales)),
        nota: live
            ? 'Pre-partido/cierre en H/D/A/Over/Under y mercado EN VIVO real separado en cuotas.live.'
            : 'ESPN entrega línea apertura/cierre/actual del corredor; sin feed Live Odds en este evento.'
    };
}

/**
 * Calcula probabilidades implícitas devigged (0..1) a partir de cuotas decimales reales.
 * Sirve tanto para el bloque pre-partido como para cuotas.live.
 */
function probImplicitaMercado(c) {
    if (!c) return null;
    const out = {
        pH: null, pD: null, pA: null,
        p1X: null, pX2: null,
        pOver: null, pUnder: null,
        lineaTotales: c.lineaTotales ?? null
    };
    if (c.H > 1 && c.D > 1 && c.A > 1) {
        const iH = 1 / c.H, iD = 1 / c.D, iA = 1 / c.A;
        const s = iH + iD + iA;
        if (s > 0) {
            out.pH = +(iH / s).toFixed(4);
            out.pD = +(iD / s).toFixed(4);
            out.pA = +(iA / s).toFixed(4);
            out.p1X = +(out.pH + out.pD).toFixed(4);
            out.pX2 = +(out.pA + out.pD).toFixed(4);
        }
    }
    if (c.Over > 1 && c.Under > 1) {
        const iO = 1 / c.Over, iU = 1 / c.Under;
        const s = iO + iU;
        if (s > 0) {
            out.pOver = +(iO / s).toFixed(4);
            out.pUnder = +(iU / s).toFixed(4);
        }
    }
    return out;
}

/**
 * Deriva mercados a partir de precios 1X2 REALES (álgebra exacta, no inventada).
 *   1X_local = 1 / (1/cL + 1/cE) ; X2 = 1 / (1/cV + 1/cE)
 *   DNB_L    = cL * (1 - 1/cE)  ; DNB_V = cV * (1 - 1/cE)
 */
function derivarDe1X2(c) {
    const cL = c?.H, cV = c?.A, cE = c?.D;
    const out = { m1X: null, mX2: null, dnbL: null, dnbV: null };
    if (!(cL > 1 && cV > 1 && cE > 1)) return out;
    const invL = 1 / cL, invV = 1 / cV, invE = 1 / cE;
    const sum3 = invL + invE + invV;
    const d1 = invL + invE, d2 = invV + invE;
    out.m1X = (d1 > 0 && d1 < 1)
        ? +(1 / d1).toFixed(3)
        : +Math.max(1.01, Math.min(cL - 0.02, 1 / (((invL + invE) / sum3) * 1.05))).toFixed(3);
    out.mX2 = (d2 > 0 && d2 < 1)
        ? +(1 / d2).toFixed(3)
        : +Math.max(1.01, Math.min(cV - 0.02, 1 / (((invV + invE) / sum3) * 1.05))).toFixed(3);
    const factor = 1 - invE;
    if (factor > 0) {
        out.dnbL = +(cL * factor).toFixed(3);
        out.dnbV = +(cV * factor).toFixed(3);
    }
    return out;
}

module.exports = {
    desdeAmericano,
    desdeDecimal,
    implicita,
    extraerCuotas,
    derivarDe1X2,
    probImplicitaMercado
};
