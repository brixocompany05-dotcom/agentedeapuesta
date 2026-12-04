'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createDeepSeekClient,
    parseStrictJsonObject
} = require('../src/providers/deepseek_client');
const {
    dampMultiplier,
    normalizeLiveAiSignal,
    applyAiLambdaAdjustment,
    evaluateLiveMatchAI,
    clearAiCache
} = require('../src/engine/ai_context');
const { analyzeMatch } = require('../src/engine/service');
const { computeAiComparison, queryPerformanceReport, formatPerformanceMessage } = require('../src/engine/performance');
const {
    extractSlipWithDeepSeek,
    evaluateSlipAgainstEngine,
    formatSlipEvaluationMessage
} = require('../src/engine/slip_evaluator');
const { formatVerdict } = require('../src/telegram/formatter');
const { createTelegramClient } = require('../src/telegram/client');
const { createBotHandler } = require('../src/telegram/bot');
const { getProviderBreaker, resetAllProviders, getConfigHealth } = require('../src/utils/resilience');
const db = require('../src/db/db');

test('deepseek client parses strict JSON, sends vision payload, and trips circuit on 429', async () => {
    resetAllProviders();
    assert.deepEqual(parseStrictJsonObject('```json\n{"tempo":"roto","confidence":0.8}\n```'), {
        tempo: 'roto',
        confidence: 0.8
    });

    let capturedBody = null;
    const client = createDeepSeekClient({
        apiKey: 'test-key-never-logged',
        model: 'deepseek-flash',
        allowInTests: true,
        logger: { warn() {}, error() {}, info() {} },
        fetchImpl: async (_url, init) => {
            capturedBody = JSON.parse(init.body);
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'DeepSeek-V4.1-Flash-1017',
                    choices: [{ message: { content: JSON.stringify({ legs: [], stake: 10 }) } }]
                })
            };
        }
    });

    const res = await client.chatJson({
        system: 'sys',
        user: 'extrae',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    });
    assert.equal(res.model, 'DeepSeek-V4.1-Flash-1017');
    assert.equal(capturedBody.model, 'deepseek-flash');
    assert.deepEqual(capturedBody.thinking, { type: 'disabled' });
    assert.ok(capturedBody.max_tokens >= 800);
    assert.equal(Array.isArray(capturedBody.messages[1].content), true);
    assert.equal(capturedBody.messages[1].content[1].type, 'image_url');

    const emptyReasoningClient = createDeepSeekClient({
        apiKey: 'test-key',
        allowInTests: true,
        logger: { warn() {}, error() {}, info() {} },
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({
                choices: [{
                    finish_reason: 'length',
                    message: { content: '', reasoning_content: 'thinking...' }
                }]
            })
        })
    });
    await assert.rejects(
        () => emptyReasoningClient.chatJson({ system: 's', user: 'u' }),
        /deepseek_empty_response:length:reasoning_only/
    );
    resetAllProviders();

    const failingClient = createDeepSeekClient({
        apiKey: 'test-key',
        allowInTests: true,
        logger: { warn() {}, error() {}, info() {} },
        fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({}) })
    });
    await assert.rejects(() => failingClient.chatJson({ system: 's', user: 'u' }), /deepseek_http_429/);
    assert.equal(getProviderBreaker('deepseek').snapshot().state, 'open');
    resetAllProviders();
});

test('ai_context enforces hard anti-hallucination clamps and low-confidence neutralization', async () => {
    clearAiCache();
    // Multiplicador extremo queda acotado a [0.85, 1.15] y amortiguado por confianza
    assert.equal(dampMultiplier(9.9, 0.8, { min: 0.85, max: 1.15, minConfidence: 0.55 }), 1.12);
    assert.equal(dampMultiplier(0.1, 1.0, { min: 0.85, max: 1.15, minConfidence: 0.55 }), 0.85);
    // Confianza baja (<0.55) neutraliza a 1.00 exacto
    assert.equal(dampMultiplier(1.15, 0.40, { min: 0.85, max: 1.15, minConfidence: 0.55 }), 1);

    const lowConf = normalizeLiveAiSignal({
        tempo: 'roto',
        home_lambda_mult: 1.15,
        away_lambda_mult: 1.10,
        confidence: 0.30,
        evidence: 'sin señal clara'
    }, 'deepseek-flash');
    assert.equal(lowConf.applied, false);
    assert.equal(lowConf.home_lambda_mult, 1);

    let calls = 0;
    const mockClient = {
        async chatJson() {
            calls++;
            return {
                model: 'DeepSeek-V4.1-Flash-1017',
                data: {
                    tempo: 'roto',
                    dominant_side: 'home',
                    home_lambda_mult: 1.25, // se acotará a 1.15 y amortiguará por 0.80 => 1.12
                    away_lambda_mult: 0.90, // amortiguado por 0.80 => 0.92
                    confidence: 0.8,
                    red_flags: ['counter_attack_threat', 'invented_flag'],
                    evidence: 'Local encadena 2 palos y 4 llegadas claras en 10 min.'
                }
            };
        }
    };

    const sampleInput = {
        matchId: 'm-99',
        homeName: 'Arsenal',
        awayName: 'Chelsea',
        minute: 62,
        scoreHome: 1,
        scoreAway: 1,
        lambdaHomeBase: 0.70,
        lambdaAwayBase: 0.50,
        stats: { shotsOnTargetHome: 6, shotsOnTargetAway: 2 },
        recentCommentary: [
            { min: "58'", text: 'Shot hits the bar by Saka' },
            { min: "60'", text: 'Close range save by goalkeeper' },
            { min: "61'", text: 'Corner won by Arsenal' }
        ]
    };

    const sig1 = await evaluateLiveMatchAI(sampleInput, { client: mockClient });
    const sig2 = await evaluateLiveMatchAI(sampleInput, { client: mockClient });
    assert.equal(calls, 1, 'debe reutilizar caché TTL para el mismo bucket de minuto y marcador');
    assert.equal(sig1.applied, true);
    assert.equal(sig1.home_lambda_mult, 1.12);
    assert.equal(sig1.away_lambda_mult, 0.92);
    assert.deepEqual(sig1.red_flags, ['counter_attack_threat']);
    assert.deepEqual(sig2, sig1);

    const adj = applyAiLambdaAdjustment(0.70, 0.50, sig1);
    assert.equal(adj.applied, true);
    assert.equal(adj.lambdaHome, Number((0.70 * 1.12).toFixed(4)));
    assert.equal(adj.lambdaAway, Number((0.50 * 0.92).toFixed(4)));
    clearAiCache();
});

test('analyzeMatch integrates DeepSeek live adjustment directly into Poisson probabilities and stores p_base', async () => {
    clearAiCache();
    const espnStub = {
        async fetchPrematchContext() {
            return {
                match: {
                    matchId: 'live-777',
                    leagueSlug: 'eng.1',
                    leagueName: 'Premier League',
                    state: 'in',
                    home: { id: '1', name: 'Liverpool' },
                    away: { id: '2', name: 'Everton' },
                    scoreHome: 0,
                    scoreAway: 0
                },
                standings: {
                    home: { rank: 1, gamesPlayed: 20, pointsFor: 45, pointsAgainst: 15, points: 48 },
                    away: { rank: 14, gamesPlayed: 20, pointsFor: 18, pointsAgainst: 30, points: 21 },
                    entries: [
                        { gamesPlayed: 20, pointsFor: 45, pointsAgainst: 15 },
                        { gamesPlayed: 20, pointsFor: 18, pointsAgainst: 30 }
                    ]
                },
                forms: {
                    home: { matches: 5, goalsFor: 11, goalsAgainst: 3, splitCasa: { pj: 5, gf: 2.2, gc: 0.6 } },
                    away: { matches: 5, goalsFor: 4, goalsAgainst: 8, splitFuera: { pj: 5, gf: 0.8, gc: 1.6 } }
                },
                h2h: { total: 4, goalsAverage: 2.5, bttsPct: 0.5, homeWins: 3, draws: 1, awayWins: 0 },
                openingOdds: { H: 1.45, D: 4.5, A: 7.0, Over: 1.75, Under: 2.05, line: 2.5 },
                dataQuality: 'complete',
                sourceFlags: { standings: true, homeSchedule: true, awaySchedule: true }
            };
        },
        async obtenerResumenEnVivoESPN() {
            return {
                minuto: 55,
                scoreAvailable: true,
                local: { goles: 0, rojas: 0 },
                visitante: { goles: 0, rojas: 0 },
                statsL: { totalShots: 14, shotsOnTarget: 6, possessionPct: 68, wonCorners: 7, dangerousAttacks: 58 },
                statsV: { totalShots: 3, shotsOnTarget: 1, possessionPct: 32, wonCorners: 1, dangerousAttacks: 18 },
                statsAvailability: {
                    totalShots: true, shotsOnTarget: true, possession: true, corners: true, dangerousAttacks: true
                },
                telemetriaDisponible: true,
                contextoVivo: { tieneComentario: true, ocasionClaraL: 3, palosL: 1, xgShotL: 1.85, xgShotV: 0.2 },
                eventosClave: [{ min: "52'", tipo: 'Substitution', equipo: 'Liverpool', texto: 'Attacker in' }],
                recentCommentary: [
                    { min: "50'", text: 'Liverpool hits the crossbar' },
                    { min: "52'", text: 'Close range save denies Salah' },
                    { min: "54'", text: 'Another corner for Liverpool' }
                ]
            };
        }
    };

    const aiClient = {
        async chatJson() {
            return {
                model: 'DeepSeek-V4.1-Flash-1017',
                data: {
                    tempo: 'roto',
                    dominant_side: 'home',
                    home_lambda_mult: 1.15,
                    away_lambda_mult: 0.95,
                    confidence: 0.9,
                    red_flags: ['keeper_heroics'],
                    evidence: 'Asedio local con palo y 3 ocasiones claras en el área.'
                }
            };
        }
    };

    const verdict = await analyzeMatch(
        { matchId: 'live-777', leagueSlug: 'eng.1' },
        {
            espn: espnStub,
            fiveDollar: { obtenerFiveDollarApiKey: () => null },
            db: {
                openDb: async () => ({
                    query: async () => ({ rows: [] }),
                    close: async () => {}
                }),
                query: async () => ({ rows: [] }),
                ensureSchemaSafe: async () => {}
            },
            aiClient
        }
    );

    assert.equal(verdict.ai_adjustment?.applied, true);
    assert.equal(verdict.source_flags.aiHybrid, true);
    const homePick = verdict.markets['1X2'].HOME;
    assert.ok(Number.isFinite(homePick.p_base));
    assert.ok(homePick.probability > homePick.p_base, 'el multiplicador +13.5% al local debe subir P(HOME) frente a p_base');

    const msg = formatVerdict(verdict);
    assert.match(msg, /Lectura táctica \(ritmo roto/);
    assert.match(msg, /Asedio local con palo/);
    clearAiCache();
});

test('performance A/B report compares pure formula (p_base) vs DeepSeek hybrid accurately', async () => {
    const conn = await db.openDb(':memory:');
    try {
        const nowIso = new Date().toISOString();
        for (let i = 0; i < 20; i++) {
            const won = i < 15;
            await db.insertPrematchPrediction(conn, {
                id: `ab-${i}`,
                match_id: `m-${i}`,
                league_slug: 'eng.1',
                home_team: 'A',
                away_team: 'B',
                kickoff_at: nowIso,
                market: 'OVER_UNDER',
                selection: 'OVER',
                line: 2.5,
                line_key: 2.5,
                probability: won ? 0.72 : 0.45,
                p_base: won ? 0.62 : 0.55,
                ai_applied: 1,
                odds: 1.90,
                conviction: 'ALTA',
                model_version: 'multimarket-v1',
                status: won ? 'won' : 'lost',
                profit_1u: won ? 0.90 : -1,
                settled_at: nowIso,
                created_at: nowIso
            });
        }
        const report = await queryPerformanceReport(conn, { days: 30, dbImpl: db });
        assert.equal(report.ai_ab.decided, 20);
        assert.equal(report.ai_ab.improved_count, 20);
        assert.equal(report.ai_ab.worsened_count, 0);
        assert.ok(report.ai_ab.brier_ai < report.ai_ab.brier_base);
        assert.equal(report.ai_ab.verdict, 'mejorando');

        const formatted = formatPerformanceMessage(report);
        assert.match(formatted, /Comparación A\/B \(Fórmula pura vs Híbrido DeepSeek\)/);
        assert.match(formatted, /la IA está mejorando el error Brier/);

        const emptyAb = computeAiComparison([]);
        assert.equal(emptyAb.decided, 0);
    } finally {
        await conn.close();
    }
});

test('slip_evaluator + Telegram photo handler evaluate user bookmaker odds and Cash-Out mathematically', async () => {
    const aiClient = {
        async chatJson() {
            return {
                model: 'DeepSeek-V4.1-Flash-1017',
                data: {
                    legs: [
                        { home: 'Real Madrid', away: 'Barcelona', market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 2.05 }
                    ],
                    stake: 100,
                    total_odds: 2.05,
                    cashout_offer: 120
                }
            };
        }
    };

    const extracted = await extractSlipWithDeepSeek({
        imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
        client: aiClient
    });
    assert.equal(extracted.legs.length, 1);
    assert.equal(extracted.cashout_offer, 120);

    const fixtures = [{
        id: '5001',
        ligaId: 'esp.1',
        local: { id: '10', nombre: 'Real Madrid' },
        visitante: { id: '11', nombre: 'Barcelona' },
        esEnVivo: true,
        esFinal: false
    }];

    const evaluation = await evaluateSlipAgainstEngine(extracted, {
        fixtures,
        analyzeFixture: async () => ({
            mode: 'live',
            match: { home: { name: 'Real Madrid' }, away: { name: 'Barcelona' } },
            markets: {
                OVER_UNDER: {
                    '2.5': { OVER: { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.72 } }
                }
            }
        })
    });
    // Pago potencial = 205, EV = 205 * 0.72 = 147.60, oferta = 120 (81.3% del EV) => AGUANTAR
    assert.equal(evaluation.all_complete, true);
    assert.equal(evaluation.legs[0].status, 'VALOR');
    assert.equal(evaluation.cashout.expected_value, 147.6);
    assert.equal(evaluation.cashout.decision, 'AGUANTAR');

    const textOut = formatSlipEvaluationMessage(evaluation);
    assert.match(textOut, /AGUANTAR/);
    assert.match(textOut, /147\.60/);

    // Seguridad de downloadFileBuffer: rechaza path traversal y archivos mayores al límite
    const tgClient = createTelegramClient({
        token: 'bot-token',
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: { get: () => '99999999' },
            arrayBuffer: async () => new ArrayBuffer(10)
        })
    });
    await assert.rejects(() => tgClient.downloadFileBuffer('../secret.txt'), /invalid_telegram_file_path/);
    await assert.rejects(() => tgClient.downloadFileBuffer('photos/file_1.jpg'), /telegram_file_too_large/);

    // Flujo completo en bot.js al recibir una foto por Telegram
    const sent = [];
    const handler = createBotHandler({
        env: { LA_CHAT_ID: '12345', LA_BOT_TOKEN: 'tok' },
        aiClient,
        espn: {
            obtenerPartidosPorFecha: async () => fixtures
        },
        fiveDollar: { obtenerFiveDollarApiKey: () => null },
        predictor: {
            analyzeMatch: async () => ({
                mode: 'live',
                match: { home: { name: 'Real Madrid' }, away: { name: 'Barcelona' } },
                markets: {
                    OVER_UNDER: {
                        '2.5': { OVER: { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.72 } }
                    }
                }
            })
        },
        telegram: {
            sendChatAction: async () => {},
            sendMessage: async (_chatId, msg) => sent.push(msg),
            getFile: async () => ({ ok: true, result: { file_path: 'photos/slip.jpg' } }),
            downloadFileBuffer: async () => ({ buffer: Buffer.from('fakejpg'), mimeType: 'image/jpeg' })
        }
    });

    await handler({
        message: {
            chat: { id: 12345 },
            photo: [{ file_id: 'small' }, { file_id: 'large_id' }],
            caption: 'cashout 120'
        }
    });
    assert.ok(sent.some(msg => /Evaluación matemática de tu boleto/.test(msg) && /AGUANTAR/.test(msg)));

    const health = getConfigHealth({ DEEPSEEK_API_KEY: 'sk-test', LA_AI_ENABLED: '1' });
    assert.equal(health.deepseek_configured, true);
    assert.equal(health.ai_enabled, true);
    assert.equal(health.ai_model, 'deepseek-flash');
});

test('live_model uses ESPN tactical signals, slip_evaluator supports alternate Over/Under lines, and setWebhook retries', async () => {
    const { estimateLive } = require('../src/engine/live_model');
    const { findPickProbability } = require('../src/engine/slip_evaluator');

    const prior = { lambda_home: 1.5, lambda_away: 1.1, dataQuality: 'complete' };
    const plain = estimateLive({ prior, minute: 50, scoreHome: 0, scoreAway: 0, liveStatsAvailable: true });
    const tactical = estimateLive({
        prior,
        minute: 50,
        scoreHome: 0,
        scoreAway: 0,
        liveStatsAvailable: true,
        contextoVivo: {
            tieneComentario: true,
            lesionPorteroV: true,
            ocasionClaraL: 2,
            palosL: 1,
            balanceCambiosL: 1
        }
    });
    assert.ok(tactical.lambda_home_remaining > plain.lambda_home_remaining * 1.12);
    assert.ok(tactical.adjustments.tactical_home > 1.12);

    // Línea alternativa Over 4.5 no presente en verdict.markets -> calculada dinámicamente vía scoreMatrix
    const dynamicOver45 = findPickProbability({
        mode: 'live',
        match: { score: { home: 2, away: 1 } },
        expected_goals: { home: 3.1, away: 1.8, remaining_home: 1.1, remaining_away: 0.8 },
        markets: { OVER_UNDER: {} }
    }, { market_key: 'OVER_UNDER', selection: 'OVER', line: 4.5 });
    assert.ok(Number.isFinite(dynamicOver45) && dynamicOver45 > 0.3 && dynamicOver45 < 0.85);

    // setWebhook reintenta si el primer intento falla al arrancar en Render
    let attempts = 0;
    const tg = createTelegramClient({
        token: 'tok',
        sleepImpl: async () => {},
        logger: { error() {}, warn() {}, info() {} },
        fetchImpl: async () => {
            attempts++;
            if (attempts === 1) throw new Error('fetch failed');
            return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
        }
    });
    const res = await tg.setWebhook('https://example.com/telegram-webhook', {
        secretToken: 'sec',
        retryDelays: [10, 20]
    });
    assert.equal(attempts, 2);
    assert.equal(res.ok, true);
});
