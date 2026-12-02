'use strict';

const { scoreMatrix } = require('./score_matrix');

const MODEL_VERSION = 'multimarket-v1';

function classify(probability, dataQuality) {
    if (dataQuality === 'minimal' || !Number.isFinite(probability)) return 'DESCARTAR';
    if (dataQuality === 'complete' && probability >= 0.78) return 'ALTA';
    if (probability >= 0.64) return 'MEDIA';
    return 'DESCARTAR';
}

function makePick(marketKey, selection, probability, line, quality, extra = {}) {
    return {
        market_key: marketKey,
        selection,
        probability,
        line: line ?? null,
        conviction: classify(probability, quality),
        ...extra
    };
}

function buildVerdict({
    mode = 'prematch',
    lambdaHome,
    lambdaAway,
    scoreHome = 0,
    scoreAway = 0,
    dataQuality = 'minimal',
    match = {},
    sourceFlags = {}
}) {
    lambdaHome = Number.isFinite(Number(lambdaHome)) ? Number(lambdaHome) : 0;
    lambdaAway = Number.isFinite(Number(lambdaAway)) ? Number(lambdaAway) : 0;
    const matrix = scoreMatrix(lambdaHome, lambdaAway, { scoreHome, scoreAway });
    const p = matrix.probabilities;
    const markets = {
        '1X2': {
            HOME: makePick('1X2', 'HOME', p['1x2'].home, null, dataQuality),
            DRAW: makePick('1X2', 'DRAW', p['1x2'].draw, null, dataQuality),
            AWAY: makePick('1X2', 'AWAY', p['1x2'].away, null, dataQuality)
        },
        DOUBLE_CHANCE: {
            '1X': makePick('DOUBLE_CHANCE', '1X', p.double_chance['1x'], null, dataQuality),
            X2: makePick('DOUBLE_CHANCE', 'X2', p.double_chance.x2, null, dataQuality),
            '12': makePick('DOUBLE_CHANCE', '12', p.double_chance['12'], null, dataQuality)
        },
        DNB: {
            HOME: makePick('DNB', 'HOME', p.dnb.home, null, dataQuality),
            AWAY: makePick('DNB', 'AWAY', p.dnb.away, null, dataQuality)
        },
        BTTS: {
            YES: makePick('BTTS', 'YES', p.btts.yes, null, dataQuality),
            NO: makePick('BTTS', 'NO', p.btts.no, null, dataQuality)
        },
        OVER_UNDER: {}
    };

    for (const [lineKey, probabilities] of Object.entries(p.totals)) {
        const line = probabilities.line;
        const makePair = marketKey => {
            const overTrivial = scoreHome + scoreAway > line;
            const over = makePick(marketKey, 'OVER', probabilities.over, line, dataQuality, {
                push_probability: probabilities.push,
                ...(overTrivial ? { conviction: 'DESCARTAR', blocked_reason: 'line_already_reached' } : {})
            });
            const under = makePick(marketKey, 'UNDER', probabilities.under, line, dataQuality, {
                push_probability: probabilities.push
            });
            return { line, OVER: over, UNDER: under };
        };
        markets.OVER_UNDER[lineKey] = makePair('OVER_UNDER');
        if (mode === 'live' && line === scoreHome + scoreAway + 0.5) {
            markets.OVER_UNDER.OVER_CURRENT_PLUS_0_5 = makePair('OVER_CURRENT_PLUS_0_5');
        }
        if (mode === 'live' && line === scoreHome + scoreAway + 1.5) {
            markets.OVER_UNDER.OVER_CURRENT_PLUS_1_5 = makePair('OVER_CURRENT_PLUS_1_5');
        }
    }

    if (scoreHome > 0 && scoreAway > 0) {
        markets.BTTS.YES.conviction = 'DESCARTAR';
        markets.BTTS.YES.blocked_reason = 'both_teams_already_scored';
    }

    const allPicks = [];
    for (const [marketKey, selections] of Object.entries(markets)) {
        if (marketKey === 'OVER_UNDER') {
            for (const pair of Object.values(selections)) allPicks.push(pair.OVER, pair.UNDER);
        } else allPicks.push(...Object.values(selections));
    }
    for (const pick of allPicks) {
        const decided = mode === 'live' && Number(match.minute) >= 70
            && Math.abs(scoreHome - scoreAway) >= 3;
        if (decided) {
            pick.conviction = 'DESCARTAR';
            pick.blocked_reason = 'match_decided';
        }
        pick.reasons = [
            `${pick.selection} tiene probabilidad modelada ${(pick.probability * 100).toFixed(1)}%.`,
            `λ ${mode === 'live' ? 'restante ' : ''}local ${lambdaHome.toFixed(2)} y visita ${lambdaAway.toFixed(2)}; marcador ${scoreHome}-${scoreAway}.`,
            ...(pick.blocked_reason ? [`Bloqueado: ${pick.blocked_reason}.`] : [])
        ];
    }
    const convictionRank = { ALTA: 0, MEDIA: 1, DESCARTAR: 2 };
    const topPicks = allPicks.filter(pick => pick.conviction !== 'DESCARTAR')
        .sort((a, b) => convictionRank[a.conviction] - convictionRank[b.conviction]
            || b.probability - a.probability)
        .slice(0, 8);

    const reasons = [];
    if (dataQuality === 'minimal') {
        reasons.push('Calidad de datos mínima: no se fuerza una recomendación.');
    } else {
        reasons.push(`Matriz Poisson-Dixon-Coles: 1X2 ${Math.round(p['1x2'].home * 100)}% / ${Math.round(p['1x2'].draw * 100)}% / ${Math.round(p['1x2'].away * 100)}%.`);
        const totalLambda = lambdaHome + lambdaAway;
        reasons.push(`Goles esperados ${mode === 'live' ? 'restantes' : 'prepartido'}: ${totalLambda.toFixed(2)} (${lambdaHome.toFixed(2)} local, ${lambdaAway.toFixed(2)} visita).`);
        if (mode === 'live' && Number(match.minute) >= 70 && Math.abs(scoreHome - scoreAway) >= 3) {
            reasons.push(`Partido prácticamente decidido ${scoreHome}-${scoreAway} al ${match.minute}': se descartan nuevas entradas.`);
        } else if (Math.abs(lambdaHome - lambdaAway) < 0.35 && totalLambda < 2.5) {
            reasons.push(`Señal de paridad y ritmo bajo (diferencia λ ${Math.abs(lambdaHome - lambdaAway).toFixed(2)}; total λ ${totalLambda.toFixed(2)}): el empate merece evaluación explícita.`);
        } else {
            const avoided = allPicks.find(pick => pick.conviction === 'DESCARTAR');
            reasons.push(avoided
                ? `Evitar ${avoided.market_key}/${avoided.selection} (${(avoided.probability * 100).toFixed(1)}%); no supera el umbral de convicción o la línea ya ocurrió.`
                : 'Evitar cualquier selección que no supere el umbral de convicción.');
        }
    }

    return {
        match_id: match.matchId || null,
        mode,
        model_version: MODEL_VERSION,
        data_quality: dataQuality,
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
        reasons: reasons.slice(0, 3)
    };
}

module.exports = { MODEL_VERSION, classify, buildVerdict };
