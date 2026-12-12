'use strict';

const fs = require('fs');
const ESPN = require('../providers/espn_cliente');
const FIVE_DOLLAR = require('../providers/five_dollar_cliente');
const db = require('../db/db');
const metrics = require('../live/metrics');
const { estimatePrematch } = require('./prematch_model');
const { estimateLive } = require('./live_model');
const { buildVerdict } = require('./verdict');
const {
    applyAiLambdaAdjustment,
    evaluateLiveMatchAI,
    evaluatePrematchMatchAI
} = require('./ai_context');
const { extraerContextoEliminatoriaESPN } = require('../providers/espn_live_parsers');
const { canonicalCompetitionKey } = require('./ratings');
const { derivePairFromRows, profileRowsToImpactProfiles } = require('./ratings_store');
const SCORES365 = require('../providers/scores365_cliente');
const { assessLineupImpact, extractLineups365, normalizeLineups } = require('./lineup_impact');
const { loadMlCalibration, applyMlCalibrationToVerdict } = require('./ml_calibration');

const SNAPSHOT_LOOKBACK_MS = 15 * 60 * 1000;
const FRESH_SNAPSHOT_MS = 3 * 60 * 1000;
const ratingsCache = new Map();
const profilesCache = new Map();

function isEnvOff(name) {
    return String(process.env[name] || '').trim() === '0';
}

function competitionKeyForServiceMatch(match = {}, context = {}) {
    return canonicalCompetitionKey({
        leagueSlug: match.leagueSlug || context.match?.leagueSlug || null,
        leagueName: match.leagueName || context.match?.leagueName || null,
        homeTeam: match.home?.name || match.homeName || null,
        awayTeam: match.away?.name || match.awayName || null
    });
}

async function loadRatingsPrior(match, context, dependencies = {}) {
    try {
        if (typeof dependencies.ratingsProvider === 'function') {
            return await dependencies.ratingsProvider(match, context) || null;
        }
        if (dependencies.ratingsPrior) return dependencies.ratingsPrior;
        if (isEnvOff('LA_RATINGS_ENABLED')) return null;
        if (process.env.NODE_TEST_CONTEXT && !dependencies.db) return null;
        const database = dependencies.db || db;
        if (typeof database.getTeamRatings !== 'function') return null;
        if (!hasLiveDatabase(database, dependencies.db)) return null;
        const competitionKey = competitionKeyForServiceMatch(match, context);
        const asOf = match.kickoff || new Date().toISOString();
        const cacheKey = `${competitionKey}|${String(asOf).slice(0, 10)}`;
        const cached = ratingsCache.get(cacheKey);
        if (cached && Date.now() - cached.ts < 60 * 60 * 1000) return cached.value;
        if (typeof database.ensureSchemaReady === 'function') {
            try { await database.ensureSchemaReady(); } catch (_) {}
        }
        const conn = await database.openDb({ readOnly: true });
        let pair = null;
        try {
            const rows = await database.getTeamRatings(conn, competitionKey, { asOf });
            if (Array.isArray(rows) && rows.length) {
                pair = derivePairFromRows(
                    rows,
                    match.home || { name: match.homeName || null },
                    match.away || { name: match.awayName || null },
                    competitionKey
                );
                if (pair) pair.competitionKey = competitionKey;
            }
        } finally {
            await conn.close();
        }
        if (ratingsCache.size > 200) ratingsCache.clear();
        ratingsCache.set(cacheKey, { ts: Date.now(), value: pair });
        return pair;
    } catch (_) {
        return null;
    }
}

async function loadLineupProfiles(competitionKey, dependencies = {}) {
    if (typeof dependencies.lineupProfilesProvider === 'function') {
        return await dependencies.lineupProfilesProvider(competitionKey) || [];
    }
    if (dependencies.playerProfiles) return dependencies.playerProfiles;
    if (isEnvOff('LA_LINEUPS_ENABLED')) return [];
    if (process.env.NODE_TEST_CONTEXT && !dependencies.db) return [];
    const database = dependencies.db || db;
    if (typeof database.getPlayerProfiles !== 'function') return [];
    if (!hasLiveDatabase(database, dependencies.db)) return [];
    const cached = profilesCache.get(competitionKey);
    if (cached && Date.now() - cached.ts < 60 * 60 * 1000) return cached.value;
    const conn = await database.openDb({ readOnly: true });
    let profiles;
    try {
        const rows = await database.getPlayerProfiles(conn, competitionKey);
        profiles = profileRowsToImpactProfiles(rows);
    } finally {
        await conn.close();
    }
    if (profilesCache.size > 200) profilesCache.clear();
    profilesCache.set(competitionKey, { ts: Date.now(), value: profiles });
    return profiles;
}

function lineupHasConfirmationOrInjuries(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const home = raw.home || {};
    const away = raw.away || {};
    const confirmed = Boolean(home.confirmed || away.confirmed)
        || (Array.isArray(home.starters) && home.starters.length >= 9)
        || (Array.isArray(away.starters) && away.starters.length >= 9);
    const injuries = Array.isArray(raw.injuries) && raw.injuries.length > 0;
    return confirmed || injuries;
}

function mergeLineup365(baseRaw, lineup365) {
    const base = normalizeLineups(baseRaw || {});
    const extra = normalizeLineups(lineup365 || {});
    const side = name => ({
        confirmed: Boolean(base[name].confirmed || extra[name].confirmed),
        formation: base[name].formation || extra[name].formation,
        starters: (extra[name].confirmed && extra[name].starters.length ? extra[name].starters : base[name].starters),
        bench: (extra[name].confirmed && extra[name].bench.length ? extra[name].bench : base[name].bench),
        unavailable: [...new Set([
            ...(base[name].unavailable || []),
            ...(extra[name].unavailable || [])
        ])]
    });
    const injuryKeys = new Set();
    const injuries = [];
    for (const injury of [...(base.injuries || []), ...(extra.injuries || [])]) {
        const key = `${injury.side || ''}|${String(injury.name || '').toLowerCase()}`;
        if (injuryKeys.has(key)) continue;
        injuryKeys.add(key);
        injuries.push(injury);
    }
    return normalizeLineups({
        home: side('home'),
        away: side('away'),
        injuries
    });
}

async function fetchLineup365ForMatch(match, context, dependencies = {}) {
    try {
        if (dependencies.scores365Lineups) {
            const raw = dependencies.scores365Lineups;
            return raw && (raw.game || raw.homeCompetitor || raw.lineups) ? extractLineups365(raw) : raw;
        }
        if (typeof dependencies.scores365LineupsProvider === 'function') {
            const payload = await dependencies.scores365LineupsProvider(match, context);
            if (!payload) return null;
            return payload.game || payload.homeCompetitor || payload.lineups ? extractLineups365(payload) : payload;
        }
        const client = dependencies.scores365 || SCORES365;
        if (!client || typeof client.fetchGameLineups365 !== 'function') return null;
        const fetchImpl = dependencies.scores365FetchImpl || client.__fetchImpl || null;
        // Sin proveedor inyectado solo se intenta resolver el gameId cuando hay
        // fetchImpl explícito (tests/manual); en producción sin él, obtenerStats365
        // degrada rápido y este complemento nunca bloquea el análisis.
        if (typeof client.obtenerStats365 !== 'function') return null;
        const enriched = await client.obtenerStats365({
            espnMatchId: match.matchId || context.match?.matchId || null,
            homeName: match.home?.name || match.homeName || '',
            awayName: match.away?.name || match.awayName || '',
            leagueId: match.leagueSlug || context.match?.leagueSlug || '',
            leagueName: match.leagueName || context.match?.leagueName || '',
            fetchImpl
        });
        if (!enriched?.gameId) return null;
        const payload = await client.fetchGameLineups365(enriched.gameId, { fetchImpl });
        return payload ? extractLineups365(payload) : null;
    } catch (_) {
        return null;
    }
}

async function loadLineupImpact(match, context, dependencies = {}, competitionKey) {
    try {
        let rawLineups = dependencies.lineups || context.lineups || null;
        const kickoffMs = Date.parse(match.kickoff || '');
        if (Number.isFinite(kickoffMs)) {
            const untilMs = kickoffMs - Date.now();
            // Ventana prepartido amplia (45-60 min ideal): fuera de 3 h un
            // once probable todavía no debe mover el λ.
            if (untilMs > 3 * 60 * 60 * 1000) return null;
        }
        if (!lineupHasConfirmationOrInjuries(rawLineups)) {
            const lineup365 = await fetchLineup365ForMatch(match, context, dependencies);
            if (lineup365) rawLineups = mergeLineup365(rawLineups, lineup365);
        }
        if (!rawLineups) return null;
        const profiles = await loadLineupProfiles(competitionKey, dependencies);
        return assessLineupImpact(rawLineups, profiles, {
            homeTeam: match.home || { name: match.homeName || null },
            awayTeam: match.away || { name: match.awayName || null }
        });
    } catch (_) {
        return null;
    }
}

async function applyMlToVerdict(verdict, dependencies = {}) {
    try {
        const kind = verdict?.mode === 'live' ? 'live' : 'prematch';
        const loaded = typeof dependencies.mlCalibrationProvider === 'function'
            ? await dependencies.mlCalibrationProvider(kind)
            : await loadMlCalibration({
                kind,
                database: dependencies.db,
                model: dependencies.mlModel || null,
                mode: dependencies.mlMode || null,
                env: dependencies.mlEnv || process.env
            });
        if (loaded?.model) applyMlCalibrationToVerdict(verdict, loaded.model, loaded.mode);
        return verdict;
    } catch (_) {
        return verdict;
    }
}

function snapshotToLiveStats(snapshot = {}) {
    const pairs = {
        totalShotsHome: 'shots_home',
        totalShotsAway: 'shots_away',
        shotsOnTargetHome: 'sot_home',
        shotsOnTargetAway: 'sot_away',
        cornersHome: 'corners_home',
        cornersAway: 'corners_away',
        possessionHome: 'possession_home',
        possessionAway: 'possession_away',
        dangerousAttacksHome: 'dangerous_attacks_home',
        dangerousAttacksAway: 'dangerous_attacks_away',
        redCardsHome: 'red_home',
        redCardsAway: 'red_away',
        xgHome: 'xg_home',
        xgAway: 'xg_away',
        xgotHome: 'xgot_home',
        xgotAway: 'xgot_away',
        shotsInBoxHome: 'shots_in_box_home',
        shotsInBoxAway: 'shots_in_box_away',
        bigChancesHome: 'big_chances_home',
        bigChancesAway: 'big_chances_away',
        bigChancesMissedHome: 'big_chances_missed_home',
        bigChancesMissedAway: 'big_chances_missed_away'
    };
    const stats = {};
    for (const [target, source] of Object.entries(pairs)) {
        const value = snapshot[source];
        stats[target] = value === null || value === undefined ? null : Number(value);
    }
    return stats;
}

function hasLiveDatabase(database, injected) {
    if (injected) return true;
    if (typeof database.hasRemoteDatabaseConfig === 'function'
        ? database.hasRemoteDatabaseConfig() : (process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN)) return true;
    const localPath = process.env.LA_DB_PATH || database.DEFAULT_DB_PATH;
    return Boolean(localPath && fs.existsSync(localPath));
}

async function readLiveSnapshots(matchId, dependencies = {}) {
    const database = dependencies.db || db;
    if (!hasLiveDatabase(database, dependencies.db)) {
        return { snapshots: [], markets: [], configured: false, error: null };
    }
    // Antes de leer se asegura el esquema:asi el servidor web auto-repara
    // la base de produccion aunque la lectura sea en modo solo lectura.
    await db.ensureSchemaSafe(database);
    const conn = await database.openDb({ readOnly: true });
    try {
        const cutoff = new Date(Date.now() - SNAPSHOT_LOOKBACK_MS).toISOString();
        const [snapshotResult, marketResult] = await Promise.all([
            database.query(conn,
                `SELECT snapshot_id, match_id, captured_at_utc, source_ts_utc, period,
                        minute, score_home, score_away, red_home, red_away,
                        shots_home, shots_away, sot_home, sot_away,
                        corners_home, corners_away, possession_home, possession_away,
                        dangerous_attacks_home, dangerous_attacks_away,
                        xg_home, xg_away, xgot_home, xgot_away,
                        shots_in_box_home, shots_in_box_away,
                        big_chances_home, big_chances_away,
                        big_chances_missed_home, big_chances_missed_away
                 FROM snapshots
                 WHERE match_id = ? AND captured_at_utc >= ?
                 ORDER BY captured_at_utc DESC
                 LIMIT 30`,
                [String(matchId), cutoff]),
            database.query(conn,
                `SELECT sm.market_key, sm.selection, sm.line, sm.price, sm.bookmaker,
                        sm.source_ts_utc, s.captured_at_utc
                 FROM snapshot_markets sm
                 JOIN snapshots s ON s.snapshot_id = sm.snapshot_id
                 WHERE s.match_id = ? AND s.captured_at_utc >= ?
                   AND sm.market_phase = 'inplay'
                   AND COALESCE(sm.suspended, 0) = 0
                 ORDER BY COALESCE(sm.source_ts_utc, s.captured_at_utc) DESC`,
                [String(matchId), cutoff])
        ]);
        return {
            snapshots: snapshotResult.rows || [],
            markets: marketResult.rows || [],
            configured: true,
            error: null
        };
    } finally {
        await conn.close();
    }
}

function mergeSnapshotMarkets(odds, markets) {
    const freshMarkets = markets.filter(item => {
        const capturedAt = Date.parse(item.captured_at_utc || item.source_ts_utc || '');
        return Number(item.price) > 1 && Number.isFinite(capturedAt)
            && Date.now() - capturedAt <= FRESH_SNAPSHOT_MS;
    });
    if (!freshMarkets.length) return odds || null;
    return {
        ...(odds || {}),
        live: {
            ...(odds?.live || {}),
            snapshotMarkets: freshMarkets.map(item => ({
                market_key: item.market_key,
                selection: item.selection,
                line: Number(item.line),
                price: Number(item.price),
                bookmaker: item.bookmaker || null
            }))
        }
    };
}

function exactOddsForPick(pick, availableOdds) {
    if (!availableOdds || typeof availableOdds !== 'object') return null;
    const odds = availableOdds.live || availableOdds;
    const selection = String(pick.selection || '').toUpperCase();
    const line = Number(pick.line || 0);
    const matches = (items = []) => items.find(item =>
        item.market_key === pick.market_key
        && String(item.selection || '').toUpperCase() === selection
        && Number(item.line || 0) === line
        && Number(item.price) > 1);
    const listed = matches(odds.snapshotMarkets) || matches(odds.markets);
    if (listed) return Number(listed.price);

    const opening = odds.apertura || odds;
    let value = null;
    if (pick.market_key === '1X2') {
        const key = { HOME: 'H', DRAW: 'D', AWAY: 'A' }[selection];
        value = key ? opening[key] ?? opening[selection] ?? opening[selection.toLowerCase()] : null;
    } else if (pick.market_key === 'OVER_UNDER') {
        const lines = opening.totalesPorLinea || opening.fiveDollarTotalesPorLinea || {};
        const lineKey = String(line);
        const exactLine = lines[lineKey] || lines[lineKey.replace('.', '_')];
        const side = selection === 'OVER' ? 'Over' : 'Under';
        const publishedLine = Number(opening.line ?? opening.lineaTotales ?? opening.lineaOverUnder);
        if (exactLine) value = exactLine[side] ?? exactLine[selection.toLowerCase()];
        else if (Number.isFinite(publishedLine) && publishedLine === line) {
            value = opening[side] ?? opening[selection.toLowerCase()];
        }
    } else if (pick.market_key === 'BTTS') {
        value = selection === 'YES'
            ? opening.bttsSi ?? opening.btts_yes
            : opening.bttsNo ?? opening.btts_no;
    }
    const price = Number(value);
    return Number.isFinite(price) && price > 1 ? price : null;
}

function mergePrematchMarketOdds(espnOdds, fiveDollarOdds) {
    const fiveDollarMarkets = (fiveDollarOdds?.markets || [])
        .filter(item => item && item.derived !== true
            && ['opening', 'closing'].includes(item.phase)
            && Number(item.price) > 1)
        .sort((left, right) => (right.phase === 'closing' ? 1 : 0)
            - (left.phase === 'closing' ? 1 : 0));
    if (!fiveDollarMarkets.length) return espnOdds || null;
    return {
        ...(espnOdds || {}),
        markets: [...fiveDollarMarkets, ...(espnOdds?.markets || [])]
    };
}

function buildModelPrematchOdds(espnOdds, fiveDollarOdds) {
    const base = espnOdds && typeof espnOdds === 'object' ? { ...espnOdds } : {};
    const markets = (fiveDollarOdds?.markets || [])
        .filter(item => item && item.derived !== true
            && ['opening', 'closing'].includes(item.phase)
            && Number(item.price) > 1)
        .sort((left, right) => (right.phase === 'closing' ? 1 : 0)
            - (left.phase === 'closing' ? 1 : 0));
    if (!markets.length) return Object.keys(base).length ? base : null;

    const pickFirst = (marketKey, selection, line = null) => markets.find(item =>
        item.market_key === marketKey
        && String(item.selection || '').toUpperCase() === selection
        && (line === null || Number(item.line || 0) === line));

    const h = pickFirst('1X2', 'HOME');
    const d = pickFirst('1X2', 'DRAW');
    const a = pickFirst('1X2', 'AWAY');
    if (h && d && a) {
        base.H = Number(h.price);
        base.D = Number(d.price);
        base.A = Number(a.price);
        if (h.phase === 'closing' || d.phase === 'closing' || a.phase === 'closing') {
            base.sharp = true;
            base.phase = 'closing';
        }
    }

    const totalCandidates = markets.filter(item => item.market_key === 'OVER_UNDER');
    if (totalCandidates.length) {
        // Priorizar línea 2.5 o la línea principal más equilibrada
        const preferredLines = [2.5, 2.25, 2.75, 2.0, 3.0, 1.5, 3.5];
        for (const candidateLine of preferredLines) {
            const ov = pickFirst('OVER_UNDER', 'OVER', candidateLine);
            const un = pickFirst('OVER_UNDER', 'UNDER', candidateLine);
            if (ov && un) {
                base.line = candidateLine;
                base.Over = Number(ov.price);
                base.Under = Number(un.price);
                if (ov.phase === 'closing' || un.phase === 'closing') base.sharp = true;
                break;
            }
        }
    }

    const bttsY = pickFirst('BTTS', 'YES');
    const bttsN = pickFirst('BTTS', 'NO');
    if (bttsY && bttsN) {
        base.bttsSi = Number(bttsY.price);
        base.bttsNo = Number(bttsN.price);
    }

    return Object.keys(base).length ? base : null;
}

function extractLiveModelOdds(availableMarketOdds, scoreHome, scoreAway) {
    if (!availableMarketOdds || typeof availableMarketOdds !== 'object') return null;
    const root = availableMarketOdds.live || availableMarketOdds;
    const out = {};
    const rows = [...(root.snapshotMarkets || []), ...(root.markets || [])]
        .filter(item => item && item.derived !== true && Number(item.price) > 1);
    const findRow = (marketKey, selection, line = null) => rows.find(item =>
        item.market_key === marketKey
        && String(item.selection || '').toUpperCase() === selection
        && (line === null || Number(item.line || 0) === line));

    const h = findRow('1X2', 'HOME')?.price ?? root.H ?? root.home;
    const d = findRow('1X2', 'DRAW')?.price ?? root.D ?? root.draw;
    const a = findRow('1X2', 'AWAY')?.price ?? root.A ?? root.away;
    if (Number(h) > 1 && Number(d) > 1 && Number(a) > 1) {
        out.H = Number(h);
        out.D = Number(d);
        out.A = Number(a);
    }

    const currentTotal = (Number(scoreHome) || 0) + (Number(scoreAway) || 0);
    const candidateLines = [currentTotal + 0.5, currentTotal + 1.5, currentTotal + 2.5];
    for (const candidateLine of candidateLines) {
        const ov = findRow('OVER_UNDER', 'OVER', candidateLine)?.price;
        const un = findRow('OVER_UNDER', 'UNDER', candidateLine)?.price;
        if (Number(ov) > 1 && Number(un) > 1) {
            out.line = candidateLine;
            out.Over = Number(ov);
            out.Under = Number(un);
            break;
        }
    }
    if (!out.Over && Number(root.line) > currentTotal && Number(root.Over) > 1 && Number(root.Under) > 1) {
        out.line = Number(root.line);
        out.Over = Number(root.Over);
        out.Under = Number(root.Under);
    }

    if (!(scoreHome > 0 && scoreAway > 0)) {
        const by = findRow('BTTS', 'YES')?.price ?? root.bttsSi ?? root.btts_yes;
        const bn = findRow('BTTS', 'NO')?.price ?? root.bttsNo ?? root.btts_no;
        if (Number(by) > 1 && Number(bn) > 1) {
            out.bttsSi = Number(by);
            out.bttsNo = Number(bn);
        }
    }

    return Object.keys(out).length ? out : null;
}

function attachMarketEdges(verdict, availableOdds) {
    const allPicks = Object.values(verdict.markets || {}).flatMap(group => {
        if (group === verdict.markets.OVER_UNDER) {
            return Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER]).filter(Boolean);
        }
        return Object.values(group || {});
    });
    const drawProb = Number(verdict.markets?.['1X2']?.DRAW?.probability);
    const validDrawProb = Number.isFinite(drawProb) && drawProb > 0 && drawProb < 1 ? drawProb : 0;
    for (const pick of allPicks.length ? allPicks : (verdict.top_picks || [])) {
        const prob = Number(pick.probability);
        if (Number.isFinite(prob) && prob > 0.01 && prob <= 1) {
            pick.fair_odds = Number((1 / prob).toFixed(2));
        }
        const price = exactOddsForPick(pick, availableOdds);
        if (price === null) continue;
        pick.market_odds = price;
        const pushProb = Number.isFinite(Number(pick.push_probability)) && Number(pick.push_probability) > 0
            ? Number(pick.push_probability)
            : 0;
        let rawEdge;
        if (pick.market_key === 'DNB' && validDrawProb > 0) {
            // DNB devuelve apuesta en empate: EV exacto = (1 - P_draw) * (p_dnb * cuota - 1)
            rawEdge = (1 - validDrawProb) * (prob * price - 1);
        } else if (pushProb > 0) {
            rawEdge = prob * price + pushProb - 1;
        } else {
            rawEdge = prob * price - 1;
        }
        const edge = Number(rawEdge.toFixed(6));
        pick.edge = edge;
        if (edge > 0 && price > 1) {
            // Para DNB el Kelly óptimo cancela (1 - P_draw): f* = (p_dnb * cuota - 1) / (cuota - 1)
            const fullKelly = pick.market_key === 'DNB' && validDrawProb > 0
                ? (prob * price - 1) / (price - 1)
                : edge / (price - 1);
            const quarterKellyPct = Math.max(0, Math.min(5, fullKelly * 0.25 * 100));
            pick.kelly_pct = Number(quarterKellyPct.toFixed(2));
        } else {
            pick.kelly_pct = 0;
            if (edge <= -0.08) pick.value_warning = 'negative_edge';
        }
    }
    return verdict;
}

function marketPicks(verdict) {
    const groups = verdict?.markets || {};
    const picks = Object.values(groups).flatMap(group => {
        if (!group || typeof group !== 'object') return [];
        if (group === groups.OVER_UNDER) {
            return Object.values(group).flatMap(pair => [pair?.OVER, pair?.UNDER].filter(Boolean));
        }
        return Object.values(group).filter(pick => pick && typeof pick === 'object');
    });
    return picks.length ? picks : (Array.isArray(verdict?.top_picks) ? verdict.top_picks : []);
}

function prematchQuoteGroup(verdict, pick) {
    const root = verdict?.available_market_odds;
    if (!root || typeof root !== 'object') return [];
    const odds = root.live || root;
    const line = Number(pick.line ?? 0);
    const quotes = [...(odds.markets || []), ...(odds.snapshotMarkets || [])]
        .filter(item => item && item.derived !== true
            && item.market_key === pick.market_key
            && Number(item.line ?? 0) === line
            && Number(item.price) > 1)
        .sort((left, right) => (right.phase === 'closing' ? 1 : 0) - (left.phase === 'closing' ? 1 : 0));
    const bySelection = new Map();
    for (const quote of quotes) {
        const selection = String(quote.selection || '').toUpperCase();
        if (selection && !bySelection.has(selection)) bySelection.set(selection, Number(quote.price));
    }
    if (bySelection.size >= 2) return [...bySelection].map(([selection, price]) => ({ selection, price }));

    const opening = odds.apertura || odds;
    const fallback = [];
    if (pick.market_key === '1X2') {
        for (const [selection, keys] of Object.entries({ HOME: ['H', 'HOME', 'home'], DRAW: ['D', 'DRAW', 'draw'], AWAY: ['A', 'AWAY', 'away'] })) {
            const value = keys.map(key => opening[key]).find(price => Number(price) > 1);
            if (value !== undefined) fallback.push({ selection, price: Number(value) });
        }
    } else if (pick.market_key === 'BTTS') {
        for (const [selection, keys] of Object.entries({ YES: ['bttsSi', 'btts_yes'], NO: ['bttsNo', 'btts_no'] })) {
            const value = keys.map(key => opening[key]).find(price => Number(price) > 1);
            if (value !== undefined) fallback.push({ selection, price: Number(value) });
        }
    } else if (pick.market_key === 'OVER_UNDER') {
        const lineKey = String(line);
        const exactLine = (opening.totalesPorLinea || opening.fiveDollarTotalesPorLinea || {})[lineKey]
            || (opening.totalesPorLinea || opening.fiveDollarTotalesPorLinea || {})[lineKey.replace('.', '_')];
        const publishedLine = Number(opening.line ?? opening.lineaTotales ?? opening.lineaOverUnder);
        if (exactLine || publishedLine === line) {
            for (const [selection, keys] of Object.entries({ OVER: ['Over', 'over'], UNDER: ['Under', 'under'] })) {
                const value = keys.map(key => exactLine?.[key] ?? opening[key]).find(price => Number(price) > 1);
                if (value !== undefined) fallback.push({ selection, price: Number(value) });
            }
        }
    }
    return fallback.length >= 2 ? fallback : [];
}

function fairOddsMarketForPick(verdict, pick) {
    const group = prematchQuoteGroup(verdict, pick);
    const selection = String(pick.selection || '').toUpperCase();
    const chosen = group.find(quote => quote.selection === selection);
    if (!chosen || group.length < 2 || group.length > 3) return null;
    const impliedTotal = group.reduce((sum, quote) => sum + (1 / quote.price), 0);
    if (!Number.isFinite(impliedTotal) || impliedTotal <= 0) return null;
    return Number((chosen.price * impliedTotal).toFixed(6));
}

function isoDate(value) {
    const date = value instanceof Date ? value : new Date(value || '');
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Elige la jugada OFICIAL (máx. 1 por partido) entre los picks de un verdict:
 * convicción ALTA/MEDIA, cuota verificada en [minOdds, maxOdds] y EV+ mínimo.
 * Orden: ALTA antes que MEDIA, luego mayor balance edgePct * prob, luego
 * mayor prob. Devuelve el pick (misma referencia) o null si no hay valor real.
 * @param {unknown} picks
 * @param {{ minOdds?: unknown, maxOdds?: unknown, minEdgePct?: unknown }} [opts]
 * @returns {Record<string, unknown> | null}
 */
function selectOfficialPrematchPick(picks = [], opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const minOdds = Number.isFinite(Number(options.minOdds)) ? Number(options.minOdds) : 1.35;
    const maxOdds = Number.isFinite(Number(options.maxOdds)) ? Number(options.maxOdds) : 2.80;
    const minEdgePct = Number.isFinite(Number(options.minEdgePct)) ? Number(options.minEdgePct) : 2.0;
    let best = null;
    for (const pick of Array.isArray(picks) ? picks : []) {
        if (!pick || typeof pick !== 'object') continue;
        const odds = Number(pick.market_odds ?? pick.odds);
        const prob = Number(pick.probability);
        if (!Number.isFinite(odds) || !Number.isFinite(prob) || prob <= 0 || prob >= 1) continue;
        const conviction = String(pick.conviction || '');
        if (conviction !== 'ALTA' && conviction !== 'MEDIA') continue;
        if (odds < minOdds || odds > maxOdds) continue;
        const edgePct = (odds * prob - 1) * 100;
        if (edgePct < minEdgePct) continue;
        const candidate = {
            pick,
            rank: conviction === 'ALTA' ? 0 : 1,
            score: edgePct * prob,
            prob
        };
        if (!best
            || candidate.rank < best.rank
            || (candidate.rank === best.rank && candidate.score > best.score)
            || (candidate.rank === best.rank && candidate.score === best.score
                && candidate.prob > best.prob)) {
            best = candidate;
        }
    }
    return best ? best.pick : null;
}

/** Guarda una sola copia de cada probabilidad prematch analizada por /top o /tickets. */
async function persistPrematchPredictions(analyzed, dependencies = {}) {
    const database = dependencies.db || db;
    const now = dependencies.now || (() => Date.now());
    const createdAt = new Date(now()).toISOString();
    const rows = [];
    for (const item of Array.isArray(analyzed) ? analyzed : []) {
        const verdict = item?.verdict;
        const fixture = item?.fixture || {};
        if (!verdict || verdict.mode !== 'prematch' || !verdict.match_id) continue;
        const kickoffAt = isoDate(verdict.match?.kickoff || fixture.fecha);
        if (!kickoffAt || Date.parse(kickoffAt) <= Date.parse(createdAt)) continue;
        const homeValue = verdict.match?.home;
        const awayValue = verdict.match?.away;
        const homeTeam = String((typeof homeValue === 'string' ? homeValue : homeValue?.name)
            || fixture.local?.nombre || '').trim();
        const awayTeam = String((typeof awayValue === 'string' ? awayValue : awayValue?.name)
            || fixture.visitante?.nombre || '').trim();
        if (!homeTeam || !awayTeam) continue;
        if (verdict.data_quality === 'minimal') continue;
        const picks = marketPicks(verdict);
        const primaryPick = selectOfficialPrematchPick(picks);
        for (const pick of picks) {
            const probability = Number(pick?.probability);
            if (!pick?.market_key || !pick?.selection || !Number.isFinite(probability)
                || probability <= 0 || probability >= 1) continue;
            const line = pick.line === null || pick.line === undefined || pick.line === ''
                ? null : Number(pick.line);
            if (line !== null && !Number.isFinite(line)) continue;
            const odds = Number(pick.market_odds);
            const baseProb = Number(pick.p_base);
            const row = {
                match_id: String(verdict.match_id),
                league_slug: String(verdict.match?.leagueSlug || fixture.ligaId || 'unknown'),
                home_team: homeTeam,
                away_team: awayTeam,
                kickoff_at: kickoffAt,
                market: String(pick.market_key),
                selection: String(pick.selection),
                line,
                line_key: line === null ? -1 : line,
                probability,
                p_base: Number.isFinite(baseProb) && baseProb >= 0 && baseProb <= 1 ? baseProb : null,
                p_calibrated: Number.isFinite(Number(pick.p_calibrated ?? pick.p_ml_shadow))
                    && Number(pick.p_calibrated ?? pick.p_ml_shadow) >= 0
                    && Number(pick.p_calibrated ?? pick.p_ml_shadow) <= 1
                    ? Number(pick.p_calibrated ?? pick.p_ml_shadow)
                    : null,
                ml_model_version: verdict.ml_adjustment?.model_version || null,
                ai_applied: verdict.ai_adjustment?.applied ? 1 : 0,
                odds: Number.isFinite(odds) && odds > 1 ? odds : null,
                fair_odds_market: fairOddsMarketForPick(verdict, pick),
                conviction: pick.conviction || null,
                model_version: String(verdict.model_version || 'multimarket-v1'),
                data_quality: verdict.data_quality || null,
                status: 'open',
                profit_1u: null,
                settled_at: null,
                is_primary: primaryPick && pick === primaryPick ? 1 : 0,
                created_at: createdAt
            };
            row.id = database.prematchPredictionId(row);
            rows.push(row);
        }
    }
    const uniqueRows = Array.from(new Map(rows.map(row => [row.id, row])).values());
    if (!uniqueRows.length) return { inserted: 0, candidates: 0 };

    await database.ensureSchemaReady();
    const conn = await database.openDb();
    try {
        const result = await database.insertPrematchPredictionsBatch(conn, uniqueRows);
        return { inserted: Number(result?.changes) || 0, candidates: uniqueRows.length };
    } finally {
        await conn.close();
    }
}

function localDateFor(value, timeZone = process.env.LA_TIMEZONE || 'America/Lima') {
    const date = value ? new Date(value) : new Date();
    if (!Number.isFinite(date.getTime())) return new Date().toISOString().slice(0, 10);
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function logFiveDollarPrematchError({ status = null, fixturesReceived = 0, reason }) {
    console.warn(JSON.stringify({
        event: 'five_dollar_prematch_error',
        status,
        fixtures_received: Number(fixturesReceived) || 0,
        reason
    }));
}

function compareTopPicks(left, right) {
    const convictionRank = { ALTA: 0, MEDIA: 1, DESCARTAR: 2 };
    const convictionDifference = (convictionRank[left.conviction] ?? 2)
        - (convictionRank[right.conviction] ?? 2);
    if (convictionDifference) return convictionDifference;
    const leftHasEdge = Number.isFinite(left.edge);
    const rightHasEdge = Number.isFinite(right.edge);
    if (leftHasEdge !== rightHasEdge) return leftHasEdge ? -1 : 1;
    if (leftHasEdge && left.edge !== right.edge) return right.edge - left.edge;
    if (leftHasEdge && rightHasEdge && left.edge === right.edge) {
        return Number(right.probability) - Number(left.probability);
    }
    return Number(right.probability) - Number(left.probability);
}

function latestSnapshotContext(snapshotData) {
    const snapshots = snapshotData.snapshots || [];
    const current = snapshots[0] || null;
    const capturedAt = Date.parse(current?.captured_at_utc || '');
    const isFresh = Number.isFinite(capturedAt) && Date.now() - capturedAt <= FRESH_SNAPSHOT_MS;
    let deltas = {};
    if (current) {
        const currentTime = Date.parse(current.captured_at_utc || '');
        const baseline = snapshots.find(snapshot => {
            if (String(snapshot.period || '') !== String(current.period || '')) return false;
            const age = (currentTime - Date.parse(snapshot.captured_at_utc || '')) / 60000;
            return age >= 8 && age <= 12;
        });
        if (baseline) deltas = metrics.computeDeltas(current, baseline);
    }
    const marketRows = (snapshotData.markets || []).filter(item =>
        Number(item.price) > 1 && Date.now() - Date.parse(item.captured_at_utc || '') <= FRESH_SNAPSHOT_MS);
    return {
        current,
        stats: isFresh ? snapshotToLiveStats(current) : {},
        deltas,
        markets: marketRows,
        fresh: isFresh
    };
}

function availability(info, stats) {
    const fromInfo = info.statsAvailability || {};
    const has = (key, homeKey, awayKey) => typeof fromInfo[key] === 'boolean'
        ? fromInfo[key]
        : stats[homeKey] !== null && stats[homeKey] !== undefined
            && stats[awayKey] !== null && stats[awayKey] !== undefined;
    return {
        totalShots: has('totalShots', 'totalShotsHome', 'totalShotsAway'),
        shotsOnTarget: has('shotsOnTarget', 'shotsOnTargetHome', 'shotsOnTargetAway'),
        corners: has('corners', 'cornersHome', 'cornersAway'),
        possession: has('possession', 'possessionHome', 'possessionAway'),
        dangerousAttacks: has('dangerousAttacks', 'dangerousAttacksHome', 'dangerousAttacksAway'),
        attacks: has('attacks', 'attacksHome', 'attacksAway'),
        fouls: has('fouls', 'foulsHome', 'foulsAway'),
        espnStatsBundle: false
    };
}

function validNumber(value) {
    const number = Number(value);
    return value !== null && value !== undefined && value !== '' && Number.isFinite(number)
        ? number
        : null;
}

function liveInfoProgress(info = {}) {
    const minute = validNumber(info.minuto);
    const scoreHome = validNumber(info.local?.goles);
    const scoreAway = validNumber(info.visitante?.goles);
    return {
        minute,
        goals: scoreHome !== null && scoreAway !== null ? scoreHome + scoreAway : null
    };
}

function preferMoreRecentLiveInfo(fiveDollarInfo, espnInfo) {
    if (!fiveDollarInfo) return espnInfo;
    if (!espnInfo) return fiveDollarInfo;
    const fiveDollarProgress = liveInfoProgress(fiveDollarInfo);
    const espnProgress = liveInfoProgress(espnInfo);
    if (fiveDollarProgress.minute !== null && espnProgress.minute !== null
        && fiveDollarProgress.minute !== espnProgress.minute) {
        return fiveDollarProgress.minute > espnProgress.minute ? fiveDollarInfo : espnInfo;
    }
    if (fiveDollarProgress.goals !== null && espnProgress.goals !== null
        && fiveDollarProgress.goals !== espnProgress.goals) {
        return fiveDollarProgress.goals > espnProgress.goals ? fiveDollarInfo : espnInfo;
    }
    if (fiveDollarProgress.minute !== null && espnProgress.minute === null) return fiveDollarInfo;
    if (espnProgress.minute !== null && fiveDollarProgress.minute === null) return espnInfo;
    return fiveDollarInfo;
}

function mergeLiveInfo(fiveDollarInfo, espnInfo) {
    const preferred = preferMoreRecentLiveInfo(fiveDollarInfo, espnInfo);
    const fallback = preferred === fiveDollarInfo ? espnInfo : fiveDollarInfo;
    if (!preferred) return null;
    const merged = {
        ...(fallback || {}),
        ...preferred,
        local: { ...(fallback?.local || {}), ...(preferred.local || {}) },
        visitante: { ...(fallback?.visitante || {}), ...(preferred.visitante || {}) },
        statsL: { ...(fallback?.statsL || {}), ...(preferred.statsL || {}) },
        statsV: { ...(fallback?.statsV || {}), ...(preferred.statsV || {}) }
    };
    merged.scoreAvailable = merged.local.goles !== null && merged.local.goles !== undefined
        && merged.visitante.goles !== null && merged.visitante.goles !== undefined;
    if (!merged.cuotas) merged.cuotas = fallback?.cuotas || null;
    return merged;
}

function makeFiveDollarLiveInfo(fixture, statsResult, oddsResult, { statsError = false, oddsError = false } = {}) {
    const liveData = FIVE_DOLLAR.extraerDatosEnVivoFixture(fixture);
    const stats = statsResult || {};
    return {
        minuto: liveData.minute,
        scoreAvailable: liveData.scoreAvailable,
        local: {
            goles: liveData.scoreHome,
            rojas: stats.statsL?.redCards ?? liveData.redCardsHome ?? 0
        },
        visitante: {
            goles: liveData.scoreAway,
            rojas: stats.statsV?.redCards ?? liveData.redCardsAway ?? 0
        },
        statsL: stats.statsL || {},
        statsV: stats.statsV || {},
        statsAvailability: stats.statsAvailability || {},
        telemetriaDisponible: Boolean(stats.telemetriaDisponible),
        cuotas: oddsResult || null,
        fiveDollarStatsStatus: statsResult ? 'loaded' : statsError ? 'error' : 'no_match_or_stats',
        fiveDollarOddsStatus: oddsResult ? 'loaded' : oddsError ? 'error' : 'no_match_or_odds'
    };
}

function missingLiveData(deltas, available, forms) {
    const missing = [];
    if (!available.shotsOnTarget) missing.push('tiros al arco');
    if (!available.dangerousAttacks) missing.push('ataques peligrosos');
    const hasTrend = ['delta_sot_home_10', 'delta_sot_away_10',
        'delta_dangerous_attacks_home_10', 'delta_dangerous_attacks_away_10']
        .some(key => deltas?.[key] !== null && deltas?.[key] !== undefined
            && deltas?.[key] !== '' && Number.isFinite(Number(deltas[key])));
    if (!hasTrend) missing.push('ritmo de los últimos 10 min');
    if (!(Number(forms?.home?.matches) >= 1 && Number(forms?.away?.matches) >= 1)) {
        missing.push('historial reciente');
    }
    return missing;
}

async function persistVerdict(verdict, dependencies) {
    const database = dependencies.db || db;
    const conn = await database.openDb();
    try {
        const row = await database.query(conn,
            'SELECT snapshot_id, minute, score_home, score_away FROM snapshots WHERE match_id = ? ORDER BY captured_at_utc DESC LIMIT 1',
            [String(verdict.match_id)]);
        const snapshot = row.rows?.[0];
        if (!snapshot) return false;
        const predictions = Object.values(verdict.markets).flatMap(group => group === verdict.markets.OVER_UNDER
            ? Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER])
            : Object.values(group));
        for (const pick of predictions) {
            const predictionId = database.alertId([
                'multimarket-v1', snapshot.snapshot_id, pick.market_key, pick.selection, pick.line
            ]);
            await database.upsertPrediction(conn, {
                prediction_id: predictionId,
                snapshot_id: snapshot.snapshot_id,
                match_id: verdict.match_id,
                market_key: pick.market_key,
                selection: pick.selection,
                line: pick.line ?? 0,
                minute: snapshot.minute,
                score_home: snapshot.score_home,
                score_away: snapshot.score_away,
                p_model: pick.probability,
                market_odds: null,
                bookmaker: null,
                edge_pct: null,
                passes_context: pick.conviction !== 'DESCARTAR' ? 1 : 0,
                verdict: pick.conviction === 'ALTA' ? 'ALERTA' : 'NO_ALERTA',
                conviction: pick.conviction,
                mode: verdict.mode,
                reasons_json: JSON.stringify(verdict.reasons),
                model_version: verdict.model_version,
                reason_codes: JSON.stringify(pick.blocked_reason ? [pick.blocked_reason] : []),
                context_json: JSON.stringify({
                    data_quality: verdict.data_quality,
                    ...(Number.isFinite(Number(pick.p_base)) ? { p_base: Number(pick.p_base) } : {}),
                    ...(verdict.ai_adjustment?.applied ? {
                        ai_applied: true,
                        ai_model: verdict.ai_adjustment.model || null,
                        ai_tempo: verdict.ai_adjustment.tempo || verdict.ai_adjustment.script || null,
                        ai_home_mult: verdict.ai_adjustment.home_lambda_mult,
                        ai_away_mult: verdict.ai_adjustment.away_lambda_mult,
                        ai_confidence: verdict.ai_adjustment.confidence,
                        ai_evidence: verdict.ai_adjustment.evidence || null
                    } : {}),
                    ...(verdict.ml_adjustment ? {
                        ml_model: verdict.ml_adjustment.model_version || null,
                        ml_mode: verdict.ml_adjustment.mode || null,
                        ml_applied: Boolean(verdict.ml_adjustment.applied),
                        p_calibrated: Number.isFinite(Number(pick.p_calibrated ?? pick.p_ml_shadow))
                            ? Number(pick.p_calibrated ?? pick.p_ml_shadow) : null,
                        lambda_home: verdict.expected_goals?.remaining_home ?? verdict.expected_goals?.home ?? null,
                        lambda_away: verdict.expected_goals?.remaining_away ?? verdict.expected_goals?.away ?? null
                    } : {})
                }),
                created_at: new Date().toISOString()
            });
        }
        return true;
    } finally {
        await conn.close();
    }
}

async function analyzeMatch(input = {}, dependencies = {}) {
    const espn = dependencies.espn || ESPN;
    const fiveDollar = dependencies.fiveDollar || FIVE_DOLLAR;
    const matchId = String(input.matchId || '');
    if (!matchId) throw new Error('matchId is required');
    const providerOptions = {
        timeoutMs: 4500,
        fiveDollarTimeoutMs: 4500,
        signal: input.signal,
        ...(dependencies.providerOptions || {})
    };
    const context = await espn.fetchPrematchContext({
        matchId,
        leagueSlug: input.leagueSlug,
        homeTeamId: input.homeTeamId,
        awayTeamId: input.awayTeamId
    }, providerOptions);
    const match = context.match || {};
    const fiveDollarApiAvailable = Boolean(fiveDollar.obtenerFiveDollarApiKey?.());
    const bypassCache = Boolean(input.bypassCache || dependencies.providerOptions?.bypassCache);
    let fiveDollarFixture = null;
    let fiveDollarPrematchFixture = null;
    let fiveDollarFixturesCount = 0;
    let fiveDollarLiveInfo = null;
    let fiveDollarPrematchOdds = null;
    const timeZone = input.timeZone || process.env.LA_TIMEZONE || 'America/Lima';
    const isPrematchFixture = match.state !== 'in' && match.state !== 'post';
    if (fiveDollarApiAvailable && (isPrematchFixture || match.state === 'in')) {
        try {
            const fixtureOptions = {
                ...providerOptions,
                timeoutMs: providerOptions.fiveDollarTimeoutMs,
                bypassCache
            };
            const fixtures = input.fiveDollarFixture
                ? [input.fiveDollarFixture]
                : await fiveDollar.obtenerFixturesHoy({
                soloEnVivo: match.state === 'in',
                fecha: isPrematchFixture ? (input.prematchDate || localDateFor(match.kickoff, timeZone)) : null,
                timeZone,
                opts: fixtureOptions
            });
            fiveDollarFixturesCount = input.fiveDollarFixture
                ? Number(input.fiveDollarFixturesCount) || 1
                : Array.isArray(fixtures) ? fixtures.length : 0;
            const homeName = match.home?.name || match.homeName || input.homeTeamName;
            const awayName = match.away?.name || match.awayName || input.awayTeamName;
            let matchedFixture = input.fiveDollarFixture || null;
            if (!matchedFixture && homeName && awayName) {
                matchedFixture = fiveDollar.buscarFixtureEnLista(
                    fixtures, homeName, awayName,
                    { fecha: match.kickoff || null, esEnVivo: match.state === 'in' }
                );
            }
            if (matchedFixture && match.state === 'in') {
                fiveDollarFixture = matchedFixture;
                const liveOptions = {
                    esEnVivo: true,
                    fecha: match.kickoff || null,
                    opts: fixtureOptions,
                    fixtureOverride: matchedFixture
                };
                const [statsOutcome, oddsOutcome] = await Promise.allSettled([
                    fiveDollar.obtenerStatsMatch(homeName, awayName, liveOptions),
                    fiveDollar.obtenerCuotasMatch(homeName, awayName, liveOptions)
                ]);
                const fiveDollarStats = statsOutcome.status === 'fulfilled' ? statsOutcome.value : null;
                const fiveDollarOdds = oddsOutcome.status === 'fulfilled' ? oddsOutcome.value : null;
                if (statsOutcome.status === 'rejected') {
                    console.warn(`[multimarket-v1] Falló el respaldo de estadísticas 5Dollar: ${statsOutcome.reason?.message || statsOutcome.reason}`);
                }
                if (oddsOutcome.status === 'rejected') {
                    console.warn(`[multimarket-v1] Falló el respaldo de cuotas 5Dollar: ${oddsOutcome.reason?.message || oddsOutcome.reason}`);
                }
                fiveDollarLiveInfo = makeFiveDollarLiveInfo(
                    fiveDollarFixture, fiveDollarStats, fiveDollarOdds, {
                        statsError: statsOutcome.status === 'rejected',
                        oddsError: oddsOutcome.status === 'rejected'
                    }
                );
            } else if (matchedFixture && isPrematchFixture) {
                fiveDollarPrematchFixture = matchedFixture;
                fiveDollarPrematchOdds = fiveDollar.normalizarCuotasFixture?.(matchedFixture) || null;
            }
        } catch (error) {
            if (match.state === 'in') {
                console.warn(`[multimarket-v1] No se pudo consultar el feed live 5Dollar: ${error.message}`);
            } else {
                logFiveDollarPrematchError({
                    fixturesReceived: fiveDollarFixturesCount,
                    reason: 'provider_exception'
                });
            }
        }
    }
    const isLive = Boolean(fiveDollarFixture) || match.state === 'in';
    const prematchModelOdds = buildModelPrematchOdds(context.openingOdds, fiveDollarPrematchOdds);
    const competitionKey = competitionKeyForServiceMatch(match, context);
    const ratingsPrior = isLive ? null : await loadRatingsPrior(match, context, dependencies);
    const lineupImpact = isLive ? null : await loadLineupImpact(match, context, dependencies, competitionKey);
    const prior = estimatePrematch({
        leagueSlug: match.leagueSlug || input.leagueSlug || null,
        competitionName: match.leagueName || input.leagueName || null,
        standings: context.standings,
        forms: context.forms,
        h2h: context.h2h,
        openingOdds: prematchModelOdds,
        kickoff: match.kickoff,
        dataQuality: context.dataQuality,
        ratingsPrior,
        lineupImpact
    });

    let scoreHome = match.scoreHome || 0;
    let scoreAway = match.scoreAway || 0;
    let lambdaHome = prior.lambda_home;
    let lambdaAway = prior.lambda_away;
    let live = null;
    let liveEvidence = null;
    let missingData = [];
    let availableMarketOdds = isLive ? null : mergePrematchMarketOdds(context.openingOdds, fiveDollarPrematchOdds);
    let sourceFlags = {
        ...context.sourceFlags,
        prior: prior.source,
        ratings: Boolean(prior.ratingsApplied),
        ratingsLevel: prior.ratingsLevel || null,
        lineupConfirmed: Boolean(lineupImpact?.confirmed),
        lineupImpact: Boolean(prior.lineupAdjustment)
    };
    let liveInfoRef = null;
    if (isLive) {
        let snapshotData;
        try {
            snapshotData = await readLiveSnapshots(matchId, dependencies);
        } catch (error) {
            snapshotData = { snapshots: [], markets: [], configured: true, error };
            console.warn(`[multimarket-v1] No se pudieron leer snapshots en modo solo lectura: ${error.message}`);
        }
        const snapshotContext = latestSnapshotContext(snapshotData || { snapshots: [], markets: [] });
        const snapshotStats = snapshotContext.stats;
        const snapshotHasPair = (home, away) => home !== null && home !== undefined
            && away !== null && away !== undefined;
        const snapshotHasDanger = snapshotHasPair(
            snapshotStats.dangerousAttacksHome, snapshotStats.dangerousAttacksAway
        );
        const snapshotHasAttacks = snapshotHasPair(snapshotStats.attacksHome, snapshotStats.attacksAway);
        const snapshotHasOdds = snapshotContext.markets.length > 0;
        const needFiveDollar = !snapshotContext.fresh || !snapshotHasDanger
            || !snapshotHasAttacks || !snapshotHasOdds;
        const espnInfo = await espn.obtenerResumenEnVivoESPN(matchId, {
            summaryData: context.rawSummary,
            usarFiveDollar: !fiveDollarApiAvailable && needFiveDollar,
            bypassCache
        });
        const info = mergeLiveInfo(fiveDollarLiveInfo, espnInfo);
        if (!info) throw new Error(`ESPN live summary unavailable for match ${matchId}`);
        liveInfoRef = info;
        if (info) {
            scoreHome = Number(info.local?.goles) || 0;
            scoreAway = Number(info.visitante?.goles) || 0;
            const liveStat = (value, availabilityKey, snapshotValue) => {
                if (info.statsAvailability?.[availabilityKey] === false) {
                    return snapshotValue ?? null;
                }
                return value ?? snapshotValue ?? null;
            };
            const stats = {
                totalShotsHome: liveStat(info.statsL?.totalShots, 'totalShots', snapshotStats.totalShotsHome),
                totalShotsAway: liveStat(info.statsV?.totalShots, 'totalShots', snapshotStats.totalShotsAway),
                shotsOnTargetHome: liveStat(info.statsL?.shotsOnTarget, 'shotsOnTarget', snapshotStats.shotsOnTargetHome),
                shotsOnTargetAway: liveStat(info.statsV?.shotsOnTarget, 'shotsOnTarget', snapshotStats.shotsOnTargetAway),
                dangerousAttacksHome: liveStat(info.statsL?.dangerousAttacks, 'dangerousAttacks', snapshotStats.dangerousAttacksHome),
                dangerousAttacksAway: liveStat(info.statsV?.dangerousAttacks, 'dangerousAttacks', snapshotStats.dangerousAttacksAway),
                possessionHome: liveStat(info.statsL?.possessionPct, 'possession', snapshotStats.possessionHome),
                possessionAway: liveStat(info.statsV?.possessionPct, 'possession', snapshotStats.possessionAway),
                cornersHome: liveStat(info.statsL?.wonCorners, 'corners', snapshotStats.cornersHome),
                cornersAway: liveStat(info.statsV?.wonCorners, 'corners', snapshotStats.cornersAway),
                foulsHome: info.statsL?.foulsCommitted ?? null,
                foulsAway: info.statsV?.foulsCommitted ?? null,
                attacksHome: info.statsL?.attacks ?? null,
                attacksAway: info.statsV?.attacks ?? null,
                redCardsHome: info.local?.rojas ?? snapshotStats.redCardsHome ?? 0,
                redCardsAway: info.visitante?.rojas ?? snapshotStats.redCardsAway ?? 0,
                // xG/xGOT y volumen de área: fresco de ESPN+365Scores si está,
                // si no el último snapshot persistido por el collector.
                xgHome: info.statsL?.xg ?? snapshotStats.xgHome ?? null,
                xgAway: info.statsV?.xg ?? snapshotStats.xgAway ?? null,
                xgotHome: info.statsL?.xgot ?? snapshotStats.xgotHome ?? null,
                xgotAway: info.statsV?.xgot ?? snapshotStats.xgotAway ?? null,
                shotsInBoxHome: info.statsL?.shotsInsideBox ?? snapshotStats.shotsInBoxHome ?? null,
                shotsInBoxAway: info.statsV?.shotsInsideBox ?? snapshotStats.shotsInBoxAway ?? null,
                bigChancesHome: info.statsL?.bigChances ?? snapshotStats.bigChancesHome ?? null,
                bigChancesAway: info.statsV?.bigChances ?? snapshotStats.bigChancesAway ?? null,
                bigChancesMissedHome: info.statsL?.bigChancesMissed ?? snapshotStats.bigChancesMissedHome ?? null,
                bigChancesMissedAway: info.statsV?.bigChancesMissed ?? snapshotStats.bigChancesMissedAway ?? null
            };
            const deltas = Object.keys(snapshotContext.deltas).length
                ? snapshotContext.deltas
                : info.deltas || {};
            const statsAvailable = availability(info, stats);
            statsAvailable.totalShots ||= snapshotHasPair(snapshotStats.totalShotsHome, snapshotStats.totalShotsAway);
            statsAvailable.shotsOnTarget ||= snapshotHasPair(
                snapshotStats.shotsOnTargetHome, snapshotStats.shotsOnTargetAway
            );
            statsAvailable.corners ||= snapshotHasPair(snapshotStats.cornersHome, snapshotStats.cornersAway);
            statsAvailable.possession ||= snapshotHasPair(
                snapshotStats.possessionHome, snapshotStats.possessionAway
            );
            statsAvailable.dangerousAttacks ||= snapshotHasDanger;
            statsAvailable.espnStatsBundle = statsAvailable.totalShots
                && statsAvailable.possession && statsAvailable.corners;
            const scoreAvailable = info.scoreAvailable !== false;
            const minuteAvailable = info.minuto !== null && info.minuto !== undefined
                && Number.isFinite(Number(info.minuto));
            const liveEvidenceComplete = scoreAvailable
                && minuteAvailable
                && statsAvailable.shotsOnTarget
                && (statsAvailable.dangerousAttacks || statsAvailable.espnStatsBundle);
            const liveQuality = liveEvidenceComplete && prior.dataQuality === 'complete'
                ? 'complete'
                : prior.dataQuality === 'minimal' ? 'minimal' : 'partial';
            missingData = missingLiveData(deltas, statsAvailable, context.forms);
            if (info.fiveDollarStatsError) {
                console.warn(`[multimarket-v1] Falló el respaldo de estadísticas 5Dollar: ${info.fiveDollarStatsError}`);
            }
            if (info.fiveDollarOddsError) {
                console.warn(`[multimarket-v1] Falló el respaldo de cuotas 5Dollar: ${info.fiveDollarOddsError}`);
            }
            if (info.cuotas?.esPrecioEnVivoVerificado) {
                sourceFlags.liveOdds = true;
                availableMarketOdds = info.cuotas;
            }
            availableMarketOdds = mergeSnapshotMarkets(availableMarketOdds, snapshotContext.markets);
            if (snapshotContext.markets.length) sourceFlags.liveOdds = true;
            const liveModelOdds = extractLiveModelOdds(availableMarketOdds, scoreHome, scoreAway);

            live = estimateLive({
                prior,
                minute: info.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: info.local?.rojas,
                redCardsAway: info.visitante?.rojas,
                stats,
                deltas,
                contextoVivo: info.contextoVivo,
                eliminatoria: info.eliminatoria,
                liveOdds: liveModelOdds,
                liveStatsAvailable: liveEvidenceComplete,
                liveDataQuality: liveQuality,
                dataQuality: context.dataQuality
            });
            lambdaHome = live.lambda_home_remaining;
            lambdaAway = live.lambda_away_remaining;
            sourceFlags = {
                ...sourceFlags,
                liveStats: Boolean(info.telemetriaDisponible),
                liveSnapshots: snapshotContext.fresh,
                liveOddsSnapshots: snapshotHasOdds,
                liveMarketFused: Boolean(live.liveMarketFused),
                fiveDollarStats: info.fiveDollarStatsStatus || 'not_reported',
                fiveDollarOdds: info.fiveDollarOddsStatus || 'not_reported',
                liveStatsAvailability: statsAvailable
            };
            liveEvidence = {
                minute: info.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: info.local?.rojas,
                redCardsAway: info.visitante?.rojas,
                ...stats,
                stats,
                deltas,
                statsAvailability: statsAvailable
            };
            match.minute = info.minuto;
            match.stats = { ...stats, deltas, statsAvailability: statsAvailable };
        }
    }

    const lambdaHomeBase = Number.isFinite(lambdaHome) ? lambdaHome : 0;
    const lambdaAwayBase = Number.isFinite(lambdaAway) ? lambdaAway : 0;
    const aiAllowed = input.enableAi !== false && dependencies.enableAi !== false;
    let aiSignal = null;
    if (aiAllowed && Number.isFinite(lambdaHome) && Number.isFinite(lambdaAway)) {
        const aiOptions = {
            client: dependencies.aiClient,
            signal: input.signal,
            timeoutMs: dependencies.aiTimeoutMs
        };
        if (isLive && liveInfoRef) {
            aiSignal = await evaluateLiveMatchAI({
                matchId,
                homeName: match.home?.name || match.homeName || input.homeTeamName || 'Local',
                awayName: match.away?.name || match.awayName || input.awayTeamName || 'Visitante',
                league: match.leagueName || input.leagueName || match.leagueSlug || '',
                minute: liveInfoRef.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: liveInfoRef.local?.rojas,
                redCardsAway: liveInfoRef.visitante?.rojas,
                lambdaHomeBase,
                lambdaAwayBase,
                stats: liveEvidence?.stats,
                deltas: liveEvidence?.deltas,
                contextoVivo: liveInfoRef.contextoVivo,
                eliminatoria: liveInfoRef.eliminatoria,
                keyEvents: liveInfoRef.eventosClave,
                recentCommentary: liveInfoRef.recentCommentary
            }, aiOptions);
        } else if (!isLive && !input.skipPrematchAi) {
            const prematchHome = match.home?.name || match.homeName || input.homeTeamName || 'Local';
            const prematchAway = match.away?.name || match.awayName || input.awayTeamName || 'Visitante';
            const eliminatoria = context.rawSummary
                ? extraerContextoEliminatoriaESPN(context.rawSummary, prematchHome, prematchAway, 0)
                : null;
            aiSignal = await evaluatePrematchMatchAI({
                matchId,
                homeName: prematchHome,
                awayName: prematchAway,
                league: match.leagueName || input.leagueName || match.leagueSlug || '',
                lambdaHomeBase,
                lambdaAwayBase,
                standings: context.standings,
                forms: context.forms,
                h2h: context.h2h,
                eliminatoria
            }, aiOptions);
        }
    }
    const adjustedLambdas = applyAiLambdaAdjustment(lambdaHomeBase, lambdaAwayBase, aiSignal);
    if (adjustedLambdas.applied) {
        sourceFlags = { ...sourceFlags, aiHybrid: true };
    }

    const baseVerdictPayload = {
        mode: isLive ? 'live' : 'prematch',
        lambdaHome: lambdaHomeBase,
        lambdaAway: lambdaAwayBase,
        scoreHome,
        scoreAway,
        rho: live?.rho ?? prior.rho,
        cov: live?.cov ?? prior.cov,
        dataQuality: isLive && live
            ? live.dataQuality
            : prior.dataQuality || 'minimal',
        missingData,
        match: {
            matchId,
            leagueSlug: match.leagueSlug || input.leagueSlug || null,
            league: match.leagueName || input.leagueName || match.leagueSlug || null,
            kickoff: match.kickoff || null,
            home: match.home || null,
            away: match.away || null,
            score: { home: scoreHome, away: scoreAway },
            minute: match.minute ?? null,
            stats: match.stats || null
        },
        sourceFlags,
        analysisContext: {
            standings: context.standings,
            forms: context.forms,
            h2h: context.h2h,
            historicalRatings: ratingsPrior,
            lineupImpact,
            lineups: context.lineups || null,
            live: liveEvidence
        }
    };

    const verdict = adjustedLambdas.applied
        ? buildVerdict({
            ...baseVerdictPayload,
            lambdaHome: adjustedLambdas.lambdaHome,
            lambdaAway: adjustedLambdas.lambdaAway
        })
        : buildVerdict(baseVerdictPayload);
    verdict.analysisContext = baseVerdictPayload.analysisContext;

    if (adjustedLambdas.applied) {
        const baseVerdict = buildVerdict(baseVerdictPayload);
        const baseProbMap = new Map();
        for (const basePick of marketPicks(baseVerdict)) {
            const key = `${basePick.market_key}|${basePick.selection}|${basePick.line ?? ''}`;
            baseProbMap.set(key, basePick.probability);
        }
        for (const pick of marketPicks(verdict)) {
            const key = `${pick.market_key}|${pick.selection}|${pick.line ?? ''}`;
            if (baseProbMap.has(key)) pick.p_base = baseProbMap.get(key);
        }
        for (const pick of (verdict.top_picks || [])) {
            const key = `${pick.market_key}|${pick.selection}|${pick.line ?? ''}`;
            if (baseProbMap.has(key)) pick.p_base = baseProbMap.get(key);
        }
        verdict.ai_adjustment = {
            ...aiSignal,
            lambda_home_base: lambdaHomeBase,
            lambda_away_base: lambdaAwayBase,
            lambda_home_adjusted: adjustedLambdas.lambdaHome,
            lambda_away_adjusted: adjustedLambdas.lambdaAway
        };
    } else if (aiSignal) {
        verdict.ai_adjustment = aiSignal;
    }
    if (ratingsPrior) verdict.historical_ratings = ratingsPrior;
    if (lineupImpact) verdict.lineup_impact = lineupImpact;
    if (prior.ratingsApplied) verdict.ratings_prior = prior.ratingsPrior;
    if (prior.lineupAdjustment) verdict.lineup_adjustment = prior.lineupAdjustment;
    await applyMlToVerdict(verdict, dependencies);
    if (!isLive && fiveDollarPrematchFixture && fiveDollarApiAvailable
        && typeof fiveDollar.obtenerCuotasMatch === 'function') {
        const currentOdds = mergePrematchMarketOdds(context.openingOdds, fiveDollarPrematchOdds);
        const candidatesMissingOdds = marketPicks(verdict).filter(pick => {
            const strong = pick?.conviction === 'ALTA'
                || (pick?.conviction === 'MEDIA' && Number(pick.probability) >= 0.60);
            return verdict.data_quality === 'complete'
                && strong
                && exactOddsForPick(pick, currentOdds) === null;
        });
        if (candidatesMissingOdds.length) {
            try {
                const fullOdds = await fiveDollar.obtenerCuotasMatch(
                    match.home?.name || match.homeName || input.homeTeamName,
                    match.away?.name || match.awayName || input.awayTeamName,
                    {
                        esEnVivo: false,
                        fecha: match.kickoff || null,
                        opts: {
                            ...providerOptions,
                            timeoutMs: providerOptions.fiveDollarTimeoutMs,
                            bypassCache,
                            prematchFixturesCount: fiveDollarFixturesCount
                        },
                        fixtureOverride: fiveDollarPrematchFixture,
                        forceEndpoint: true
                    }
                );
                if (fullOdds?.markets?.length) {
                    fiveDollarPrematchOdds = mergePrematchMarketOdds(fiveDollarPrematchOdds, fullOdds);
                }
            } catch (_) {
                logFiveDollarPrematchError({
                    fixturesReceived: fiveDollarFixturesCount,
                    reason: 'odds_provider_exception'
                });
            }
        }
    }
    if (!isLive) {
        availableMarketOdds = mergePrematchMarketOdds(context.openingOdds, fiveDollarPrematchOdds);
    }
    verdict.available_market_odds = availableMarketOdds;
    verdict.five_dollar_diagnostics = {
        key_present: fiveDollarApiAvailable,
        fixtures_count: fiveDollarFixturesCount,
        fixture_matched: Boolean(fiveDollarPrematchFixture || fiveDollarFixture),
        odds_markets_count: Number(fiveDollarPrematchOdds?.markets?.length) || 0
    };
    attachMarketEdges(verdict, availableMarketOdds);
    if (input.persistPredictions) {
        verdict.persisted = await persistVerdict(verdict, dependencies);
    }
    return verdict;
}

async function analyzeTodayMatches({ date } = {}, dependencies = {}) {
    const espn = dependencies.espn || ESPN;
    const requestedDate = date || new Date().toISOString().slice(0, 10);
    const fixtures = await espn.obtenerPartidosPorFecha(requestedDate, dependencies.providerOptions || {});
    const results = [];
    for (const fixture of fixtures.filter(item => !item.esFinal)) {
        results.push(await analyzeMatch({
            matchId: fixture.id,
            leagueSlug: fixture.ligaId,
            homeTeamId: fixture.local?.id,
            awayTeamId: fixture.visitante?.id
        }, dependencies));
    }
    const matches = results.filter(result => result.top_picks.some(pick => pick.conviction === 'ALTA' || pick.conviction === 'MEDIA'));
    return {
        date: requestedDate,
        model_version: 'multimarket-v1',
        scanned: results.length,
        matches
    };
}

module.exports = {
    analyzeMatch,
    analyzeTodayMatches,
    persistVerdict,
    readLiveSnapshots,
    exactOddsForPick,
    mergePrematchMarketOdds,
    buildModelPrematchOdds,
    attachMarketEdges,
    compareTopPicks,
    persistPrematchPredictions,
    selectOfficialPrematchPick
};
