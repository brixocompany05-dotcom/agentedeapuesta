'use strict';

const { scoreMatrix } = require('./score_matrix');

const MODEL_VERSION = 'multimarket-v1';
const finite = value => value === null || value === undefined || value === ''
    ? null
    : Number.isFinite(Number(value)) ? Number(value) : null;
const round = value => finite(value) === null ? 'N/D' : Number(value).toFixed(2);
const percent = value => finite(value) === null ? 'N/D' : `${(Number(value) * 100).toFixed(1)}%`;

function thresholdsFor(marketKey, selection, line, mode = 'live') {
    if (marketKey === '1X2') {
        return selection === 'DRAW'
            ? { high: 0.34, medium: 0.28 }
            : { high: 0.62, medium: 0.52 };
    }
    if (marketKey === 'DOUBLE_CHANCE') {
        return selection === '12'
            ? { high: 0.82, medium: 0.72 }
            : { high: 0.80, medium: 0.70 };
    }
    if (marketKey === 'DNB') return { high: 0.72, medium: 0.62 };
    if (marketKey === 'BTTS') return { high: 0.66, medium: 0.58 };
    if (marketKey === 'OVER_CURRENT_PLUS_0_5') return { high: 0.72, medium: 0.60 };
    if (marketKey === 'OVER_CURRENT_PLUS_1_5') return { high: 0.65, medium: 0.56 };
    if (marketKey === 'HT_UNDER_0_5') return { high: 0.65, medium: 0.55 };
    if (marketKey === 'OVER_UNDER') {
        if (mode === 'prematch') {
            if ((Number(line) === 1.5 && selection === 'OVER')
                || (Number(line) === 3.5 && selection === 'UNDER')) {
                return { high: 0.78, medium: 0.72 };
            }
            if ((Number(line) === 3.5 && selection === 'OVER')
                || (Number(line) === 1.5 && selection === 'UNDER')) {
                return { high: 0.60, medium: 0.52 };
            }
            if (Number(line) === 2.5) return { high: 0.64, medium: 0.57 };
        }
        if (Number(line) === 1.5) return { high: 0.72, medium: 0.60 };
        if (Number(line) === 2.5 || Number(line) === 3.5) return { high: 0.65, medium: 0.56 };
        return { high: 0.72, medium: 0.62 };
    }
    return { high: 1, medium: 1 };
}

function classify(probability, dataQuality, marketKey, selection, line, policy) {
    if (dataQuality === 'minimal' || !Number.isFinite(probability)) return 'DESCARTAR';
    const thresholds = thresholdsFor(marketKey, selection, line, policy.mode);
    let highAllowed = true;
    if (marketKey === '1X2' && selection === 'DRAW') {
        highAllowed = Math.abs(policy.lambdaHome - policy.lambdaAway) <= 0.2
            && policy.lambdaHome + policy.lambdaAway <= 2.5;
    } else if (marketKey === 'DOUBLE_CHANCE' && selection === '12') {
        const probabilities = policy.marketProbabilities['1x2'];
        highAllowed = policy.lambdaHome >= 1 && policy.lambdaAway >= 1
            && probabilities.home >= 0.25 && probabilities.away >= 0.25;
    }
    if (dataQuality === 'complete' && highAllowed && probability >= thresholds.high) return 'ALTA';
    if (probability >= thresholds.medium) return 'MEDIA';
    return 'DESCARTAR';
}

function makePick(marketKey, selection, probability, line, quality, policy, extra = {}) {
    const threshold = thresholdsFor(marketKey, selection, line, policy.mode);
    return {
        market_key: marketKey,
        selection,
        probability,
        line: line ?? null,
        conviction: classify(probability, quality, marketKey, selection, line, policy),
        conviction_threshold: threshold.high,
        ...extra
    };
}

function teamTableReason(label, team, displayName) {
    if (!team) return `${label} ${displayName}: datos de tabla no disponibles.`;
    const position = finite(team.rank);
    const gf = finite(team.pointsFor);
    const ga = finite(team.pointsAgainst);
    const points = finite(team.points);
    return `${label} ${displayName}: posición ${position ?? 'N/D'}, ${gf ?? 'N/D'} GF, ${ga ?? 'N/D'} GA, ${points ?? 'N/D'} puntos.`;
}

function formReason(forms, match) {
    const home = forms?.home;
    const away = forms?.away;
    const homeSplit = home?.splitCasa;
    const awaySplit = away?.splitFuera;
    const homeName = match?.home?.name || 'Local';
    const awayName = match?.away?.name || 'Visitante';
    const homeText = homeSplit
        ? `${finite(homeSplit.pj) ?? 0}PJ en casa: ${round(homeSplit.gf)} GF/${round(homeSplit.gc)} GA por partido`
        : 'split local no disponible';
    const awayText = awaySplit
        ? `${finite(awaySplit.pj) ?? 0}PJ fuera: ${round(awaySplit.gf)} GF/${round(awaySplit.gc)} GA por partido`
        : 'split visitante no disponible';
    return `Forma reciente (${finite(home?.matches) ?? 0}/${finite(away?.matches) ?? 0} partidos): ${homeName} ${homeText}; ${awayName} ${awayText}.`;
}

function h2hReason(h2h) {
    if (!h2h || !finite(h2h.total)) return 'H2H: sin cruces finalizados disponibles.';
    return `H2H (${h2h.total} cruces): promedio ${round(h2h.goalsAverage)} goles, BTTS ${percent(h2h.bttsPct)}, local ${h2h.homeWins ?? 'N/D'}V/${h2h.draws ?? 'N/D'}E/visita ${h2h.awayWins ?? 'N/D'}V.`;
}

function liveEvidenceReason(live, match) {
    const data = live || {};
    const stats = data.stats || match?.stats || {};
    const minute = finite(data.minute ?? match?.minute);
    const scoreHome = finite(data.scoreHome ?? match?.score?.home);
    const scoreAway = finite(data.scoreAway ?? match?.score?.away);
    const redsHome = finite(data.redCardsHome ?? stats.redCardsHome);
    const redsAway = finite(data.redCardsAway ?? stats.redCardsAway);
    const sotHome = finite(data.shotsOnTargetHome ?? stats.shotsOnTargetHome);
    const sotAway = finite(data.shotsOnTargetAway ?? stats.shotsOnTargetAway);
    const dangerHome = finite(data.dangerousAttacksHome ?? stats.dangerousAttacksHome);
    const dangerAway = finite(data.dangerousAttacksAway ?? stats.dangerousAttacksAway);
    const shotsHome = finite(data.totalShotsHome ?? stats.totalShotsHome);
    const shotsAway = finite(data.totalShotsAway ?? stats.totalShotsAway);
    const possessionHome = finite(data.possessionHome ?? stats.possessionHome);
    const possessionAway = finite(data.possessionAway ?? stats.possessionAway);
    const cornersHome = finite(data.cornersHome ?? stats.cornersHome);
    const cornersAway = finite(data.cornersAway ?? stats.cornersAway);
    const foulsHome = finite(data.foulsHome ?? stats.foulsHome);
    const foulsAway = finite(data.foulsAway ?? stats.foulsAway);
    const deltas = data.deltas || {};
    const statDetails = [
        sotHome !== null && sotAway !== null ? `tiros al arco ${sotHome}-${sotAway}` : null,
        shotsHome !== null && shotsAway !== null ? `tiros totales ${shotsHome}-${shotsAway}` : null,
        possessionHome !== null && possessionAway !== null ? `posesión ${possessionHome}%-${possessionAway}%` : null,
        dangerHome !== null && dangerAway !== null ? `ataques peligrosos ${dangerHome}-${dangerAway}` : null,
        cornersHome !== null && cornersAway !== null ? `córners ${cornersHome}-${cornersAway}` : null,
        foulsHome !== null && foulsAway !== null ? `faltas ${foulsHome}-${foulsAway}` : null
    ].filter(Boolean);
    const trendDetails = [
        finite(deltas.delta_sot_home_10) !== null || finite(deltas.delta_sot_away_10) !== null
            ? `tiros al arco ${round(deltas.delta_sot_home_10)}-${round(deltas.delta_sot_away_10)}`
            : null,
        finite(deltas.delta_shots_home_10) !== null || finite(deltas.delta_shots_away_10) !== null
            ? `tiros totales ${round(deltas.delta_shots_home_10)}-${round(deltas.delta_shots_away_10)}`
            : null,
        finite(deltas.delta_dangerous_attacks_home_10) !== null
            || finite(deltas.delta_dangerous_attacks_away_10) !== null
            ? `ataques peligrosos ${round(deltas.delta_dangerous_attacks_home_10)}-${round(deltas.delta_dangerous_attacks_away_10)}`
            : null
    ].filter(Boolean);
    return [
        `En vivo ${minute === null ? 'N/D' : `${minute}'`}: marcador ${scoreHome ?? 'N/D'}-${scoreAway ?? 'N/D'}${redsHome > 0 || redsAway > 0 ? `; tarjetas rojas ${redsHome ?? 0}-${redsAway ?? 0}` : ''}.`,
        statDetails.length ? `Datos del partido: ${statDetails.join('; ')}.` : 'Estadísticas del partido no disponibles.',
        trendDetails.length ? `En los últimos 10 minutos: ${trendDetails.join('; ')}.` : 'Ritmo de los últimos 10 minutos no disponible.'
    ];
}

function prematchEvidenceReasons(analysisContext, match, lambdaHome, lambdaAway) {
    const standings = analysisContext.standings || {};
    const homeName = match?.home?.name || 'Local';
    const awayName = match?.away?.name || 'Visitante';
    const totalLambda = lambdaHome + lambdaAway;
    return [
        `Tabla: ${teamTableReason('Local', standings.home, homeName)} ${teamTableReason('Visita', standings.away, awayName)}`,
        formReason(analysisContext.forms, match),
        `${h2hReason(analysisContext.h2h)} Goles esperados: λ ${round(lambdaHome)}-${round(lambdaAway)} (total ${round(totalLambda)}).`
    ];
}

function pickGroup(pick) {
    if (['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5', 'HT_UNDER_0_5'].includes(pick.market_key)) {
        return 'goal_totals';
    }
    return pick.market_key;
}

function filterAvoidPicks(picks, recommendations) {
    const recommendedOutcomes = new Set();
    const recommendedGoalSides = new Set();
    const recommendedBttsSides = new Set();
    for (const pick of recommendations || []) {
        if (pick.conviction !== 'ALTA' && pick.conviction !== 'MEDIA') continue;
        if (['1X2', 'DNB'].includes(pick.market_key) && ['HOME', 'AWAY'].includes(pick.selection)) {
            recommendedOutcomes.add(pick.selection);
        } else if (pick.market_key === '1X2' && pick.selection === 'DRAW') {
            recommendedOutcomes.add('DRAW');
        } else if (pick.market_key === 'DOUBLE_CHANCE') {
            if (pick.selection === '1X' || pick.selection === '12') recommendedOutcomes.add('HOME');
            if (pick.selection === 'X2' || pick.selection === '12') recommendedOutcomes.add('AWAY');
            if (pick.selection === '1X' || pick.selection === 'X2') recommendedOutcomes.add('DRAW');
        }
        if (['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5'].includes(pick.market_key)) {
            recommendedGoalSides.add(pick.selection);
        }
        if (pick.market_key === 'BTTS') recommendedBttsSides.add(pick.selection);
    }

    return (picks || []).filter(pick => {
        if (pick.conviction !== 'DESCARTAR') return false;
        if (['1X2', 'DNB'].includes(pick.market_key) && recommendedOutcomes.has(pick.selection)) return false;
        if (pick.market_key === 'DOUBLE_CHANCE') {
            const outcomes = pick.selection === '1X' ? ['HOME', 'DRAW']
                : pick.selection === 'X2' ? ['DRAW', 'AWAY']
                    : pick.selection === '12' ? ['HOME', 'AWAY'] : [];
            if (outcomes.some(outcome => recommendedOutcomes.has(outcome))) return false;
        }
        if (['OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5'].includes(pick.market_key)
            && recommendedGoalSides.has(pick.selection)) return false;
        if (pick.market_key === 'BTTS' && recommendedBttsSides.has(pick.selection)) return false;
        return true;
    });
}

function blockedReasonText(pick, mode) {
    if (pick.blocked_reason === 'prematch_line_excluded') return 'La línea 0.5 se excluye de los candidatos prepartido.';
    if (pick.blocked_reason === 'line_already_reached') return `En vivo: marcador ${pick.current_total} ya alcanzó o superó la línea ${pick.line}.`;
    if (pick.blocked_reason === 'live_under_line_too_conservative') return 'En vivo: la línea de menos goles queda demasiado lejos del marcador actual.';
    if (pick.blocked_reason === 'both_teams_already_scored') return 'En vivo: ambos equipos ya marcaron; BTTS Sí no es una entrada útil.';
    if (pick.blocked_reason === 'match_decided') return 'En vivo: diferencia de tres goles o más desde el minuto 70; se descartan nuevas entradas.';
    if (pick.blocked_reason === 'below_market_threshold') {
        return `${mode === 'live' ? 'En vivo' : 'Previa'}: ${percent(pick.probability)} no alcanza el umbral específico de ${pick.market_key} (${percent(pick.conviction_threshold)}).`;
    }
    if (pick.blocked_reason === 'minimal_data_quality') return 'Calidad de datos mínima: se descarta la selección.';
    return null;
}

function buildVerdict({
    mode = 'prematch',
    lambdaHome,
    lambdaAway,
    scoreHome = 0,
    scoreAway = 0,
    dataQuality = 'minimal',
    match = {},
    sourceFlags = {},
    analysisContext = {},
    missingData = []
}) {
    lambdaHome = Number.isFinite(Number(lambdaHome)) ? Number(lambdaHome) : 0;
    lambdaAway = Number.isFinite(Number(lambdaAway)) ? Number(lambdaAway) : 0;
    const matrix = scoreMatrix(lambdaHome, lambdaAway, { scoreHome, scoreAway });
    const p = matrix.probabilities;
    const policy = { lambdaHome, lambdaAway, marketProbabilities: p, mode };
    const createPick = (market, selection, probability, line = null, extra = {}) => makePick(
        market, selection, probability, line, dataQuality, policy, extra
    );
    const markets = {
        '1X2': {
            HOME: createPick('1X2', 'HOME', p['1x2'].home),
            DRAW: createPick('1X2', 'DRAW', p['1x2'].draw),
            AWAY: createPick('1X2', 'AWAY', p['1x2'].away)
        },
        DOUBLE_CHANCE: {
            '1X': createPick('DOUBLE_CHANCE', '1X', p.double_chance['1x']),
            X2: createPick('DOUBLE_CHANCE', 'X2', p.double_chance.x2),
            '12': createPick('DOUBLE_CHANCE', '12', p.double_chance['12'])
        },
        DNB: {
            HOME: createPick('DNB', 'HOME', p.dnb.home),
            AWAY: createPick('DNB', 'AWAY', p.dnb.away)
        },
        BTTS: {
            YES: createPick('BTTS', 'YES', p.btts.yes),
            NO: createPick('BTTS', 'NO', p.btts.no)
        },
        OVER_UNDER: {}
    };

    const currentTotal = scoreHome + scoreAway;
    for (const [lineKey, probabilities] of Object.entries(p.totals)) {
        const line = probabilities.line;
        const makePair = marketKey => {
            const excludedPrematchLine = mode === 'prematch' && marketKey === 'OVER_UNDER' && line === 0.5;
            const overTrivial = mode === 'live' && currentTotal >= line;
            const underDistance = line - currentTotal;
            const underTrivial = mode === 'live'
                && (underDistance >= 3.5
                    || (Number(match.minute) >= 45 && underDistance >= 2.5));
            const extra = blockedReason => ({
                push_probability: probabilities.push,
                ...(blockedReason ? {
                    conviction: 'DESCARTAR',
                    blocked_reason: blockedReason,
                    current_total: currentTotal
                } : {})
            });
            const over = createPick(marketKey, 'OVER', probabilities.over, line, extra(
                excludedPrematchLine ? 'prematch_line_excluded' : overTrivial ? 'line_already_reached' : null
            ));
            const under = createPick(marketKey, 'UNDER', probabilities.under, line, extra(
                excludedPrematchLine ? 'prematch_line_excluded'
                    : underTrivial ? 'live_under_line_too_conservative' : null
            ));
            return { line, OVER: over, UNDER: under };
        };
        const isLiveCurrentHalf = mode === 'live' && line === currentTotal + 0.5;
        if (!(isLiveCurrentHalf && line === 0.5)) {
            markets.OVER_UNDER[lineKey] = makePair('OVER_UNDER');
        }
        if (isLiveCurrentHalf) {
            markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5 = makePair('OVER_CURRENT_PLUS_0_5');
        }
        if (mode === 'live' && line === currentTotal + 1.5) {
            markets.OVER_UNDER.OVER_CURRENT_PLUS_1_5 = makePair('OVER_CURRENT_PLUS_1_5');
        }
    }

    if (scoreHome > 0 && scoreAway > 0) {
        markets.BTTS.YES.conviction = 'DESCARTAR';
        markets.BTTS.YES.blocked_reason = 'both_teams_already_scored';
    }
    const decided = mode === 'live' && Number(match.minute) >= 70
        && Math.abs(scoreHome - scoreAway) >= 3;
    if (decided) {
        for (const group of Object.values(markets)) {
            const picks = group === markets.OVER_UNDER
                ? Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER])
                : Object.values(group);
            for (const pick of picks) {
                pick.conviction = 'DESCARTAR';
                pick.blocked_reason = 'match_decided';
            }
        }
    }

    const allPicks = Object.values(markets).flatMap(group => group === markets.OVER_UNDER
        ? Object.values(group).flatMap(pair => [pair.OVER, pair.UNDER])
        : Object.values(group));
    for (const pick of allPicks) {
        if (pick.conviction === 'DESCARTAR' && !pick.blocked_reason) {
            pick.blocked_reason = dataQuality === 'minimal' ? 'minimal_data_quality' : 'below_market_threshold';
        }
    }

    const convictionRank = { ALTA: 0, MEDIA: 1, DESCARTAR: 2 };
    const candidates = allPicks.filter(pick => pick.conviction !== 'DESCARTAR')
        .sort((a, b) => convictionRank[a.conviction] - convictionRank[b.conviction]
            || b.probability - a.probability);
    const selected = new Map();
    for (const pick of candidates) {
        const group = pickGroup(pick);
        const current = selected.get(group);
        if (!current) {
            selected.set(group, pick);
            continue;
        }
        if (group === 'goal_totals' && mode === 'prematch') {
            const pickLinePriority = pick.line === 2.5 ? 0 : 1;
            const currentLinePriority = current.line === 2.5 ? 0 : 1;
            if (convictionRank[pick.conviction] < convictionRank[current.conviction]
                || (pick.conviction === current.conviction
                    && (pickLinePriority < currentLinePriority
                        || (pickLinePriority === currentLinePriority
                            && pick.probability > current.probability)))) {
                selected.set(group, pick);
            }
        }
    }
    const topPicks = [...selected.values()]
        .sort((a, b) => convictionRank[a.conviction] - convictionRank[b.conviction]
            || b.probability - a.probability);
    const avoidPicks = filterAvoidPicks(allPicks, topPicks);

    const contextReasons = mode === 'live'
        ? liveEvidenceReason(analysisContext.live, match)
        : prematchEvidenceReasons(analysisContext, match, lambdaHome, lambdaAway);
    if (decided) {
        contextReasons[2] += ` Partido ${scoreHome}-${scoreAway} al minuto ${match.minute}: se descartan nuevas entradas en vivo.`;
    }
    for (const pick of allPicks) {
        const thresholdReason = pick.conviction === 'DESCARTAR'
            ? blockedReasonText(pick, mode)
            : null;
        pick.reasons = [
            `${pick.market_key}/${pick.selection}: probabilidad ${percent(pick.probability)}; umbral ALTA ${percent(pick.conviction_threshold)}.`,
            contextReasons[0],
            thresholdReason || contextReasons[1]
        ];
    }

    return {
        match_id: match.matchId || null,
        mode,
        model_version: MODEL_VERSION,
        data_quality: dataQuality,
        missing_data: Array.isArray(missingData) ? missingData : [],
        source_flags: sourceFlags,
        match,
        expected_goals: {
            home: mode === 'live' ? scoreHome + lambdaHome : lambdaHome,
            away: mode === 'live' ? scoreAway + lambdaAway : lambdaAway,
            remaining_home: mode === 'live' ? lambdaHome : null,
            remaining_away: mode === 'live' ? lambdaAway : null
        },
        score_matrix: matrix.matrix,
        markets,
        top_picks: topPicks,
        avoid: avoidPicks,
        reasons: contextReasons
    };
}

module.exports = { MODEL_VERSION, classify, buildVerdict, filterAvoidPicks };
