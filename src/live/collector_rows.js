// @ts-check
'use strict';

/**
 * Constructores puros de filas de partidos, snapshots, mercados y filtros de
 * calidad/evaluación para el collector en vivo.
 */

const { snapshotId } = require('../db/db');

/** @returns {string} */
function nowIso() {
    return new Date().toISOString();
}

/**
 * @param {unknown} v
 * @returns {number | null}
 */
function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * @param {string | number | Date} date
 * @returns {string}
 */
function cleanIso(date) {
    try {
        return new Date(date).toISOString();
    } catch (_) {
        return nowIso();
    }
}

/**
 * @param {string | number | Date} kickoffUtc
 * @returns {string}
 */
function seasonFor(kickoffUtc) {
    const d = new Date(kickoffUtc);
    const y = d.getUTCFullYear();
    const start = d.getUTCMonth() >= 6 ? y : y - 1;
    return `${start}/${String(start + 1).slice(-2)}`;
}

/**
 * @param {any} info
 * @returns {boolean}
 */
function isHT(info) {
    return /HT|Halftime|Half-time|Descanso|Entretiempo/i.test(String(info?.estado || ''))
        || (Number(info?.minuto) === 45 && /HT|Half/i.test(String(info?.estado || '')));
}

/**
 * @param {any} info
 * @returns {boolean}
 */
function isAbandoned(info) {
    return /abandon|postpon|cancel|suspend/i.test(String(info?.estado || ''));
}

/**
 * @param {any} info
 * @returns {boolean}
 */
function isET(info) {
    return /\b(AET|ET|Pens|Penalties|Shootout)\b/i.test(String(info?.estado || ''));
}

/**
 * @param {any} info
 * @returns {'FT' | 'HT' | '1H' | '2H'}
 */
function periodFor(info) {
    if (info?.esFinal) return 'FT';
    if (isHT(info)) return 'HT';
    return Number(info?.minuto) <= 45 ? '1H' : '2H';
}

/**
 * @param {any} info
 * @returns {number}
 */
function minuteFor(info) {
    if (info?.esFinal) return 90;
    if (isHT(info)) return 45;
    return Math.max(0, Number(info?.minuto) || 0);
}

/**
 * @param {any} info
 * @returns {'abandoned' | 'ft' | 'ht' | 'live'}
 */
function statusFor(info) {
    if (isAbandoned(info)) return 'abandoned';
    if (info?.esFinal) return 'ft';
    if (isHT(info)) return 'ht';
    return 'live';
}

/**
 * @param {any} ev
 * @returns {number | null}
 */
function eventMinute(ev) {
    const m = String(ev?.min || '').match(/(\d+)/);
    return m ? Number(m[1]) : null;
}

/**
 * Primer minuto de gol real (null = sin goles todavía).
 * @param {any} info
 * @returns {number | null}
 */
function firstGoalMinuteFromInfo(info) {
    /** @type {number | null} */
    let best = null;
    for (const ev of (info?.eventosClave || [])) {
        if (!ev?.gol) continue;
        const m = num(ev.minuto) ?? eventMinute(ev);
        if (m === null || m <= 0) continue;
        if (best === null || m < best) best = m;
    }
    return best;
}

/**
 * Último timestamp UTC de un evento que cumpla el predicado.
 * @param {any} info
 * @param {(ev: any) => boolean} predicate
 * @returns {string | null}
 */
function lastEventTsFromInfo(info, predicate) {
    /** @type {number | null} */
    let best = null;
    const currentMinute = num(info?.minuto);
    for (const ev of (info?.eventosClave || [])) {
        if (!predicate(ev)) continue;
        const m = num(ev.minuto) ?? eventMinute(ev);
        if (currentMinute !== null && m !== null && m > currentMinute) continue;
        const ts = Date.parse(String(ev.ts_utc || ''));
        if (!Number.isFinite(ts)) continue;
        if (best === null || ts > best) best = ts;
    }
    return best !== null ? new Date(best).toISOString() : null;
}

/**
 * @param {any} info
 */
function openOddsFromInfo(info) {
    const a = info?.cuotas?.apertura || null;
    if (!a) {
        return {
            open_home: null, open_draw: null, open_away: null,
            open_over: null, open_under: null, open_line: null,
            open_bookmaker: null, open_captured_at: null
        };
    }
    return {
        open_home: num(a.H),
        open_draw: num(a.D),
        open_away: num(a.A),
        open_over: num(a.Over),
        open_under: num(a.Under),
        open_line: num(info?.cuotas?.lineaTotales),
        open_bookmaker: info?.cuotas?.proveedor || null,
        open_captured_at: info?.cuotas?.capturadoEn || nowIso()
    };
}

/**
 * @param {any} info
 * @param {any} [event]
 */
function matchRowFromInfo(info, event) {
    const kickoff = event?.fecha ? cleanIso(event.fecha) : nowIso();
    const status = statusFor(info);
    // Backfill de HT desde ESPN linescores[0] (real). Vale desde el 2T y al FT.
    const lsHome = num(info?.htLocal);
    const lsAway = num(info?.htVisitante);
    const tieneLineScore = lsHome !== null && lsAway !== null
        && (info?.esFinal || isHT(info) || (num(info?.minuto) ?? 0) > 45);
    const ht = tieneLineScore
        ? { home: lsHome, away: lsAway }
        : (isHT(info) ? { home: num(info?.local?.goles) ?? 0, away: num(info?.visitante?.goles) ?? 0 } : { home: null, away: null });
    const ft = info?.esFinal ? { home: num(info?.local?.goles) ?? 0, away: num(info?.visitante?.goles) ?? 0 } : { home: null, away: null };
    const ft90 = info?.esFinal && !isET(info) ? ft : { home: null, away: null };
    return {
        match_id: String(info.partidoId),
        league_id: String(info.ligaId || event?.ligaId || 'soccer'),
        league_name: info.ligaNombre || event?.ligaNombre || null,
        season: seasonFor(kickoff),
        kickoff_utc: kickoff,
        home_team: info?.local?.nombre || event?.local?.nombre || 'Local',
        away_team: info?.visitante?.nombre || event?.visitante?.nombre || 'Visitante',
        status,
        ht_home: ht.home,
        ht_away: ht.away,
        ft90_home: ft90.home,
        ft90_away: ft90.away,
        ft_home: ft.home,
        ft_away: ft.away,
        first_goal_minute: firstGoalMinuteFromInfo(info),
        ...openOddsFromInfo(info),
        last_snapshot_at: nowIso(),
        closed_at: info?.esFinal || status === 'abandoned' ? nowIso() : null,
        coverage_json: null,
        created_at: nowIso()
    };
}

/**
 * @param {any} info
 * @param {any} match
 */
function snapshotRowFromInfo(info, match) {
    const capturedAt = nowIso();
    const period = periodFor(info);
    const minute = minuteFor(info);
    const status = statusFor(info);
    const sl = info.statsL || {};
    const sv = info.statsV || {};
    const cv = info.contextoVivo || {};
    const tieneComentario = Boolean(cv.tieneComentario);
    // Sin telemetría, los contadores de boxscore de ESPN quedan en 0 por
    // defecto; no deben interpretarse como datos reales.
    const tel = info?.telemetriaDisponible !== false;
    const scoreHome = num(info?.local?.goles) ?? 0;
    const scoreAway = num(info?.visitante?.goles) ?? 0;

    // Señales ESPN que antes se descartaban. Solo se consideran válidas si
    // hubo commentary: sin él, los contadores quedan en 0 pero no informan.
    /** @param {'home' | 'away'} side */
    const espnSide = (side) => {
        const stats = side === 'home' ? sl : sv;
        /**
         * @param {string} homeKey
         * @param {string} awayKey
         */
        const pick = (homeKey, awayKey) => num(side === 'home' ? cv[homeKey] : cv[awayKey]);
        const boxDirect = num(stats.shotsInsideBox);
        // Foto ESPN-only tomada por espn_cliente antes de fusionar 365Scores.
        // Si existe, espn_shots_in_box_* conserva la estimación de ESPN aunque
        // stats.shotsInsideBox ya traiga el dato directo de 365Scores.
        const tieneFotoEspn = Object.prototype.hasOwnProperty.call(stats, 'espnShotsInsideBox');
        const espnPreBox = tieneFotoEspn ? num(stats.espnShotsInsideBox) : null;
        const boxFromText = tieneComentario
            ? (pick('ocasionClaraL', 'ocasionClaraV') ?? 0) + (pick('tirosAreaL', 'tirosAreaV') ?? 0)
            : null;
        // ESPN ya incrementa ocasionClara al detectar palo o penal errado;
        // sumarlos otra vez duplicaría la señal.
        const bigFromText = tieneComentario
            ? (pick('ocasionClaraL', 'ocasionClaraV') ?? 0)
            : null;
        return {
            xgText: tieneComentario ? pick('xgShotL', 'xgShotV') : null,
            shotsInBox: tieneFotoEspn ? espnPreBox : (boxFromText !== null ? boxFromText : boxDirect),
            bigChances: bigFromText
        };
    };
    const espnHome = espnSide('home');
    const espnAway = espnSide('away');

    return {
        snapshot_id: snapshotId(match.match_id, period, minute),
        match_id: match.match_id,
        league_id: match.league_id,
        league_name: match.league_name,
        season: match.season,
        kickoff_utc: match.kickoff_utc,
        captured_at_utc: capturedAt,
        source_ts_utc: capturedAt,
        period,
        minute,
        is_final: info.esFinal ? 1 : 0,
        status,
        score_home: scoreHome,
        score_away: scoreAway,
        red_home: num(info?.local?.rojas) ?? num(sl.redCards) ?? 0,
        red_away: num(info?.visitante?.rojas) ?? num(sv.redCards) ?? 0,
        last_goal_ts_utc: lastEventTsFromInfo(info, ev => Boolean(ev?.gol)),
        last_red_ts_utc: lastEventTsFromInfo(info, ev => /red/i.test(String(ev?.tipo || ''))),

        // xG/xGOT directos de 365Scores cuando el enriquecimiento los trajo;
        // NULL honesto cuando no vienen (nunca 0 inventado). La estimación
        // ESPN por texto sigue en espn_xg_text_* para comparar.
        xg_home: num(sl.xg),
        xg_away: num(sv.xg),
        xgot_home: num(sl.xgot),
        xgot_away: num(sv.xgot),
        shots_home: tel ? num(sl.totalShots) : null,
        shots_away: tel ? num(sv.totalShots) : null,
        sot_home: tel ? num(sl.shotsOnTarget) : null,
        sot_away: tel ? num(sv.shotsOnTarget) : null,
        shots_in_box_home: tel ? (num(sl.shotsInsideBox) ?? espnHome.shotsInBox) : null,
        shots_in_box_away: tel ? (num(sv.shotsInsideBox) ?? espnAway.shotsInBox) : null,
        big_chances_home: tel ? (num(sl.bigChances) ?? espnHome.bigChances) : null,
        big_chances_away: tel ? (num(sv.bigChances) ?? espnAway.bigChances) : null,
        big_chances_missed_home: num(sl.bigChancesMissed),
        big_chances_missed_away: num(sv.bigChancesMissed),
        touches_box_home: null,
        touches_box_away: null,
        corners_home: tel ? num(sl.wonCorners) : null,
        corners_away: tel ? num(sv.wonCorners) : null,
        // Honesto: si ESPN/5Dollar no publican posesión, queda NULL.
        possession_home: num(sl.possessionPct),
        possession_away: num(sv.possessionPct),
        // 5Dollar sí publica dangerous_attacks; ESPN las deja en 0.
        dangerous_attacks_home: tel ? num(sl.dangerousAttacks) : null,
        dangerous_attacks_away: tel ? num(sv.dangerousAttacks) : null,
        espn_xg_text_home: espnHome.xgText,
        espn_xg_text_away: espnAway.xgText,
        espn_shots_in_box_home: espnHome.shotsInBox,
        espn_shots_in_box_away: espnAway.shotsInBox,
        espn_big_chances_home: espnHome.bigChances,
        espn_big_chances_away: espnAway.bigChances,

        delta_window_min: null,
        delta_baseline_snapshot_id: null,
        delta_quality: 'missing',
        delta_xg_home_10: null,
        delta_xg_away_10: null,
        delta_xgot_home_10: null,
        delta_xgot_away_10: null,
        delta_shots_home_10: null,
        delta_shots_away_10: null,
        delta_shots_in_box_home_10: null,
        delta_shots_in_box_away_10: null,
        delta_touches_box_home_10: null,
        delta_touches_box_away_10: null,
        delta_sot_home_10: null,
        delta_sot_away_10: null,
        delta_big_chances_home_10: null,
        delta_big_chances_away_10: null,
        delta_corners_home_10: null,
        delta_corners_away_10: null,
        delta_espn_xg_text_home_10: null,
        delta_espn_xg_text_away_10: null,
        delta_espn_shots_in_box_home_10: null,
        delta_espn_shots_in_box_away_10: null,
        delta_espn_big_chances_home_10: null,
        delta_espn_big_chances_away_10: null,
        delta_dangerous_attacks_home_10: null,
        delta_dangerous_attacks_away_10: null,
        pressure_home: null,
        pressure_away: null,
        pressure_source: null,
        pressure_source_home: null,
        pressure_source_away: null,
        telemetria_disponible: tel ? 1 : 0,
        data_quality: 'missing',
        raw_json: null,
        created_at: capturedAt
    };
}

/**
 * @param {any[]} rows
 * @param {string} capturedAt
 */
function pickBaseline(rows, capturedAt) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const target = Date.parse(capturedAt) - 10 * 60 * 1000;
    return rows
        .slice()
        .sort((a, b) => Math.abs(Date.parse(a.captured_at_utc) - target) - Math.abs(Date.parse(b.captured_at_utc) - target))[0];
}

/**
 * Calidad dentro del esquema histórico complete|partial|missing.
 * Para complete exige marcador, minuto, tiros al arco y ataques peligrosos o
 * el paquete completo de estadísticas ESPN; pressure_source solo conserva
 * evidencia parcial cuando ese mínimo no se cumple.
 * @param {any} snapshot
 * @returns {'complete' | 'partial' | 'missing'}
 */
function qualityFor(snapshot) {
    const src = snapshot.pressure_source;
    /** @param {unknown} value */
    const hasNumber = value => value !== null && value !== undefined
        && Number.isFinite(Number(value));
    const hasScoreAndMinute = hasNumber(snapshot.score_home)
        && hasNumber(snapshot.score_away) && hasNumber(snapshot.minute);
    const hasSot = hasNumber(snapshot.sot_home) && hasNumber(snapshot.sot_away);
    const hasDanger = hasNumber(snapshot.dangerous_attacks_home)
        && hasNumber(snapshot.dangerous_attacks_away);
    const hasEspnBundle = [
        snapshot.shots_home, snapshot.shots_away,
        snapshot.possession_home, snapshot.possession_away,
        snapshot.corners_home, snapshot.corners_away
    ].every(hasNumber);
    if (hasScoreAndMinute && hasSot && (hasDanger || hasEspnBundle)) return 'complete';
    if (src === 'espn_fallback_text' || src === 'espn_fallback') return 'partial';
    const hasStats = [
        snapshot.shots_home, snapshot.shots_away,
        snapshot.sot_home, snapshot.sot_away,
        snapshot.corners_home, snapshot.corners_away,
        snapshot.shots_in_box_home, snapshot.shots_in_box_away
    ].some(v => Number.isFinite(v));
    return hasStats ? 'partial' : 'missing';
}

/**
 * @param {any} evaluation
 * @returns {boolean}
 */
function validEvaluation(evaluation) {
    if (!evaluation) return false;
    // Los diagnósticos con p_model=0.5 no son predicciones: no deben poblar
    // model_predictions en cada tick.
    if (evaluation.is_diagnostic) return false;
    const p = Number(evaluation.p_model);
    return Number.isFinite(p) && p > 0 && p <= 1
        && ['ALERTA', 'NO_ALERTA'].includes(evaluation.verdict);
}

/**
 * @param {any} snapshot
 * @returns {string[]}
 */
function missingLiveFields(snapshot) {
    const missing = [];
    /**
     * @param {unknown} a
     * @param {unknown} b
     */
    const has = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined;
    if (!has(snapshot.sot_home, snapshot.sot_away)) missing.push('tiros al arco');
    if (!has(snapshot.dangerous_attacks_home, snapshot.dangerous_attacks_away)) {
        missing.push('ataques peligrosos');
    }
    if (![snapshot.delta_sot_home_10, snapshot.delta_sot_away_10,
        snapshot.delta_dangerous_attacks_home_10, snapshot.delta_dangerous_attacks_away_10]
        .some(value => value !== null && value !== undefined && Number.isFinite(Number(value)))) {
        missing.push('ritmo de los últimos 10 min');
    }
    return missing;
}

/**
 * @param {string} marketKey
 * @param {string} selection
 * @param {number | string} line
 * @returns {string}
 */
function marketPriceKey(marketKey, selection, line) {
    return `${marketKey}|${String(selection).toLowerCase()}|${Number(line)}`;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function cleanBookmaker(value) {
    return String(value || '').trim().split(/[|@]/, 1)[0].trim() || null;
}

/**
 * @param {unknown} price
 * @param {unknown} pModel
 * @returns {number | null}
 */
function edgePct(price, pModel) {
    const priceNum = num(price);
    const p = num(pModel);
    if (priceNum === null || p === null) return null;
    return Number(((priceNum * p - 1) * 100).toFixed(2));
}

/**
 * Edge mínimo (%) exigido para crear/entregar una alerta: solo EV positivo.
 * Se lee de `LA_MIN_ALERT_EDGE_PCT`; cualquier valor no finito usa el default
 * histórico de la política actual: 2.0%.
 * @param {NodeJS.ProcessEnv | Record<string, unknown>} [env]
 * @returns {number}
 */
function minAlertEdgePct(env = process.env) {
    const parsed = num(env?.LA_MIN_ALERT_EDGE_PCT);
    return parsed !== null ? parsed : 2.0;
}

/**
 * Techo de edge (%) para alertas en vivo: un edge por encima de este valor
 * contra casas reales casi siempre indica cuota desfasada, suspendida o de
 * otro período (1T infiltrada como FT, etc.). Se lee de
 * `LA_MAX_ALERT_EDGE_PCT`; default 25.0%.
 * @param {NodeJS.ProcessEnv | Record<string, unknown>} [env]
 * @returns {number}
 */
function maxAlertEdgePct(env = process.env) {
    const parsed = num(env?.LA_MAX_ALERT_EDGE_PCT);
    return parsed !== null ? parsed : 25.0;
}

/** Minuto minimo para emitir alertas en vivo. LA_MIN_ALERT_MINUTE, default 15. */
function minAlertMinute(env = process.env) {
    const parsed = num(env?.LA_MIN_ALERT_MINUTE);
    return parsed !== null && parsed >= 0 ? parsed : 15;
}

/** Cuota minima para alertas en vivo. LA_MIN_ALERT_ODDS, default 1.45. */
function minAlertOdds(env = process.env) {
    const parsed = num(env?.LA_MIN_ALERT_ODDS);
    return parsed !== null && parsed > 1 ? parsed : 1.45;
}

/**
 * Kelly fraccionario (¼ por defecto) con tope de stake. Informativo:
 * se registra en context_json sin alterar columnas de DB.
 * @param {unknown} probability
 * @param {unknown} decimalOdds
 * @param {{ fraction?: number, maxStake?: number }} [opts]
 * @returns {number | null} fracción de bankroll (0 si EV ≤ 0), null si p∉(0,1) u odds ≤ 1
 */
function fractionalKelly(probability, decimalOdds, { fraction = 0.25, maxStake = 0.03 } = {}) {
    const p = num(probability);
    const o = num(decimalOdds);
    if (p === null || o === null || !(p > 0 && p < 1) || !(o > 1)) return null;
    const raw = ((p * o) - 1) / (o - 1);
    if (raw <= 0) return 0;
    return Number(Math.min(maxStake, raw * fraction).toFixed(4));
}

/**
 * Extrae SOLO las líneas exactas que pide el modelo desde 5Dollar puro:
 *  - M1: total actual + 0.5
 *  - M2: 0.5 estricto en goal_line_half
 * Cada fila lleva el bookmaker real de la casa que publicó esa línea.
 * Si falta la línea exacta o el bookmaker, no se escribe nada (nunca interpolación).
 * @param {any} snapshot
 * @param {any} info
 * @returns {any[]}
 */
function buildMarketRows(snapshot, info) {
    const live = info?.cuotas?.live;
    const rows = [];
    const capturedAt = snapshot.captured_at_utc || nowIso();
    const markets = Array.isArray(info?.cuotas?.markets) ? info.cuotas.markets : [];
    for (const market of markets) {
        const sourceBookmaker = String(market.bookmaker || '').trim();
        if (!sourceBookmaker) continue;
        const line = num(market.line) ?? 0;
        const phase = String(market.phase || 'unknown');
        const uniqueBookmaker = `${sourceBookmaker}@${phase}:${line}`;
        const price = num(market.price);
        rows.push({
            snapshot_id: snapshot.snapshot_id,
            match_id: snapshot.match_id,
            market_key: market.market_key,
            selection: market.selection,
            line,
            price,
            bookmaker: uniqueBookmaker,
            source_bookmaker: sourceBookmaker,
            market_phase: phase,
            derived: market.derived ? 1 : 0,
            suspended: 0,
            implied_prob: price !== null && price > 1 ? Number((1 / price).toFixed(6)) : null,
            source_ts_utc: info?.cuotas?.capturadoEn || capturedAt
        });
    }

    const total = (num(snapshot.score_home) ?? 0) + (num(snapshot.score_away) ?? 0);
    for (const market of markets) {
        if (market.phase !== 'inplay' || market.market_key !== 'OVER_UNDER') continue;
        const line = num(market.line);
        if (line !== total + 1.5) continue;
        const alias = 'OVER_CURRENT_PLUS_1_5';
        const sourceBookmaker = String(market.bookmaker || '').trim();
        if (!sourceBookmaker) continue;
        const price = num(market.price);
        rows.push({
            snapshot_id: snapshot.snapshot_id,
            match_id: snapshot.match_id,
            market_key: alias,
            selection: market.selection,
            line,
            price,
            bookmaker: `${sourceBookmaker}@inplay:${line}`,
            source_bookmaker: sourceBookmaker,
            market_phase: 'inplay',
            derived: 0,
            suspended: 0,
            implied_prob: price !== null && price > 1 ? Number((1 / price).toFixed(6)) : null,
            source_ts_utc: info?.cuotas?.capturadoEn || capturedAt
        });
    }
    if (!live) return rows;
    /**
     * @param {string} marketKey
     * @param {number} keyLine
     * @param {any} entry
     */
    const pushLine = (marketKey, keyLine, entry) => {
        if (!entry || typeof entry !== 'object') return;
        const bookmaker = String(entry.bookmaker || '').trim();
        if (!bookmaker) return;
        const lineNum = Number(keyLine);
        for (const selection of ['over', 'under']) {
            const price = num(entry[selection === 'over' ? 'Over' : 'Under']);
            if (price === null) continue;
            rows.push({
                snapshot_id: snapshot.snapshot_id,
                match_id: snapshot.match_id,
                market_key: marketKey,
                selection,
                line: lineNum,
                price,
                bookmaker,
                source_bookmaker: bookmaker,
                market_phase: 'inplay',
                derived: 0,
                suspended: 0,
                implied_prob: price > 1 ? Number((1 / price).toFixed(6)) : null,
                source_ts_utc: info?.cuotas?.capturadoEn || capturedAt
            });
        }
    };

    const totalActual = (num(snapshot.score_home) ?? 0) + (num(snapshot.score_away) ?? 0);
    const m1Line = totalActual + 0.5;
    const mapaM1 = live.fiveDollarTotalesPorLinea || null;
    if (mapaM1) pushLine('OVER_CURRENT_PLUS_0_5', m1Line, mapaM1[String(m1Line)]);

    const mapaM2 = live.fiveDollarHtTotalesPorLinea || null;
    if (mapaM2 && mapaM2['0.5']) pushLine('HT_UNDER_0_5', 0.5, mapaM2['0.5']);

    const unique = new Map();
    for (const row of rows) {
        unique.set([row.market_key, row.selection, row.line, row.bookmaker].join('|'), row);
    }
    return [...unique.values()];
}

module.exports = {
    nowIso,
    num,
    cleanIso,
    seasonFor,
    isHT,
    isAbandoned,
    isET,
    periodFor,
    minuteFor,
    statusFor,
    eventMinute,
    firstGoalMinuteFromInfo,
    lastEventTsFromInfo,
    openOddsFromInfo,
    matchRowFromInfo,
    snapshotRowFromInfo,
    pickBaseline,
    qualityFor,
    validEvaluation,
    missingLiveFields,
    marketPriceKey,
    cleanBookmaker,
    edgePct,
    minAlertEdgePct,
    maxAlertEdgePct,
    minAlertMinute,
    minAlertOdds,
    fractionalKelly,
    buildMarketRows
};
