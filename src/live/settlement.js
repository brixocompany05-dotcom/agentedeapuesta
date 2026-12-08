'use strict';

/**
 * settlement.js — liquidación pura de alertas PAPER.
 * No conoce DB, cuotas ni Telegram. Solo mide won/lost/void.
 */

function _finite(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

/**
 * Devuelve { status, profit_1u }.
 * profit_1u solo se calcula con market_odds numérico > 1:
 *   won  -> (odds - 1) redondeado a 4 decimales
 *   lost -> -1
 *   void/push -> 0
 * Sin cuota válida queda NULL (comportamiento legacy).
 */
function _result(status, marketOdds) {
    const odds = _finite(marketOdds);
    if (odds === null || odds <= 1) return { status, profit_1u: null };
    if (status === 'won') return { status, profit_1u: Number((odds - 1).toFixed(4)) };
    if (status === 'lost') return { status, profit_1u: -1 };
    if (status === 'void' || status === 'push') return { status, profit_1u: 0 };
    return { status, profit_1u: null };
}

/**
 * CLV (Closing Line Value) en %: cuánto mejoró la cuota tomada frente al
 * cierre. Positivo = se batió al cierre (ej. tomada 2.05, cierre 1.88 → +9.04).
 * @returns {number | null} null si alguna cuota no es finita o ≤ 1.
 */
function computeClvPct(takenOdds, closingOdds) {
    const taken = _finite(takenOdds);
    const closing = _finite(closingOdds);
    if (taken === null || closing === null || !(taken > 1) || !(closing > 1)) return null;
    return Number((((taken / closing) - 1) * 100).toFixed(2));
}

function _won(odds) {
    return _result('won', odds);
}

function _loss(odds) {
    return _result('lost', odds);
}

function _void(odds) {
    return _result('void', odds);
}

function liveGoalDelta(marketKey) {
    const key = String(marketKey || '').toUpperCase();
    if (key === 'OVER_CURRENT_PLUS_0_5') return 0.5;
    if (key === 'OVER_CURRENT_PLUS_1_5') return 1.5;
    return null;
}

function liveGoalLineMetadata(marketKey, line, initialGoals) {
    const delta = liveGoalDelta(marketKey);
    if (delta === null) return null;
    const initial = _finite(initialGoals);
    if (initial === null || initial < 0) {
        throw new Error(`${marketKey} settlement requires initialGoals`);
    }
    const absoluteLine = initial + delta;
    const suppliedLine = _finite(line);
    if (suppliedLine !== null && Math.abs(suppliedLine - absoluteLine) > 1e-9) {
        throw new Error(`${marketKey} line ${suppliedLine} is inconsistent with initialGoals + delta (${absoluteLine})`);
    }
    return {
        initial_goals: initial,
        goal_delta: delta,
        absolute_line: absoluteLine
    };
}

/** M1: al menos un gol más sobre el total actual; line = total_alerta + 0.5. */
function settleM1(line, ftHome, ftAway, marketOdds = null) {
    const total = (_finite(ftHome) ?? NaN) + (_finite(ftAway) ?? NaN);
    const l = _finite(line);
    if (!Number.isFinite(total) || l === null) return _void(marketOdds);
    return total > l ? _won(marketOdds) : _loss(marketOdds);
}

/** M2: primer tiempo 0-0. */
function settleM2(htHome, htAway, marketOdds = null) {
    const h = _finite(htHome);
    const a = _finite(htAway);
    if (h === null || a === null) return _void(marketOdds);
    return (h === 0 && a === 0) ? _won(marketOdds) : _loss(marketOdds);
}

/** M3 legacy: el equipo seleccionado marca al menos un gol más. */
function settleM3(selection, line, ftHome, ftAway, marketOdds = null) {
    const goals = selection === 'home' ? _finite(ftHome)
        : selection === 'away' ? _finite(ftAway)
            : null;
    const l = _finite(line);
    if (goals === null || l === null) return _void(marketOdds);
    return goals > l ? _won(marketOdds) : _loss(marketOdds);
}

function settleAbandoned(marketOdds = null) {
    return _void(marketOdds);
}

function settleByMarket(marketKey, selection, line, scores) {
    const odds = _finite(scores?.marketOdds);
    const key = String(marketKey || '').toUpperCase();
    const pick = String(selection || '').toUpperCase();
    const home = _finite(scores?.ft90Home);
    const away = _finite(scores?.ft90Away);
    const total = home === null || away === null ? null : home + away;

    if (marketKey === 'HT_UNDER_0_5') {
        if (pick && pick !== 'UNDER') return _void(odds);
        return settleM2(scores?.htHome, scores?.htAway, odds);
    }
    const liveDelta = liveGoalDelta(key);
    let threshold = _finite(line);
    if (liveDelta !== null) {
        const initialGoals = _finite(scores?.initialGoals)
            ?? (_finite(scores?.scoreHome) !== null && _finite(scores?.scoreAway) !== null
                ? _finite(scores.scoreHome) + _finite(scores.scoreAway)
                : null);
        const metadata = liveGoalLineMetadata(
            key,
            threshold ?? scores?.absoluteLine,
            initialGoals
        );
        if (scores?.goalDelta !== undefined && Math.abs(Number(scores.goalDelta) - metadata.goal_delta) > 1e-9) {
            throw new Error(`${key} goalDelta is inconsistent with the market`);
        }
        if (scores?.absoluteLine !== undefined && scores.absoluteLine !== null
            && Math.abs(Number(scores.absoluteLine) - metadata.absolute_line) > 1e-9) {
            throw new Error(`${key} absoluteLine is inconsistent with initialGoals + delta`);
        }
        threshold = metadata.absolute_line;
    }
    if (threshold === null) threshold = _finite(line);
    if (home === null || away === null) return _void(odds);

    if (key === '1X2') {
        const status = pick === 'HOME' ? (home > away ? 'won' : 'lost')
            : pick === 'DRAW' ? (home === away ? 'won' : 'lost')
                : pick === 'AWAY' ? (home < away ? 'won' : 'lost') : 'void';
        return _result(status, odds);
    }
    if (key === 'DOUBLE_CHANCE') {
        const won = pick === '1X' ? home >= away
            : pick === 'X2' ? away >= home
                : pick === '12' ? home !== away : null;
        return won === null ? _void(odds) : (won ? _won(odds) : _loss(odds));
    }
    if (key === 'DNB' || key === 'DNB_HOME' || key === 'DNB_AWAY') {
        const side = key === 'DNB_HOME' ? 'HOME' : key === 'DNB_AWAY' ? 'AWAY' : pick;
        if (home === away) return { status: 'void', profit_1u: 0 };
        const won = side === 'HOME' ? home > away : side === 'AWAY' ? away > home : null;
        return won === null ? _void(odds) : (won ? _won(odds) : _loss(odds));
    }
    if (key === 'BTTS') {
        const bothScored = home > 0 && away > 0;
        const won = pick === 'YES' ? bothScored : pick === 'NO' ? !bothScored : null;
        return won === null ? _void(odds) : (won ? _won(odds) : _loss(odds));
    }
    if (key === 'OVER_UNDER') {
        if (threshold === null || total === null) return _void(odds);
        if (total === threshold) return _void(odds);
        const won = pick === 'OVER' ? total > threshold
            : pick === 'UNDER' ? total < threshold : null;
        return won === null ? _void(odds) : (won ? _won(odds) : _loss(odds));
    }
    if (liveDelta !== null) {
        if (threshold === null || total === null) return _void(odds);
        if (total === threshold) return _void(odds);
        return pick === 'UNDER'
            ? (total < threshold ? _won(odds) : _loss(odds))
            : (total > threshold ? _won(odds) : _loss(odds));
    }
    if (marketKey === 'TEAM_OVER_CURRENT_PLUS_0_5') {
        return settleM3(selection, line, scores?.ft90Home, scores?.ft90Away, odds);
    }
    return _void(odds);
}

/**
 * Liquida pronosticos prepartido abiertos cuando ESPN confirma el cierre
 * y han pasado al menos dos horas desde el inicio programado.
 */
async function settlePendingPrematchPredictions(conn, options = {}) {
    const database = options.db || require('../db/db');
    const espn = options.espn || require('../providers/espn_cliente');
    const nowMs = typeof options.now === 'function' ? Number(options.now()) : Date.now();
    const minAgeMs = Number.isFinite(Number(options.minAgeMs))
        ? Math.max(0, Number(options.minAgeMs)) : 2 * 60 * 60 * 1000;
    const cutoff = new Date(nowMs - minAgeMs).toISOString();
    let openFound = 0;
    const summary = { checked_matches: 0, settled: 0, deferred: 0, errors: 0 };
    try {
        const predictions = await database.getPendingPrematchPredictions(
            conn,
            cutoff,
            options.limit || 100,
            { localDate: options.localDate }
        );
        openFound = (predictions || []).length;
        const byMatch = new Map();
        for (const prediction of predictions || []) {
            const key = String(prediction.match_id || '');
            if (!key) continue;
            if (!byMatch.has(key)) byMatch.set(key, []);
            byMatch.get(key).push(prediction);
        }

        const orderedMatches = [...byMatch.entries()].sort((a, b) => {
            const kickoffA = Date.parse(a[1][0]?.kickoff_at || '') || 0;
            const kickoffB = Date.parse(b[1][0]?.kickoff_at || '') || 0;
            return kickoffB - kickoffA || String(a[0]).localeCompare(String(b[0]));
        }).slice(0, Math.max(1, Number(options.maxMatches) || 6));
        let nextMatch = 0;
        const worker = async () => {
            while (nextMatch < orderedMatches.length) {
                if (options.deadline && Date.now() > options.deadline) return;
                const [matchId, rows] = orderedMatches[nextMatch++];
                summary.checked_matches++;
                let info;
                try {
                    info = await espn.obtenerResumenEnVivoESPN(matchId, {
                        usarFiveDollar: false,
                        omitirExtrasLentos: true,
                        omitirAlineaciones: true,
                        ...(Number.isFinite(Number(options.timeoutMs)) ? { timeoutMs: Number(options.timeoutMs) } : {})
                    });
                } catch (_) {
                    summary.errors++;
                    continue;
                }
                if (!info) {
                    summary.deferred++;
                    continue;
                }

                const state = String(info.estado || '');
                const abandoned = /abandon|postpon|cancel|suspend/i.test(state);
                const extraTime = /\b(AET|ET|Pens|Penalties|Shootout)\b/i.test(state);
                const home = info.local?.goles === null || info.local?.goles === undefined
                    ? null : Number(info.local.goles);
                const away = info.visitante?.goles === null || info.visitante?.goles === undefined
                    ? null : Number(info.visitante.goles);
                const validScore = Number.isInteger(home) && home >= 0 && Number.isInteger(away) && away >= 0;
                if (!abandoned && (!info.esFinal || (!extraTime && !validScore))) {
                    summary.deferred++;
                    continue;
                }

                for (const prediction of rows) {
                    const result = abandoned || extraTime
                        ? _void(prediction.odds)
                        : settleByMarket(prediction.market, prediction.selection, prediction.line, {
                            ft90Home: home,
                            ft90Away: away,
                            marketOdds: prediction.odds
                        });
                    // CLV prepartido: cuota de cierre real (snapshot_markets
                    // closing; fallback a las markets closing del summary ESPN).
                    // Solo lectura accesoria: cualquier falla deja el CLV en null.
                    let clvArg = null;
                    const takenOdds = _finite(prediction.odds);
                    if (takenOdds !== null && takenOdds > 1 && !abandoned) {
                        let closingOdds = null;
                        if (typeof database.findClosingOddsForPrematch === 'function') {
                            try {
                                closingOdds = _finite(await database.findClosingOddsForPrematch(
                                    conn, prediction.match_id, prediction.market, prediction.selection, prediction.line));
                            } catch (_) {
                                closingOdds = null;
                            }
                        }
                        if (!(closingOdds !== null && closingOdds > 1)) {
                            closingOdds = null;
                            const markets = Array.isArray(info.cuotas?.markets) ? info.cuotas.markets : null;
                            if (markets) {
                                const targetLine = prediction.line === null || prediction.line === undefined
                                    ? 0 : Number(prediction.line);
                                const hit = markets.find(m => {
                                    if (!m || String(m.phase || '') !== 'closing') return false;
                                    const price = _finite(m.price);
                                    if (price === null || !(price > 1)) return false;
                                    return String(m.market_key || '').toUpperCase() === String(prediction.market || '').toUpperCase()
                                        && String(m.selection || '').toLowerCase() === String(prediction.selection || '').toLowerCase()
                                        && Math.abs((_finite(m.line) ?? 0) - targetLine) < 1e-6;
                                });
                                closingOdds = hit ? _finite(hit.price) : null;
                            }
                        }
                        if (closingOdds !== null && closingOdds > 1) {
                            const clvPct = computeClvPct(takenOdds, closingOdds);
                            if (clvPct !== null) clvArg = { closingOdds, clvPct };
                        }
                    }
                    const update = await database.settlePrematchPrediction(
                        conn,
                        prediction.id,
                        result.status,
                        result.profit_1u,
                        new Date(nowMs).toISOString(),
                        clvArg
                    );
                    summary.settled += Number(update?.changes) || 0;
                }
            }
        };
        const concurrency = Math.max(1, Math.min(5, Math.trunc(Number(options.concurrency) || 5)));
        await Promise.all(Array.from({ length: Math.min(concurrency, orderedMatches.length) }, worker));
        return summary;
    } finally {
        const payload = JSON.stringify({
            event: 'prematch_settlement_run',
            open_found: openFound,
            settled: summary.settled
        });
        const logger = options.logger || console;
        if (typeof logger.info === 'function') logger.info(payload);
        else console.log(payload);
    }
}

module.exports = {
    settleM1,
    settleM2,
    settleM3,
    settleAbandoned,
    liveGoalDelta,
    liveGoalLineMetadata,
    computeClvPct,
    settleByMarket,
    settlePendingPrematchPredictions
};
