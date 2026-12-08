#!/usr/bin/env node
'use strict';

// Carga local; las variables del entorno del sistema tienen prioridad.
// En tests nunca se carga .env: si existiera LA_TURSO_* local, la suite
// escribiría en la base real en lugar de los SQLite temporales.
if (!process.env.NODE_TEST_CONTEXT) require('../db/env').loadEnv();

/**
 * Collector de contexto y presión en vivo.
 *
 * Aislamiento:
 *  - solo escribe en la base LA_*
 *  - no importa ni modifica componentes externos al sistema LA_*
 *  - reutiliza ESPN + 5DollarFootballAPI en modo lectura para stats/cuotas
 *  - no envía Telegram salvo LA_DRY_RUN=0 con credenciales LA_*
 *
 * Uso:
 *   node src/live/collector.js --once
 *   node src/live/collector.js --loop
 *   LA_ENABLED=0 node src/live/collector.js --once   # kill switch
 */

const crypto = require('crypto');

const db = require('../db/db');
const metrics = require('./metrics');
const alerts = require('./alerts');
const ESPN = require('../providers/espn_cliente');
const { estimatePrematch } = require('../engine/prematch_model');
const { estimateLive } = require('../engine/live_model');
const { buildVerdict } = require('../engine/verdict');
const { applyAiLambdaAdjustment, evaluateLiveMatchAI } = require('../engine/ai_context');
const { loadMlCalibration, applyMlCalibrationToVerdict } = require('../engine/ml_calibration');
const { liveGoalLineMetadata, settlePendingPrematchPredictions } = require('./settlement');
const {
    nowIso,
    num,
    isHT,
    isET,
    periodFor,
    minuteFor,
    statusFor,
    eventMinute,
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
} = require('./collector_rows');

const P1 = new Set([
    'eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1',
    'uefa.champions', 'uefa.europa', 'uefa.europa.conf'
]);
const P2 = new Set([
    'ned.1', 'por.1', 'eng.2',
    'bra.1', 'arg.1', 'mex.1', 'usa.1', 'col.1', 'chi.1',
    'conmebol.libertadores', 'conmebol.sudamericana',
    'bel.1', 'tur.1', 'sco.1'
]);

const MAX_HOT = Math.max(1, Math.min(4, Number(process.env.LA_MAX_HOT || 4)));
const MAX_WARM = Math.max(0, Math.min(6, Number(process.env.LA_MAX_WARM || 4)));
const MAX_PENDING = 6;
const LEAGUE_NAMES = {
    'eng.1': 'Premier League', 'esp.1': 'LaLiga', 'ita.1': 'Serie A',
    'ger.1': 'Bundesliga', 'fra.1': 'Ligue 1',
    'uefa.champions': 'UEFA Champions League', 'uefa.europa': 'UEFA Europa League',
    'uefa.europa.conf': 'UEFA Conference League',
    'ned.1': 'Eredivisie', 'por.1': 'Primeira Liga', 'eng.2': 'Championship',
    'bra.1': 'Brasileirao', 'arg.1': 'Liga Profesional', 'mex.1': 'Liga MX',
    'usa.1': 'MLS', 'col.1': 'Primera A', 'chi.1': 'Primera Division',
    'conmebol.libertadores': 'Libertadores', 'conmebol.sudamericana': 'Sudamericana',
    'bel.1': 'Jupiler Pro League', 'tur.1': 'Super Lig', 'sco.1': 'Scottish Premiership'
};

// El scoreboard global de ESPN puede devolver el slug de temporada
// (`2026-27-italian-serie-a`) en vez del ID canónico (`ita.1`). Estas reglas
// cubren todas las ligas de P1/P2; el fallback por liga sigue siendo la fuente
// autoritativa cuando el slug no alcanza (ej. `regular-season`).
const LEAGUE_SLUG_RULES = [
    [/^(?:uefa-)?champions-league$/, 'uefa.champions'],
    [/^(?:uefa-)?europa-conference-league$|^uefa-europa-conference$/, 'uefa.europa.conf'],
    [/^(?:uefa-)?europa-league$/, 'uefa.europa'],
    [/^(?:english-)?premier-league$/, 'eng.1'],
    [/^(?:spanish-)?laliga$/, 'esp.1'],
    [/^(?:italian-)?serie-a$/, 'ita.1'],
    [/^(?:german-)?bundesliga$/, 'ger.1'],
    [/^(?:french-)?ligue-1$/, 'fra.1'],
    [/^(?:dutch-)?eredivisie$/, 'ned.1'],
    [/^(?:portuguese-)?primeira-liga$/, 'por.1'],
    [/^(?:english-)?(?:league-)?championship$/, 'eng.2'],
    [/^(?:brazilian|brazil)-serie-a$|^brasileirao$/, 'bra.1'],
    [/^(?:argentine|argentina)-liga-profesional$|^liga-profesional$/, 'arg.1'],
    [/^(?:mexican-)?liga-mx$/, 'mex.1'],
    [/^major-league-soccer$|^mls$/, 'usa.1'],
    [/^(?:colombian-)?primera-a$/, 'col.1'],
    [/^(?:chilean-)?primera-division$/, 'chi.1'],
    [/^(?:copa-)?libertadores$/, 'conmebol.libertadores'],
    [/^(?:copa-)?sudamericana$/, 'conmebol.sudamericana'],
    [/^(?:belgian|jupiler)-pro-league$/, 'bel.1'],
    [/^(?:turkish-)?super-lig$/, 'tur.1'],
    [/^scottish-premiership$/, 'sco.1']
];

function canonicalLeagueId(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return null;
    if (P1.has(raw) || P2.has(raw)) return raw;
    const slug = raw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/^\d{4}(?:-\d{2})?-/, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    for (const [re, id] of LEAGUE_SLUG_RULES) {
        if (re.test(slug)) return id;
    }
    return null;
}

function canonicalizeEventLeague(ev) {
    if (!ev || typeof ev !== 'object') return ev;
    const canonical = canonicalLeagueId(ev.ligaId)
        || canonicalLeagueId(ev.league?.slug)
        || canonicalLeagueId(ev.season?.slug);
    if (!canonical) return ev;
    const friendly = LEAGUE_NAMES[canonical];
    if (canonical === ev.ligaId && (!friendly || !ev.ligaNombre || ev.ligaNombre === friendly)) {
        return ev;
    }
    return {
        ...ev,
        ligaId: canonical,
        ligaNombre: friendly || ev.ligaNombre || canonical
    };
}

/**
 * Combina global + fallback por id. Gana la liga de mejor prioridad (menor
 * número); en empate gana el endpoint específico de liga (sourceRank 1),
 * porque trae el slug canónico aunque el global venga con slug de temporada.
 */
function mergeLiveCandidates(baseEvents, fallbackEvents) {
    const merged = new Map();
    const add = (ev, sourceRank) => {
        if (!ev?.id) return;
        const canonical = canonicalizeEventLeague(ev);
        const id = String(canonical.id);
        const prio = priorityOf(canonical.ligaId);
        const current = merged.get(id);
        if (!current
            || prio < current.prio
            || (prio === current.prio && sourceRank > current.sourceRank)) {
            merged.set(id, { ev: canonical, prio, sourceRank });
        }
    };
    (Array.isArray(baseEvents) ? baseEvents : []).forEach(ev => add(ev, 0));
    (Array.isArray(fallbackEvents) ? fallbackEvents : []).forEach(ev => add(ev, 1));
    return [...merged.values()].map(x => x.ev);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function priorityOf(ligaId) {
    const id = canonicalLeagueId(ligaId) || String(ligaId || '').toLowerCase();
    if (P1.has(id)) return 1;
    if (P2.has(id)) return 2;
    return 99;
}
function excludedLeagueIds() {
    return new Set(
        String(process.env.LA_EXCLUDED_LEAGUES || '')
            .split(',')
            .map(s => s.trim().toLowerCase())
            .filter(Boolean)
    );
}

function isExcluded(info) {
    const raw = String(info?.ligaId || '').toLowerCase();
    const canonical = canonicalLeagueId(raw);
    const excluded = excludedLeagueIds();
    if ((canonical && excluded.has(canonical)) || (raw && excluded.has(raw))) return true;
    const s = `${canonical || raw} ${info?.ligaNombre || ''}`;
    return /(u1[5-9]|u2[0-3]|youth|juvenil|reserve|reservas|premier league 2|friendly|amistoso|universit)/i.test(s);
}

function eventMinuteValue(ev) {
    const direct = Number(ev?.minuto);
    if (Number.isFinite(direct) && direct > 0) return direct;
    try {
        return Number(ESPN.parsearMinuto?.(ev?.estado)?.minuto) || 0;
    } catch (_) {
        return 0;
    }
}

/**
 * Captura temprana de baseline (10'–19', 0-0, 1H): solo estado/stats.
 * Así a los 20' ya hay baseline de 10'.
 */
function selectWarmCandidates(list, hotIds = new Set(), limit = MAX_WARM) {
    return (Array.isArray(list) ? list : [])
        .filter(ev => {
            if (hotIds.has(String(ev?.id))) return false;
            if (!isEligible(ev)) return false;
            const minute = eventMinuteValue(ev);
            if (minute < 10 || minute > 19) return false;
            return (Number(ev?.local?.goles) || 0) === 0
                && (Number(ev?.visitante?.goles) || 0) === 0;
        })
        .slice(0, Math.max(0, Number(limit) || 0));
}
function isEligible(info) {
    return priorityOf(info?.ligaId) <= 2 && !isExcluded(info);
}

/** true si hubo gol o roja en los últimos 2 minutos (cooldown de contexto). */
function recentGoalOrRed(info, minute) {
    const current = Number(minute) || 0;
    for (const ev of (info?.eventosClave || [])) {
        const min = eventMinute(ev);
        if (min === null) continue;
        if (current - min > 2 || min > current) continue;
        if (ev.gol || /red/i.test(String(ev.tipo || ''))) return true;
    }
    return false;
}

/**
 * Partido 0-0 en 1H dentro de la ventana útil de M2 (20'–35').
 * Se prioriza en hot para que MAX_HOT no deje afuera justo los candidatos
 * de HT_UNDER_0_5.
 */
function isM2Window(ev) {
    const minute = eventMinuteValue(ev);
    if (!Number.isFinite(minute) || minute < 20 || minute > 35) return false;
    const gh = Number(ev?.local?.goles) || 0;
    const ga = Number(ev?.visitante?.goles) || 0;
    return gh === 0 && ga === 0;
}

async function selectEligible(list, dbConn, { limit = MAX_HOT } = {}) {
    const candidates = (Array.isArray(list) ? list : []).map((ev, idx) => {
        const canonical = canonicalizeEventLeague(ev);
        return {
            ev: canonical,
            idx,
            prio: priorityOf(canonical.ligaId),
            m2_window: isM2Window(canonical),
            infoLite: { ligaId: canonical.ligaId, ligaNombre: canonical.ligaNombre }
        };
    });
    return candidates
        .filter(x => isEligible(x.infoLite))
        .sort((a, b) => (Number(b.m2_window) - Number(a.m2_window))
            || (a.prio - b.prio)
            || (a.idx - b.idx))
        .slice(0, Math.max(0, Number(limit) || 0))
        .map(x => ({ ...x.ev, m2_window: x.m2_window }));
}
function eventFromEspnScoreboard(ev, ligaId, ligaNombre) {
    const comp = ev?.competitions?.[0];
    if (!comp) return null;
    const loc = (comp.competitors || []).find(c => c.homeAway === 'home');
    const vis = (comp.competitors || []).find(c => c.homeAway === 'away');
    if (!loc || !vis) return null;
    const estado = ev?.status?.type?.detail || comp?.status?.type?.detail || '';
    const state = ev?.status?.type?.state || comp?.status?.type?.state || '';
    if (state !== 'in' || ev?.status?.type?.completed) return null;
    const canonicalId = canonicalLeagueId(ligaId) || ligaId;
    return {
        id: String(ev.id),
        ligaId: canonicalId,
        ligaNombre: LEAGUE_NAMES[canonicalId] || ligaNombre || canonicalId,
        fecha: new Date(ev.date),
        estado,
        esEnVivo: true,
        esFinal: false,
        local: {
            nombre: loc.team?.displayName || 'Local',
            goles: Number(loc.score?.value ?? loc.score ?? 0) || 0,
            rojas: Number(loc.redCards || 0) || 0
        },
        visitante: {
            nombre: vis.team?.displayName || 'Visitante',
            goles: Number(vis.score?.value ?? vis.score ?? 0) || 0,
            rojas: Number(vis.redCards || 0) || 0
        }
    };
}

async function fetchEspnLeagueLive(ligaId) {
    const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(ligaId)}/scoreboard`;
    const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'live-analyst-f0/1.0' },
        signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`ESPN ${ligaId} HTTP ${res.status}`);
    const data = await res.json();
    return (data.events || [])
        .map(ev => eventFromEspnScoreboard(ev, ligaId, LEAGUE_NAMES[ligaId] || ligaId))
        .filter(Boolean);
}

/**
 * El endpoint `soccer/all/scoreboard` a veces no trae todos los live.
 * Fallback F0: consultar scoreboards por liga P1/P2 y deduplicar por id.
 */
async function getLiveCandidates({ forceLeagues = false } = {}) {
    let base;
    try {
        base = (await ESPN.obtenerPartidosGlobal({ soloEnVivo: true }))
            .map(canonicalizeEventLeague);
    } catch (_) { base = []; }

    let fallback = [];
    if (forceLeagues || !base.length) {
        const leagues = [...P1, ...P2];
        const results = await Promise.allSettled(leagues.map(lg => fetchEspnLeagueLive(lg)));
        for (const r of results) {
            if (r.status !== 'fulfilled') continue;
            fallback.push(...r.value);
        }
    }
    return mergeLiveCandidates(base, fallback);
}

async function enrichSnapshotWithDeltas(dbConn, snapshot) {
    const captured = Date.parse(snapshot.captured_at_utc);
    const from = new Date(captured - 12 * 60 * 1000).toISOString();
    const to = new Date(captured - 8 * 60 * 1000).toISOString();
    const rows = await db.getRecentSnapshots(dbConn, snapshot.match_id, snapshot.period, from, to, 12);
    const baseline = pickBaseline(rows, snapshot.captured_at_utc);
    const delta = metrics.computeDeltas(snapshot, baseline);
    Object.assign(snapshot, delta);
    const pressure = metrics.computePressureTiered(delta);
    snapshot.pressure_home = pressure.pressure_home;
    snapshot.pressure_away = pressure.pressure_away;
    snapshot.pressure_source = pressure.pressure_source;
    snapshot.pressure_source_home = pressure.pressure_source_home;
    snapshot.pressure_source_away = pressure.pressure_source_away;
    return { baseline, delta, pressure };
}

async function persist(dbConn, matchRow, snapshot, {
    settleHT = null,
    settleFT = null,
    abandoned = false,
    evaluations = [],
    markets = []
} = {}) {
    return db.withTransaction(dbConn, async () => {
        // No pisar HT/FT ya guardados con null en un update posterior.
        const existing = await db.getMatch(dbConn, matchRow.match_id);
        const merged = { ...matchRow };
        for (const k of ['ht_home', 'ht_away', 'ft90_home', 'ft90_away', 'ft_home', 'ft_away', 'first_goal_minute', 'closed_at']) {
            if ((merged[k] === null || merged[k] === undefined) && existing && existing[k] !== null && existing[k] !== undefined) {
                merged[k] = existing[k];
            }
        }
        await db.upsertMatch(dbConn, merged);
        await db.upsertSnapshot(dbConn, snapshot);

        const marketRows = Array.isArray(markets) ? markets : [];
        // opening/closing: escribir solo la primera vez por partido/fase, para
        // no repetir las mismas cuotas prematch en cada snapshot. inplay siempre.
        let marketRowsToWrite = marketRows;
        try {
            const existingPhases = await db.query(dbConn,
                "SELECT DISTINCT market_phase FROM snapshot_markets WHERE match_id = ? AND market_phase IN ('opening', 'closing')",
                [matchRow.match_id]);
            const fasesYaGuardadas = new Set((existingPhases.rows || []).map(r => r.market_phase));
            if (fasesYaGuardadas.size) {
                marketRowsToWrite = marketRows.filter(row =>
                    row.market_phase === 'inplay' || !fasesYaGuardadas.has(row.market_phase));
            }
        } catch (_) {
            marketRowsToWrite = marketRows;
        }
        for (const marketRow of marketRowsToWrite) {
            await db.upsertMarket(dbConn, marketRow);
        }
        // Solo cuotas inplay reales cruzan con probabilidades en vivo: mezclar
        // opening/closing genera edges falsos (+100%+) en mercados derivados.
        const marketIndex = new Map();
        for (const row of marketRows) {
            if (row.market_phase !== 'inplay') continue;
            const key = marketPriceKey(row.market_key, row.selection, row.line);
            marketIndex.set(key, {
                ...row,
                bookmaker: cleanBookmaker(row.source_bookmaker || row.bookmaker)
            });
        }

        const createdAlerts = [];
        let predictionsWritten = 0;
        const predictionErrors = [];
        const evalList = Array.isArray(evaluations) ? evaluations : [];
        for (let i = 0; i < evalList.length; i++) {
            const evaluation = evalList[i];
            // Diagnóstico de presión no calculable: no es predicción y no debe
            // ensuciar model_predictions ni los errores del run.
            if (evaluation?.is_diagnostic) continue;
            // Evaluaciones ya resueltas (línea alcanzada / ambos ya marcaron):
            // se omiten en silencio, no son errores de predicción.
            const blockedReason = evaluation?.blocked_reason
                || evaluation?.context?.blocked_reason
                || (Array.isArray(evaluation?.reason_codes)
                    ? evaluation.reason_codes.find(c =>
                        c === 'line_already_reached' || c === 'both_teams_already_scored')
                    : null);
            const pModelNum = evaluation?.p_model === null || evaluation?.p_model === undefined
                || evaluation?.p_model === ''
                ? null : Number(evaluation.p_model);
            if ((pModelNum === 0 || pModelNum === 1)
                && (blockedReason === 'line_already_reached'
                    || blockedReason === 'both_teams_already_scored')) {
                continue;
            }
            if (!validEvaluation(evaluation)) {
                predictionErrors.push(`invalid_prediction_${evaluation?.market_key || i}`);
                continue;
            }
            const createdAt = nowIso();
            const predictionId = db.alertId(['pred', snapshot.snapshot_id, evaluation.market_key, evaluation.selection]);
            try {
                const saved = await db.withSavepoint(dbConn, `prediction_${i}`, async () => {
                    const initialGoals = snapshot.score_home !== null && snapshot.score_home !== undefined
                        && snapshot.score_away !== null && snapshot.score_away !== undefined
                        ? Number(snapshot.score_home) + Number(snapshot.score_away)
                        : null;
                    const goalLine = liveGoalLineMetadata(
                        evaluation.market_key,
                        evaluation.line,
                        initialGoals
                    );
                    const persistedLine = num(evaluation.line) ?? goalLine?.absolute_line ?? 0;
                    const predictionContext = {
                        ...(evaluation.context || {}),
                        ...goalLine,
                        league_name: matchRow.league_name,
                        home_team: matchRow.home_team,
                        away_team: matchRow.away_team
                    };
                    // Cuota real exacta (mismo market/selection/line) si 5Dollar la publicó.
                    const market = marketIndex.get(marketPriceKey(
                        evaluation.market_key, evaluation.selection, persistedLine)) || null;
                    const esDescartar = evaluation.conviction === 'DESCARTAR';
                    const compactContext = {
                        ...(goalLine || {}),
                        data_quality: predictionContext.data_quality ?? null,
                        score_home: snapshot.score_home,
                        score_away: snapshot.score_away,
                        minute: snapshot.minute,
                        lambda_home: predictionContext.lambda_home ?? null,
                        lambda_away: predictionContext.lambda_away ?? null,
                        delta_sot_home_10: snapshot.delta_sot_home_10 ?? predictionContext.delta_sot_home_10 ?? null,
                        delta_sot_away_10: snapshot.delta_sot_away_10 ?? predictionContext.delta_sot_away_10 ?? null,
                        delta_dangerous_attacks_home_10: snapshot.delta_dangerous_attacks_home_10 ?? predictionContext.delta_dangerous_attacks_home_10 ?? null,
                        delta_dangerous_attacks_away_10: snapshot.delta_dangerous_attacks_away_10 ?? predictionContext.delta_dangerous_attacks_away_10 ?? null,
                        market_odds: market?.price ?? null,
                        bookmaker: market?.bookmaker ?? null,
                        ...(predictionContext.ai_applied ? { ai_applied: predictionContext.ai_applied } : {})
                    };
                    const predictionRow = {
                        prediction_id: predictionId,
                        snapshot_id: snapshot.snapshot_id,
                        match_id: snapshot.match_id,
                        market_key: evaluation.market_key,
                        selection: evaluation.selection,
                        line: persistedLine,
                        minute: snapshot.minute,
                        score_home: snapshot.score_home,
                        score_away: snapshot.score_away,
                        p_model: evaluation.p_model,
                        market_odds: market?.price ?? null,
                        bookmaker: market?.bookmaker ?? null,
                        edge_pct: edgePct(market?.price, evaluation.p_model),
                        passes_context: evaluation.passes_context ? 1 : 0,
                        verdict: evaluation.verdict,
                        conviction: evaluation.conviction || null,
                        mode: evaluation.mode || null,
                        reasons_json: esDescartar ? '[]' : JSON.stringify(evaluation.reasons || []),
                        model_version: evaluation.model_version,
                        reason_codes: JSON.stringify(evaluation.reason_codes || []),
                        context_json: JSON.stringify(esDescartar
                            ? compactContext
                            : (market
                                ? {
                                    ...predictionContext,
                                    market_odds: market.price,
                                    bookmaker: market.bookmaker,
                                    // ¼ Kelly informativo (sin columna propia):
                                    // registra el sizing sugerido por el edge real.
                                    kelly_quarter: fractionalKelly(evaluation.p_model, market.price)
                                }
                                : predictionContext)),
                        created_at: createdAt
                    };
                    await db.upsertPrediction(dbConn, predictionRow);

                    let alertRow = null;
                    if (evaluation.verdict === 'ALERTA'
                        && (evaluation.conviction || evaluation.confidence) === 'ALTA'
                        && evaluation.model_version === 'multimarket-v1'
                        && Number(snapshot.minute) >= minAlertMinute()
                        && Number(market?.price) >= minAlertOdds()
                        && (predictionRow.edge_pct === null || predictionRow.edge_pct >= minAlertEdgePct())
                        && (predictionRow.edge_pct === null || predictionRow.edge_pct <= maxAlertEdgePct())) {
                        const limit = await alerts.checkRateLimit(dbConn, {
                            matchId: snapshot.match_id,
                            marketKey: evaluation.market_key,
                            line: evaluation.line,
                            selection: evaluation.selection,
                            now: Date.parse(createdAt)
                        });
                        if (limit.allowed) {
                            alertRow = alerts.buildAlertRow({
                                snapshot,
                                match: matchRow,
                                evaluation,
                                predictionId,
                                createdAt,
                                market
                            });
                            const inserted = await db.insertAlertIfAbsent(dbConn, alertRow);
                            if (!inserted.changes) alertRow = null;
                        }
                    }
                    return { alertRow };
                });
                predictionsWritten++;
                if (saved.alertRow) createdAlerts.push(saved.alertRow);
            } catch (err) {
                predictionErrors.push(`${evaluation.market_key}_${i}: ${err.message}`);
            }
        }

        if (abandoned) {
            await db.markAbandoned(dbConn, matchRow.match_id, snapshot.captured_at_utc);
            await db.voidOpenAlerts(dbConn, matchRow.match_id, 'abandoned');
            await db.voidOpenModelPredictions(dbConn, matchRow.match_id, 'abandoned');
        } else if (settleHT) {
            await db.updateMatchHT(dbConn, matchRow.match_id, settleHT.home, settleHT.away, snapshot.captured_at_utc);
            await db.settleHTAlerts(dbConn, matchRow.match_id, settleHT.home, settleHT.away);
            await db.settleHTModelPredictions(dbConn, matchRow.match_id, settleHT.home, settleHT.away);
        } else if (settleFT) {
            await db.updateMatchFT(dbConn, matchRow.match_id, {
                ftHome: settleFT.ftHome,
                ftAway: settleFT.ftAway,
                ft90Home: settleFT.ft90Home,
                ft90Away: settleFT.ft90Away,
                htHome: merged.ht_home,
                htAway: merged.ht_away,
                snapshotAt: snapshot.captured_at_utc,
                closedAt: nowIso()
            });
            if (merged.ht_home === null || merged.ht_home === undefined
                || merged.ht_away === null || merged.ht_away === undefined) {
                // El loop no capturó el HT: M2 no se puede liquidar y no debe
                // quedar abierta para siempre.
                await db.voidOpenAlertsForMarket(dbConn, matchRow.match_id, 'HT_UNDER_0_5', 'ht_missing_at_ft90');
                await db.voidOpenModelPredictionsForMarket(dbConn, matchRow.match_id, 'HT_UNDER_0_5', 'ht_missing_at_ft90');
            } else {
                await db.settleHTAlerts(dbConn, matchRow.match_id, merged.ht_home, merged.ht_away);
                await db.settleHTModelPredictions(dbConn, matchRow.match_id, merged.ht_home, merged.ht_away);
            }
            await db.settleFTAlerts(dbConn, matchRow.match_id, settleFT.ft90Home, settleFT.ft90Away);
            await db.settleFTModelPredictions(dbConn, matchRow.match_id, settleFT.ft90Home, settleFT.ft90Away);
        }
        return {
            alerts: createdAlerts,
            predictions: predictionsWritten,
            markets: marketRowsToWrite.length,
            prediction_errors: predictionErrors
        };
    });
}

/**
 * Fase 1 (red): baja el summary de ESPN. 5Dollar SOLO se habilita en hot
 * (warmOnly:false); en warm se mantiene apagado para cuidar el rate limit.
 * El timeout/reintento de 5Dollar se recorta en hot (5 s, 1 intento).
 */
async function fetchLiveMatchData(event, opts = {}) {
    const deps = {
        espn: opts.deps?.espn || ESPN
    };
    const warm = Boolean(opts.warmOnly);
    const info = await deps.espn.obtenerResumenEnVivoESPN(event.id, {
        usarFiveDollar: !warm,
        // 365Scores solo en hot, apagado en warm igual que 5Dollar (rate limit
        // y latencia del baseline temprano): enriquecimiento no bloqueante.
        usarScores365: !warm,
        omitirExtrasLentos: true,
        omitirAlineaciones: true,
        incluirTabla: !warm,
        ...(opts.scores365FetchImpl ? { scores365FetchImpl: opts.scores365FetchImpl } : {}),
        ...(warm ? {} : {
            fiveDollarTimeoutMs: 5000,
            fiveDollarMaxIntentos: 1
        })
    });
    if (!info) return { skipped: true, reason: 'no_summary' };
    if (!info.esEnVivo && !info.esFinal && !isHT(info)) {
        return { skipped: true, reason: 'not_live' };
    }
    const competitionName = [
        event.ligaId, event.leagueId, event.ligaNombre, event.leagueName, event.league_name,
        info.ligaId, info.ligaNombre, info.leagueName
    ].filter(Boolean).join(' ').replace(/[._-]+/g, ' ');
    const noStandings = !info.tabla?.local && !info.tabla?.visita;
    if (!warm && noStandings && /\b(?:cup|copa|pokal|coppa|coupe|knockout)\b/i.test(competitionName)
        && typeof deps.espn.fetchPrematchContext === 'function') {
        try {
            info.prematchContext = await deps.espn.fetchPrematchContext({
                matchId: event.id,
                leagueSlug: event.ligaId || event.leagueId,
                homeTeamId: info.local?.id,
                awayTeamId: info.visitante?.id
            });
        } catch (error) {
            console.warn(`[live-collector] No se pudo cargar forma reciente de copa ${event.id}: ${error.message}`);
        }
    }

    if (warm) {
        const minuteNow = minuteFor(info);
        const score00 = (num(info?.local?.goles) ?? 0) === 0
            && (num(info?.visitante?.goles) ?? 0) === 0;
        if (periodFor(info) !== '1H' || !score00 || minuteNow < 8 || minuteNow > 20) {
            return { skipped: true, reason: 'warm_window_miss' };
        }
    }

    return { skipped: false, info, warm };
}

/**
 * Fase 2 (DB): deltas, evaluación, snapshot, cuotas y alertas. Se ejecuta
 * secuencialmente para no abrir transacciones concurrentes en SQLite/Turso.
 */
async function persistLiveMatchData(dbConn, event, data, opts = {}) {
    const { info, warm } = data;
    const errorSink = Array.isArray(opts.errorSink) ? opts.errorSink : null;
    const matchRow = matchRowFromInfo(info, event);
    const snapshot = snapshotRowFromInfo(info, matchRow);
    await enrichSnapshotWithDeltas(dbConn, snapshot);
    snapshot.data_quality = qualityFor(snapshot);
    const recent = recentGoalOrRed(info, snapshot.minute);

    let evaluations = [];
    let evaluationError = null;
    if (!warm) {
        try {
            const tableHome = info.tabla?.local || null;
            const tableAway = info.tabla?.visita || null;
            const prematchContext = info.prematchContext || {};
            const forms = prematchContext.forms || null;
            const isCupWithoutStandings = !tableHome && !tableAway
                && /\b(?:cup|copa|pokal|coppa|coupe|knockout)\b/i.test([
                    event.ligaId, event.ligaNombre, event.leagueId, event.leagueName,
                    matchRow.league_name
                ].filter(Boolean).join(' ').replace(/[._-]+/g, ' '));
            const validCupForms = isCupWithoutStandings
                && Number(forms?.home?.matches) >= 5
                && Number(forms?.away?.matches) >= 5;
            const standingRow = row => row ? ({
                gamesPlayed: row.gamesPlayed,
                pointsFor: row.pointsFor,
                pointsAgainst: row.pointsAgainst
            }) : null;
            const leagueEntries = Array.isArray(prematchContext.standings?.entries) && prematchContext.standings.entries.length
                ? prematchContext.standings.entries
                : Array.isArray(info.tabla?.entries) && info.tabla.entries.length
                    ? info.tabla.entries
                    : [standingRow(tableHome), standingRow(tableAway)].filter(Boolean);
            const openingOdds = info.cuotas?.apertura || {
                H: matchRow.open_home, D: matchRow.open_draw, A: matchRow.open_away
            };
            const prior = estimatePrematch({
                leagueSlug: matchRow.league_id || event.ligaId || null,
                competitionName: matchRow.league_name || event.ligaNombre || null,
                standings: {
                    home: tableHome,
                    away: tableAway,
                    entries: leagueEntries
                },
                forms,
                h2h: prematchContext.h2h,
                openingOdds,
                kickoff: matchRow.kickoff_utc,
                dataQuality: snapshot.data_quality
            });
            const dataQuality = prior.source !== 'none'
                ? (snapshot.data_quality === 'complete'
                    && (prior.source.startsWith('standings') || (validCupForms && prior.source.startsWith('recent_form')))
                    ? 'complete'
                    : 'partial')
                : 'minimal';
            const liveOdds = info.cuotas?.esPrecioEnVivoVerificado ? (info.cuotas.live || info.cuotas) : null;
            const live = estimateLive({
                prior,
                minute: snapshot.minute,
                scoreHome: snapshot.score_home,
                scoreAway: snapshot.score_away,
                redCardsHome: snapshot.red_home,
                redCardsAway: snapshot.red_away,
                stats: {
                    totalShotsHome: snapshot.shots_home,
                    totalShotsAway: snapshot.shots_away,
                    shotsOnTargetHome: snapshot.sot_home,
                    shotsOnTargetAway: snapshot.sot_away,
                    cornersHome: snapshot.corners_home,
                    cornersAway: snapshot.corners_away,
                    dangerousAttacksHome: snapshot.dangerous_attacks_home,
                    dangerousAttacksAway: snapshot.dangerous_attacks_away,
                    possessionHome: snapshot.possession_home,
                    possessionAway: snapshot.possession_away,
                    xgHome: snapshot.xg_home,
                    xgAway: snapshot.xg_away,
                    xgotHome: snapshot.xgot_home,
                    xgotAway: snapshot.xgot_away,
                    shotsInBoxHome: snapshot.shots_in_box_home,
                    shotsInBoxAway: snapshot.shots_in_box_away,
                    bigChancesHome: snapshot.big_chances_home,
                    bigChancesAway: snapshot.big_chances_away,
                    bigChancesMissedHome: snapshot.big_chances_missed_home,
                    bigChancesMissedAway: snapshot.big_chances_missed_away
                },
                deltas: {
                    delta_xg_home_10: snapshot.delta_xg_home_10,
                    delta_xg_away_10: snapshot.delta_xg_away_10,
                    delta_xgot_home_10: snapshot.delta_xgot_home_10,
                    delta_xgot_away_10: snapshot.delta_xgot_away_10,
                    delta_shots_home_10: snapshot.delta_shots_home_10,
                    delta_shots_away_10: snapshot.delta_shots_away_10,
                    delta_sot_home_10: snapshot.delta_sot_home_10,
                    delta_sot_away_10: snapshot.delta_sot_away_10,
                    delta_corners_home_10: snapshot.delta_corners_home_10,
                    delta_corners_away_10: snapshot.delta_corners_away_10,
                    delta_dangerous_attacks_home_10: snapshot.delta_dangerous_attacks_home_10,
                    delta_dangerous_attacks_away_10: snapshot.delta_dangerous_attacks_away_10
                },
                contextoVivo: info.contextoVivo,
                eliminatoria: info.eliminatoria,
                liveOdds,
                liveStatsAvailable: snapshot.data_quality !== 'missing'
            });
            const lambdaHomeBase = live.lambda_home_remaining ?? 0;
            const lambdaAwayBase = live.lambda_away_remaining ?? 0;
            const aiSignal = dataQuality !== 'minimal' && opts.enableAi !== false
                ? await evaluateLiveMatchAI({
                    matchId: matchRow.match_id,
                    homeName: matchRow.home_team,
                    awayName: matchRow.away_team,
                    league: matchRow.league_name || matchRow.league_id,
                    minute: snapshot.minute,
                    scoreHome: snapshot.score_home,
                    scoreAway: snapshot.score_away,
                    redCardsHome: snapshot.red_home,
                    redCardsAway: snapshot.red_away,
                    lambdaHomeBase,
                    lambdaAwayBase,
                    stats: {
                        totalShotsHome: snapshot.shots_home,
                        totalShotsAway: snapshot.shots_away,
                        shotsOnTargetHome: snapshot.sot_home,
                        shotsOnTargetAway: snapshot.sot_away,
                        cornersHome: snapshot.corners_home,
                        cornersAway: snapshot.corners_away,
                        dangerousAttacksHome: snapshot.dangerous_attacks_home,
                        dangerousAttacksAway: snapshot.dangerous_attacks_away,
                        possessionHome: snapshot.possession_home,
                        possessionAway: snapshot.possession_away,
                        xgHome: snapshot.xg_home,
                        xgAway: snapshot.xg_away,
                        xgotHome: snapshot.xgot_home,
                        xgotAway: snapshot.xgot_away,
                        shotsInBoxHome: snapshot.shots_in_box_home,
                        shotsInBoxAway: snapshot.shots_in_box_away,
                        bigChancesHome: snapshot.big_chances_home,
                        bigChancesAway: snapshot.big_chances_away,
                        bigChancesMissedHome: snapshot.big_chances_missed_home,
                        bigChancesMissedAway: snapshot.big_chances_missed_away
                    },
                    deltas: {
                        delta_xg_home_10: snapshot.delta_xg_home_10,
                        delta_xg_away_10: snapshot.delta_xg_away_10,
                        delta_xgot_home_10: snapshot.delta_xgot_home_10,
                        delta_xgot_away_10: snapshot.delta_xgot_away_10,
                        delta_shots_home_10: snapshot.delta_shots_home_10,
                        delta_shots_away_10: snapshot.delta_shots_away_10,
                        delta_sot_home_10: snapshot.delta_sot_home_10,
                        delta_sot_away_10: snapshot.delta_sot_away_10,
                        delta_corners_home_10: snapshot.delta_corners_home_10,
                        delta_corners_away_10: snapshot.delta_corners_away_10,
                        delta_dangerous_attacks_home_10: snapshot.delta_dangerous_attacks_home_10,
                        delta_dangerous_attacks_away_10: snapshot.delta_dangerous_attacks_away_10
                    },
                    contextoVivo: info.contextoVivo,
                    eliminatoria: info.eliminatoria,
                    keyEvents: info.eventosClave,
                    recentCommentary: info.recentCommentary
                }, { client: opts.aiClient })
                : null;
            const adjusted = applyAiLambdaAdjustment(lambdaHomeBase, lambdaAwayBase, aiSignal);
            const verdictPayload = {
                mode: 'live',
                lambdaHome: lambdaHomeBase,
                lambdaAway: lambdaAwayBase,
                scoreHome: snapshot.score_home,
                scoreAway: snapshot.score_away,
                rho: live.rho ?? prior.rho,
                cov: live.cov ?? prior.cov,
                dataQuality,
                match: {
                    matchId: matchRow.match_id,
                    leagueSlug: matchRow.league_id,
                    home: { name: matchRow.home_team },
                    away: { name: matchRow.away_team },
                    minute: snapshot.minute,
                    score: { home: snapshot.score_home, away: snapshot.score_away }
                },
                sourceFlags: {
                    prior: prior.source,
                    liveStats: snapshot.data_quality !== 'missing',
                    ...(adjusted.applied ? { aiHybrid: true } : {})
                },
                analysisContext: {
                    standings: { home: tableHome, away: tableAway },
                    forms,
                    h2h: prematchContext.h2h,
                    live: {
                        minute: snapshot.minute,
                        scoreHome: snapshot.score_home,
                        scoreAway: snapshot.score_away,
                        redCardsHome: snapshot.red_home,
                        redCardsAway: snapshot.red_away,
                        totalShotsHome: snapshot.shots_home,
                        totalShotsAway: snapshot.shots_away,
                        shotsOnTargetHome: snapshot.sot_home,
                        shotsOnTargetAway: snapshot.sot_away,
                        possessionHome: snapshot.possession_home,
                        possessionAway: snapshot.possession_away,
                        dangerousAttacksHome: snapshot.dangerous_attacks_home,
                        dangerousAttacksAway: snapshot.dangerous_attacks_away,
                        cornersHome: snapshot.corners_home,
                        cornersAway: snapshot.corners_away,
                        deltas: {
                            delta_shots_home_10: snapshot.delta_shots_home_10,
                            delta_shots_away_10: snapshot.delta_shots_away_10,
                            delta_sot_home_10: snapshot.delta_sot_home_10,
                            delta_sot_away_10: snapshot.delta_sot_away_10,
                            delta_corners_home_10: snapshot.delta_corners_home_10,
                            delta_corners_away_10: snapshot.delta_corners_away_10,
                            delta_dangerous_attacks_home_10: snapshot.delta_dangerous_attacks_home_10,
                            delta_dangerous_attacks_away_10: snapshot.delta_dangerous_attacks_away_10
                        }
                    }
                }
            };
            const verdict = adjusted.applied
                ? buildVerdict({
                    ...verdictPayload,
                    lambdaHome: adjusted.lambdaHome,
                    lambdaAway: adjusted.lambdaAway
                })
                : buildVerdict(verdictPayload);
            verdict.analysisContext = verdictPayload.analysisContext;
            const baseProbMap = new Map();
            if (adjusted.applied) {
                const baseVerdict = buildVerdict(verdictPayload);
                const basePicks = Object.values(baseVerdict.markets).flatMap(group => group === baseVerdict.markets.OVER_UNDER
                    ? Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER])
                    : Object.values(group));
                for (const bp of basePicks) {
                    baseProbMap.set(`${bp.market_key}|${bp.selection}|${num(bp.line)}`, bp.probability);
                }
            }
            try {
                const mlLoaded = opts.mlModel
                    ? (!opts.mlModel.kind || opts.mlModel.kind === 'live')
                        ? { model: opts.mlModel, mode: opts.mlMode || 'shadow', kind: 'live' }
                        : null
                    : typeof opts.mlCalibrationProvider === 'function'
                        ? await opts.mlCalibrationProvider('live')
                        : !process.env.NODE_TEST_CONTEXT
                            ? await loadMlCalibration({ kind: 'live', database: db })
                            : null;
                if (mlLoaded?.model && (!mlLoaded.model.kind || mlLoaded.model.kind === 'live')) {
                    applyMlCalibrationToVerdict(verdict, mlLoaded.model, mlLoaded.mode);
                }
            } catch (_) {}
            evaluations = Object.values(verdict.markets).flatMap(group => group === verdict.markets.OVER_UNDER
                ? Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER])
                : Object.values(group)).map(pick => {
                const baseKey = `${pick.market_key}|${pick.selection}|${num(pick.line)}`;
                const pBase = baseProbMap.has(baseKey) ? baseProbMap.get(baseKey) : null;
                return {
                    ...pick,
                    line: num(pick.line),
                    p_model: pick.probability,
                    passes_context: pick.conviction !== 'DESCARTAR' ? 1 : 0,
                    verdict: pick.conviction === 'ALTA' ? 'ALERTA' : 'NO_ALERTA',
                    confidence: pick.conviction,
                    mode: verdict.mode,
                    reasons: verdict.reasons,
                    reason_codes: pick.blocked_reason ? [pick.blocked_reason] : [],
                    context: {
                        data_quality: dataQuality,
                        ...liveGoalLineMetadata(
                            pick.market_key,
                            pick.line,
                            snapshot.score_home + snapshot.score_away
                        ),
                        missing_data: missingLiveFields(snapshot),
                        score_home: snapshot.score_home,
                        score_away: snapshot.score_away,
                        minute: snapshot.minute,
                        red_cards_home: snapshot.red_home,
                        red_cards_away: snapshot.red_away,
                        sot_home: snapshot.sot_home,
                        sot_away: snapshot.sot_away,
                        shots_home: snapshot.shots_home,
                        shots_away: snapshot.shots_away,
                        possession_home: snapshot.possession_home,
                        possession_away: snapshot.possession_away,
                        corners_home: snapshot.corners_home,
                        corners_away: snapshot.corners_away,
                        dangerous_attacks_home: snapshot.dangerous_attacks_home,
                        dangerous_attacks_away: snapshot.dangerous_attacks_away,
                        xg_home: snapshot.xg_home,
                        xg_away: snapshot.xg_away,
                        xgot_home: snapshot.xgot_home,
                        xgot_away: snapshot.xgot_away,
                        xg_source: live.adjustments?.xg_source || 'none',
                        estimated_end_minute: live.estimated_end_minute ?? null,
                        delta_shots_home_10: snapshot.delta_shots_home_10,
                        delta_shots_away_10: snapshot.delta_shots_away_10,
                        delta_sot_home_10: snapshot.delta_sot_home_10,
                        delta_sot_away_10: snapshot.delta_sot_away_10,
                        delta_corners_home_10: snapshot.delta_corners_home_10,
                        delta_corners_away_10: snapshot.delta_corners_away_10,
                        delta_dangerous_attacks_home_10: snapshot.delta_dangerous_attacks_home_10,
                        delta_dangerous_attacks_away_10: snapshot.delta_dangerous_attacks_away_10,
                        recent_goal_or_red: recent,
                        lambda_home: verdict.expected_goals?.remaining_home ?? null,
                        lambda_away: verdict.expected_goals?.remaining_away ?? null,
                        ...(adjusted.applied ? {
                            p_base: pBase,
                            ai_applied: true,
                            ai_model: aiSignal?.model || null,
                            ai_tempo: aiSignal?.tempo || null,
                            ai_home_mult: aiSignal?.home_lambda_mult ?? null,
                            ai_away_mult: aiSignal?.away_lambda_mult ?? null,
                            ai_confidence: aiSignal?.confidence ?? null,
                            ai_evidence: aiSignal?.evidence || null
                        } : {}),
                        ...(verdict.ml_adjustment ? {
                            ml_model: verdict.ml_adjustment.model_version || null,
                            ml_mode: verdict.ml_adjustment.mode || null,
                            ml_applied: Boolean(verdict.ml_adjustment.applied),
                            p_calibrated: Number.isFinite(Number(pick.p_calibrated ?? pick.p_ml_shadow))
                                ? Number(pick.p_calibrated ?? pick.p_ml_shadow) : null
                        } : {})
                    },
                    model_version: verdict.model_version
                };
            });
        } catch (err) {
            evaluationError = err.message;
            evaluations = [];
        }
    }
    // Solo hot escribe cuotas live; warm es baseline de stats.
    const markets = warm ? [] : buildMarketRows(snapshot, info);
    matchRow.coverage_json = JSON.stringify({
        warm_baseline: warm,
        data_quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        pressure_source: snapshot.pressure_source,
        markets: markets.length
    });

    const status = statusFor(info);
    const settleHT = isHT(info) ? {
        home: num(info.local.goles) ?? 0,
        away: num(info.visitante.goles) ?? 0
    } : null;
    const settleFT = info.esFinal ? {
        ftHome: num(info.local.goles) ?? 0,
        ftAway: num(info.visitante.goles) ?? 0,
        ft90Home: isET(info) ? null : (num(info.local.goles) ?? 0),
        ft90Away: isET(info) ? null : (num(info.visitante.goles) ?? 0)
    } : null;

    const persisted = await persist(dbConn, matchRow, snapshot, {
        settleHT,
        settleFT,
        abandoned: status === 'abandoned',
        evaluations,
        markets
    });

    const delivery = [];
    for (const alertRow of (persisted.alerts || [])) {
        try {
            delivery.push(await alerts.deliverAlert(dbConn, alertRow));
        } catch (err) {
            const msg = 'alert_' + alertRow.alert_id + ': ' + err.message;
            if (errorSink) errorSink.push(msg);
            delivery.push({ status: 'error', error: msg });
        }
    }

    return {
        skipped: false,
        warm,
        match_id: matchRow.match_id,
        period: snapshot.period,
        minute: snapshot.minute,
        quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        markets: persisted.markets || 0,
        predictions: persisted.predictions || 0,
        alerts: (persisted.alerts || []).length,
        prediction_errors: persisted.prediction_errors || [],
        evaluation_error: evaluationError,
        deliveries: delivery
    };
}

async function processLiveMatch(dbConn, event, opts = {}) {
    const data = await fetchLiveMatchData(event, opts);
    if (data.skipped) return data;
    return persistLiveMatchData(dbConn, event, data, opts);
}

async function settlePendingMatches(dbConn, processedIds, deadline = Infinity) {
    // 48 h de ventana: permite recuperar partidos que quedaron en live/ht
    // por fallos transitorios al liquidar (p. ej. contexto legacy sin goalLine).
    const since = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const pending = await db.getPendingMatches(dbConn, since, MAX_PENDING);
    const results = [];
    for (const match of pending) {
        if (Date.now() > deadline) break;
        if (processedIds.has(String(match.match_id))) continue;
        try {
            const info = await ESPN.obtenerResumenEnVivoESPN(match.match_id, {
                usarFiveDollar: false,
                omitirExtrasLentos: true,
                omitirAlineaciones: true
            });
            if (!info) continue;
            if (!info.esFinal && !isHT(info)) continue;
            const event = {
                id: match.match_id,
                ligaId: match.league_id,
                ligaNombre: match.league_name,
                fecha: new Date(match.kickoff_utc),
                local: { nombre: match.home_team },
                visitante: { nombre: match.away_team }
            };
            const matchRow = matchRowFromInfo(info, event);
            const snapshot = snapshotRowFromInfo(info, matchRow);
            snapshot.data_quality = qualityFor(snapshot);
            const settleHT = isHT(info) ? {
                home: num(info.local.goles) ?? 0,
                away: num(info.visitante.goles) ?? 0
            } : null;
            const settleFT = info.esFinal ? {
                ftHome: num(info.local.goles) ?? 0,
                ftAway: num(info.visitante.goles) ?? 0,
                ft90Home: isET(info) ? null : (num(info.local.goles) ?? 0),
                ft90Away: isET(info) ? null : (num(info.visitante.goles) ?? 0)
            } : null;
            await persist(dbConn, matchRow, snapshot, {
                settleHT,
                settleFT,
                abandoned: statusFor(info) === 'abandoned'
            });
            results.push({ match_id: match.match_id, period: snapshot.period, quality: snapshot.data_quality });
        } catch (_) {
            // si ESPN falla, se reintenta en el próximo ciclo
        }
    }
    return results;
}

async function sweepPendingAlerts(dbConn, deadline, errors) {
    try {
        const pendientes = await db.getPendingAlerts(dbConn, 10);
        for (const alertRow of pendientes) {
            if (Date.now() > deadline) break;
            try {
                await alerts.deliverAlert(dbConn, alertRow);
            } catch (err) {
                errors.push(`alert_sweep_${alertRow.alert_id}: ${err.message}`);
            }
        }
    } catch (err) {
        errors.push(`alert_sweep: ${err.message}`);
    }
}

async function runCycle(dbConn, opts = {}) {
    const startedAt = nowIso();
    const runId = crypto.randomUUID();
    // Presupuesto suave: si el tick se alarga, el resto queda para el próximo.
    const deadline = Date.now() + 90_000;
    const errors = [];
    const notes = {};
    let snapshotsWritten = 0;
    let marketsWritten = 0;
    let predictionsWritten = 0;
    let alertsTotal = 0;
    let activeMatches = 0;
    let mode;
    let live;

    const enabled = String(process.env.LA_ENABLED || '1') !== '0';
    if (!enabled) {
        return {
            run_id: runId,
            mode: 'disabled',
            enabled: false,
            dry_run: String(process.env.LA_DRY_RUN || '1') !== '0',
            active_matches: 0,
            snapshots_written: 0,
            predictions: 0,
            alerts_total: 0,
            alerts_open: 0,
            db: dbConn ? dbConn.path || db.DEFAULT_DB_PATH : db.DEFAULT_DB_PATH,
            db_counts: dbConn ? await db.summary(dbConn) : null,
            errors: 0,
            notes: { reason: 'LA_ENABLED=0' },
            duration_ms: 0
        };
    }

    try {
        await db.ensureModelRegistry(dbConn, {
            model_version: 'multimarket-v1',
            created_at: nowIso(),
            train_n: null,
            params_json: JSON.stringify({ engine: 'Poisson-Dixon-Coles', max_goals: 8, rho: -0.1 }),
            active: 1
        });
        await db.query(dbConn, "UPDATE model_registry SET active = CASE WHEN model_version = 'multimarket-v1' THEN 1 ELSE 0 END");
    } catch (err) {
        errors.push(`model_registry: ${err.message}`);
    }

    // Reintento liviano de alertas que quedaron sin enviar en ticks previos.
    await sweepPendingAlerts(dbConn, deadline, errors);

    try {
        live = await getLiveCandidates();
    } catch (err) {
        errors.push(`espn_live: ${err.message}`);
        live = [];
    }

    let warmSnapshots = 0;
    let eligibleAll = await selectEligible(live, dbConn, { limit: 1000 });
    if (!eligibleAll.length) {
        // El scoreboard global puede traer solo ligas fuera del universo P1/P2.
        try {
            live = await getLiveCandidates({ forceLeagues: true });
            eligibleAll = await selectEligible(live, dbConn, { limit: 1000 });
        } catch (err) {
            errors.push(`espn_leagues: ${err.message}`);
        }
    }

    const processed = new Set();
    if (eligibleAll.length) {
        const hot = eligibleAll.slice(0, MAX_HOT);
        const hotIds = new Set(hot.map(ev => String(ev.id)));
        const warm = selectWarmCandidates(eligibleAll, hotIds);
        activeMatches = new Set([...hot, ...warm].map(ev => String(ev.id))).size;
        notes.max_hot = MAX_HOT;
        notes.max_warm = MAX_WARM;
        notes.live_seen = live.length;
        notes.eligible = eligibleAll.length;
        notes.hot = hot.length;
        notes.warm = warm.length;

        if (hot.length) {
            mode = hot.every(ev => /HT|Halftime|Half-time|Descanso|Entretiempo/i.test(String(ev.estado || '')))
                ? 'ht'
                : 'hot';
        } else {
            mode = 'warm';
        }

        // 1) Baseline temprano: stats/estado.
        for (const ev of warm) {
            if (Date.now() > deadline) {
                notes.budget_exhausted = 'warm';
                break;
            }
            try {
                const res = await processLiveMatch(dbConn, ev, { ...opts, warmOnly: true, errorSink: errors });
                if (res.skipped) {
                    notes.warm_skipped = (notes.warm_skipped || 0) + 1;
                    continue;
                }
                processed.add(res.match_id);
                warmSnapshots++;
                snapshotsWritten++;
                notes[`match_${res.match_id}`] = {
                    warm: true,
                    period: res.period,
                    minute: res.minute,
                    quality: res.quality,
                    delta_quality: res.delta_quality,
                    predictions: 0
                };
            } catch (err) {
                errors.push(`warm_${ev.id}: ${err.message}`);
            }
        }

        // 2) Captura normal hot: 5Dollar habilitado. Fase de red en paralelo
        // (máx 4 partidos) y persistencia secuencial para no abrir tx cruzadas.
        const hotData = await Promise.allSettled(hot.map(ev =>
            fetchLiveMatchData(ev, { ...opts, errorSink: errors })));
        for (let i = 0; i < hot.length; i++) {
            if (Date.now() > deadline) {
                notes.budget_exhausted = 'hot';
                break;
            }
            const ev = hot[i];
            const fetched = hotData[i];
            if (fetched.status === 'rejected') {
                errors.push('match_' + ev.id + ': ' + fetched.reason?.message);
                continue;
            }
            const data = fetched.value;
            if (data.skipped) {
                notes.skipped = (notes.skipped || 0) + 1;
                continue;
            }
            try {
                const res = await persistLiveMatchData(dbConn, ev, data, { ...opts, errorSink: errors });
                if (res.skipped) {
                    notes.skipped = (notes.skipped || 0) + 1;
                    continue;
                }
                processed.add(res.match_id);
                snapshotsWritten++;
                marketsWritten += res.markets || 0;
                predictionsWritten += res.predictions || 0;
                alertsTotal += res.alerts || 0;
                notes['match_' + res.match_id] = {
                    period: res.period,
                    minute: res.minute,
                    quality: res.quality,
                    delta_quality: res.delta_quality,
                    markets: res.markets || 0,
                    predictions: res.predictions || 0,
                    alerts: res.alerts || 0,
                    prediction_errors: res.prediction_errors || [],
                    evaluation_error: res.evaluation_error || null
                };
            } catch (err) {
                errors.push('match_' + ev.id + ': ' + err.message);
            }
        }

    } else {
        // Sin live: distinguir warm/cold para el intervalo del loop.
        mode = 'cold';
        try {
            const all = await ESPN.obtenerPartidosGlobal({ soloEnVivo: false, incluirProximas24h: true });
            const now = Date.now();
            const soon = all.some(ev => {
                const t = ev?.fecha instanceof Date ? ev.fecha.getTime() : 0;
                return t && t > now && t <= now + 30 * 60 * 1000 && isEligible(ev);
            });
            if (soon) mode = 'warm';
            notes.fixtures_seen = all.length;
        } catch (err) {
            errors.push(`espn_all: ${err.message}`);
        }
    }

    // Cierre de partidos que ya no aparecen en el scoreboard live.
    try {
        const pending = await settlePendingMatches(dbConn, processed, deadline);
        notes.pending_settled = pending.length;
        snapshotsWritten += pending.length;
    } catch (err) {
        errors.push(`pending: ${err.message}`);
    }

    try {
        const settledPrematch = await settlePendingPrematchPredictions(dbConn, {
            db,
            espn: opts.espn || ESPN,
            now: opts.now,
            deadline
        });
        notes.prematch_predictions_settled = settledPrematch.settled;
        notes.prematch_matches_checked = settledPrematch.checked_matches;
        if (settledPrematch.errors) notes.prematch_settlement_errors = settledPrematch.errors;
    } catch (err) {
        errors.push(`prematch_settlement: ${err.message}`);
    }

    const finishedAt = nowIso();
    const durationMs = Date.parse(finishedAt) - Date.parse(startedAt);
    notes.warm_snapshots = warmSnapshots;
    if (errors.length) notes.errors_detail = errors.slice(0, 10);

    let alertsOpen;
    try {
        const row = (await db.query(dbConn, "SELECT COUNT(*) AS n FROM alerts WHERE status = 'open'")).rows[0];
        alertsOpen = Number(row?.n || 0);
    } catch (_) { alertsOpen = 0; }

    const run = {
        run_id: runId,
        started_at: startedAt,
        finished_at: finishedAt,
        mode,
        active_matches: activeMatches,
        snapshots_written: snapshotsWritten,
        markets_written: marketsWritten,
        predictions: predictionsWritten,
        alerts_total: alertsTotal,
        alerts_open: alertsOpen,
        errors: errors.length,
        duration_ms: durationMs,
        notes: JSON.stringify(notes)
    };
    try {
        await db.recordRun(dbConn, run);
    } catch (err) {
        errors.push(`run_record: ${err.message}`);
    }

    // Poda liviana en modo cold: runs viejos sin actividad no aportan y
    // ensucian Turso. Si falla, el ciclo continúa igual.
    if (mode === 'cold') {
        try {
            const pruneCutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
            await db.query(dbConn,
                'DELETE FROM collector_runs WHERE started_at < ? AND errors = 0 AND alerts_total = 0',
                [pruneCutoff]);
        } catch (_) {
            // Sin bloquear el ciclo.
        }
    }

    return {
        run_id: runId,
        mode,
        enabled: true,
        dry_run: String(process.env.LA_DRY_RUN || '1') !== '0',
        active_matches: activeMatches,
        snapshots_written: snapshotsWritten,
        markets_written: marketsWritten,
        predictions: predictionsWritten,
        alerts_total: alertsTotal,
        alerts_open: alertsOpen,
        db: dbConn.path || process.env.LA_DB_PATH || db.DEFAULT_DB_PATH,
        db_counts: await db.summary(dbConn),
        errors: errors.length,
        notes,
        duration_ms: durationMs
    };
}

function nextIntervalMs(mode) {
    if (mode === 'hot') return 2 * 60 * 1000;
    if (mode === 'ht' || mode === 'warm') return 5 * 60 * 1000;
    return 15 * 60 * 1000;
}

async function runOnce(dbConn) {
    return runCycle(dbConn);
}

async function main(argv = process.argv.slice(2)) {
    const loop = argv.includes('--loop');
    const once = argv.includes('--once') || !loop;
    const dbArg = argv.indexOf('--db');
    if (dbArg >= 0 && argv[dbArg + 1]) process.env.LA_DB_PATH = argv[dbArg + 1];

    if (String(process.env.LA_ENABLED || '1') === '0') {
        console.log(JSON.stringify({ enabled: false, reason: 'LA_ENABLED=0' }, null, 2));
        return 0;
    }

    const dbConn = await db.openDb(process.env.LA_DB_PATH || db.DEFAULT_DB_PATH);
    try {
        if (loop) {
            let stopping = false;
            const stop = () => { stopping = true; };
            process.on('SIGINT', stop);
            process.on('SIGTERM', stop);
            while (!stopping) {
                const res = await runCycle(dbConn);
                console.log(JSON.stringify(res, null, 2));
                if (stopping) break;
                await sleep(nextIntervalMs(res.mode));
            }
            return 0;
        }
        if (once) {
            const res = await runCycle(dbConn);
            console.log(JSON.stringify(res, null, 2));
            return 0;
        }
        return 0;
    } finally {
        try { await dbConn.close(); } catch (_) {}
    }
}

if (require.main === module) {
    main().then(code => process.exit(code)).catch(err => {
        console.error(`collector F0 falló: ${err.stack || err.message}`);
        process.exit(1);
    });
}

module.exports = {
    MAX_HOT,
    MAX_WARM,
    runCycle,
    runOnce,
    main,
    nextIntervalMs,
    getLiveCandidates,
    eventFromEspnScoreboard,
    canonicalLeagueId,
    canonicalizeEventLeague,
    mergeLiveCandidates,
    priorityOf,
    isEligible,
    persist,
    selectEligible,
    selectWarmCandidates,
    eventMinuteValue,
    isExcluded,
    fetchLiveMatchData,
    persistLiveMatchData,
    processLiveMatch,
    buildMarketRows,
    edgePct,
    minAlertEdgePct,
    maxAlertEdgePct,
    minAlertMinute,
    minAlertOdds,
    fractionalKelly,
    sweepPendingAlerts,
    matchRowFromInfo,
    snapshotRowFromInfo,
    qualityFor
};
