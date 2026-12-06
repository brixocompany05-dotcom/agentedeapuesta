'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../src/db/db');
const alerts = require('../src/live/alerts');
const collector = require('../src/live/collector');
const { maxAlertEdgePct } = require('../src/live/collector_rows');
const FIVE_DOLLAR = require('../src/providers/five_dollar_cliente');
const { selectionName } = require('../src/telegram/formatter');
const { buildVerdict, classify } = require('../src/engine/verdict');

function tempDb(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

// ---------------------------------------------------------------- Parte 1

test('goal_line_half (1T) jamás se emite como OVER_UNDER de partido completo', () => {
    const normalizedWithHalf = half => FIVE_DOLLAR.normalizarCuotasFiveDollar({
        bookmakers: [{
            name: 'Bookie',
            slug: 'bookie',
            odds: {
                // Línea FT real para que el payload tenga live válido.
                goal_line: { inplay: { line: 2.5, over: 1.95, under: 1.85 } },
                goal_line_half: { inplay: half }
            }
        }]
    });

    for (const half of [
        { line: 1.5, over: 2.2, under: 1.65 },
        { line: 2.5, over: 2.67, under: 1.44 },
        { line: 3.5, over: 5.0, under: 1.15 }
    ]) {
        const normalized = normalizedWithHalf(half);
        assert.ok(normalized, `payload con half ${half.line} debe normalizar`);
        const markets = normalized.markets;
        assert.ok(
            !markets.some(row => row.market_key === 'OVER_UNDER'
                && (row.price === half.over || row.price === half.under)),
            `ningún OVER_UNDER FT con cuotas de 1T ${half.over}/${half.under}`);
        assert.ok(markets.some(row => row.market_key === 'HT_OVER_UNDER'
            && row.selection === 'over' && row.price === half.over && row.line === half.line));
        assert.ok(markets.some(row => row.market_key === 'HT_OVER_UNDER'
            && row.selection === 'under' && row.price === half.under && row.line === half.line));
        // htTotalesPorLinea se mantiene intacto.
        assert.equal(normalized.live.htTotalesPorLinea[String(half.line)].Over, half.over);
        assert.equal(normalized.live.htTotalesPorLinea[String(half.line)].Under, half.under);
    }

    const half05 = normalizedWithHalf({ line: 0.5, over: 2.8, under: 1.4 });
    assert.ok(half05.markets.some(row => row.market_key === 'HT_UNDER_0_5'
        && row.selection === 'under' && row.price === 1.4));
    assert.ok(!half05.markets.some(row => row.market_key === 'HT_OVER_UNDER'));
    assert.ok(!half05.markets.some(row => row.market_key === 'OVER_UNDER' && row.price === 2.8));
    assert.equal(half05.live.htTotalesPorLinea['0.5'].Under, 1.4);
});

// ---------------------------------------------------------------- Parte 2

function buildStoredAlert({
    id,
    matchId = 'match-1',
    marketKey,
    selection,
    line,
    pModel = 0.6,
    price = null,
    createdAt = new Date().toISOString()
}) {
    const initialGoals = marketKey === 'OVER_CURRENT_PLUS_0_5' ? Number(line) - 0.5
        : marketKey === 'OVER_CURRENT_PLUS_1_5' ? Number(line) - 1.5 : 0;
    return alerts.buildAlertRow({
        snapshot: {
            snapshot_id: `snap-${id}`,
            match_id: matchId,
            league_id: 'esp.1',
            league_name: 'LaLiga',
            period: '1H',
            minute: 30,
            score_home: initialGoals,
            score_away: 0,
            data_quality: 'complete'
        },
        match: {
            match_id: matchId,
            league_id: 'esp.1',
            league_name: 'LaLiga',
            home_team: 'Getafe',
            away_team: 'Osasuna'
        },
        evaluation: {
            market_key: marketKey,
            selection,
            line,
            p_model: pModel,
            passes_context: true,
            verdict: 'ALERTA',
            confidence: 'ALTA',
            conviction: 'ALTA',
            reason_codes: [],
            model_version: 'multimarket-v1',
            context: {}
        },
        predictionId: `pred-${id}`,
        createdAt,
        ...(price !== null ? { market: { price, bookmaker: 'Bet365' } } : {})
    });
}

async function insertPrevious(conn, options) {
    const row = buildStoredAlert(options);
    await db.insertAlertIfAbsent(conn, row);
    return row;
}

test('checkRateLimit: familias FT_TOTALS / FT_RESULT / BTTS sin duplicados ni contradicciones', async () => {
    const { dir, file } = tempDb('la-alert-families-');
    const conn = await db.openDb(file);
    try {
        assert.equal(typeof db.getAlertsForMatch, 'function');

        // --- Goles FT: misma línea = equivalente; duplicado exacto manda.
        const prevTotals = await insertPrevious(conn, {
            id: 'prev-totals', matchId: 'fam-equiv',
            marketKey: 'OVER_UNDER', selection: 'over', line: 2.5
        });
        const stored = await db.getAlertsForMatch(conn, 'fam-equiv');
        assert.equal(stored.length, 1);
        assert.equal(stored[0].alert_id, prevTotals.alert_id);
        assert.equal(stored[0].market_key, 'OVER_UNDER');

        const equivalent = await alerts.checkRateLimit(conn, {
            matchId: 'fam-equiv', marketKey: 'OVER_CURRENT_PLUS_0_5', line: 2.5, selection: 'over'
        });
        assert.equal(equivalent.allowed, false);
        assert.equal(equivalent.reason, 'equivalent_market');
        assert.equal(equivalent.previous_alert_id, prevTotals.alert_id);

        const exactDuplicate = await alerts.checkRateLimit(conn, {
            matchId: 'fam-equiv', marketKey: 'OVER_UNDER', line: 2.5, selection: 'over'
        });
        assert.equal(exactDuplicate.allowed, false);
        assert.equal(exactDuplicate.reason, 'duplicate_market');

        // --- Goles FT: dirección contraria y misma dirección otra línea.
        const prevUnder = await insertPrevious(conn, {
            id: 'prev-under', matchId: 'fam-totals',
            marketKey: 'OVER_UNDER', selection: 'under', line: 3.5
        });
        const contradictory = await alerts.checkRateLimit(conn, {
            matchId: 'fam-totals', marketKey: 'OVER_UNDER', line: 1.5, selection: 'over'
        });
        assert.equal(contradictory.allowed, false);
        assert.equal(contradictory.reason, 'contradictory_alert');
        assert.equal(contradictory.previous_alert_id, prevUnder.alert_id);

        const secondTotal = await alerts.checkRateLimit(conn, {
            matchId: 'fam-totals', marketKey: 'OVER_UNDER', line: 2.5, selection: 'under'
        });
        assert.equal(secondTotal.allowed, false);
        assert.equal(secondTotal.reason, 'totals_family_already_alerted');
        assert.equal(secondTotal.previous_alert_id, prevUnder.alert_id);

        // --- Resultado FT: bando contrario/incompatible y redundante.
        const prevResult = await insertPrevious(conn, {
            id: 'prev-result', matchId: 'fam-result',
            marketKey: '1X2', selection: 'home', line: 0
        });
        for (const [marketKey, selection] of [
            ['1X2', 'away'],
            ['DNB', 'away'],
            ['DOUBLE_CHANCE', 'x2']
        ]) {
            const blocked = await alerts.checkRateLimit(conn, {
                matchId: 'fam-result', marketKey, line: 0, selection
            });
            assert.equal(blocked.allowed, false, `${marketKey} ${selection} debe bloquearse`);
            assert.equal(blocked.reason, 'contradictory_alert', `${marketKey} ${selection}`);
            assert.equal(blocked.previous_alert_id, prevResult.alert_id);
        }
        const redundantResult = await alerts.checkRateLimit(conn, {
            matchId: 'fam-result', marketKey: 'DOUBLE_CHANCE', line: 0, selection: '1x'
        });
        assert.equal(redundantResult.allowed, false);
        assert.equal(redundantResult.reason, 'result_family_already_alerted');
        assert.equal(redundantResult.previous_alert_id, prevResult.alert_id);

        // --- BTTS: selección contraria.
        const prevBtts = await insertPrevious(conn, {
            id: 'prev-btts', matchId: 'fam-btts',
            marketKey: 'BTTS', selection: 'yes', line: 0
        });
        const bttsContradictory = await alerts.checkRateLimit(conn, {
            matchId: 'fam-btts', marketKey: 'BTTS', line: 0, selection: 'no'
        });
        assert.equal(bttsContradictory.allowed, false);
        assert.equal(bttsContradictory.reason, 'contradictory_alert');
        assert.equal(bttsContradictory.previous_alert_id, prevBtts.alert_id);

        // --- HT_UNDER_0_5 (1T) es independiente de Goles FT.
        const htIndependent = await alerts.checkRateLimit(conn, {
            matchId: 'fam-equiv', marketKey: 'HT_UNDER_0_5', line: 0.5, selection: 'under'
        });
        assert.equal(htIndependent.allowed, true);
        assert.equal(htIndependent.reason, 'new_market');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------- Parte 3

test('escudo anti-cuota corrupta: deliverAlert bloquea edge > 25% y entrega edge normal', async () => {
    assert.equal(maxAlertEdgePct({}), 25.0);
    assert.equal(maxAlertEdgePct({ LA_MAX_ALERT_EDGE_PCT: '30' }), 30);
    assert.equal(maxAlertEdgePct({ LA_MAX_ALERT_EDGE_PCT: 'no-numero' }), 25.0);
    assert.equal(collector.maxAlertEdgePct, maxAlertEdgePct);
    assert.equal(collector.minAlertMinute({}), 15);
    assert.equal(collector.minAlertMinute({ LA_MIN_ALERT_MINUTE: '20' }), 20);
    assert.equal(collector.minAlertMinute({ LA_MIN_ALERT_MINUTE: 'abc' }), 15);
    assert.equal(collector.minAlertOdds({}), 1.45);
    assert.equal(collector.minAlertOdds({ LA_MIN_ALERT_ODDS: '1.6' }), 1.6);
    assert.equal(collector.minAlertOdds({ LA_MIN_ALERT_ODDS: '1' }), 1.45);

    const { dir, file } = tempDb('la-shield-');
    const conn = await db.openDb(file);
    try {
        const corrupt = buildStoredAlert({
            id: 'corrupt', matchId: 'shield-corrupt',
            marketKey: 'OVER_UNDER', selection: 'over', line: 2.5,
            pModel: 0.88, price: 5.0
        });
        assert.equal(corrupt.edge_pct, 340);
        await db.insertAlertIfAbsent(conn, corrupt);

        const normal = buildStoredAlert({
            id: 'normal', matchId: 'shield-normal',
            marketKey: 'OVER_UNDER', selection: 'over', line: 2.5,
            pModel: 0.55, price: 2.0
        });
        assert.equal(normal.edge_pct, 10);
        await db.insertAlertIfAbsent(conn, normal);

        const boundary = buildStoredAlert({
            id: 'boundary', matchId: 'shield-boundary',
            marketKey: 'OVER_UNDER', selection: 'over', line: 2.5,
            pModel: 0.625, price: 2.0
        });
        assert.equal(boundary.edge_pct, 25);
        await db.insertAlertIfAbsent(conn, boundary);

        let fetchCalls = 0;
        const opts = {
            dryRun: false,
            token: 'test-token',
            chatId: 'test-chat',
            sleepImpl: async () => {},
            fetchImpl: async () => {
                fetchCalls++;
                return { ok: true, json: async () => ({ ok: true }) };
            }
        };

        const blocked = await alerts.deliverAlert(conn, corrupt, opts);
        assert.equal(blocked.status, 'suspicious_odds_edge');
        assert.equal(fetchCalls, 0);
        const blockedRow = await db.getAlert(conn, corrupt.alert_id);
        assert.equal(blockedRow.send_error, 'suspicious_odds_edge');

        assert.equal((await alerts.deliverAlert(conn, normal, opts)).status, 'sent');
        assert.equal((await alerts.deliverAlert(conn, boundary, opts)).status, 'sent');
        assert.equal(fetchCalls, 2);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('selectionName: OVER_CURRENT_PLUS_* dice goles totales y goles más necesarios', () => {
    assert.equal(
        selectionName(
            { market_key: 'OVER_CURRENT_PLUS_0_5', selection: 'OVER', line: 2.5 },
            { home: 'Local FC', away: 'Visita FC' }),
        'Más de 2.5 goles totales (al menos 1 gol más)');
    assert.equal(
        selectionName(
            { market_key: 'OVER_CURRENT_PLUS_1_5', selection: 'OVER', line: 3.5 },
            { home: 'Local FC', away: 'Visita FC' }),
        'Más de 3.5 goles totales (al menos 2 goles más)');
    assert.equal(
        selectionName(
            { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5 },
            { home: 'Local FC', away: 'Visita FC' }),
        'Más de 2.5 goles');
    assert.ok(selectionName(
        { market_key: 'TEAM_OVER_CURRENT_PLUS_0_5', selection: 'OVER', line: 0.5 },
        { home: 'Local FC', away: 'Visita FC' }).includes('Local FC'));
});

// ---------------------------------------------------------------- Parte 4

function liveVerdict({ minute, lambdaHome, lambdaAway, scoreHome = 1, scoreAway = 0 }) {
    return buildVerdict({
        mode: 'live',
        lambdaHome,
        lambdaAway,
        scoreHome,
        scoreAway,
        dataQuality: 'complete',
        match: { minute, home: 'Local FC', away: 'Visita FC' },
        rho: -0.05
    });
}

test('filtro 1-0: parejo temprano no es ALTA, líder dominante sí, rival presionando bloquea', () => {
    // Parejo 1-0 al 25': 1X2 HOME ~66.9% supera el umbral 62% pero NO es ALTA.
    const parejo = liveVerdict({ minute: 25, lambdaHome: 0.9, lambdaAway: 0.9 });
    assert.ok(parejo.markets['1X2'].HOME.probability > 0.62);
    assert.ok(parejo.markets['1X2'].HOME.probability < 0.74);
    assert.equal(parejo.markets['1X2'].HOME.conviction, 'MEDIA');
    assert.notEqual(parejo.markets.DNB.HOME.conviction, 'ALTA');
    assert.notEqual(parejo.markets.DOUBLE_CHANCE['1X'].conviction, 'ALTA');

    // Líder que sí domina al 25' (λ 1.6 vs 0.5, ~89%): ALTA permitida.
    const domina = liveVerdict({ minute: 25, lambdaHome: 1.6, lambdaAway: 0.5 });
    assert.ok(domina.markets['1X2'].HOME.probability >= 0.74);
    assert.equal(domina.markets['1X2'].HOME.conviction, 'ALTA');

    // 1-0 al 62' con el que pierde generando más (λ 0.4 vs 0.6): no ALTA.
    const presiona = liveVerdict({ minute: 62, lambdaHome: 0.4, lambdaAway: 0.6 });
    assert.notEqual(presiona.markets['1X2'].HOME.conviction, 'ALTA');

    // 1-0 al 72' con el líder mandando (λ 0.4 vs 0.2): sigue siendo ALTA.
    const tardeDomina = liveVerdict({ minute: 72, lambdaHome: 0.4, lambdaAway: 0.2 });
    assert.equal(tardeDomina.markets['1X2'].HOME.conviction, 'ALTA');

    // Líder visitante 0-1 parejo al 25': mismo filtro sobre AWAY.
    const visitaPareja = liveVerdict({
        minute: 25, lambdaHome: 0.9, lambdaAway: 0.9, scoreHome: 0, scoreAway: 1
    });
    assert.notEqual(visitaPareja.markets['1X2'].AWAY.conviction, 'ALTA');
});

test('filtro 1-0 en classify: umbrales elevados antes del 55 y solo en vivo', () => {
    const policy = {
        mode: 'live',
        minute: 30,
        scoreHome: 1,
        scoreAway: 0,
        lambdaHome: 2.0,
        lambdaAway: 0.5,
        marketProbabilities: { '1x2': { home: 0.8, draw: 0.1, away: 0.1 } }
    };
    // DNB domina (2.0 >= 0.5*1.25) pero 0.80 < umbral elevado 0.82 → MEDIA.
    assert.equal(classify(0.80, 'complete', 'DNB', 'HOME', null, policy), 'MEDIA');
    assert.equal(classify(0.85, 'complete', 'DNB', 'HOME', null, policy), 'ALTA');
    // 1X2 con 0.70 < 0.74 tampoco es ALTA aunque domine; 0.75 sí.
    assert.equal(classify(0.70, 'complete', '1X2', 'HOME', null, policy), 'MEDIA');
    assert.equal(classify(0.75, 'complete', '1X2', 'HOME', null, policy), 'ALTA');

    // Tramo 55-69 parejo en 1X2: exige >= 0.70 salvo dominio claro del líder.
    const parejo62 = { ...policy, minute: 62, lambdaHome: 0.9, lambdaAway: 0.9 };
    assert.equal(classify(0.68, 'complete', '1X2', 'HOME', null, parejo62), 'MEDIA');
    assert.equal(classify(0.72, 'complete', '1X2', 'HOME', null, parejo62), 'ALTA');

    // Desde el 70 el rival no domina fuerte: ALTA normal del líder sigue viva.
    const tarde = { ...policy, minute: 75, lambdaHome: 0.4, lambdaAway: 0.2 };
    assert.equal(classify(0.75, 'complete', '1X2', 'HOME', null, tarde), 'ALTA');
    const tardeRival = { ...policy, minute: 75, lambdaHome: 0.2, lambdaAway: 0.5 };
    assert.equal(classify(0.75, 'complete', '1X2', 'HOME', null, tardeRival), 'MEDIA');

    // Prematch no aplica el filtro en vivo.
    assert.equal(
        classify(0.64, 'complete', '1X2', 'HOME', null, { ...policy, mode: 'prematch' }),
        'ALTA');
});
