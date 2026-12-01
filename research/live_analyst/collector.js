#!/usr/bin/env node
'use strict';

// Carga local; las variables del entorno del sistema tienen prioridad.
require('./env').loadEnv();

/**
 * collector.js — radar PAPER de contexto/presión en vivo.
 *
 * Aislamiento:
 *  - solo escribe en research/live_analyst/data/live_analyst.sqlite
 *  - NO importa recolector_ml, base_datos_quant ni nada que escriba producción
 *  - reutiliza ESPN/FotMob en modo lectura para stats
 *  - no envía Telegram salvo LA_DRY_RUN=0 con credenciales LA_*
 *
 * Uso:
 *   node research/live_analyst/collector.js --once
 *   node research/live_analyst/collector.js --loop
 *   LA_ENABLED=0 node research/live_analyst/collector.js --once   # kill switch
 */

const crypto = require('crypto');

const db = require('./db');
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
    const candidates = await Promise.all((Array.isArray(list) ? list : [])
        .map(async (ev, idx) => {
            const canonical = canonicalizeEventLeague(ev);
            return {
                ev: canonical,
                idx,
                prio: priorityOf(canonical.ligaId),
                m2_window: isM2Window(canonical),
                no_xgot: dbConn ? await isNoXgot(dbConn, canonical.id) : false,
                infoLite: { ligaId: canonical.ligaId, ligaNombre: canonical.ligaNombre }
            };
        }));
    return candidates
        .filter(x => isEligible(x.infoLite))
        .sort((a, b) => (Number(b.m2_window) - Number(a.m2_window))
            || (Number(a.no_xgot) - Number(b.no_xgot))
            || (a.prio - b.prio)
            || (a.idx - b.idx))
        .slice(0, Math.max(0, Number(limit) || 0))
        .map(x => ({ ...x.ev, no_xgot: x.no_xgot, m2_window: x.m2_window }));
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

function matchRowFromInfo(info, event) {
    const kickoff = event?.fecha ? cleanIso(event.fecha) : nowIso();
    const status = statusFor(info);
    const ht = isHT(info) ? { home: num(info?.local?.goles) ?? 0, away: num(info?.visitante?.goles) ?? 0 } : { home: null, away: null };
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
        first_goal_minute: null,
        last_snapshot_at: nowIso(),
        closed_at: info?.esFinal || status === 'abandoned' ? nowIso() : null,
        coverage_json: null,
        created_at: nowIso()
    };
}

function snapshotRowFromInfo(info, match, fotmobLive) {
    const capturedAt = nowIso();
    const period = periodFor(info);
    const minute = minuteFor(info);
    const status = statusFor(info);
    const sl = info.statsL || {};
    const sv = info.statsV || {};
    const fm = fotmobLive || {};
    const cv = info.contextoVivo || {};
    const tieneComentario = Boolean(cv.tieneComentario);
    // Sin telemetría, los contadores de boxscore de ESPN quedan en 0 por
    // defecto; no deben interpretarse como datos reales.
    const tel = info?.telemetriaDisponible !== false;
    const scoreHome = num(info?.local?.goles) ?? 0;
    const scoreAway = num(info?.visitante?.goles) ?? 0;

    // Señales ESPN que antes se descartaban. Solo se consideran válidas si
    // hubo commentary: sin él, los contadores quedan en 0 pero no informan.
    const espnSide = (side) => {
        const stats = side === 'home' ? sl : sv;
        const pick = (homeKey, awayKey) => num(side === 'home' ? cv[homeKey] : cv[awayKey]);
        const boxDirect = num(stats.shotsInsideBox);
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
            shotsInBox: boxDirect !== null ? boxDirect : boxFromText,
            bigChances: bigFromText
        };
    };
    const espnHome = espnSide('home');
    const espnAway = espnSide('away');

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
        shots_home: tel ? num(sl.totalShots) : null,
        shots_away: tel ? num(sv.totalShots) : null,
        sot_home: tel ? num(sl.shotsOnTarget) : null,
        sot_away: tel ? num(sv.shotsOnTarget) : null,
        shots_in_box_home: num(fm.shotsInBoxL),
        shots_in_box_away: num(fm.shotsInBoxV),
        big_chances_home: num(fm.bigChancesL),
        big_chances_away: num(fm.bigChancesV),
        big_chances_missed_home: num(fm.bigChancesMissedL),
        big_chances_missed_away: num(fm.bigChancesMissedV),
        touches_box_home: num(fm.touchesBoxL),
        touches_box_away: num(fm.touchesBoxV),
        corners_home: tel ? num(sl.wonCorners) : null,
        corners_away: tel ? num(sv.wonCorners) : null,
        possession_home: num(sl.possessionPct),
        possession_away: num(sv.possessionPct),
        dangerous_attacks_home: num(sl.dangerousAttacks),
        dangerous_attacks_away: num(sv.dangerousAttacks),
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
    const pressure = metrics.computePressureTiered(delta);
    snapshot.pressure_home = pressure.pressure_home;
    snapshot.pressure_away = pressure.pressure_away;
    snapshot.pressure_source = pressure.pressure_source;
    snapshot.pressure_source_home = pressure.pressure_source_home;
    snapshot.pressure_source_away = pressure.pressure_source_away;
    return { baseline, delta, pressure };
}

function qualityFor(snapshot) {
    if (snapshot.pressure_source === 'espn_fallback'
        || snapshot.pressure_source === 'espn_fallback_text') {
        return 'espn_fallback';
    }
    const core = [
        snapshot.xgot_home, snapshot.xgot_away,
        snapshot.touches_box_home, snapshot.touches_box_away,
        snapshot.shots_in_box_home, snapshot.shots_in_box_away
    ].every(v => Number.isFinite(v));
    const hasStats = [snapshot.shots_home, snapshot.shots_away, snapshot.sot_home, snapshot.sot_away]
        .some(v => Number.isFinite(v));
    if (core && hasStats) return 'complete';
    if (hasStats || core) return 'partial';
    return 'missing';
}

function validEvaluation(evaluation) {
    if (!evaluation) return false;
    // Los diagnósticos con p_model=0.5 no son predicciones: no deben poblar
    // model_predictions en cada tick.
    if (evaluation.is_diagnostic) return false;
    const p = Number(evaluation.p_model);
    return Number.isFinite(p) && p > 0
        && ['ALERTA', 'NO_ALERTA'].includes(evaluation.verdict);
}

async function persist(dbConn, matchRow, snapshot, {
    settleHT = null,
    settleFT = null,
    abandoned = false,
    evaluations = []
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

        const createdAlerts = [];
        let predictionsWritten = 0;
        const predictionErrors = [];
        const evalList = Array.isArray(evaluations) ? evaluations : [];
        for (let i = 0; i < evalList.length; i++) {
            const evaluation = evalList[i];
            // Diagnóstico de presión no calculable: no es predicción y no debe
            // ensuciar model_predictions ni los errores del run.
            if (evaluation?.is_diagnostic) continue;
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
                        passes_context: evaluation.passes_context ? 1 : 0,
                        verdict: evaluation.verdict,
                        model_version: evaluation.model_version,
                        reason_codes: JSON.stringify(evaluation.reason_codes || []),
                        context_json: JSON.stringify(predictionContext),
                        created_at: createdAt
                    };
                    await db.upsertPrediction(dbConn, predictionRow);

                    let alertRow = null;
                    if (evaluation.verdict === 'ALERTA') {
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

async function processLiveMatch(dbConn, event, opts = {}) {
    const deps = {
        espn: opts.deps?.espn || ESPN,
        fotmob: opts.deps?.fotmob || FOTMOB
    };
    const errorSink = Array.isArray(opts.errorSink) ? opts.errorSink : null;
    const info = await deps.espn.obtenerResumenEnVivoESPN(event.id, {
        usarFiveDollar: false,
        usarFotMob: false,
        omitirExtrasLentos: true,
        omitirAlineaciones: true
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

    let fotmobLive = null;
    try {
        const fm = await deps.fotmob.obtenerDatosPartidoFotMob(info.local.nombre, info.visitante.nombre, { esEnVivo: true });
        fotmobLive = fm?.liveStats || null;
    } catch (_) { fotmobLive = null; }

    const matchRow = matchRowFromInfo(info, event);
    const snapshot = snapshotRowFromInfo(info, matchRow, fotmobLive);
    await enrichSnapshotWithDeltas(dbConn, snapshot);
    snapshot.data_quality = qualityFor(snapshot);
    const recent = recentGoalOrRed(info, snapshot.minute);
    const xgotMissing = xgotMissingFor(snapshot);

    let evaluations = [];
    let evaluationError = null;
    if (!warm) {
        try {
            evaluations = modelBaseline.evaluateSnapshot(snapshot, {
                recentGoalOrRed: recent
            });
        } catch (err) {
            evaluationError = err.message;
            evaluations = [];
        }
    }
    matchRow.coverage_json = JSON.stringify({
        warm_baseline: warm,
        data_quality: snapshot.data_quality,
        delta_quality: snapshot.delta_quality,
        pressure_source: snapshot.pressure_source,
        xgot_missing: xgotMissing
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
        evaluations
    });

    const delivery = [];
    for (const alertRow of (persisted.alerts || [])) {
        try {
            delivery.push(await alerts.deliverAlert(dbConn, alertRow));
        } catch (err) {
            const msg = `alert_${alertRow.alert_id}: ${err.message}`;
            if (errorSink) errorSink.push(msg);
            delivery.push({ status: 'error', error: msg });
        }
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
        predictions: persisted.predictions || 0,
        alerts: (persisted.alerts || []).length,
        prediction_errors: persisted.prediction_errors || [],
        evaluation_error: evaluationError,
        deliveries: delivery,
        no_xgot: noXgot,
        xgot_missing: xgotMissing
    };
}

async function settlePendingMatches(dbConn, processedIds, deadline = Infinity) {
    const since = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
    const pending = await db.getPendingMatches(dbConn, since, MAX_PENDING);
    const results = [];
    for (const match of pending) {
        if (Date.now() > deadline) break;
        if (processedIds.has(String(match.match_id))) continue;
        try {
            const info = await ESPN.obtenerResumenEnVivoESPN(match.match_id, {
                usarFiveDollar: false,
                usarFotMob: false,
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
            const snapshot = snapshotRowFromInfo(info, matchRow, null);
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
    let predictionsWritten = 0;
    let alertsTotal = 0;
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
        await modelBaseline.ensureModel(dbConn);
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
                    xgot_missing: Boolean(res.xgot_missing),
                    predictions: 0
                };
            } catch (err) {
                errors.push(`warm_${ev.id}: ${err.message}`);
            }
        }

        // 2) Captura normal hot: solo ESPN/FotMob stats.
        for (const ev of hot) {
            if (Date.now() > deadline) {
                notes.budget_exhausted = 'hot';
                break;
            }
            try {
                const res = await processLiveMatch(dbConn, ev, { ...opts, errorSink: errors });
                if (res.skipped) {
                    notes.skipped = (notes.skipped || 0) + 1;
                    continue;
                }
                processed.add(res.match_id);
                snapshotsWritten++;
                predictionsWritten += res.predictions || 0;
                alertsTotal += res.alerts || 0;
                notes[`match_${res.match_id}`] = {
                    period: res.period,
                    minute: res.minute,
                    quality: res.quality,
                    delta_quality: res.delta_quality,
                    predictions: res.predictions || 0,
                    alerts: res.alerts || 0,
                    prediction_errors: res.prediction_errors || [],
                    evaluation_error: res.evaluation_error || null,
                    no_xgot: Boolean(res.no_xgot),
                    xgot_missing: Boolean(res.xgot_missing)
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
        const pending = await settlePendingMatches(dbConn, processed, deadline);
        notes.pending_settled = pending.length;
        snapshotsWritten += pending.length;
    } catch (err) {
        errors.push(`pending: ${err.message}`);
    }

    const finishedAt = nowIso();
    const durationMs = Date.parse(finishedAt) - Date.parse(startedAt);
    notes.warm_snapshots = warmSnapshots;
    if (errors.length) notes.errors_detail = errors.slice(0, 10);

    let alertsOpen = 0;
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

    return {
        run_id: runId,
        mode,
        enabled: true,
        dry_run: String(process.env.LA_DRY_RUN || '1') !== '0',
        active_matches: activeMatches,
        snapshots_written: snapshotsWritten,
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
    isNoXgot,
    noXgotFromRows,
    xgotMissingFor,
    eventMinuteValue,
    isExcluded,
    processLiveMatch,
    sweepPendingAlerts,
    matchRowFromInfo,
    snapshotRowFromInfo,
    qualityFor
};
