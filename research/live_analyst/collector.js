#!/usr/bin/env node
'use strict';

// Carga local; las variables del entorno del sistema tienen prioridad.
require('./env').loadEnv();

/**
 * collector.js — F0 standalone del Analista de Eventos en Vivo.
 *
 * Aislamiento:
 *  - solo escribe en research/live_analyst/data/live_analyst.sqlite
 *  - NO importa recolector_ml, base_datos_quant ni nada que escriba producción
 *  - reutiliza ESPN/FotMob/5Dollar en modo lectura
 *  - no envía Telegram (F0; LA_DRY_RUN=1 por defecto)
 *
 * Uso:
 *   node research/live_analyst/collector.js --once
 *   node research/live_analyst/collector.js --loop
 *   LA_ENABLED=0 node research/live_analyst/collector.js --once   # kill switch
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('./db');
const fiveRaw = require('./five_dollar_raw');
const metrics = require('./metrics');
const modelBaseline = require('./model_baseline');
const alerts = require('./alerts');
const ESPN = require('../../ia/vivo/espn_cliente');
const FOTMOB = require('../../ia/vivo/fotmob_cliente');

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
const M2_LINE_MISSING_STATUSES = new Set([
    'goal_line_half_missing',
    'goal_line_half_empty',
    'inplay_missing',
    'line_missing'
]);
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
const PROBE_PATH = path.join(__dirname, 'data', 'probe_m3_result.json');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function nowIso() { return new Date().toISOString(); }
function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
function cleanIso(date) {
    try { return new Date(date).toISOString(); } catch (_) { return nowIso(); }
}
function seasonFor(kickoffUtc) {
    const d = new Date(kickoffUtc);
    const y = d.getUTCFullYear();
    const start = d.getUTCMonth() >= 6 ? y : y - 1;
    return `${start}/${String(start + 1).slice(-2)}`;
}
function isHT(info) {
    return /HT|Halftime|Half-time|Descanso|Entretiempo/i.test(String(info?.estado || ''))
        || (Number(info?.minuto) === 45 && /HT|Half/i.test(String(info?.estado || '')));
}
function isAbandoned(info) {
    return /abandon|postpon|cancel|suspend/i.test(String(info?.estado || ''));
}
function isET(info) {
    return /\b(AET|ET|Pens|Penalties|Shootout)\b/i.test(String(info?.estado || ''));
}
function periodFor(info) {
    if (info?.esFinal) return 'FT';
    if (isHT(info)) return 'HT';
    return Number(info?.minuto) <= 45 ? '1H' : '2H';
}
function minuteFor(info) {
    if (info?.esFinal) return 90;
    if (isHT(info)) return 45;
    return Math.max(0, Number(info?.minuto) || 0);
}
function statusFor(info) {
    if (isAbandoned(info)) return 'abandoned';
    if (info?.esFinal) return 'ft';
    if (isHT(info)) return 'ht';
    return 'live';
}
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

/**
 * no_xgot: el partido ya pasó el minuto 15 y sus últimos 3 snapshots
 * (incluido el actual, si ya se persistió) tienen xgot nulos.
 * Se recalcula en cada ciclo; nunca se usa como skip duro.
 */
function noXgotFromRows(rows) {
    const list = Array.isArray(rows) ? rows.slice(0, 3) : [];
    if (list.length < 3) return false;
    const latestMinute = Number(list[0]?.minute);
    if (!Number.isFinite(latestMinute) || latestMinute <= 15) return false;
    return list.every(r => r.xgot_home === null && r.xgot_away === null);
}

async function isNoXgot(dbConn, matchId) {
    try {
        const rows = await db.getLastSnapshots(dbConn, matchId, 3);
        return noXgotFromRows(rows);
    } catch (_) {
        return false;
    }
}

function xgotMissingFor(snapshot) {
    return Number(snapshot?.minute) > 15
        && (snapshot?.xgot_home === null || snapshot?.xgot_home === undefined
            || snapshot?.xgot_away === null || snapshot?.xgot_away === undefined);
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
 * Captura temprana de baseline (10'–19', 0-0, 1H): solo estado/stats, sin
 * llamar a 5Dollar ni evaluar mercados. Así a los 20' ya hay baseline de 10'.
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

function eventMinute(ev) {
    const m = String(ev?.min || '').match(/(\d+)/);
    return m ? Number(m[1]) : null;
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

async function selectEligible(list, dbConn, { limit = MAX_HOT } = {}) {
    const candidates = await Promise.all((Array.isArray(list) ? list : [])
        .map(async (ev, idx) => {
            const canonical = canonicalizeEventLeague(ev);
            return {
                ev: canonical,
                idx,
                prio: priorityOf(canonical.ligaId),
                no_xgot: await isNoXgot(dbConn, canonical.id),
                infoLite: { ligaId: canonical.ligaId, ligaNombre: canonical.ligaNombre }
            };
        }));
    return candidates
        .filter(x => isEligible(x.infoLite))
        .sort((a, b) => (Number(a.no_xgot) - Number(b.no_xgot))
            || (a.prio - b.prio)
            || (a.idx - b.idx))
        .slice(0, Math.max(0, Number(limit) || 0))
        .map(x => ({ ...x.ev, no_xgot: x.no_xgot }));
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
    let base = [];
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

function probeM3() {
    try {
        const p = JSON.parse(fs.readFileSync(PROBE_PATH, 'utf8'));
        return { supported: p.m3_supported === true, result: p };
    } catch (_) {
        return { supported: false, result: null };
    }
}

function matchRowFromInfo(info, event, sourceFixtureId = null) {
    const kickoff = event?.fecha ? cleanIso(event.fecha) : nowIso();
    const status = statusFor(info);
    const fixtureId = sourceFixtureId ? String(sourceFixtureId) : null;
    const ht = isHT(info) ? { home: num(info?.local?.goles) ?? 0, away: num(info?.visitante?.goles) ?? 0 } : { home: null, away: null };
    const ft = info?.esFinal ? { home: num(info?.local?.goles) ?? 0, away: num(info?.visitante?.goles) ?? 0 } : { home: null, away: null };
    const ft90 = info?.esFinal && !isET(info) ? ft : { home: null, away: null };
    return {
        match_id: String(info.partidoId),
        source_fixture_id: fixtureId,
        five_dollar_fixture_id: fixtureId,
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
        first_goal_minute: null,
        last_snapshot_at: nowIso(),
        closed_at: info?.esFinal || status === 'abandoned' ? nowIso() : null,
        coverage_json: null,
        created_at: nowIso()
    };
}

function snapshotRowFromInfo(info, match, bet365Odds, fotmobLive) {
    const capturedAt = nowIso();
    const period = periodFor(info);
    const minute = minuteFor(info);
    const status = statusFor(info);
    const sl = info.statsL || {};
    const sv = info.statsV || {};
    const fm = fotmobLive || {};
    const scoreHome = num(info?.local?.goles) ?? 0;
    const scoreAway = num(info?.visitante?.goles) ?? 0;

    return {
        snapshot_id: db.snapshotId(match.match_id, period, minute),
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
        last_goal_ts_utc: null,
        last_red_ts_utc: null,

        xg_home: num(fm.xgL),
        xg_away: num(fm.xgV),
        xgot_home: num(fm.xgotL),
        xgot_away: num(fm.xgotV),
        shots_home: num(sl.totalShots),
        shots_away: num(sv.totalShots),
        sot_home: num(sl.shotsOnTarget),
        sot_away: num(sv.shotsOnTarget),
        shots_in_box_home: num(fm.shotsInBoxL),
        shots_in_box_away: num(fm.shotsInBoxV),
        big_chances_home: num(fm.bigChancesL),
        big_chances_away: num(fm.bigChancesV),
        big_chances_missed_home: num(fm.bigChancesMissedL),
        big_chances_missed_away: num(fm.bigChancesMissedV),
        touches_box_home: num(fm.touchesBoxL),
        touches_box_away: num(fm.touchesBoxV),
        corners_home: num(sl.wonCorners),
        corners_away: num(sv.wonCorners),
        possession_home: num(sl.possessionPct),
        possession_away: num(sv.possessionPct),
        dangerous_attacks_home: num(sl.dangerousAttacks),
        dangerous_attacks_away: num(sv.dangerousAttacks),

        delta_window_min: null,
        delta_baseline_snapshot_id: null,
        delta_quality: 'missing',
        delta_xgot_home_10: null,
        delta_xgot_away_10: null,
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
        delta_dangerous_attacks_home_10: null,
        delta_dangerous_attacks_away_10: null,
        pressure_home: null,
        pressure_away: null,
        data_quality: 'missing',
        raw_json: null,
        created_at: capturedAt
    };
}

function marketsForSnapshot(snapshot, bet365Odds) {
    if (!bet365Odds) return [];
    const total = Number(snapshot.score_home) + Number(snapshot.score_away);
    const out = [];
    const m1 = fiveRaw.extractM1(bet365Odds, total);
    if (m1) out.push(m1);
    const m2 = fiveRaw.extractM2(bet365Odds);
    if (m2) out.push(m2);
    // M3: la sonda F0 dio negativa. extractM3 devuelve null a propósito.
    const m3 = fiveRaw.extractM3(bet365Odds);
    if (m3) out.push(m3);
    return out.map(m => ({
        snapshot_id: snapshot.snapshot_id,
        match_id: snapshot.match_id,
        market_key: m.market_key,
        selection: m.selection,
        line: m.line,
        price: m.price,
        bookmaker: m.bookmaker || 'Bet365',
        suspended: 0,
        implied_prob: m.price ? Number((1 / m.price).toFixed(6)) : null,
        source_ts_utc: snapshot.source_ts_utc
    }));
}

function pickBaseline(rows, capturedAt) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const target = Date.parse(capturedAt) - 10 * 60 * 1000;
    return rows
        .slice()
        .sort((a, b) => Math.abs(Date.parse(a.captured_at_utc) - target) - Math.abs(Date.parse(b.captured_at_utc) - target))[0];
}

async function enrichSnapshotWithDeltas(dbConn, snapshot) {
    const captured = Date.parse(snapshot.captured_at_utc);
    const from = new Date(captured - 12 * 60 * 1000).toISOString();
    const to = new Date(captured - 8 * 60 * 1000).toISOString();
    const rows = await db.getRecentSnapshots(dbConn, snapshot.match_id, snapshot.period, from, to, 12);
    const baseline = pickBaseline(rows, snapshot.captured_at_utc);
    const delta = metrics.computeDeltas(snapshot, baseline);
    Object.assign(snapshot, delta);
    const pressure = metrics.computePressure(delta);
    snapshot.pressure_home = pressure.pressure_home;
    snapshot.pressure_away = pressure.pressure_away;
    return { baseline, delta, pressure };
}

function qualityFor(snapshot, markets) {
    const core = [
        snapshot.xgot_home, snapshot.xgot_away,
        snapshot.touches_box_home, snapshot.touches_box_away,
        snapshot.shots_in_box_home, snapshot.shots_in_box_away
    ].every(v => Number.isFinite(v));
    const hasStats = [snapshot.shots_home, snapshot.shots_away, snapshot.sot_home, snapshot.sot_away].some(v => Number.isFinite(v));
    if (core && markets.length > 0) return 'complete';
    if (hasStats || markets.length > 0 || core) return 'partial';
    return 'missing';
}

function validEvaluation(evaluation) {
    if (!evaluation) return false;
    const p = Number(evaluation.p_model);
    const fair = Number(evaluation.fair_odds);
    const min = Number(evaluation.min_odds);
    return Number.isFinite(p) && p > 0
        && Number.isFinite(fair) && fair > 1
        && Number.isFinite(min) && min > 1;
}

async function persist(dbConn, matchRow, snapshot, markets, {
    settleHT = null,
    settleFT = null,
    abandoned = false,
    evaluations = []
} = {}) {
    return db.withTransaction(dbConn, async () => {
        // No pisar HT/FT ya guardados con null en un update posterior.
        const existing = await db.getMatch(dbConn, matchRow.match_id);
        const merged = { ...matchRow };
        for (const k of ['ht_home', 'ht_away', 'ft90_home', 'ft90_away', 'ft_home', 'ft_away', 'first_goal_minute']) {
            if ((merged[k] === null || merged[k] === undefined) && existing && existing[k] !== null && existing[k] !== undefined) {
                merged[k] = existing[k];
            }
        }
        if (!merged.source_fixture_id && existing?.source_fixture_id) merged.source_fixture_id = existing.source_fixture_id;
        if (!merged.five_dollar_fixture_id && existing?.five_dollar_fixture_id) merged.five_dollar_fixture_id = existing.five_dollar_fixture_id;
        if (!merged.source_fixture_id && merged.five_dollar_fixture_id) merged.source_fixture_id = merged.five_dollar_fixture_id;
        if (!merged.five_dollar_fixture_id && merged.source_fixture_id) merged.five_dollar_fixture_id = merged.source_fixture_id;
        await db.upsertMatch(dbConn, merged);
        await db.deleteSnapshotMarkets(dbConn, snapshot.snapshot_id);
        await db.upsertSnapshot(dbConn, snapshot);
        for (const m of markets) await db.upsertSnapshotMarket(dbConn, m);

        const createdAlerts = [];
        let predictionsWritten = 0;
        const predictionErrors = [];
        const evalList = Array.isArray(evaluations) ? evaluations : [];
        for (let i = 0; i < evalList.length; i++) {
            const evaluation = evalList[i];
            if (!validEvaluation(evaluation)) {
                predictionErrors.push(`invalid_prediction_${evaluation?.market_key || i}`);
                continue;
            }
            const createdAt = nowIso();
            const predictionId = db.alertId(['pred', snapshot.snapshot_id, evaluation.market_key, evaluation.selection]);
            try {
                const saved = await db.withSavepoint(dbConn, `prediction_${i}`, async () => {
                    const predictionContext = {
                        ...(evaluation.context || {}),
                        league_name: matchRow.league_name,
                        home_team: matchRow.home_team,
                        away_team: matchRow.away_team
                    };
                    const predictionRow = {
                        prediction_id: predictionId,
                        snapshot_id: snapshot.snapshot_id,
                        match_id: snapshot.match_id,
                        market_key: evaluation.market_key,
                        selection: evaluation.selection,
                        line: evaluation.line,
                        minute: snapshot.minute,
                        score_home: snapshot.score_home,
                        score_away: snapshot.score_away,
                        p_model: evaluation.p_model,
                        fair_odds: evaluation.fair_odds,
                        min_odds: evaluation.min_odds,
                        market_odds: evaluation.market_odds,
                        edge_pct: evaluation.edge_pct,
                        passes_context: evaluation.passes_context ? 1 : 0,
                        passes_price: evaluation.passes_price ? 1 : 0,
                        verdict: evaluation.verdict,
                        model_version: evaluation.model_version,
                        reason_codes: JSON.stringify(evaluation.reason_codes || []),
                        context_json: JSON.stringify(predictionContext),
                        created_at: createdAt
                    };
                    await db.upsertPrediction(dbConn, predictionRow);

                    let alertRow = null;
                    if (evaluation.passes_context
                        && ['ENTRAR', 'NO ENTRAR - mal precio'].includes(evaluation.verdict)) {
                        const limit = await alerts.checkRateLimit(dbConn, {
                            matchId: snapshot.match_id,
                            marketKey: evaluation.market_key,
                            line: evaluation.line,
                            selection: evaluation.selection,
                            verdict: evaluation.verdict,
                            now: Date.parse(createdAt)
                        });
                        if (limit.allowed) {
                            alertRow = alerts.buildAlertRow({
                                snapshot,
                                match: matchRow,
                                evaluation,
                                predictionId,
                                createdAt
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
        } else if (settleHT) {
            await db.updateMatchHT(dbConn, matchRow.match_id, settleHT.home, settleHT.away, snapshot.captured_at_utc);
            await db.settleHTAlerts(dbConn, matchRow.match_id, settleHT.home, settleHT.away);
        } else if (settleFT) {
            await db.updateMatchFT(dbConn, matchRow.match_id, {
                ftHome: settleFT.ftHome,
                ftAway: settleFT.ftAway,
                ft90Home: settleFT.ft90Home,
                ft90Away: settleFT.ft90Away,
                snapshotAt: snapshot.captured_at_utc,
                closedAt: nowIso()
            });
            if (merged.ht_home === null || merged.ht_home === undefined
                || merged.ht_away === null || merged.ht_away === undefined) {
                // El loop no capturó el HT: M2 no se puede liquidar y no debe
                // quedar abierta para siempre.
                await db.voidOpenAlertsForMarket(dbConn, matchRow.match_id, 'HT_UNDER_0_5', 'ht_missing_at_ft90');
            } else {
                await db.settleHTAlerts(dbConn, matchRow.match_id, merged.ht_home, merged.ht_away);
            }
            await db.settleFTAlerts(dbConn, matchRow.match_id, settleFT.ft90Home, settleFT.ft90Away);
        }
        return { alerts: createdAlerts, predictions: predictionsWritten, prediction_errors: predictionErrors };
    });
}

function _leagueTokens(value) {
    const stop = new Set([
        'liga', 'league', 'primera', 'division', 'serie', 'professional',
        'profesional', 'the', 'del', 'las', 'los', 'una', 'cup', 'copa'
    ]);
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .split(/[^a-z0-9]+/)
        .filter(w => w.length > 2 && !stop.has(w));
}

function _leagueOverlap(a, b) {
    const ta = _leagueTokens(a);
    const tb = _leagueTokens(b);
    return ta.some(x => tb.some(y => x === y || x.includes(y) || y.includes(x)));
}

/** Motivo concreto cuando el fixture no aparece en la ventana de 5Dollar. */
function classifyFixtureMiss(fixtures, info) {
    const list = Array.isArray(fixtures) ? fixtures : [];
    if (!list.length) return 'empty_feed';
    const expected = _leagueTokens(info?.ligaNombre);
    if (expected.length >= 2) {
        const anyLeague = list.some(f => _leagueOverlap(f?.league?.name, info.ligaNombre));
        if (!anyLeague) return 'no_league_match';
    }
    return 'no_team_match';
}

/**
 * Resuelve cuotas en este orden:
 *  1) ID persistido (matches.five_dollar_fixture_id) → /fixtures/{id}/odds.
 *  2) Matching por equipos en la ventana de hoy.
 *  3) Matching por equipos en la ventana "late" (cruce de medianoche UTC).
 * Si el ID falla (404/vacío), se reintenta matching y se informa id_404.
 */
async function fetchOddsForInfo(info, fixtures, opts = {}) {
    const deps = opts.deps || fiveRaw;
    const knownId = opts.knownFixtureId ? String(opts.knownFixtureId) : null;
    let knownError = null;

    if (knownId) {
        try {
            const raw = await deps.getOdds(knownId);
            if (raw) {
                const odds = (deps.bet365Odds || fiveRaw.bet365Odds)(raw);
                return {
                    fixture: { id: knownId },
                    odds,
                    rawOdds: raw,
                    error: odds ? null : 'no_bet365_odds',
                    source: 'persisted_id'
                };
            }
            knownError = 'id_404';
        } catch (err) {
            knownError = Number(err?.status) === 404 || /404|not found/i.test(String(err?.message))
                ? 'id_404'
                : 'id_error';
        }
    }

    const current = Array.isArray(fixtures) ? fixtures : [];
    let fixture = deps.findFixture(current, info?.local?.nombre, info?.visitante?.nombre, { preferLive: true });
    let source = 'name_match';
    if (!fixture?.id && Array.isArray(opts.lateFixtures) && opts.lateFixtures.length) {
        fixture = deps.findFixture(opts.lateFixtures, info?.local?.nombre, info?.visitante?.nombre, { preferLive: true });
        if (fixture?.id) source = 'late_window';
    }

    if (!fixture?.id) {
        const late = Array.isArray(opts.lateFixtures) ? opts.lateFixtures : [];
        const reason = classifyFixtureMiss(current.length ? current : late, info);
        return {
            fixture: null,
            odds: null,
            rawOdds: null,
            error: knownError || reason,
            source: null,
            miss_reason: knownError || reason
        };
    }

    try {
        const raw = await deps.getOdds(fixture.id);
        if (!raw) {
            return {
                fixture,
                odds: null,
                rawOdds: null,
                error: knownError || 'id_404',
                source,
                miss_reason: knownError || 'id_404'
            };
        }
        return {
            fixture,
            odds: (deps.bet365Odds || fiveRaw.bet365Odds)(raw),
            rawOdds: raw,
            error: null,
            source
        };
    } catch (err) {
        return {
            fixture,
            odds: null,
            rawOdds: null,
            error: err.message,
            source,
            miss_reason: Number(err?.status) === 404 ? 'id_404' : 'odds_error'
        };
    }
}

async function processLiveMatch(dbConn, event, fixtures, opts = {}) {
    const deps = {
        espn: opts.deps?.espn || ESPN,
        fotmob: opts.deps?.fotmob || FOTMOB,
        five: opts.deps?.five || fiveRaw
    };
    const info = await deps.espn.obtenerResumenEnVivoESPN(event.id, {
        usarFiveDollar: false,
        soloFiveDollarCache: true
    });
    if (!info) return { skipped: true, reason: 'no_summary' };
    if (!info.esEnVivo && !info.esFinal && !isHT(info)) {
        return { skipped: true, reason: 'not_live' };
    }

    const warm = Boolean(opts.warmOnly);
    const minuteNow = minuteFor(info);
    if (warm) {
        const score00 = (num(info?.local?.goles) ?? 0) === 0
            && (num(info?.visitante?.goles) ?? 0) === 0;
        if (periodFor(info) !== '1H' || !score00 || minuteNow < 8 || minuteNow > 20) {
            return { skipped: true, reason: 'warm_window_miss' };
        }
    }

    // ID persistido: evita re-matchear contra la lista live en cada tick.
    let existing = null;
    try { existing = await db.getMatch(dbConn, info.partidoId); } catch (_) { existing = null; }
    const knownFixtureId = existing?.five_dollar_fixture_id || existing?.source_fixture_id || null;

    let oddsInfo;
    if (warm) {
        oddsInfo = { fixture: null, odds: null, rawOdds: null, error: 'warm_mode', source: null };
    } else {
        oddsInfo = await fetchOddsForInfo(info, fixtures, {
            knownFixtureId,
            lateFixtures: opts.lateFixtures,
            deps: deps.five
        });
    }

    let fotmobLive = null;
    try {
        const fm = await deps.fotmob.obtenerDatosPartidoFotMob(info.local.nombre, info.visitante.nombre, { esEnVivo: true });
        fotmobLive = fm?.liveStats || null;
    } catch (_) { fotmobLive = null; }

    const fixtureId = oddsInfo.fixture?.id || knownFixtureId || null;
    const matchRow = matchRowFromInfo(info, event, fixtureId);
    const snapshot = snapshotRowFromInfo(info, matchRow, oddsInfo.odds, fotmobLive);
    await enrichSnapshotWithDeltas(dbConn, snapshot);
    const markets = warm ? [] : marketsForSnapshot(snapshot, oddsInfo.odds);
    snapshot.data_quality = qualityFor(snapshot, markets);
    const recent = recentGoalOrRed(info, snapshot.minute);
    const m2Window = snapshot.period === '1H'
        && snapshot.score_home === 0 && snapshot.score_away === 0
        && snapshot.minute >= 20 && snapshot.minute <= 32;
    const m2Line = m2Window ? fiveRaw.describeGoalLineHalf(oddsInfo.odds) : null;
    const m2Status = m2Line?.status || null;
    const m2LineMissing = Boolean(m2Window && M2_LINE_MISSING_STATUSES.has(m2Status));
    const hasM2Market = markets.some(m => m.market_key === 'HT_UNDER_0_5');
    const m2Diagnostic = (m2Window && !hasM2Market) ? {
        match_id: matchRow.match_id,
        league_id: matchRow.league_id,
        league_name: matchRow.league_name,
        home_team: matchRow.home_team,
        away_team: matchRow.away_team,
        minute: snapshot.minute,
        period: snapshot.period,
        data_quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        m2_status: m2Status,
        m2_line_missing: m2LineMissing,
        ...fiveRaw.describeGoalLineHalf(oddsInfo.odds),
        five_dollar: fiveRaw.describeFiveDollarMarkets(oddsInfo.rawOdds)
    } : null;
    const xgotMissing = xgotMissingFor(snapshot);

    let evaluations = [];
    let evaluationError = null;
    if (!warm) {
        try {
            evaluations = modelBaseline.evaluateSnapshot(snapshot, markets, {
                recentGoalOrRed: recent,
                m2LineMissing,
                m2Status
            });
        } catch (err) {
            evaluationError = err.message;
            evaluations = [];
        }
    }
    matchRow.coverage_json = JSON.stringify({
        source_fixture_id: matchRow.source_fixture_id,
        five_dollar_fixture_id: matchRow.five_dollar_fixture_id,
        fixture_source: oddsInfo.source || null,
        warm_baseline: warm,
        has_bet365_odds: Boolean(oddsInfo.odds),
        markets: markets.map(m => m.market_key),
        data_quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        xgot_missing: xgotMissing,
        five_dollar_error: oddsInfo.error || null,
        m2_status: m2Status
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

    const persisted = await persist(dbConn, matchRow, snapshot, markets, {
        settleHT,
        settleFT,
        abandoned: status === 'abandoned',
        evaluations
    });

    const delivery = [];
    for (const alertRow of (persisted.alerts || [])) {
        delivery.push(await alerts.deliverAlert(dbConn, alertRow));
    }

    // Recalcular no_xgot con el snapshot recién persistido (no con los 3 previos).
    const noXgot = await isNoXgot(dbConn, matchRow.match_id);

    return {
        skipped: false,
        warm,
        match_id: matchRow.match_id,
        period: snapshot.period,
        minute: snapshot.minute,
        quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        markets: markets.length,
        m1: markets.filter(m => m.market_key === 'OVER_CURRENT_PLUS_0_5').length,
        m2: markets.filter(m => m.market_key === 'HT_UNDER_0_5').length,
        m3: markets.filter(m => m.market_key === 'TEAM_OVER_CURRENT_PLUS_0_5').length,
        predictions: persisted.predictions || 0,
        alerts_entrar: (persisted.alerts || []).filter(a => a.verdict === 'ENTRAR').length,
        alerts_no_entrar: (persisted.alerts || []).filter(a => a.verdict === 'NO ENTRAR - mal precio').length,
        prediction_errors: persisted.prediction_errors || [],
        evaluation_error: evaluationError,
        deliveries: delivery,
        no_xgot: noXgot,
        xgot_missing: xgotMissing,
        m2_line_missing: m2LineMissing,
        m2_status: m2Status,
        m2_diagnostic: m2Diagnostic,
        odds_error: warm ? null : (oddsInfo.error || null),
        fixture_error: warm ? null : (oddsInfo.error || null),
        fixture_miss_reason: oddsInfo.miss_reason || null,
        fixture_source: oddsInfo.source || null,
        five_dollar_fixture_id: matchRow.five_dollar_fixture_id
    };
}

async function settlePendingMatches(dbConn, processedIds) {
    const since = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const pending = await db.getPendingMatches(dbConn, since, MAX_PENDING);
    const results = [];
    for (const match of pending) {
        if (processedIds.has(String(match.match_id))) continue;
        try {
            const info = await ESPN.obtenerResumenEnVivoESPN(match.match_id, {
                usarFiveDollar: false,
                soloFiveDollarCache: true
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
            const matchRow = matchRowFromInfo(
                info,
                event,
                match.five_dollar_fixture_id || match.source_fixture_id
            );
            const snapshot = snapshotRowFromInfo(info, matchRow, null, null);
            snapshot.data_quality = 'partial';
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
            await persist(dbConn, matchRow, snapshot, [], {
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

async function runCycle(dbConn, opts = {}) {
    const startedAt = nowIso();
    const runId = crypto.randomUUID();
    const callsBefore = fiveRaw.stats().calls;
    const errors = [];
    const notes = {};
    let snapshotsWritten = 0;
    let marketsWritten = 0;
    let predictionsWritten = 0;
    let alertsEntrar = 0;
    let alertsNoEntrar = 0;
    let m2LineMissingCount = 0;
    const m2Diagnostics = [];
    let activeMatches = 0;
    let mode = 'cold';
    let live = [];

    const enabled = String(process.env.LA_ENABLED || '1') !== '0';
    if (!enabled) {
        return {
            run_id: runId,
            mode: 'disabled',
            enabled: false,
            dry_run: String(process.env.LA_DRY_RUN || '1') !== '0',
            active_matches: 0,
            snapshots_written: 0,
            markets_written: 0,
            predictions: 0,
            alerts_entrar: 0,
            alerts_no_entrar: 0,
            db: dbConn ? dbConn.path || db.DEFAULT_DB_PATH : db.DEFAULT_DB_PATH,
            db_counts: dbConn ? await db.summary(dbConn) : null,
            five_dollar_calls: 0,
            errors: 0,
            notes: { reason: 'LA_ENABLED=0' },
            duration_ms: 0
        };
    }

    try {
        await modelBaseline.ensureModel(dbConn);
    } catch (err) {
        errors.push(`model_registry: ${err.message}`);
    }

    try {
        live = await getLiveCandidates();
    } catch (err) {
        errors.push(`espn_live: ${err.message}`);
        live = [];
    }

    const m2StatusCounts = {};
    const oddsErrorCounts = {};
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

        // 1) Baseline temprano: stats/estado sin 5Dollar.
        for (const ev of warm) {
            try {
                const res = await processLiveMatch(dbConn, ev, [], { ...opts, warmOnly: true });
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
                    xgot_missing: Boolean(res.xgot_missing),
                    predictions: 0
                };
            } catch (err) {
                errors.push(`warm_${ev.id}: ${err.message}`);
            }
        }

        // 2) Captura normal: una sola lista de fixtures; late window solo si
        //    hay partidos que cruzaron la medianoche UTC.
        let fixtures = [];
        let lateFixtures = [];
        if (hot.length) {
            try {
                fixtures = await fiveRaw.getFixtures();
                notes.fixtures_5d = fixtures.length;
            } catch (err) {
                errors.push(`5d_fixtures: ${err.message}`);
                notes.fixtures_5d = 0;
            }
            const todayStart = Date.UTC(
                new Date().getUTCFullYear(),
                new Date().getUTCMonth(),
                new Date().getUTCDate()
            );
            const needsLate = hot.some(ev => ev?.fecha instanceof Date && ev.fecha.getTime() < todayStart);
            if (needsLate) {
                try {
                    lateFixtures = await fiveRaw.getFixtures({ lateWindow: true });
                    notes.fixtures_5d_late = lateFixtures.length;
                } catch (err) {
                    errors.push(`5d_fixtures_late: ${err.message}`);
                    notes.fixtures_5d_late = 0;
                }
            }
        }

        for (const ev of hot) {
            try {
                const res = await processLiveMatch(dbConn, ev, fixtures, { ...opts, lateFixtures });
                if (res.skipped) {
                    notes.skipped = (notes.skipped || 0) + 1;
                    continue;
                }
                processed.add(res.match_id);
                snapshotsWritten++;
                marketsWritten += res.markets;
                predictionsWritten += res.predictions || 0;
                alertsEntrar += res.alerts_entrar || 0;
                alertsNoEntrar += res.alerts_no_entrar || 0;
                if (res.m2_line_missing) m2LineMissingCount++;
                if (res.m2_diagnostic) m2Diagnostics.push(res.m2_diagnostic);
                if (res.m2_status) m2StatusCounts[res.m2_status] = (m2StatusCounts[res.m2_status] || 0) + 1;
                if (res.fixture_error) oddsErrorCounts[res.fixture_error] = (oddsErrorCounts[res.fixture_error] || 0) + 1;
                notes[`match_${res.match_id}`] = {
                    period: res.period,
                    minute: res.minute,
                    quality: res.quality,
                    delta_quality: res.delta_quality,
                    m1: res.m1,
                    m2: res.m2,
                    m3: res.m3,
                    predictions: res.predictions || 0,
                    alerts_entrar: res.alerts_entrar || 0,
                    alerts_no_entrar: res.alerts_no_entrar || 0,
                    prediction_errors: res.prediction_errors || [],
                    evaluation_error: res.evaluation_error || null,
                    no_xgot: Boolean(res.no_xgot),
                    xgot_missing: Boolean(res.xgot_missing),
                    m2_line_missing: Boolean(res.m2_line_missing),
                    m2_status: res.m2_status || null,
                    m2_diagnostic: res.m2_diagnostic || null,
                    odds_error: res.odds_error || null,
                    fixture_error: res.fixture_error || null,
                    fixture_miss_reason: res.fixture_miss_reason || null,
                    fixture_source: res.fixture_source || null,
                    five_dollar_fixture_id: res.five_dollar_fixture_id || null
                };
            } catch (err) {
                errors.push(`match_${ev.id}: ${err.message}`);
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
        const pending = await settlePendingMatches(dbConn, processed);
        notes.pending_settled = pending.length;
        snapshotsWritten += pending.length;
    } catch (err) {
        errors.push(`pending: ${err.message}`);
    }

    const finishedAt = nowIso();
    const durationMs = Date.parse(finishedAt) - Date.parse(startedAt);
    const fiveCalls = Math.max(0, fiveRaw.stats().calls - callsBefore);
    const m3Probe = probeM3();
    notes.m3_supported = m3Probe.supported;
    notes.m3_note = m3Probe.supported
        ? 'sonda positiva; parser M3 pendiente de validación, no se alerta'
        : 'sonda negativa; MVP F1 sale con M1 + M2 y M3 solo en model_predictions';
    notes.m2_line_missing = m2LineMissingCount;
    notes.m2_statuses = m2StatusCounts;
    notes.m2_diagnostics = m2Diagnostics.slice(0, 10);
    notes.m2_note = 'M2 solo alerta con goal_line_half.inplay.line === 0.5; other_line no es missing';
    notes.odds_errors = oddsErrorCounts;
    notes.warm_snapshots = warmSnapshots;
    if (errors.length) notes.errors_detail = errors.slice(0, 10);

    const run = {
        run_id: runId,
        started_at: startedAt,
        finished_at: finishedAt,
        mode,
        active_matches: activeMatches,
        snapshots_written: snapshotsWritten,
        markets_written: marketsWritten,
        predictions: predictionsWritten,
        alerts_entrar: alertsEntrar,
        alerts_no_entrar: alertsNoEntrar,
        five_dollar_calls: fiveCalls,
        errors: errors.length,
        duration_ms: durationMs,
        notes: JSON.stringify(notes)
    };
    try {
        await db.recordRun(dbConn, run);
    } catch (err) {
        errors.push(`run_record: ${err.message}`);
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
        alerts_entrar: alertsEntrar,
        alerts_no_entrar: alertsNoEntrar,
        db: dbConn.path || process.env.LA_DB_PATH || db.DEFAULT_DB_PATH,
        db_counts: await db.summary(dbConn),
        five_dollar_calls: fiveCalls,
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
    M2_LINE_MISSING_STATUSES,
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
    isNoXgot,
    noXgotFromRows,
    xgotMissingFor,
    eventMinuteValue,
    isExcluded,
    fetchOddsForInfo,
    classifyFixtureMiss,
    processLiveMatch,
    matchRowFromInfo,
    snapshotRowFromInfo,
    marketsForSnapshot,
    qualityFor
};
