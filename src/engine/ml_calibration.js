// @ts-check
'use strict';

/**
 * ml_calibration.js — capa ML ligera de calibración (Fase 3).
 *
 * No reemplaza al Poisson: aprende una regresión logística regularizada sobre
 * logit(p) + contexto (λ, nivel de datos, Elo, minuto en vivo) por familia de
 * mercado. Entrenamiento estrictamente walk-forward (chronológico, sin fuga).
 * Por defecto el runtime solo corre en SOMBRA; activar en producción exige
 * compuerta + registro activo + kill switch apagado (ver loadMlCalibration).
 */

const { computeRatings, deriveRatingsPair, normalizeHistoricalMatch, teamKeyOf } = require('./ratings');
const { scoreMatrix } = require('./score_matrix');
const { shinDevig } = require('./prematch_model');
const { trainGbdt, predictGbdt, PREMATCH_FEATURES, LIVE_FEATURES } = require('./gbdt');

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const round = (value, digits = 4) => {
    const n = finite(value);
    return n === null ? null : Number(n.toFixed(digits));
};
const clampProb = p => clamp(finite(p) ?? 0.5, 1e-5, 1 - 1e-5);
const logit = p => { const c = clampProb(p); return Math.log(c / (1 - c)); };
const sigmoid = z => 1 / (1 + Math.exp(-clamp(z, -30, 30)));

function marketGroup(marketKey) {
    const key = String(marketKey || '').toUpperCase();
    if (key === '1X2') return '1X2';
    if (key.startsWith('OVER') || key === 'HT_UNDER_0_5') return 'OVER_UNDER';
    if (key === 'BTTS') return 'BTTS';
    return key || 'DEFAULT';
}

function featuresFor(row, kind = 'prematch') {
    const p = clampProb(row.pBase ?? row.probability ?? row.p);
    const lambdaHome = finite(row.lambdaHome) ?? finite(row.lambda_home) ?? 1.3;
    const lambdaAway = finite(row.lambdaAway) ?? finite(row.lambda_away) ?? 1.1;
    const total = lambdaHome + lambdaAway;
    if (kind === 'live') {
        const ctx = row.context && typeof row.context === 'object' ? row.context : {};
        const deltaSot = (finite(row.deltaSotHome10) ?? finite(row.deltaSotHome) ?? finite(ctx.delta_sot_home_10) ?? 0)
            - (finite(row.deltaSotAway10) ?? finite(row.deltaSotAway) ?? finite(ctx.delta_sot_away_10) ?? 0);
        const deltaDanger = (finite(row.deltaDangerHome10) ?? finite(row.deltaDangerHome) ?? finite(ctx.delta_dangerous_attacks_home_10) ?? 0)
            - (finite(row.deltaDangerAway10) ?? finite(row.deltaDangerAway) ?? finite(ctx.delta_dangerous_attacks_away_10) ?? 0);
        return [
            1,
            logit(p),
            ((finite(row.minute) ?? 45) - 45) / 45,
            Math.abs(finite(row.scoreDiff) ?? ((finite(row.score_home) ?? 0) - (finite(row.score_away) ?? 0))),
            clamp(deltaSot / 5, -2, 2),
            clamp(deltaDanger / 20, -2, 2),
            clamp((total - 2.4) / 1.5, -2, 2)
        ];
    }
    return [
        1,
        logit(p),
        clamp((total - 2.6) / 1.5, -2, 2),
        total > 0 ? (lambdaHome - lambdaAway) / total : 0,
        (finite(row.level) ?? 3) === 2 ? 1 : 0,
        (finite(row.level) ?? 3) >= 3 ? 1 : 0,
        clamp((finite(row.eloDiff) ?? 0) / 400, -2, 2),
        (finite(row.xgCoverage) ?? 0) - 0.5
    ];
}

const FEATURE_DIM = { prematch: 8, live: 7 };

function trainLogistic(rows, { iterations = 220, learningRate = 0.08, l2 = 0.01, kind = 'prematch' } = {}) {
    const dim = FEATURE_DIM[kind] || 8;
    const usable = (Array.isArray(rows) ? rows : [])
        .map(row => ({ x: featuresFor(row, kind), y: row.y === 1 || row.y === true ? 1 : 0 }))
        .filter(row => row.x.length === dim);
    const weights = new Array(dim).fill(0);
    if (!usable.length) return { weights, n: 0, kind };
    // Inicializa el coeficiente de logit(p) en 1 (identidad) para partir del motor base.
    if (dim > 1) weights[1] = 1;
    for (let iter = 0; iter < iterations; iter++) {
        const grad = new Array(dim).fill(0);
        for (const row of usable) {
            let z = 0;
            for (let j = 0; j < dim; j++) z += weights[j] * row.x[j];
            const err = sigmoid(z) - row.y;
            for (let j = 0; j < dim; j++) grad[j] += err * row.x[j];
        }
        for (let j = 0; j < dim; j++) {
            const penalty = j === 0 ? 0 : l2 * weights[j];
            weights[j] -= learningRate * (grad[j] / usable.length + penalty);
            if (!Number.isFinite(weights[j])) weights[j] = 0;
        }
    }
    return { weights: weights.map(w => round(w, 6)), n: usable.length, kind };
}

function predictWithWeights(row, groupModel) {
    if (!groupModel || !Array.isArray(groupModel.weights)) return clampProb(row.pBase ?? row.probability ?? row.p);
    const kind = groupModel.kind || row.featureKind || 'prematch';
    const x = featuresFor(row, kind);
    let z = 0;
    for (let j = 0; j < Math.min(x.length, groupModel.weights.length); j++) z += groupModel.weights[j] * x[j];
    return clampProb(sigmoid(z));
}

/**
 * Entrena un calibrador por familia de mercado.
 * @param {any[]} rows @param {{ kind?: string, modelVersion?: string, createdAt?: string, iterations?: number, algorithm?: string, gbdt?: any, featureNames?: string[] }} [opts]
 */
function trainCalibrationModel(rows = [], opts = {}) {
    const kind = opts.kind === 'live' ? 'live' : 'prematch';
    const algorithm = opts.algorithm === 'gbdt' ? 'gbdt' : 'logistic';
    const groups = {};
    const usable = (Array.isArray(rows) ? rows : []).filter(row => row && row.marketKey !== undefined);
    const byGroup = new Map();
    for (const row of usable) {
        const group = marketGroup(row.marketKey);
        if (!byGroup.has(group)) byGroup.set(group, []);
        byGroup.get(group).push(row);
    }
    for (const [group, groupRows] of byGroup.entries()) {
        groups[group] = algorithm === 'gbdt'
            ? trainGbdt(groupRows, {
                ...(opts.gbdt || {}),
                kind,
                featureNames: opts.featureNames || (kind === 'live' ? LIVE_FEATURES : PREMATCH_FEATURES)
            })
            : trainLogistic(groupRows, { kind, iterations: opts.iterations });
    }
    return {
        modelVersion: opts.modelVersion || `ml-calibration-${kind}-v1`,
        kind,
        mode: 'shadow',
        createdAt: opts.createdAt || new Date().toISOString(),
        trainN: usable.length,
        groups,
        ...(algorithm === 'gbdt' ? { algorithm: 'gbdt-newton-v1' } : {})
    };
}

function predictCalibrated(row, model) {
    if (!model || !model.groups) return clampProb(row.pBase ?? row.probability ?? row.p);
    const group = marketGroup(row.marketKey);
    const groupModel = model.groups[group] || model.groups.DEFAULT || null;
    if (!groupModel) return clampProb(row.pBase ?? row.probability ?? row.p);
    if (groupModel.algorithm === 'gbdt-newton-v1' || Array.isArray(groupModel.trees)) {
        return predictGbdt(row, groupModel);
    }
    return predictWithWeights(row, groupModel);
}

function binaryMetrics(samples) {
    if (!samples.length) return { n: 0, log_loss: null, brier: null };
    let logLoss = 0;
    let brier = 0;
    for (const s of samples) {
        const p = clampProb(s.p);
        logLoss += s.y === 1 ? -Math.log(p) : -Math.log(1 - p);
        brier += (p - s.y) ** 2;
    }
    return { n: samples.length, log_loss: round(logLoss / samples.length), brier: round(brier / samples.length) };
}

function rpsForMatch(probs, outcomeIndex) {
    const sum = probs.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) return null;
    const normalized = probs.map(p => p / sum);
    let cumulative = 0;
    let squared = 0;
    for (let i = 0; i < normalized.length - 1; i++) {
        cumulative += normalized[i] - (i === outcomeIndex ? 1 : 0);
        squared += cumulative ** 2;
    }
    return squared / Math.max(1, normalized.length - 1);
}

function candidateClv(rows, getProb) {
    const byMatch = new Map();
    for (const row of rows) {
        if (!row.matchId || finite(row.odds) === null || finite(row.closingOdds) === null) continue;
        if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
        byMatch.get(row.matchId).push(row);
    }
    let sum = 0;
    let count = 0;
    for (const candidates of byMatch.values()) {
        /** @type {any} */
        let best = null;
        for (const row of candidates) {
            const odds = Number(row.odds);
            const closing = Number(row.closingOdds);
            const p = getProb(row);
            if (!(odds >= 1.35 && odds <= 2.8 && closing > 1 && p * odds - 1 >= 0.02)) continue;
            const score = (p * odds - 1) * p;
            if (!best || score > best.score) best = { score, clvPct: (odds / closing - 1) * 100 };
        }
        if (best) { sum += best.clvPct; count++; }
    }
    return count ? { avg_clv_pct: round(sum / count, 3), count } : { avg_clv_pct: null, count: 0 };
}

/**
 * Validación walk-forward: pliegues cronológicos con entrenamiento solo-pasado.
 * @param {any[]} rows @param {{ folds?: number, kind?: string, iterations?: number }} [opts]
 */
function evaluateWalkForward(rows = [], opts = {}) {
    const kind = opts.kind === 'live' ? 'live' : 'prematch';
    const sorted = [...(Array.isArray(rows) ? rows : [])]
        .filter(row => row && finite(row.pBase ?? row.probability) !== null)
        .sort((a, b) => String(a.kickoff || a.matchId || '').localeCompare(String(b.kickoff || b.matchId || '')));
    const folds = clamp(Math.trunc(finite(opts.folds) ?? 5), 2, 10);
    if (sorted.length < folds * 2) {
        return {
            testRows: 0, trainRows: sorted.length, folds: 0,
            base: binaryMetrics([]), calibrated: binaryMetrics([]),
            rps: { base: null, calibrated: null }, clv: { base: null, calibrated: null, count: 0 }
        };
    }
    const firstTest = Math.floor(sorted.length * 0.5);
    const testSpan = sorted.length - firstTest;
    const batchSize = Math.max(1, Math.ceil(testSpan / folds));
    const evaluated = [];
    let foldsUsed = 0;
    for (let start = firstTest; start < sorted.length; start += batchSize) {
        const train = sorted.slice(0, start);
        const test = sorted.slice(start, start + batchSize);
        if (!train.length || !test.length) continue;
        const model = trainCalibrationModel(train, { kind, iterations: opts.iterations });
        for (const row of test) evaluated.push({ ...row, pCalibrated: predictCalibrated(row, model) });
        foldsUsed++;
    }
    const baseSamples = evaluated.map(row => ({ p: row.pBase, y: row.y ? 1 : 0 }));
    const calSamples = evaluated.map(row => ({ p: row.pCalibrated, y: row.y ? 1 : 0 }));
    // RPS 1X2 por partido.
    const byMatch = new Map();
    for (const row of evaluated) {
        if (marketGroup(row.marketKey) !== '1X2' || !row.matchId) continue;
        if (!byMatch.has(row.matchId)) byMatch.set(row.matchId, []);
        byMatch.get(row.matchId).push(row);
    }
    let rpsBase = 0;
    let rpsCal = 0;
    let rpsCount = 0;
    for (const groupRows of byMatch.values()) {
        if (groupRows.length !== 3) continue;
        const order = { HOME: 0, DRAW: 1, AWAY: 2 };
        const ordered = [...groupRows].sort((a, b) => (order[String(a.selection).toUpperCase()] ?? 9) - (order[String(b.selection).toUpperCase()] ?? 9));
        const outcome = Number(finite(ordered[0].outcomeIndex) ?? 0);
        const rb = rpsForMatch(ordered.map(r => Number(r.pBase)), outcome);
        const rc = rpsForMatch(ordered.map(r => Number(r.pCalibrated)), outcome);
        if (rb !== null && rc !== null) { rpsBase += rb; rpsCal += rc; rpsCount++; }
    }
    const clvBase = candidateClv(evaluated, row => Number(row.pBase));
    const clvCal = candidateClv(evaluated, row => Number(row.pCalibrated));
    return {
        testRows: evaluated.length,
        trainRows: sorted.length,
        folds: foldsUsed,
        base: binaryMetrics(baseSamples),
        calibrated: binaryMetrics(calSamples),
        rps: {
            base: rpsCount ? round(rpsBase / rpsCount, 4) : null,
            calibrated: rpsCount ? round(rpsCal / rpsCount, 4) : null,
            matches: rpsCount
        },
        clv: { base: clvBase.avg_clv_pct, calibrated: clvCal.avg_clv_pct, count: clvCal.count }
    };
}

/** Compuerta estricta de promoción sombra → activo. */
function promotionGate(evaluation, { minTestRows = 500 } = {}) {
    const reasons = [];
    const testRows = finite(evaluation?.testRows) ?? 0;
    if (testRows < minTestRows) reasons.push(`muestra insuficiente (${testRows} < ${minTestRows})`);
    const baseLL = finite(evaluation?.base?.log_loss);
    const calLL = finite(evaluation?.calibrated?.log_loss);
    if (baseLL === null || calLL === null || !(calLL < baseLL - 0.001)) reasons.push('sin mejora de Log Loss fuera de muestra');
    const baseRps = finite(evaluation?.rps?.base);
    const calRps = finite(evaluation?.rps?.calibrated);
    if (baseRps !== null && calRps !== null && !(calRps < baseRps - 0.0005)) reasons.push('sin mejora de RPS fuera de muestra');
    const baseClv = finite(evaluation?.clv?.base);
    const calClv = finite(evaluation?.clv?.calibrated);
    if (baseClv !== null && calClv !== null && calClv < baseClv - 0.5) reasons.push('CLV calibrado peor que el base');
    return { eligible: reasons.length === 0, reasons, testRows };
}

function buildTeamRecentIndex(matches = []) {
    const index = new Map();
    const push = (teamName, entry) => {
        const key = teamKeyOf(null, teamName);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(entry);
    };
    for (const match of matches) {
        const kickoffMs = Date.parse(match.kickoffUtc);
        if (!Number.isFinite(kickoffMs)) continue;
        push(match.homeTeam, {
            kickoffMs,
            gf: match.homeGoals,
            ga: match.awayGoals,
            sotFor: finite(match.sotHome),
            sotAgainst: finite(match.sotAway)
        });
        push(match.awayTeam, {
            kickoffMs,
            gf: match.awayGoals,
            ga: match.homeGoals,
            sotFor: finite(match.sotAway),
            sotAgainst: finite(match.sotHome)
        });
    }
    return index;
}

function recentFormFor(index, teamName, kickoffMs) {
    const list = index.get(teamKeyOf(null, teamName)) || [];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].kickoffMs < kickoffMs) lo = mid + 1;
        else hi = mid;
    }
    const before = list.slice(0, lo);
    const last5 = before.slice(-5);
    const avg = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const gd5 = last5.length ? avg(last5.map(e => (finite(e.gf) ?? 0) - (finite(e.ga) ?? 0))) : null;
    const sotDiffs = last5.filter(e => e.sotFor !== null && e.sotAgainst !== null)
        .map(e => e.sotFor - e.sotAgainst);
    const sotDiff5 = sotDiffs.length ? avg(sotDiffs) : null;
    /** @type {number|null} */
    let restDays = null;
    if (before.length) {
        const days = (kickoffMs - before[before.length - 1].kickoffMs) / 86400000;
        if (Number.isFinite(days)) restDays = clamp(days, 2, 21);
    }
    return { gd5, sotDiff5, restDays };
}

function selectionCodeFor(marketKey, selection) {
    const sel = String(selection || '').toUpperCase();
    if (marketKey === '1X2') return { HOME: 0, DRAW: 1, AWAY: 2 }[sel] ?? 0;
    if (marketKey === 'BTTS') return sel === 'NO' ? 1 : 0;
    return sel === 'UNDER' ? 1 : 0;
}

/**
 * Genera filas de entrenamiento prematch desde históricos (walk-forward por
 * lotes: ratings congelados al inicio de cada lote, nunca del futuro).
 */
function buildPrematchTrainingRows(matches = [], options = {}) {
    const normalized = (Array.isArray(matches) ? matches : [])
        .map(m => (m && m.homeGoals !== undefined && m.kickoffUtc) ? m : normalizeHistoricalMatch(m))
        .filter(Boolean)
        .sort((a, b) => Date.parse(a.kickoffUtc) - Date.parse(b.kickoffUtc));
    const minTrain = Math.max(20, Math.trunc(finite(options.minTrain) ?? 200));
    const batchSize = Math.max(10, Math.trunc(finite(options.batchSize) ?? 200));
    const withMarketOdds = options.withMarketOdds === true;
    const recentIndex = buildTeamRecentIndex(normalized);
    const rows = [];
    if (normalized.length <= minTrain) return rows;
    for (let start = minTrain; start < normalized.length; start += batchSize) {
        const batch = normalized.slice(start, start + batchSize);
        const batchStart = batch[0].kickoffUtc;
        const train = normalized.filter(m => Date.parse(m.kickoffUtc) < Date.parse(batchStart));
        const ratings = computeRatings(train, { asOf: batchStart, halfLifeDays: options.halfLifeDays });
        for (const match of batch) {
            const pair = deriveRatingsPair(ratings, { name: match.homeTeam, id: match.homeTeamId }, { name: match.awayTeam, id: match.awayTeamId });
            if (!pair) continue;
            const matrix = scoreMatrix(Number(pair.lambdaHome), Number(pair.lambdaAway)).probabilities;
            const outcomeIndex = match.homeGoals > match.awayGoals ? 0 : match.homeGoals === match.awayGoals ? 1 : 2;
            const kickoffMs = Date.parse(match.kickoffUtc);
            const homeRecent = recentFormFor(recentIndex, match.homeTeam, kickoffMs);
            const awayRecent = recentFormFor(recentIndex, match.awayTeam, kickoffMs);
            const homeRating = pair.homeRating || {};
            const awayRating = pair.awayRating || {};
            const base = {
                matchId: match.sourceMatchId,
                kickoff: match.kickoffUtc,
                lambdaHome: pair.lambdaHome,
                lambdaAway: pair.lambdaAway,
                lambdaTotal: (finite(pair.lambdaHome) ?? 0) + (finite(pair.lambdaAway) ?? 0),
                lambdaDiff: (finite(pair.lambdaHome) ?? 0) - (finite(pair.lambdaAway) ?? 0),
                homeAttack: finite(homeRating.attackHome),
                homeDefense: finite(homeRating.defenseHome),
                awayAttack: finite(awayRating.attackAway),
                awayDefense: finite(awayRating.defenseAway),
                level: pair.level,
                eloDiff: pair.eloDiff,
                xgCoverage: pair.xgCoverage,
                homeRecentGd5: homeRecent.gd5,
                awayRecentGd5: awayRecent.gd5,
                homeRecentSotDiff5: homeRecent.sotDiff5,
                awayRecentSotDiff5: awayRecent.sotDiff5,
                homeRestDays: homeRecent.restDays,
                awayRestDays: awayRecent.restDays
            };
            const push = (marketKey, selection, line, pBase, y, odds, closingOdds, extra = {}) => {
                rows.push({
                    ...base, ...extra, marketKey, selection, line, pBase: clampProb(pBase), y: y ? 1 : 0,
                    odds: finite(odds), closingOdds: finite(closingOdds),
                    selectionCode: selectionCodeFor(marketKey, selection),
                    pOpenMarket: finite(extra.pOpenMarket),
                    marketGap: finite(extra.marketGap),
                    outcomeIndex
                });
            };
            const openProbs = withMarketOdds
                ? shinDevig([match.openingHome, match.openingDraw, match.openingAway]) : null;
            const openExtra = (prob, pOpen) => openProbs && pOpen !== null && pOpen !== undefined
                ? { pOpenMarket: pOpen, marketGap: pOpen - prob } : {};
            push('1X2', 'HOME', 0, matrix['1x2'].home, outcomeIndex === 0, match.openingHome, match.closingHome, openExtra(matrix['1x2'].home, openProbs?.[0]));
            push('1X2', 'DRAW', 0, matrix['1x2'].draw, outcomeIndex === 1, match.openingDraw, match.closingDraw, openExtra(matrix['1x2'].draw, openProbs?.[1]));
            push('1X2', 'AWAY', 0, matrix['1x2'].away, outcomeIndex === 2, match.openingAway, match.closingAway, openExtra(matrix['1x2'].away, openProbs?.[2]));
            push('BTTS', 'YES', 0, matrix.btts.yes, match.homeGoals > 0 && match.awayGoals > 0, null, null);
            push('BTTS', 'NO', 0, matrix.btts.no, !(match.homeGoals > 0 && match.awayGoals > 0), null, null);
            for (const line of [1.5, 2.5, 3.5]) {
                const over = matrix.totals[String(line)]?.over ?? 0;
                push('OVER_UNDER', 'OVER', line, over, match.homeGoals + match.awayGoals > line, null, null);
                push('OVER_UNDER', 'UNDER', line, 1 - over, match.homeGoals + match.awayGoals < line, null, null);
            }
        }
    }
    return rows;
}

/** Filas live desde predicciones liquidadas de Turso (is_primary 0 y 1). */
function buildLiveTrainingRows(dbRows = []) {
    const rows = [];
    for (const row of Array.isArray(dbRows) ? dbRows : []) {
        const status = String(row.status || '').toLowerCase();
        if (status !== 'won' && status !== 'lost') continue;
        const p = finite(row.p_model ?? row.probability);
        if (p === null || p <= 0 || p >= 1) continue;
        let context = {};
        if (typeof row.context_json === 'string' && row.context_json.trim()) {
            try { context = JSON.parse(row.context_json); } catch (_) { context = {}; }
        }
        const scoreHome = finite(row.score_home) ?? finite(context.score_home) ?? 0;
        const scoreAway = finite(row.score_away) ?? finite(context.score_away) ?? 0;
        const oddsValue = finite(row.market_odds ?? row.odds);
        rows.push({
            matchId: row.match_id,
            kickoff: row.created_at || row.settled_at || '',
            marketKey: row.market_key || row.market,
            selection: row.selection,
            line: finite(row.line) ?? 0,
            pBase: clampProb(p),
            y: status === 'won' ? 1 : 0,
            minute: finite(row.minute) ?? finite(context.minute) ?? 45,
            scoreDiff: scoreHome - scoreAway,
            totalGoals: scoreHome + scoreAway,
            scoreHome,
            scoreAway,
            deltaSotHome10: finite(context.delta_sot_home_10) ?? finite(row.snap_delta_sot_home_10) ?? finite(row.delta_sot_home_10),
            deltaSotAway10: finite(context.delta_sot_away_10) ?? finite(row.snap_delta_sot_away_10) ?? finite(row.delta_sot_away_10),
            deltaDangerHome10: finite(context.delta_dangerous_attacks_home_10) ?? finite(row.snap_delta_dangerous_attacks_home_10) ?? finite(row.delta_dangerous_attacks_home_10),
            deltaDangerAway10: finite(context.delta_dangerous_attacks_away_10) ?? finite(row.snap_delta_dangerous_attacks_away_10) ?? finite(row.delta_dangerous_attacks_away_10),
            lambdaHome: finite(context.lambda_home) ?? finite(row.lambda_home) ?? 1,
            lambdaAway: finite(context.lambda_away) ?? finite(row.lambda_away) ?? 1,
            level: finite(context.level) ?? 3,
            xgCoverage: finite(context.xg_coverage) ?? 0,
            eloDiff: finite(context.elo_diff) ?? 0,
            odds: oddsValue,
            oddsImplied: oddsValue !== null && oddsValue > 1 ? 1 / oddsValue : null,
            closingOdds: finite(row.closing_odds),
            context
        });
    }
    return rows;
}

function flattenPicks(verdict) {
    const groups = verdict?.markets || {};
    return Object.values(groups).flatMap(group => {
        if (!group || typeof group !== 'object') return [];
        if (group === groups.OVER_UNDER) return Object.values(group).flatMap(pair => [pair?.OVER, pair?.UNDER].filter(Boolean));
        return Object.values(group).filter(pick => pick && typeof pick === 'object');
    });
}

function pickContext(verdict) {
    const expected = verdict?.expected_goals || {};
    const analysis = verdict?.analysisContext || {};
    const ratings = analysis.historicalRatings || verdict?.historical_ratings || {};
    const homeRating = ratings.homeRating || {};
    const awayRating = ratings.awayRating || {};
    const lambdaHome = finite(expected.remaining_home) ?? finite(expected.home) ?? 1.3;
    const lambdaAway = finite(expected.remaining_away) ?? finite(expected.away) ?? 1.1;
    const scoreHome = finite(verdict?.match?.score?.home) ?? 0;
    const scoreAway = finite(verdict?.match?.score?.away) ?? 0;
    const kickoffMs = Date.parse(verdict?.match?.kickoff || '');
    const recentFromForm = form => {
        const items = (Array.isArray(form?.recentMatches) ? form.recentMatches : [])
            .filter(item => {
                const d = finite(item?.date ?? item?.kickoffMs ?? item?.fechaMs);
                return d === null || !Number.isFinite(kickoffMs) || d < kickoffMs;
            })
            .sort((a, b) => (finite(b?.date ?? b?.kickoffMs ?? b?.fechaMs) ?? 0) - (finite(a?.date ?? a?.kickoffMs ?? a?.fechaMs) ?? 0))
            .slice(0, 5);
        const gds = items.map(item => {
            const gf = finite(item?.goalsFor);
            const ga = finite(item?.goalsAgainst);
            return gf !== null && ga !== null ? gf - ga : null;
        }).filter(value => value !== null);
        const gd5 = gds.length ? gds.reduce((a, b) => a + b, 0) / gds.length : null;
        /** @type {number|null} */
    let restDays = null;
        const lastMs = finite(form?.lastMatchAt);
        if (lastMs !== null && Number.isFinite(kickoffMs) && kickoffMs > lastMs) {
            restDays = clamp((kickoffMs - lastMs) / 86400000, 2, 21);
        }
        return { gd5, restDays };
    };
    const homeRecent = recentFromForm(analysis.forms?.home);
    const awayRecent = recentFromForm(analysis.forms?.away);
    const live = analysis.live || {};
    const deltas = live.deltas || verdict?.match?.stats?.deltas || {};
    return {
        lambdaHome,
        lambdaAway,
        lambdaTotal: lambdaHome + lambdaAway,
        lambdaDiff: lambdaHome - lambdaAway,
        homeAttack: finite(homeRating.attackHome),
        homeDefense: finite(homeRating.defenseHome),
        awayAttack: finite(awayRating.attackAway),
        awayDefense: finite(awayRating.defenseAway),
        level: finite(ratings.level) ?? finite(verdict?.source_flags?.ratingsLevel) ?? 3,
        eloDiff: finite(ratings.eloDiff) ?? 0,
        xgCoverage: finite(ratings.xgCoverage) ?? 0,
        homeRecentGd5: homeRecent.gd5,
        awayRecentGd5: awayRecent.gd5,
        homeRecentSotDiff5: null,
        awayRecentSotDiff5: null,
        homeRestDays: homeRecent.restDays,
        awayRestDays: awayRecent.restDays,
        minute: finite(verdict?.match?.minute) ?? 45,
        scoreDiff: scoreHome - scoreAway,
        totalGoals: scoreHome + scoreAway,
        scoreHome,
        scoreAway,
        deltaSotHome10: finite(deltas.delta_sot_home_10),
        deltaSotAway10: finite(deltas.delta_sot_away_10),
        deltaDangerHome10: finite(deltas.delta_dangerous_attacks_home_10),
        deltaDangerAway10: finite(deltas.delta_dangerous_attacks_away_10),
        oddsImplied: null
    };
}

/**
 * Aplica (o sombrea) la calibración ML sobre un verdict, preservando coherencia:
 * 1X2 se renormaliza; BTTS y totales usan el lado Over/Yes como ancla.
 */
/** @param {any} verdict @param {any} model @param {string} [mode] */
function applyMlCalibrationToVerdict(verdict, model, mode = 'shadow') {
    if (!verdict || !model) return verdict;
    const effectiveMode = mode === 'active' ? 'active' : 'shadow';
    const ctx = pickContext(verdict);
    const picks = flattenPicks(verdict);
    const setCal = (pick, calibrated) => {
        const pCal = clampProb(calibrated);
        pick.p_ml_shadow = round(pCal, 6);
        pick.p_calibrated = round(pCal, 6);
        if (effectiveMode === 'active') {
            pick.p_pre_ml = round(clampProb(pick.probability), 6);
            pick.probability = pCal;
            pick.ml_applied = true;
        }
    };
    // setCal devuelve el valor aplicado para derivar mercados coherentes.
    const setCalValue = (pick, calibrated) => { setCal(pick, calibrated); return clampProb(calibrated); };
    // 1X2 renormalizado; DC/DNB se derivan de estos tres valores calibrados.
    const x2 = verdict.markets?.['1X2'];
    /** @type {number[]|null} */
    let calibrated1x2 = null;
    if (x2 && model.groups?.['1X2']) {
        const keys = ['HOME', 'DRAW', 'AWAY'];
        const raw = keys.map(selection => {
            const pick = x2[selection];
            return pick ? predictCalibrated({
                ...ctx, marketKey: '1X2', selection, pBase: pick.probability,
                oddsImplied: finite(pick.market_odds) !== null && Number(pick.market_odds) > 1 ? 1 / Number(pick.market_odds) : null
            }, model) : 0;
        });
        const sum = raw.reduce((a, b) => a + b, 0);
        if (sum > 0) {
            const normalized = keys.map((selection, i) => raw[i] / sum);
            calibrated1x2 = normalized;
            keys.forEach((selection, i) => {
                if (x2[selection]) setCalValue(x2[selection], normalized[i]);
            });
            const [pH, pD, pA] = normalized;
            const dc = verdict.markets?.DOUBLE_CHANCE || {};
            if (dc['1X']) setCalValue(dc['1X'], pH + pD);
            if (dc.X2) setCalValue(dc.X2, pD + pA);
            if (dc['12']) setCalValue(dc['12'], pH + pA);
            const dnb = verdict.markets?.DNB || {};
            if (pH + pA > 0) {
                if (dnb.HOME) setCalValue(dnb.HOME, pH / (pH + pA));
                if (dnb.AWAY) setCalValue(dnb.AWAY, pA / (pH + pA));
            }
        }
    }
    for (const pick of picks) {
        const group = marketGroup(pick.market_key);
        if (group === '1X2') continue;
        if (calibrated1x2 && (group === 'DOUBLE_CHANCE' || group === 'DNB')) continue;
        if (group === 'BTTS' && String(pick.selection).toUpperCase() === 'NO') continue;
        if (group === 'OVER_UNDER' && String(pick.selection).toUpperCase() === 'UNDER') continue;
        if (!model.groups?.[group]) continue;
        const cal = predictCalibrated({
            ...ctx, marketKey: pick.market_key, selection: pick.selection, line: pick.line, pBase: pick.probability,
            oddsImplied: finite(pick.market_odds) !== null && Number(pick.market_odds) > 1 ? 1 / Number(pick.market_odds) : null
        }, model);
        setCal(pick, cal);
        if (group === 'BTTS' && String(pick.selection).toUpperCase() === 'YES') {
            const no = verdict.markets?.BTTS?.NO;
            if (no) setCal(no, 1 - cal);
        }
        if (group === 'OVER_UNDER' && String(pick.selection).toUpperCase() === 'OVER') {
            const pair = verdict.markets?.OVER_UNDER?.[String(pick.line)];
            if (pair?.UNDER) setCal(pair.UNDER, 1 - cal);
        }
    }
    verdict.ml_adjustment = {
        model_version: model.modelVersion,
        mode: effectiveMode,
        applied: effectiveMode === 'active',
        shadow: effectiveMode === 'shadow',
        calibrated_picks: picks.filter(p => finite(p.p_calibrated) !== null).length
    };
    return verdict;
}

const mlCacheByKind = {
    prematch: { ts: 0, key: '', value: null },
    live: { ts: 0, key: '', value: null }
};

function clearMlCache() {
    mlCacheByKind.prematch = { ts: 0, key: '', value: null };
    mlCacheByKind.live = { ts: 0, key: '', value: null };
}

function normalizeMlKind(kind) {
    return kind === 'live' ? 'live' : 'prematch';
}

function storedModelKind(row, parsed) {
    if (parsed?.kind === 'live' || parsed?.kind === 'prematch') return parsed.kind;
    try {
        const window = row?.train_window_json ? JSON.parse(row.train_window_json) : null;
        if (window?.kind === 'live' || window?.kind === 'prematch') return window.kind;
    } catch (_) {}
    try {
        const metrics = row?.metrics_json ? JSON.parse(row.metrics_json) : null;
        if (metrics?.kind === 'live' || metrics?.kind === 'prematch') return metrics.kind;
    } catch (_) {}
    return null;
}

function parseStoredModel(row) {
    if (!row) return null;
    /** @type {any} */
    let parsed = null;
    for (const field of ['params_json', 'calibration_json']) {
        if (typeof row[field] === 'string' && row[field].trim()) {
            try { parsed = JSON.parse(row[field]); break; } catch (_) { parsed = null; }
        }
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.groups) return null;
    const kind = storedModelKind(row, parsed);
    return {
        ...parsed,
        kind,
        modelVersion: parsed.modelVersion || row.model_version,
        mode: row.mode || parsed.mode || 'shadow',
        metrics: (() => { try { return row.metrics_json ? JSON.parse(row.metrics_json) : parsed.metrics || null; } catch (_) { return null; } })()
    };
}

/**
 * Carga el modelo ML configurado. Shadow por defecto; `active` solo si el
 * registro está activo en modo active, la compuerta pasa, LA_ML_ACTIVE_ENABLED=1
 * y el kill switch está apagado. Cache 1 h por proceso.
 */
async function loadMlCalibration(options = {}) {
    const env = options.env || process.env;
    const kind = normalizeMlKind(options.kind || options.model?.kind || 'prematch');
    if (options.model) {
        if (options.model.kind && normalizeMlKind(options.model.kind) !== kind) {
            return { model: null, mode: 'off', reason: 'kind_mismatch', kind };
        }
        return {
            model: { ...options.model, kind: options.model.kind || kind },
            mode: options.mode === 'active' ? 'active' : 'shadow',
            reason: 'injected',
            kind
        };
    }
    const kill = ['1', 'true', 'on', 'yes'].includes(String(env.LA_ML_KILL_SWITCH || '').trim().toLowerCase());
    if (kill) return { model: null, mode: 'off', reason: 'kill_switch', kind };
    const requested = String(env.LA_ML_MODE || 'shadow').trim().toLowerCase();
    if (requested === 'off') return { model: null, mode: 'off', reason: 'disabled', kind };
    if (process.env.NODE_TEST_CONTEXT && !options.database) {
        return { model: null, mode: 'off', reason: 'test_context', kind };
    }
    const cacheKey = `${kind}|${env.LA_ML_MODEL_VERSION || ''}|${requested}`;
    const now = Date.now();
    const cache = mlCacheByKind[kind];
    if (cache.key === cacheKey && now - cache.ts < 60 * 60 * 1000) return cache.value;

    /** @type {any} */
    let result = { model: null, mode: 'off', reason: 'no_model', kind };
    try {
        const database = options.database || require('../db/db');
        const conn = await database.openDb({ readOnly: true });
        try {
            const version = String(env.LA_ML_MODEL_VERSION || '').trim();
            /** @type {any} */
            let row = null;
            /** @type {any} */
            let model = null;
            if (version && typeof database.getModelRegistry === 'function') {
                row = await database.getModelRegistry(conn, version);
                model = parseStoredModel(row);
                if (model && model.kind !== kind) {
                    result = { model: null, mode: 'off', reason: 'kind_mismatch', kind };
                    model = null;
                }
            } else if (typeof database.listModelVersions === 'function') {
                const rows = await database.listModelVersions(conn, { limit: 200 });
                for (const candidate of Array.isArray(rows) ? rows : []) {
                    const parsed = parseStoredModel(candidate);
                    if (parsed && parsed.kind === kind) { row = candidate; model = parsed; break; }
                }
            } else if (typeof database.getLatestModelVersion === 'function') {
                row = await database.getLatestModelVersion(conn);
                model = parseStoredModel(row);
                if (model && model.kind !== kind) model = null;
            }
            if (model) {
                let mode = 'shadow';
                if (requested === 'active'
                    && Number(row.active) === 1
                    && String(row.mode || model.mode || '') === 'active'
                    && String(env.LA_ML_ACTIVE_ENABLED || '') === '1') {
                    const gate = promotionGate(model.metrics || {}, { minTestRows: finite(env.LA_ML_MIN_TEST_ROWS) ?? 500 });
                    mode = gate.eligible ? 'active' : 'shadow';
                }
                result = { model, mode, reason: mode === 'active' ? 'active_promoted' : 'shadow', kind };
            }
        } finally {
            try { await conn.close(); } catch (_) {}
        }
    } catch (_) {
        result = { model: null, mode: 'off', reason: 'load_error', kind };
    }
    mlCacheByKind[kind] = { ts: now, key: cacheKey, value: result };
    return result;
}

module.exports = {
    clampProb,
    logit,
    sigmoid,
    marketGroup,
    featuresFor,
    trainLogistic,
    trainCalibrationModel,
    predictCalibrated,
    evaluateWalkForward,
    promotionGate,
    buildPrematchTrainingRows,
    buildLiveTrainingRows,
    applyMlCalibrationToVerdict,
    loadMlCalibration,
    clearMlCache,
    normalizeMlKind,
    storedModelKind,
    parseStoredModel,
    flattenPicks
};
