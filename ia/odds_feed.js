/**
 * FEED DE CUOTAS REALES (ESPN) — `ia/odds_feed.js`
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

    const completeness = p => ['H', 'D', 'A', 'Over', 'Under']
        .reduce((s, k) => s + (p[k] ? 1 : 0), 0);
    const main = proveedores.slice().sort((a, b) => completeness(b) - completeness(a))[0];
    if (!main) return null;

    const otros = proveedores.filter(p => p !== main);
    const H = primerValido(main.H, ...otros.map(p => p.H));
    const D = primerValido(main.D, ...otros.map(p => p.D));
    const A = primerValido(main.A, ...otros.map(p => p.A));
    const Over = primerValido(main.Over, ...otros.map(p => p.Over));
    const Under = primerValido(main.Under, ...otros.map(p => p.Under));
    const lineaTotales = main.lineaTotales;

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

        // PRECIOS REALES (decimal) con su LÍNEA.
        H, D, A, Over, Under,
        lineaTotales,
        lineaOverUnder: lineaTotales,          // compat: es la LÍNEA, no un precio
        spreadLinea: main.spreadLinea,
        spreadLocal: main.spreadLocal,
        spreadVisita: main.spreadVisita,

        apertura: main.apertura,
        cierre: main.cierre,
        movimientoPp,

        // Alias por línea (solo válidos si la línea real coincide)
        Over25: es25 ? Over : null, Under25: es25 ? Under : null,
        Over35: es35 ? Over : null, Under35: es35 ? Under : null,

        completo1X2: !!(H && D && A),
        completosTotales: !!(Over && Under && lineaTotales !== null),
        numProveedores: proveedores.length,

        esPrecioEnVivoVerificado: false,
        nota: 'ESPN entrega línea apertura/cierre/actual del corredor, no ticks por minuto. ' +
              'El precio Over/Under corresponde a lineaTotales (2.5, 3.5, ...). ' +
              'Los mercados sin precio real (BTTS, otras líneas) se omiten.'
    };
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
    const d1 = invL + invE, d2 = invV + invE;
    if (d1 > 0 && d1 < 1) out.m1X = +(1 / d1).toFixed(3);
    if (d2 > 0 && d2 < 1) out.mX2 = +(1 / d2).toFixed(3);
    const factor = 1 - invE;
    if (factor > 0) {
        out.dnbL = +(cL * factor).toFixed(3);
        out.dnbV = +(cV * factor).toFixed(3);
    }
    return out;
}

module.exports = { desdeAmericano, desdeDecimal, implicita, extraerCuotas, derivarDe1X2 };
