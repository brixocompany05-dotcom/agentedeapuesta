// @ts-check
'use strict';

/**
 * slip_evaluator.js — Evaluador matemático real de boletos propios y Cash-Out
 * usando visión nativa de DeepSeek (`deepseek-flash`) + motor híbrido Poisson/en vivo.
 *
 * DeepSeek SOLO extrae los datos estructurados del boleto (partidos, mercados, cuotas,
 * monto apostado y oferta de cash-out). Todas las probabilidades, cuotas justas,
 * valor esperado (EV) y decisión de Cash-Out se calculan matemáticamente con el motor.
 */

const { createDeepSeekClient, isDeepSeekEnabled } = require('../providers/deepseek_client');
const { coincideNombre } = require('../providers/espn_matching');
const { scoreMatrix } = require('./score_matrix');
const { escapeHtml, selectionName } = require('../telegram/formatter');

const VALID_MARKETS = new Set([
    '1X2',
    'DOUBLE_CHANCE',
    'DNB',
    'BTTS',
    'OVER_UNDER',
    'OVER_CURRENT_PLUS_0_5',
    'OVER_CURRENT_PLUS_1_5'
]);

const VALID_SELECTIONS = new Set([
    'HOME', 'DRAW', 'AWAY', '1X', 'X2', '12', 'YES', 'NO', 'OVER', 'UNDER'
]);

const MAX_SLIP_LEGS = 8;

/** @param {unknown} value @returns {number | null} */
function toPosNum(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
}

/** @param {unknown} value @returns {number | null} */
function toNonNegNum(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

/** @param {unknown} value */
function cleanLabel(value) {
    return String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/**
 * Normaliza un boleto extraído desde texto o imagen por DeepSeek.
 * @param {Record<string, any>} raw
 */
function normalizeExtractedSlip(raw) {
    const rawLegs = Array.isArray(raw?.legs) ? raw.legs.slice(0, MAX_SLIP_LEGS) : [];
    const legs = [];
    for (const item of rawLegs) {
        if (!item || typeof item !== 'object') continue;
        const home = cleanLabel(item.home);
        const away = cleanLabel(item.away);
        const marketKey = String(item.market_key || '').trim().toUpperCase();
        const selection = String(item.selection || '').trim().toUpperCase();
        const rawLine = item.line === null || item.line === undefined || item.line === ''
            ? null
            : Number(item.line);
        const line = rawLine !== null && Number.isFinite(rawLine) ? rawLine : null;
        const odds = toPosNum(item.odds);
        if (!home || !away) continue;
        if (!VALID_MARKETS.has(marketKey) || !VALID_SELECTIONS.has(selection)) continue;
        legs.push({
            home,
            away,
            market_key: marketKey,
            selection,
            line,
            odds: odds && odds > 1 ? Number(odds.toFixed(4)) : null
        });
    }
    const stake = toPosNum(raw?.stake);
    const totalOdds = toPosNum(raw?.total_odds);
    const cashoutOffer = toNonNegNum(raw?.cashout_offer);
    return {
        legs,
        stake: stake ? Number(stake.toFixed(2)) : null,
        total_odds: totalOdds && totalOdds > 1 ? Number(totalOdds.toFixed(4)) : null,
        cashout_offer: cashoutOffer !== null ? Number(cashoutOffer.toFixed(2)) : null
    };
}

/**
 * Extrae selecciones, cuotas y cash-out desde captura de pantalla o texto usando `deepseek-flash`.
 * @param {{
 *   imageDataUrl?: string | null,
 *   text?: string,
 *   client?: any,
 *   env?: any,
 *   logger?: any,
 *   timeoutMs?: number
 * }} params
 */
async function extractSlipWithDeepSeek({
    imageDataUrl = null,
    text = '',
    client = null,
    env = process.env,
    logger = console,
    timeoutMs = 15000
}) {
    if (!client && !isDeepSeekEnabled(env)) {
        throw new Error('deepseek_not_configured');
    }
    const ai = client || createDeepSeekClient({ env, logger });

    const system = [
        'Extraes datos estructurados de boletos de apuestas deportivas de fútbol (captura o texto).',
        'REGLAS ESTRICTAS:',
        '- Extrae SOLO lo que aparece explícitamente en la imagen o texto. No inventes cuotas ni partidos.',
        '- Convierte los mercados a estas claves exactas:',
        '  * 1X2: selection HOME | DRAW | AWAY (line: null)',
        '  * DOUBLE_CHANCE: selection 1X | X2 | 12 (line: null)',
        '  * DNB (empate no acción / sin empate): selection HOME | AWAY (line: null)',
        '  * BTTS (ambos anotan): selection YES | NO (line: null)',
        '  * OVER_UNDER (total de goles del partido): selection OVER | UNDER (line: 1.5 | 2.5 | 3.5 | etc.)',
        '- Si el boleto dice un equipo específico ganador (ej. "Gana Real Madrid" y Real Madrid es local), usa HOME; si es visitante, AWAY.',
        '- Si hay monto apostado (stake), cuota total (total_odds) u oferta de cierre/cash-out (cashout_offer), extráelos como números decimales; si no aparecen, usa null.',
        '- Responde SOLO un objeto JSON válido:',
        '{"legs":[{"home":"","away":"","market_key":"1X2","selection":"HOME","line":null,"odds":1.90}],"stake":null,"total_odds":null,"cashout_offer":null}'
    ].join('\n');

    const userPrompt = text
        ? `Contexto del usuario: ${cleanLabel(text)}\nExtrae el boleto en JSON estricto.`
        : 'Extrae el boleto de fútbol de la captura en JSON estricto.';

    const response = await ai.chatJson({
        system,
        user: userPrompt,
        imageDataUrl,
        timeoutMs,
        maxTokens: 550,
        temperature: 0.05
    });
    return {
        ...normalizeExtractedSlip(response.data),
        model: response.model
    };
}

/**
 * Invierte selecciones dependientes del lado cuando el boleto listó Local/Visita al revés vs ESPN.
 * @param {string} marketKey
 * @param {string} selection
 */
function invertSideSelection(marketKey, selection) {
    if (marketKey === '1X2' || marketKey === 'DNB') {
        if (selection === 'HOME') return 'AWAY';
        if (selection === 'AWAY') return 'HOME';
    }
    if (marketKey === 'DOUBLE_CHANCE') {
        if (selection === '1X') return 'X2';
        if (selection === 'X2') return '1X';
    }
    return selection;
}

/**
 * Busca el partido correspondiente en el catálogo de fixtures de hoy/en vivo.
 * @param {any[]} fixtures
 * @param {string} home
 * @param {string} away
 */
function findMatchingFixture(fixtures, home, away) {
    for (const fixture of Array.isArray(fixtures) ? fixtures : []) {
        const fHome = fixture?.local?.nombre || fixture?.home?.name || '';
        const fAway = fixture?.visitante?.nombre || fixture?.away?.name || '';
        if (!fHome || !fAway) continue;
        if (coincideNombre(fHome, home) && coincideNombre(fAway, away)) {
            return { fixture, inverted: false };
        }
        if (coincideNombre(fHome, away) && coincideNombre(fAway, home)) {
            return { fixture, inverted: true };
        }
    }
    return null;
}

/**
 * Obtiene la probabilidad del motor para una selección concreta dentro del verdict.
 * @param {any} verdict
 * @param {{ market_key: string, selection: string, line: number | null }} leg
 */
function findPickProbability(verdict, leg) {
    const markets = verdict?.markets || {};
    const mk = leg.market_key;
    const sel = leg.selection;
    if (mk === 'OVER_UNDER') {
        const lineKey = leg.line !== null ? String(leg.line) : '';
        const pair = markets.OVER_UNDER?.[lineKey]
            || markets.OVER_UNDER?.[Number(leg.line).toFixed(1)];
        const pick = pair?.[sel];
        if (pick && Number.isFinite(Number(pick.probability))) return Number(pick.probability);
        // Cálculo dinámico en el acto para líneas alternativas (0.5, 4.5, 5.5, etc.)
        const requestedLine = Number(leg.line);
        const eg = verdict?.expected_goals;
        if (Number.isFinite(requestedLine) && requestedLine >= 0.5 && requestedLine <= 9.5 && eg) {
            const isLive = verdict?.mode === 'live';
            const remH = isLive ? Number(eg.remaining_home) : Number(eg.home);
            const remA = isLive ? Number(eg.remaining_away) : Number(eg.away);
            const curH = isLive ? (Number(verdict?.match?.score?.home) || 0) : 0;
            const curA = isLive ? (Number(verdict?.match?.score?.away) || 0) : 0;
            if (Number.isFinite(remH) && Number.isFinite(remA) && remH >= 0 && remA >= 0) {
                const dynamic = scoreMatrix(remH, remA, {
                    scoreHome: curH,
                    scoreAway: curA,
                    lines: [requestedLine]
                }).probabilities.totals[String(requestedLine)];
                if (dynamic) {
                    const prob = sel === 'OVER' ? dynamic.over : dynamic.under;
                    if (Number.isFinite(prob)) return prob;
                }
            }
        }
        return null;
    }
    const group = markets[mk];
    if (!group || typeof group !== 'object') return null;
    const direct = group[sel];
    if (direct && Number.isFinite(Number(direct.probability))) return Number(direct.probability);
    for (const item of Object.values(group)) {
        if (item && String(item.selection || '').toUpperCase() === sel
            && (leg.line === null || Number(item.line) === Number(leg.line))
            && Number.isFinite(Number(item.probability))) {
            return Number(item.probability);
        }
    }
    return null;
}

/**
 * Evalúa un boleto extraído contra el motor matemático real (Poisson + IA híbrida en vivo).
 * @param {{
 *   legs: Array<{ home: string, away: string, market_key: string, selection: string, line: number | null, odds: number | null }>,
 *   stake: number | null,
 *   total_odds: number | null,
 *   cashout_offer: number | null
 * }} slip
 * @param {{
 *   fixtures: any[],
 *   analyzeFixture: (fixture: any) => Promise<any>
 * }} deps
 */
async function evaluateSlipAgainstEngine(slip, { fixtures, analyzeFixture }) {
    const evaluatedLegs = [];
    const seenMatches = new Set();
    let correlatedSameMatch = false;

    for (const leg of slip.legs || []) {
        const matched = findMatchingFixture(fixtures, leg.home, leg.away);
        if (!matched) {
            evaluatedLegs.push({
                ...leg,
                matched: false,
                reason: 'Partido no encontrado en las ligas monitoreadas hoy'
            });
            continue;
        }
        const matchId = String(matched.fixture.id || '');
        if (matchId && seenMatches.has(matchId)) correlatedSameMatch = true;
        if (matchId) seenMatches.add(matchId);

        const effectiveSelection = matched.inverted
            ? invertSideSelection(leg.market_key, leg.selection)
            : leg.selection;

        let verdict;
        try {
            verdict = await analyzeFixture(matched.fixture);
        } catch (error) {
            evaluatedLegs.push({
                ...leg,
                matched: false,
                reason: `No se pudo analizar el partido (${error instanceof Error ? error.message : 'error'})`
            });
            continue;
        }

        const prob = findPickProbability(verdict, {
            market_key: leg.market_key,
            selection: effectiveSelection,
            line: leg.line
        });
        if (prob === null || prob <= 0 || prob >= 1) {
            evaluatedLegs.push({
                ...leg,
                matched: true,
                match: verdict.match,
                mode: verdict.mode,
                probability: null,
                reason: 'Mercado/línea no soportado por el motor'
            });
            continue;
        }

        const fairOdds = Number((1 / prob).toFixed(2));
        const userOdds = leg.odds || (slip.legs.length === 1 ? slip.total_odds : null);
        const edge = userOdds ? Number((prob * userOdds - 1).toFixed(4)) : null;
        let status = 'SIN_CUOTA';
        if (edge !== null) {
            if (edge >= 0.03) status = 'VALOR';
            else if (edge >= -0.03) status = 'JUSTA';
            else status = 'TRAMPA';
        }

        evaluatedLegs.push({
            ...leg,
            selection: effectiveSelection,
            matched: true,
            match_id: matchId,
            match: verdict.match,
            mode: verdict.mode,
            ai_applied: Boolean(verdict.ai_adjustment?.applied),
            probability: Number(prob.toFixed(4)),
            fair_odds: fairOdds,
            user_odds: userOdds,
            edge,
            status
        });
    }

    const completeLegs = evaluatedLegs.filter(item => item.matched && Number.isFinite(Number(item.probability)));
    const allComplete = completeLegs.length > 0 && completeLegs.length === evaluatedLegs.length;

    /** @type {number | null} */
    let combinedProb = null;
    let effectiveTotalOdds = slip.total_odds;
    if (allComplete) {
        combinedProb = completeLegs.reduce((acc, item) => acc * Number(item.probability), 1);
        if (!effectiveTotalOdds && completeLegs.every(item => Number(item.user_odds) > 1)) {
            effectiveTotalOdds = completeLegs.reduce((acc, item) => acc * Number(item.user_odds), 1);
        }
    }

    const fairTotalOdds = combinedProb && combinedProb > 0 ? Number((1 / combinedProb).toFixed(2)) : null;
    const combinedEdge = combinedProb !== null && effectiveTotalOdds
        ? Number((combinedProb * effectiveTotalOdds - 1).toFixed(4))
        : null;

    /**
     * @type {{
     *   stake: number,
     *   offer: number,
     *   potential_payout: number,
     *   expected_value: number,
     *   diff_vs_ev: number,
     *   ratio: number,
     *   decision: string
     * } | null}
     */
    let cashout = null;
    if (slip.cashout_offer !== null && slip.stake !== null && combinedProb !== null && effectiveTotalOdds) {
        const potentialPayout = Number((slip.stake * effectiveTotalOdds).toFixed(2));
        const expectedValue = Number((potentialPayout * combinedProb).toFixed(2));
        const diff = Number((slip.cashout_offer - expectedValue).toFixed(2));
        const ratio = expectedValue > 0 ? slip.cashout_offer / expectedValue : 0;
        let decision = 'AGUANTAR';
        if (ratio >= 0.97) decision = 'CONVIENE_CERRAR';
        else if (ratio >= 0.90) decision = 'ZONA_GRIS';
        cashout = {
            stake: slip.stake,
            offer: slip.cashout_offer,
            potential_payout: potentialPayout,
            expected_value: expectedValue,
            diff_vs_ev: diff,
            ratio: Number(ratio.toFixed(4)),
            decision
        };
    }

    return {
        legs: evaluatedLegs,
        all_complete: allComplete,
        correlated_same_match: correlatedSameMatch,
        combined_probability: combinedProb !== null ? Number(combinedProb.toFixed(4)) : null,
        total_odds: effectiveTotalOdds ? Number(effectiveTotalOdds.toFixed(2)) : null,
        fair_total_odds: fairTotalOdds,
        combined_edge: combinedEdge,
        cashout
    };
}

/**
 * Formatea el veredicto del boleto / Cash-Out para Telegram en español directo.
 * @param {Awaited<ReturnType<typeof evaluateSlipAgainstEngine>>} result
 */
function formatSlipEvaluationMessage(result) {
    /** @type {string[]} */
    const lines = ['<b>Evaluación matemática de tu boleto</b>'];

    if (!result.legs.length) {
        lines.push('No pude identificar selecciones de fútbol válidas en el boleto.');
        return lines.join('\n');
    }

    const icons = { VALOR: '✅', JUSTA: '⚖️', TRAMPA: '⚠️', SIN_CUOTA: '•' };
    for (const leg of result.legs) {
        if (!leg.matched || leg.probability === null) {
            lines.push(`• <b>${escapeHtml(leg.home)} vs ${escapeHtml(leg.away)}</b>: ${escapeHtml(leg.reason || 'sin datos')}`);
            continue;
        }
        const label = selectionName(
            { market_key: leg.market_key, selection: leg.selection, line: leg.line },
            leg.match || { home: leg.home, away: leg.away }
        );
        const pct = `${(leg.probability * 100).toFixed(1)}%`;
        const icon = icons[leg.status] || '•';
        const edgeText = leg.edge !== null
            ? ` · valor ${leg.edge >= 0 ? '+' : ''}${(leg.edge * 100).toFixed(1)}%`
            : '';
        const oddsText = leg.user_odds ? ` · tu cuota ${leg.user_odds.toFixed(2)}` : '';
        const liveTag = leg.mode === 'live' ? ' [VIVO]' : '';
        lines.push(
            `${icon} <b>${escapeHtml(leg.home)} vs ${escapeHtml(leg.away)}</b>${liveTag}\n` +
            `   ${escapeHtml(label)}${oddsText} · prob. real ${pct} (justa ${leg.fair_odds?.toFixed(2)})${edgeText}`
        );
    }

    if (result.correlated_same_match) {
        lines.push('', '⚠️ <b>Ojo:</b> hay más de una selección del mismo partido; no son independientes y el riesgo real está correlacionado.');
    }

    if (result.all_complete && result.combined_probability !== null) {
        lines.push(
            '',
            '<b>Resumen del boleto</b>',
            `Probabilidad real combinada: <b>${(result.combined_probability * 100).toFixed(1)}%</b> (cuota justa ${result.fair_total_odds?.toFixed(2)})`
        );
        if (result.total_odds !== null && result.combined_edge !== null) {
            const evPct = `${result.combined_edge >= 0 ? '+' : ''}${(result.combined_edge * 100).toFixed(1)}%`;
            const verdictText = result.combined_edge >= 0.03
                ? 'Tiene valor matemático positivo.'
                : result.combined_edge >= -0.03
                    ? 'Está en precio justo (sin ventaja clara).'
                    : 'Boleto con valor negativo — la casa te está cobrando demasiado margen.';
            lines.push(`Tu cuota total: <b>${result.total_odds.toFixed(2)}</b> · Valor esperado: <b>${evPct}</b>`);
            lines.push(`Veredicto: <b>${verdictText}</b>`);
        }
    }

    if (result.cashout) {
        const c = result.cashout;
        const label = c.decision === 'CONVIENE_CERRAR'
            ? '✅ CONVIENE CERRAR (la oferta iguala o supera el valor esperado real)'
            : c.decision === 'ZONA_GRIS'
                ? '⚖️ ZONA GRIS (descuento moderado; cierra solo si prefieres asegurar)'
                : '🛑 AGUANTAR (la casa te está quitando demasiado margen frente a tu probabilidad real)';
        lines.push(
            '',
            '<b>Decisión de Cash-Out</b>',
            `Pago potencial: ${c.potential_payout.toFixed(2)} · Valor esperado real: <b>${c.expected_value.toFixed(2)}</b>`,
            `Oferta Cash-Out: <b>${c.offer.toFixed(2)}</b> (${c.diff_vs_ev >= 0 ? '+' : ''}${c.diff_vs_ev.toFixed(2)} vs EV)`,
            `<b>${label}</b>`
        );
    }

    return lines.join('\n');
}

module.exports = {
    normalizeExtractedSlip,
    extractSlipWithDeepSeek,
    findMatchingFixture,
    findPickProbability,
    evaluateSlipAgainstEngine,
    formatSlipEvaluationMessage
};
