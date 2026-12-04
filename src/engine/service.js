'use strict';

const fs = require('fs');
const ESPN = require('../providers/espn_cliente');
const FIVE_DOLLAR = require('../providers/five_dollar_cliente');
const db = require('../db/db');
const metrics = require('../live/metrics');
const { estimatePrematch } = require('./prematch_model');
const { estimateLive } = require('./live_model');
const { buildVerdict } = require('./verdict');

const SNAPSHOT_LOOKBACK_MS = 15 * 60 * 1000;
const FRESH_SNAPSHOT_MS = 3 * 60 * 1000;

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
        redCardsAway: 'red_away'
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
    if (process.env.LA_TURSO_URL || process.env.LA_TURSO_AUTH_TOKEN) return true;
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
                        dangerous_attacks_home, dangerous_attacks_away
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

function attachMarketEdges(verdict, availableOdds) {
    const allPicks = Object.values(verdict.markets || {}).flatMap(group => {
        if (group === verdict.markets.OVER_UNDER) {
            return Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER]).filter(Boolean);
        }
        return Object.values(group || {});
    });
    for (const pick of allPicks.length ? allPicks : (verdict.top_picks || [])) {
        const price = exactOddsForPick(pick, availableOdds);
        if (price === null) continue;
        pick.market_odds = price;
        pick.edge = Number((Number(pick.probability) * price - 1).toFixed(6));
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
        for (const pick of marketPicks(verdict)) {
            const probability = Number(pick?.probability);
            if (!pick?.market_key || !pick?.selection || !Number.isFinite(probability)
                || probability < 0 || probability > 1) continue;
            const line = pick.line === null || pick.line === undefined || pick.line === ''
                ? null : Number(pick.line);
            if (line !== null && !Number.isFinite(line)) continue;
            const odds = Number(pick.market_odds);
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
                odds: Number.isFinite(odds) && odds > 1 ? odds : null,
                fair_odds_market: fairOddsMarketForPick(verdict, pick),
                conviction: pick.conviction || null,
                model_version: String(verdict.model_version || 'multimarket-v1'),
                data_quality: verdict.data_quality || null,
                status: 'open',
                profit_1u: null,
                settled_at: null,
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
                context_json: JSON.stringify({ data_quality: verdict.data_quality }),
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
    const prior = estimatePrematch({
        standings: context.standings,
        forms: context.forms,
        h2h: context.h2h,
        openingOdds: context.openingOdds,
        dataQuality: context.dataQuality
    });

    let scoreHome = match.scoreHome || 0;
    let scoreAway = match.scoreAway || 0;
    let lambdaHome = prior.lambda_home;
    let lambdaAway = prior.lambda_away;
    let live = null;
    let liveEvidence = null;
    let missingData = [];
    let availableMarketOdds = isLive ? null : mergePrematchMarketOdds(context.openingOdds, fiveDollarPrematchOdds);
    let sourceFlags = { ...context.sourceFlags, prior: prior.source };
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
                redCardsAway: info.visitante?.rojas ?? snapshotStats.redCardsAway ?? 0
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
            live = estimateLive({
                prior,
                minute: info.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: info.local?.rojas,
                redCardsAway: info.visitante?.rojas,
                stats,
                deltas,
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
            if (info.cuotas?.esPrecioEnVivoVerificado) {
                sourceFlags.liveOdds = true;
                availableMarketOdds = info.cuotas;
            }
            availableMarketOdds = mergeSnapshotMarkets(availableMarketOdds, snapshotContext.markets);
            if (snapshotContext.markets.length) sourceFlags.liveOdds = true;
        }
    }
    const verdict = buildVerdict({
        mode: isLive ? 'live' : 'prematch',
        lambdaHome: Number.isFinite(lambdaHome) ? lambdaHome : 0,
        lambdaAway: Number.isFinite(lambdaAway) ? lambdaAway : 0,
        scoreHome,
        scoreAway,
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
            live: liveEvidence
        }
    });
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
    attachMarketEdges,
    compareTopPicks,
    persistPrematchPredictions
};
