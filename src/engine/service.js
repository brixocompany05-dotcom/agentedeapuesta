'use strict';

const ESPN = require('../providers/espn_cliente');
const db = require('../db/db');
const { estimatePrematch } = require('./prematch_model');
const { estimateLive } = require('./live_model');
const { buildVerdict } = require('./verdict');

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
    const matchId = String(input.matchId || '');
    if (!matchId) throw new Error('matchId is required');
    const context = await espn.fetchPrematchContext({
        matchId,
        leagueSlug: input.leagueSlug,
        homeTeamId: input.homeTeamId,
        awayTeamId: input.awayTeamId
    }, dependencies.providerOptions || {});
    const match = context.match || {};
    const isLive = match.state === 'in';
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
    let availableMarketOdds = context.openingOdds || null;
    let sourceFlags = { ...context.sourceFlags, prior: prior.source };
    if (isLive) {
        const info = await espn.obtenerResumenEnVivoESPN(matchId, {
            summaryData: context.rawSummary,
            usarFiveDollar: true
        });
        if (info) {
            scoreHome = Number(info.local?.goles) || 0;
            scoreAway = Number(info.visitante?.goles) || 0;
            live = estimateLive({
                prior,
                minute: info.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: info.local?.rojas,
                redCardsAway: info.visitante?.rojas,
                stats: {
                    shotsOnTargetHome: info.statsL?.shotsOnTarget,
                    shotsOnTargetAway: info.statsV?.shotsOnTarget,
                    dangerousAttacksHome: info.statsL?.dangerousAttacks,
                    dangerousAttacksAway: info.statsV?.dangerousAttacks,
                    possessionHome: info.statsL?.possessionPct,
                    possessionAway: info.statsV?.possessionPct
                },
                liveStatsAvailable: info.telemetriaDisponible,
                dataQuality: context.dataQuality
            });
            lambdaHome = live.lambda_home_remaining;
            lambdaAway = live.lambda_away_remaining;
            sourceFlags = { ...sourceFlags, liveStats: Boolean(info.telemetriaDisponible) };
            liveEvidence = {
                minute: info.minuto,
                scoreHome,
                scoreAway,
                redCardsHome: info.local?.rojas,
                redCardsAway: info.visitante?.rojas,
                shotsOnTargetHome: info.statsL?.shotsOnTarget,
                shotsOnTargetAway: info.statsV?.shotsOnTarget,
                dangerousAttacksHome: info.statsL?.dangerousAttacks,
                dangerousAttacksAway: info.statsV?.dangerousAttacks,
                deltas: info.deltas || {}
            };
            match.minute = info.minuto;
            match.stats = {
                shotsOnTargetHome: info.statsL?.shotsOnTarget ?? null,
                shotsOnTargetAway: info.statsV?.shotsOnTarget ?? null,
                dangerousAttacksHome: info.statsL?.dangerousAttacks ?? null,
                dangerousAttacksAway: info.statsV?.dangerousAttacks ?? null,
                possessionHome: info.statsL?.possessionPct ?? null,
                possessionAway: info.statsV?.possessionPct ?? null,
                redCardsHome: info.statsL?.redCards ?? 0,
                redCardsAway: info.statsV?.redCards ?? 0,
                deltas: info.deltas || {}
            };
            if (info.cuotas) {
                sourceFlags.liveOdds = true;
                availableMarketOdds = info.cuotas;
            }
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
    verdict.available_market_odds = availableMarketOdds;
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

module.exports = { analyzeMatch, analyzeTodayMatches, persistVerdict };
