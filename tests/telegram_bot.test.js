'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createTelegramClient, getWebhookSecret, limitMessageLength } = require('../src/telegram/client');
const { createBotHandler, TELEGRAM_COMMANDS } = require('../src/telegram/bot');
const { formatVerdict, formatLiveAlert, humanLeagueName } = require('../src/telegram/formatter');
const FIVE_DOLLAR = require('../src/providers/five_dollar_cliente');
const { registerTelegramWebhook } = require('../index');

function fixture(id, home, away, overrides = {}) {
    return {
        id: String(id),
        ligaId: 'eng.1',
        ligaNombre: 'Premier League',
        fecha: new Date('2026-04-04T15:00:00Z'),
        estado: 'Scheduled',
        esEnVivo: false,
        esFinal: false,
        local: { id: `h-${id}`, nombre: home, goles: 0, rojas: 0 },
        visitante: { id: `a-${id}`, nombre: away, goles: 0, rojas: 0 },
        ...overrides
    };
}

function verdict(input, hasPick = true, suppliedPicks) {
    const match = input.matchId === '402'
        ? { home: 'Manchester City', away: 'Manchester United' }
        : input.matchId === '403'
            ? { home: 'Arsenal', away: 'Liverpool' }
            : { home: 'Chelsea', away: 'Crystal Palace' };
    return {
        match_id: input.matchId,
        mode: input.matchId === '403' ? 'live' : 'prematch',
        model_version: 'multimarket-v1',
        data_quality: 'complete',
        match: {
            ...match,
            league: 'Premier League',
            kickoff: '2026-04-04T15:00:00Z',
            score: { home: 1, away: 0 },
            minute: 37,
            stats: {
                totalShotsHome: 11,
                totalShotsAway: 5,
                shotsOnTargetHome: 4,
                shotsOnTargetAway: 1,
                possessionHome: 62,
                possessionAway: 38,
                dangerousAttacksHome: 29,
                dangerousAttacksAway: 12,
                cornersHome: 4,
                cornersAway: 2,
                foulsHome: 7,
                foulsAway: 10,
                redCardsHome: 0,
                redCardsAway: 1
            }
        },
        expected_goals: { home: 1.7, away: 0.9 },
        top_picks: suppliedPicks || (hasPick ? [{
            market_key: '1X2',
            selection: 'HOME',
            probability: 0.67,
            conviction: 'ALTA'
        }] : []),
        reasons: input.matchId === '403'
            ? ['Local: 4 tiros al arco y 29 ataques peligrosos; visita: 1 tiro al arco.']
            : [
                'Tabla: Local Chelsea: posición 11, 22 GF, 23 GA, 16 puntos. Visita Crystal Palace: posición 20, 14 GF, 30 GA, 7 puntos.',
                'Forma reciente (10/10 partidos): Chelsea 5PJ en casa: 2.00 GF/1.80 GA por partido; Crystal Palace 5PJ fuera: 1.00 GF/2.40 GA por partido.',
                'H2H (5 cruces): promedio 2.40 goles, BTTS 80.0%, local 2V/3E/visita 0V. Goles esperados: λ 2.24-1.33 (total 3.57).'
            ]
    };
}

function createHarness({
    hasPick = true,
    fixtures: suppliedFixtures,
    historyRows,
    prematchHistoryRows = [],
    recentPrematchRows = [],
    prematchHistoryDates = [],
    openPrematchCount = 0,
    neverResolveOpenPrematchCount = false,
    persistPrematchPredictions,
    renderHistoryPngBuffer,
    renderHistoryXlsxBuffer,
    settlePrematchPredictions,
    historySettlementTimeoutMs,
    now,
    topTimeoutMs,
    matchAnalysisTimeoutMs,
    ticketsBudgetMs,
    ticketsResponseTimeoutMs,
    ticketsCatalogTimeoutMs,
    neverResolveCatalog = false,
    analysisDelayMs = 0,
    neverResolveAnalysis = false,
    analysisErrors = [],
    neverResolveMatches = [],
    topPickOverrides = {},
    fiveDollarKey = true,
    fiveDollarFixtures: suppliedFiveDollarFixtures,
    analysisDiagnostics = {},
    editNotModified = false,
    editMediaFailure = false,
    sendMessageErrorOnce = null
} = {}) {
    const fixtures = suppliedFixtures || [
        fixture(401, 'Chelsea', 'Crystal Palace'),
        fixture(402, 'Manchester City', 'Manchester United'),
        fixture(404, 'Manchester United', 'Everton'),
        fixture(403, 'Arsenal', 'Liverpool', {
            esEnVivo: true,
            estado: '37′',
            local: { id: 'h-403', nombre: 'Arsenal', goles: 1, rojas: 0 },
            visitante: { id: 'a-403', nombre: 'Liverpool', goles: 0, rojas: 1 }
        })
    ];
    const fiveDollarFixtures = suppliedFiveDollarFixtures || fixtures
        .filter(item => !item.esEnVivo && !item.esFinal && Number.isFinite(new Date(item.fecha).getTime()))
        .map(item => ({
            id: 'fd-' + item.id,
            kickoff_utc: new Date(item.fecha).toISOString(),
            status: 'scheduled',
            teams: {
                home: { name: item.local.nombre },
                away: { name: item.visitante.nombre }
            },
            verifiedOdds: true
        }));
    const sent = [];
    const sentPhotos = [];
    const sentDocuments = [];
    const edited = [];
    const editedMedia = [];
    const editedMarkups = [];
    const analyzed = [];
    const scoreboardCalls = [];
    const dbCalls = [];
    const events = [];
    const logs = [];
    let activeAnalysis = 0;
    let maxConcurrentAnalysis = 0;
    const telegram = {
        async sendMessage(chatId, text, options) {
            events.push('sendMessage');
            if (sendMessageErrorOnce) {
                const error = sendMessageErrorOnce;
                sendMessageErrorOnce = null;
                throw error;
            }
            const messageId = sent.length + 1;
            sent.push({ chatId, text, options, messageId });
            return { ok: true, result: { message_id: messageId } };
        },
        async sendPhoto(chatId, photo, options) {
            events.push('sendPhoto');
            sentPhotos.push({ chatId, photo, options });
            return { ok: true };
        },
        async sendDocument(chatId, document, options) {
            events.push('sendDocument');
            sentDocuments.push({ chatId, document, options });
            return { ok: true };
        },
        async editMessageText(chatId, messageId, text, options) {
            events.push('editMessageText');
            if (editNotModified) throw new Error('Bad Request: message is not modified');
            edited.push({ chatId, messageId, text, options });
            return { ok: true };
        },
        async editMessageMedia(chatId, messageId, photo, options) {
            events.push('editMessageMedia');
            if (editMediaFailure) throw new Error('edit media failed');
            editedMedia.push({ chatId, messageId, photo, options });
            return { ok: true };
        },
        async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
            events.push('editMessageReplyMarkup');
            editedMarkups.push({ chatId, messageId, replyMarkup });
            return { ok: true };
        },
        async sendChatAction() { events.push('chatAction'); },
        async answerCallbackQuery(id, options) {
            events.push('callbackAck');
            dbCalls.push(['callback', id, options]);
        }
    };
    const handler = createBotHandler({
        env: { LA_CHAT_ID: '99', LA_BOT_TOKEN: 'unit-test-token' },
        logger: { error(line) { logs.push(JSON.parse(line)); }, info(line) { logs.push(JSON.parse(line)); } },
        telegram,
        espn: {
            norm: value => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
            async obtenerPartidosPorFecha(date, options) {
                events.push('scoreboard');
                scoreboardCalls.push({ date, options });
                return fixtures;
            }
        },
        fiveDollar: {
            obtenerFiveDollarApiKey: () => fiveDollarKey ? 'test-api-key' : '',
            async obtenerFixturesHoy(options) {
                events.push('fiveDollarCatalog');
                fiveDollarCalls.push(options);
                if (neverResolveCatalog) return new Promise(() => {});
                return fiveDollarFixtures;
            },
            buscarFixtureEnLista: FIVE_DOLLAR.buscarFixtureEnLista,
            normalizarCuotasFixture(fixture) {
                return fixture?.verifiedOdds ? {
                    fuente: '5dollarfootballapi',
                    markets: [{ price: 1.8, phase: 'closing', derived: false, bookmaker: 'bet365' }]
                } : null;
            },
            extraerDatosEnVivoFixture: FIVE_DOLLAR.extraerDatosEnVivoFixture
        },
        predictor: {
            async analyzeMatch(input) {
                events.push('analysis');
                activeAnalysis++;
                maxConcurrentAnalysis = Math.max(maxConcurrentAnalysis, activeAnalysis);
                analyzed.push(input);
                try {
                    if (neverResolveAnalysis || neverResolveMatches.includes(String(input.matchId))) {
                        await new Promise(() => {});
                    }
                    if (analysisErrors.includes(String(input.matchId))) {
                        throw new Error('analysis failed for ' + input.matchId);
                    }
                    if (analysisDelayMs) await new Promise(resolve => setTimeout(resolve, analysisDelayMs));
                    const result = verdict(input, hasPick, topPickOverrides[String(input.matchId)]);
                    result.five_dollar_diagnostics = analysisDiagnostics[String(input.matchId)]
                        || { fixtures_count: 0, fixture_matched: false };
                    return result;
                } finally {
                    activeAnalysis--;
                }
            },
            ...(persistPrematchPredictions ? { persistPrematchPredictions } : {})
        },
        settlePrematchPredictions,
        renderHistoryPngBuffer,
        renderHistoryXlsxBuffer,
        historySettlementTimeoutMs,
        now,
        db: {
            async openDb(options) {
                dbCalls.push(['openDb', options]);
                return { close: async () => dbCalls.push(['close']) };
            },
            async query(_connection, sql) {
                dbCalls.push(['query', sql]);
                if (/COUNT\(\*\) AS open_count/i.test(sql)) {
                    if (neverResolveOpenPrematchCount) return new Promise(() => {});
                    return { rows: [{ open_count: openPrematchCount }] };
                }
                if (/FROM\s+prematch_predictions/i.test(sql)) {
                    if (/AS local_date/i.test(sql)) return { rows: prematchHistoryDates.map(local_date => ({ local_date })) };
                    if (/AS estimated_avg/i.test(sql)) return { rows: prematchHistoryRows };
                    if (/ORDER BY kickoff_at DESC/i.test(sql)) return { rows: recentPrematchRows };
                    return { rows: prematchHistoryRows };
                }
                return { rows: historyRows === undefined ? [{
                        market_key: '1X2',
                        conviction: 'ALTA',
                        settled: 4,
                        won: 3,
                        lost: 1,
                        void: 0,
                        profit_1u: 1.5
                    }] : historyRows };
            }
        },
        topTimeoutMs,
        matchAnalysisTimeoutMs,
        ticketsBudgetMs,
        ticketsResponseTimeoutMs,
        ticketsCatalogTimeoutMs
    });
    const fiveDollarCalls = [];
    return { handler, sent, sentPhotos, sentDocuments, edited, editedMedia, editedMarkups, analyzed, scoreboardCalls, fiveDollarCalls, dbCalls, events, logs, maxConcurrentAnalysis: () => maxConcurrentAnalysis };
}

// "Cuota alta" es el nombre humano del tercer perfil de tickets y no es el token
// interno de conviccion: se exime solo esa frase, el resto sigue bloqueado.
const FORBIDDEN_USER_TEXT = /λ|\bSOT\b|\bSnapshot\b|\bbaseline-v0\b|\bGF\b|\bGA\b|\bH2H\b|\bBTTS\b|\b5PJ\b|\bDNB\b|(?<!cuota )\bALTA\b|\bMEDIA\b|multimarket-v1|profit_1u|UTC|\[PAPER\]|Datos:|Rendimiento del modelo/i;

function assertHumanText(text) {
    assert.doesNotMatch(text, FORBIDDEN_USER_TEXT);
}

function allButtons(messages) {
    return messages.flatMap(message => message.options?.reply_markup?.inline_keyboard || [])
        .flat();
}

test('whitelist silently ignores messages and callbacks from another chat', async () => {
    const harness = createHarness();
    await harness.handler({ message: { chat: { id: 100 }, text: '/hoy' } });
    await harness.handler({
        callback_query: {
            id: 'cb-ignored',
            data: 'm:eng.1:401',
            message: { chat: { id: 100 } }
        }
    });
    assert.deepEqual(harness.sent, []);
    assert.deepEqual(harness.analyzed, []);
    assert.deepEqual(harness.scoreboardCalls, []);
    assert.deepEqual(harness.dbCalls, []);
});

test('interactive commands, team search, callbacks, and read-only performance flow', async () => {
    const harness = createHarness();
    await harness.handler({ message: { chat: { id: 99 }, text: '/hoy' } });
    assert.match(harness.sent.at(-1).text, /Tocá un partido para ver el análisis/);
    assert.doesNotMatch(harness.sent.at(-1).text, /Chelsea|Crystal Palace/);
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].text, '10:00 · Chelsea vs Crystal Palace');
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].callback_data, 'm:eng.1:401');

    await harness.handler({ message: { chat: { id: 99 }, text: '/partidos' } });
    assert.match(harness.sent.at(-1).text, /Partidos de hoy/);
    assert.doesNotMatch(harness.sent.at(-1).text, /Premier League|Chelsea vs Crystal Palace/);

    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    assert.match(harness.sent.at(-1).text, /Tocá un partido para ver el análisis/);
    assert.doesNotMatch(harness.sent.at(-1).text, /Arsenal|Liverpool|marcador|Expulsiones/);
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].text, "37' · Arsenal 1-0 Liverpool");

    await harness.handler({ message: { chat: { id: 99 }, text: '/top' } });
    assert.match(harness.sent.at(-2).text, /Estoy analizando los partidos de hoy/);
    assert.match(harness.sent.at(-1).text, /Fuerte/);
    assert.ok(harness.sent.at(-1).options.reply_markup.inline_keyboard.length > 0);
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].text, 'Chelsea vs Crystal Palace');

    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(harness.sentPhotos.length, 1);
    assert.match(harness.sentPhotos[0].options.caption, /Historial prepartido/);
    assert.equal(harness.sentPhotos[0].options.reply_markup.inline_keyboard.length, 2);
    assert.deepEqual(harness.dbCalls[0], ['openDb', { readOnly: true }]);
    assert.match(harness.dbCalls[1][1], /^\s*SELECT/i);

    await harness.handler({ message: { chat: { id: 99 }, text: 'chelsea' } });
    assert.match(harness.sent.at(-1).text, /Jugadas recomendadas/);
    assert.match(harness.sent.at(-1).text, /Por qué/);
    assertHumanText(harness.sent.at(-1).text);

    await harness.handler({
        callback_query: {
            id: 'cb-valid',
            data: 'm:eng.1:401',
            message: { chat: { id: 99 } }
        }
    });
    assert.ok(harness.dbCalls.some(call => call[0] === 'callback' && call[1] === 'cb-valid'));
    assert.equal(harness.analyzed.filter(item => item.matchId === '401').length, 1);

    await harness.handler({
        callback_query: {
            id: 'cb-live',
            data: 'm:eng.1:403',
            message: { chat: { id: 99 }, message_id: 44 }
        }
    });
    assert.match(harness.sent.at(-1).text, /EN VIVO/);
    const liveAnalysis = harness.sent.at(-1);
    const refresh = liveAnalysis.options.reply_markup.inline_keyboard;
    assert.deepEqual(refresh, [[{ text: '🔄 Actualizar', callback_data: 'r:eng.1:403' }]]);
    assert.ok(Buffer.byteLength(refresh[0][0].callback_data, 'utf8') <= 64);
    assert.equal(harness.analyzed.find(item => item.matchId === '403')?.leagueSlug, 'eng.1');
    assert.equal(harness.analyzed.find(item => item.matchId === '403')?.bypassCache, false);
    await harness.handler({
        callback_query: {
            id: 'cb-refresh',
            data: 'r:eng.1:403',
            message: {
                chat: { id: 99 },
                message_id: liveAnalysis.messageId,
                text: `${liveAnalysis.text}\nInformación anterior`,
                reply_markup: liveAnalysis.options.reply_markup
            }
        }
    });
    assert.equal(harness.edited.at(-1).messageId, liveAnalysis.messageId);
    assert.match(harness.edited.at(-1).text, /EN VIVO/);
    assert.equal(harness.analyzed.filter(item => item.matchId === '403').length, 2);
    assert.equal(harness.analyzed.at(-1).bypassCache, true);
    await harness.handler({
        callback_query: {
            id: 'cb-refresh-current',
            data: 'r:eng.1:403',
            message: {
                chat: { id: 99 },
                message_id: liveAnalysis.messageId,
                text: harness.edited.at(-1).text,
                reply_markup: liveAnalysis.options.reply_markup
            }
        }
    });
    assert.equal(harness.edited.length, 1);
    assert.equal(harness.analyzed.filter(item => item.matchId === '403').length, 3);
    for (const message of harness.sent) assertHumanText(message.text);
    assert.ok(allButtons(harness.sent).every(button => button.text !== 'Ver análisis'));
});

test('history keeps the date selector visible without rows and text fallback omits empty percentages', async () => {
    const empty = createHarness({
        historyRows: [],
        now: () => Date.parse('2026-12-04T12:00:00Z'),
        renderHistoryPngBuffer: async () => { throw new Error('render unavailable'); }
    });
    await empty.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(empty.sentPhotos.length, 0);
    assert.equal(empty.sent.at(-1).options.reply_markup.inline_keyboard.length, 2);
    assert.match(empty.sent.at(-1).text, /Aún no hay partidos con resultado confirmado/);
    assert.doesNotMatch(empty.sent.at(-1).text, /NaN|Por tipo de jugada/);

    const single = createHarness({
        renderHistoryPngBuffer: async () => { throw new Error('render unavailable'); },
        historyRows: [{
            market_key: '1X2',
            conviction: 'ALTA',
            settled: 1,
            won: 1,
            lost: 0,
            void: 0,
            profit_1u: 0.63
        }]
    });
    await single.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.match(single.sent.at(-1).text, /1 resultado, 1 acierto, 0 fallos, 0 anulados/);
    assertHumanText(single.sent.at(-1).text);
});

test('/historial compara aciertos y promedio estimado de prepartido por mercado', async () => {
    let reportInput;
    const harness = createHarness({
        historyRows: [],
        prematchHistoryDates: ['2026-12-02'],
        prematchHistoryRows: [{
            market: 'OVER_UNDER',
            won_count: 1,
            decided_count: 2,
            void_count: 0,
            estimated_avg: 0.75
        }],
        recentPrematchRows: [{
            id: 'ou-won', match_id: 'ou-1', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Celta', away_team: 'Getafe',
            market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 1.9, probability: 0.75, conviction: 'ALTA', status: 'won'
        }, {
            id: 'ou-lost', match_id: 'ou-2', kickoff_at: '2026-12-02T22:00:00Z', home_team: 'Sevilla', away_team: 'Betis',
            market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 1.9, probability: 0.75, conviction: 'ALTA', status: 'lost'
        }],
        renderHistoryPngBuffer: async input => { reportInput = input; return Buffer.from('png'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(harness.sentPhotos.length, 1);
    assert.equal(harness.sentPhotos[0].options.reply_markup.inline_keyboard.at(-1)[0].callback_data,
        'historial_xlsx:2026-12-02');
    assert.deepEqual(reportInput.rows.map(row => row.id), ['ou-won', 'ou-lost']);
    assert.equal(reportInput.summaries[0].market, 'OVER_UNDER');
    assert.equal(reportInput.summaries[0].estimated_avg, 0.75);
    const prematchSummaryQuery = harness.dbCalls.find(([kind, sql]) => kind === 'query'
        && /AS estimated_avg/.test(sql))?.[1] || '';
    assert.match(prematchSummaryQuery,
        /SUM\(CASE WHEN status = 'won' THEN 1 ELSE 0 END\) AS won_count/);
    assert.match(prematchSummaryQuery,
        /SUM\(CASE WHEN status IN \('won', 'lost'\) THEN 1 ELSE 0 END\) AS decided_count/);
    assert.match(prematchSummaryQuery,
        /SUM\(CASE WHEN status = 'void' THEN 1 ELSE 0 END\) AS void_count/);
    assert.match(prematchSummaryQuery,
        /AVG\(CASE WHEN status IN \('won', 'lost'\) THEN probability ELSE NULL END\) AS estimated_avg/);
    assert.match(prematchSummaryQuery, /AND conviction IN \('ALTA', 'MEDIA'\)/);
    const aggregateDb = new DatabaseSync(':memory:');
    try {
        aggregateDb.exec(`
            CREATE TABLE prematch_predictions (market TEXT, status TEXT, probability REAL, conviction TEXT, kickoff_at TEXT);
            INSERT INTO prematch_predictions VALUES
                ('OVER_UNDER', 'won', 0.75, 'ALTA', '2026-12-03T04:00:00Z'),
                ('OVER_UNDER', 'lost', 0.75, 'MEDIA', '2026-12-03T04:00:00Z'),
                ('OVER_UNDER', 'won', 0.99, 'BAJA', '2026-12-03T04:00:00Z'),
                ('OVER_UNDER', 'lost', 0.10, 'EVITAR', '2026-12-03T04:00:00Z'),
                ('OVER_UNDER', 'won', 0.05, 'DESCARTAR', '2026-12-03T04:00:00Z');
        `);
        const [aggregate] = aggregateDb.prepare(prematchSummaryQuery).all('2026-12-02');
        assert.equal(aggregate.won_count, 1);
        assert.equal(aggregate.decided_count, 2);
        assert.equal(aggregate.void_count, 0);
        assert.equal(Number(aggregate.estimated_avg), 0.75);
        assert.equal((100 * aggregate.won_count / aggregate.decided_count).toFixed(1), '50.0');
    } finally {
        aggregateDb.close();
    }
});

test('/historial lista las últimas jugadas recomendadas ganadas, perdidas y devueltas', async () => {
    let reportInput;
    const recentPrematchRows = [
        {
            id: 'void-row', match_id: 'm-void', kickoff_at: '2026-12-03T01:00:00Z', home_team: 'Almería', away_team: 'Eibar', market: 'DNB',
            selection: 'HOME', line: null, odds: 2.05, probability: 0.51, conviction: 'MEDIA', status: 'void'
        },
        {
            id: 'lost-row', match_id: 'm-lost', kickoff_at: '2026-12-03T00:00:00Z', home_team: 'Celta', away_team: 'Getafe', market: 'OVER_UNDER',
            selection: 'OVER', line: 2.5, odds: 1.9, probability: 0.63, conviction: 'ALTA', status: 'lost'
        },
        {
            id: 'won-row', match_id: 'm-won', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Arsenal', away_team: 'Chelsea', market: '1X2',
            selection: 'HOME', line: null, odds: 1.4, probability: 0.74, conviction: 'ALTA', status: 'won'
        }
    ];
    const harness = createHarness({
        historyRows: [],
        prematchHistoryRows: [{
            market: '1X2', won_count: 1, decided_count: 1, void_count: 0, estimated_avg: 0.74
        }],
        recentPrematchRows,
        prematchHistoryDates: ['2026-12-02'],
        renderHistoryPngBuffer: async input => { reportInput = input; return Buffer.from('png'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(harness.sentPhotos.length, 1);
    assert.deepEqual(reportInput.rows.map(row => row.id), ['void-row', 'lost-row', 'won-row']);

    const recentQuery = harness.dbCalls.find(([kind, sql]) => kind === 'query'
        && /ORDER BY kickoff_at DESC/.test(sql))?.[1] || '';
    assert.match(recentQuery, /conviction IN \('ALTA', 'MEDIA'\)/);
    assert.match(recentQuery, /status IN \('won', 'lost', 'void', 'open'\)/);
    assert.match(recentQuery, /DATE\(datetime\(kickoff_at, '-5 hours'\)\) = \?/);
    assert.match(recentQuery, /ORDER BY kickoff_at DESC, id DESC/);
    assert.match(recentQuery, /match_id, conviction, is_primary/);

    const queryDb = new DatabaseSync(':memory:');
    try {
        queryDb.exec(`
            CREATE TABLE prematch_predictions (
                id TEXT, home_team TEXT, away_team TEXT, market TEXT, selection TEXT,
                line REAL, odds REAL, probability REAL, status TEXT, conviction TEXT,
                settled_at TEXT, kickoff_at TEXT, match_id TEXT, is_primary INTEGER
            );
            INSERT INTO prematch_predictions VALUES
                ('void-row', 'Almería', 'Eibar', 'DNB', 'HOME', NULL, 2.05, 0.51, 'void', 'MEDIA', '2026-12-03T03:00:00.000Z', '2026-12-03T01:00:00.000Z', 'm-void', 1),
                ('lost-row', 'Celta', 'Getafe', 'OVER_UNDER', 'OVER', 2.5, 1.9, 0.63, 'lost', 'ALTA', '2026-12-03T02:00:00.000Z', '2026-12-03T00:00:00.000Z', 'm-lost', 1),
                ('won-row', 'Arsenal', 'Chelsea', '1X2', 'HOME', NULL, 1.4, 0.74, 'won', 'ALTA', '2026-12-03T01:00:00.000Z', '2026-12-02T23:00:00.000Z', 'm-won', 1),
                ('low-row', 'Descartado', 'Local', '1X2', 'HOME', NULL, 1.9, 0.99, 'won', 'BAJA', '2026-12-03T04:00:00.000Z', '2026-12-03T02:00:00.000Z', 'm-low', 0),
                ('avoid-row', 'Evitado', 'Visitante', '1X2', 'AWAY', NULL, 2.1, 0.05, 'lost', 'EVITAR', '2026-12-03T05:00:00.000Z', '2026-12-03T03:00:00.000Z', 'm-avoid', 0);
        `);
        const sqlRows = queryDb.prepare(recentQuery).all('2026-12-02');
        assert.deepEqual(sqlRows.map(row => row.id), ['void-row', 'lost-row', 'won-row']);
    } finally {
        queryDb.close();
    }
});

test('/historial ofrece una imagen y el callback entrega el Excel generado en memoria', async () => {
    const generated = [];
    const harness = createHarness({
        historyRows: [],
        prematchHistoryDates: ['2026-12-02'],
        prematchHistoryRows: [{ market: 'BTTS', won_count: 1, decided_count: 2, void_count: 0, estimated_avg: 0.7 }],
        recentPrematchRows: [{
            id: 'row', match_id: 'm-row', home_team: 'Inter', away_team: 'Milan', kickoff_at: '2026-12-03T01:00:00Z',
            market: 'BTTS', selection: 'YES', odds: 1.8, probability: 0.7, conviction: 'ALTA', status: 'won'
        }],
        renderHistoryPngBuffer: async () => Buffer.from('valid-png'),
        renderHistoryXlsxBuffer: async input => { generated.push(input); return Buffer.from('valid-xlsx'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    const photo = harness.sentPhotos.at(-1);
    assert.equal(photo.options.filename, 'historial_jugadas.png');
    assert.match(photo.options.caption, /Historial prepartido/);
    assert.deepEqual(photo.options.reply_markup.inline_keyboard, [[
        { text: '◀️', callback_data: 'historial_date:2026-12-01' },
        { text: '📅 02/12/2026', callback_data: 'historial_cal:2026-12:2026-12-02' },
        { text: '▶️', callback_data: 'historial_date:2026-12-03' }
    ], [
        { text: '📥 Excel del día', callback_data: 'historial_xlsx:2026-12-02' },
        { text: '📊 Excel completo', callback_data: 'historial_xlsx_all' }
    ]]);
    assert.equal(photo.options.reply_markup.inline_keyboard.length, 2);
    assert.ok(photo.options.reply_markup.inline_keyboard.flat().every(button =>
        !/Ayer|Hoy|Todo/.test(button.text)));

    await harness.handler({ callback_query: {
        id: 'history-xlsx', data: 'historial_xlsx:2026-12-02', message: { chat: { id: 99 } }
    } });
    assert.equal(harness.sentDocuments.length, 1);
    assert.equal(harness.sentDocuments[0].options.filename, 'historial_2026-12-02.xlsx');
    assert.equal(harness.sentDocuments[0].options.caption,
        'Historial oficial (02/12/2026) · 1 jugadas EV+ (1 por partido).');
    assert.equal(harness.sentDocuments[0].document.toString(), 'valid-xlsx');
    assert.equal(generated.length, 1);
    assert.equal(generated[0].rows[0].id, 'row');
    assert.equal(generated[0].selectedDate, '2026-12-02');
    assert.equal(generated[0].summaries.length, 1);
    assert.equal(generated[0].summaries[0].market, 'BTTS');
    assert.equal(generated[0].summaries[0].estimated_avg, 0.7);
    assert.ok(harness.dbCalls.some(call => call[0] === 'callback' && call[1] === 'history-xlsx'));
});

test('historial_xlsx_all entrega el Excel completo con solo jugadas oficiales EV+', async () => {
    const generated = [];
    const harness = createHarness({
        historyRows: [],
        prematchHistoryDates: ['2026-12-02'],
        recentPrematchRows: [{
            id: 'dia1', match_id: 'm-dia1', home_team: 'Inter', away_team: 'Milan', kickoff_at: '2026-12-03T01:00:00Z',
            market: 'BTTS', selection: 'YES', odds: 1.8, probability: 0.7, conviction: 'ALTA', status: 'won'
        }, {
            id: 'dia2-oficial', match_id: 'm-dia2', home_team: 'Arsenal', away_team: 'Chelsea', kickoff_at: '2026-12-04T01:00:00Z',
            market: '1X2', selection: 'HOME', odds: 1.91, probability: 0.544, conviction: 'ALTA', status: 'won'
        }, {
            id: 'dia2-sin-valor', match_id: 'm-dia2', home_team: 'Arsenal', away_team: 'Chelsea', kickoff_at: '2026-12-04T01:00:00Z',
            market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 1.57, probability: 0.558, conviction: 'ALTA', status: 'lost'
        }],
        renderHistoryPngBuffer: async () => Buffer.from('valid-png'),
        renderHistoryXlsxBuffer: async input => { generated.push(input); return Buffer.from('valid-xlsx'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    const keyboard = harness.sentPhotos.at(-1).options.reply_markup.inline_keyboard;
    assert.deepEqual(keyboard[1], [
        { text: '📥 Excel del día', callback_data: 'historial_xlsx:2026-12-02' },
        { text: '📊 Excel completo', callback_data: 'historial_xlsx_all' }
    ]);

    await harness.handler({ callback_query: {
        id: 'history-xlsx-all', data: 'historial_xlsx_all', message: { chat: { id: 99 } }
    } });
    assert.ok(harness.dbCalls.some(call => call[0] === 'callback' && call[1] === 'history-xlsx-all'
        && call[2]?.text === 'Preparando el Excel completo'));
    assert.equal(harness.sentDocuments.length, 1);
    assert.equal(harness.sentDocuments[0].options.filename, 'historial_completo.xlsx');
    assert.equal(harness.sentDocuments[0].options.caption,
        'Historial oficial completo · 2 jugadas EV+ (1 por partido).');
    assert.equal(generated.length, 1);
    assert.equal(generated[0].allDates, true);
    assert.deepEqual(generated[0].rows.map(row => row.id), ['dia2-oficial', 'dia1']);
    assert.deepEqual(generated[0].summaries.map(row => row.market), ['1X2', 'BTTS']);
    const historyQueries = harness.dbCalls.filter(([kind]) => kind === 'query')
        .filter(([, sql]) => /SELECT id, home_team/.test(sql)).map(([, sql]) => sql);
    assert.ok(historyQueries.length >= 2);
    assert.doesNotMatch(historyQueries.at(-1), /DATE\(datetime\(kickoff_at, '-5 hours'\)\) = \?/);
    assert.match(historyQueries.at(-1), /match_id, conviction, is_primary/);
});

test('/historial_date actualiza la vista diaria y confirma el callback', async () => {
    const rendered = [];
    const harness = createHarness({
        historyRows: [],
        prematchHistoryDates: ['2026-12-04', '2026-12-03'],
        prematchHistoryRows: [{ market: '1X2', won_count: 1, decided_count: 1, void_count: 0, estimated_avg: 0.7 }],
        recentPrematchRows: [{
            id: 'yesterday', match_id: 'm-yesterday', kickoff_at: '2026-12-04T02:00:00Z', home_team: 'Local', away_team: 'Visita',
            market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.7, conviction: 'ALTA', status: 'won'
        }],
        renderHistoryPngBuffer: async input => { rendered.push(input); return Buffer.from('png'); }
    });
    await harness.handler({ callback_query: {
        id: 'history-date', data: 'historial_date:2026-12-03', message: { chat: { id: 99 }, message_id: 5 }
    } });
    assert.ok(harness.dbCalls.some(call => call[0] === 'callback' && call[1] === 'history-date'));
    assert.equal(rendered[0].selectedDate, '2026-12-03');
    const filteredQuery = harness.dbCalls.filter(([kind]) => kind === 'query')
        .find(([, sql]) => /SELECT id, home_team/.test(sql))[1];
    assert.match(filteredQuery, /DATE\(datetime\(kickoff_at, '-5 hours'\)\) = \?/);
    assert.equal(harness.sentPhotos.length, 0);
    assert.equal(harness.editedMedia.length, 1);
    assert.equal(harness.editedMedia[0].messageId, 5);
    assert.equal(harness.editedMedia[0].options.reply_markup.inline_keyboard[0][1].text, '📅 03/12/2026');
});

test('/historial usa un único selector y permite abrir el calendario, navegar meses y cambiar día', async () => {
    const rendered = [];
    const harness = createHarness({
        historyRows: [],
        now: () => Date.parse('2026-12-04T12:00:00Z'),
        prematchHistoryDates: ['2026-12-03'],
        prematchHistoryRows: [{ market: '1X2', won_count: 1, decided_count: 1, void_count: 0, estimated_avg: 0.7 }],
        recentPrematchRows: [{
            id: 'match', match_id: 'm-match', kickoff_at: '2026-12-03T20:00:00Z', home_team: 'Local', away_team: 'Visita',
            market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.7, conviction: 'ALTA', status: 'won'
        }],
        renderHistoryPngBuffer: async input => { rendered.push(input); return Buffer.from('png'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    const keyboard = harness.sentPhotos[0].options.reply_markup.inline_keyboard;
    assert.deepEqual(keyboard, [[
        { text: '◀️', callback_data: 'historial_date:2026-12-02' },
        { text: '📅 03/12/2026', callback_data: 'historial_cal:2026-12:2026-12-03' },
        { text: '▶️', callback_data: 'historial_date:2026-12-04' }
    ], [
        { text: '📥 Excel del día', callback_data: 'historial_xlsx:2026-12-03' },
        { text: '📊 Excel completo', callback_data: 'historial_xlsx_all' }
    ]]);

    await harness.handler({ callback_query: {
        id: 'open-calendar', data: 'historial_cal:2026-12:2026-12-03',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    const calendar = harness.editedMarkups.at(-1).replyMarkup.inline_keyboard;
    assert.deepEqual(calendar[1].map(button => button.text), ['Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sa', 'Do']);
    assert.ok(calendar.flat().some(button => button.callback_data === 'historial_date:2026-12-01'));
    assert.ok(calendar.flat().some(button => button.callback_data === 'historial_date:2026-12-31'));
    assert.equal(calendar.at(-1)[0].text, '↩️ Volver');
    assert.equal(harness.sentPhotos.length, 1);

    await harness.handler({ callback_query: {
        id: 'calendar-next-month', data: 'historial_cal:2027-01:2026-12-03',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    assert.match(harness.editedMarkups.at(-1).replyMarkup.inline_keyboard[0][1].text, /enero de 2027/i);

    await harness.handler({ callback_query: {
        id: 'close-calendar', data: 'historial_back:2026-12-03',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    assert.equal(harness.editedMarkups.at(-1).replyMarkup.inline_keyboard.length, 2);
    assert.equal(harness.editedMarkups.at(-1).replyMarkup.inline_keyboard[0][1].text, '📅 03/12/2026');

    await harness.handler({ callback_query: {
        id: 'select-day', data: 'historial_date:2026-12-02',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    assert.equal(rendered.at(-1).selectedDate, '2026-12-02');
    assert.equal(harness.editedMedia.length, 1);
    assert.deepEqual(harness.editedMedia[0].options.reply_markup.inline_keyboard[0], [
        { text: '◀️', callback_data: 'historial_date:2026-12-01' },
        { text: '📅 02/12/2026', callback_data: 'historial_cal:2026-12:2026-12-02' },
        { text: '▶️', callback_data: 'historial_date:2026-12-03' }
    ]);
    await harness.handler({ callback_query: {
        id: 'previous-day', data: 'historial_date:2026-12-01',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    assert.equal(rendered.at(-1).selectedDate, '2026-12-01');
    await harness.handler({ callback_query: {
        id: 'next-day', data: 'historial_date:2026-12-02',
        message: { chat: { id: 99 }, message_id: 77 }
    } });
    assert.equal(rendered.at(-1).selectedDate, '2026-12-02');
    assert.equal(harness.editedMedia.length, 3);
});

test('/historial mantiene el selector si editar la imagen falla y desactiva siguiente en hoy', async () => {
    const harness = createHarness({
        now: () => Date.parse('2026-12-04T12:00:00Z'),
        prematchHistoryDates: ['2026-12-04'],
        renderHistoryPngBuffer: async () => Buffer.from('png'),
        editMediaFailure: true
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    const buttons = harness.sentPhotos[0].options.reply_markup.inline_keyboard[0];
    assert.equal(buttons[2].text, '·');
    assert.equal(buttons[2].callback_data, 'historial_noop');
    await harness.handler({ callback_query: {
        id: 'back-day', data: 'historial_date:2026-12-03', message: { chat: { id: 99 }, message_id: 78 }
    } });
    assert.equal(harness.editedMedia.length, 0);
    assert.equal(harness.sentPhotos.length, 2);
    assert.ok(harness.logs.some(entry => entry.event === 'history_photo_edit_failed'));
});

test('/historial vuelve a texto limpio cuando el render del PNG falla', async () => {
    const harness = createHarness({
        historyRows: [],
        prematchHistoryRows: [{ market: 'DNB', won_count: 0, decided_count: 0, void_count: 1, estimated_avg: null }],
        recentPrematchRows: [{
            id: 'dnb-void', match_id: 'm-dnb', kickoff_at: '2026-12-03T01:00:00Z', home_team: 'Almería', away_team: 'Eibar',
            market: 'DNB', selection: 'HOME', line: null, odds: 2.05, probability: 0.51, conviction: 'MEDIA', status: 'void'
        }],
        renderHistoryPngBuffer: async () => { throw new Error('render failed'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(harness.sentPhotos.length, 0);
    assert.match(harness.sent.at(-1).text, /Sin empate: 1 devuelta por empate/);
    const pngFailure = harness.logs.find(entry => entry.event === 'history_png_failed');
    assert.equal(pngFailure.error, 'render failed');
    assert.match(pngFailure.stack, /render failed/);
    assertHumanText(harness.sent.at(-1).text);
});

test('/historial explica claramente los mercados con todas las jugadas devueltas', async () => {
    let reportInput;
    const harness = createHarness({
        historyRows: [],
        prematchHistoryRows: [{
            market: 'DNB',
            won_count: 0,
            decided_count: 0,
            void_count: 1,
            estimated_avg: null
        }, {
            market: 'BTTS',
            won_count: 0,
            decided_count: 0,
            void_count: 2,
            estimated_avg: null
        }],
        recentPrematchRows: [{
            id: 'dnb-void', match_id: 'm-dnb', kickoff_at: '2026-12-03T01:00:00Z', home_team: 'Almería', away_team: 'Eibar',
            market: 'DNB', selection: 'HOME', line: null, odds: 2.05, probability: 0.51, conviction: 'MEDIA', status: 'void'
        }, {
            id: 'btts-void-1', match_id: 'm-btts-1', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Inter', away_team: 'Milan',
            market: 'BTTS', selection: 'YES', line: null, odds: 1.8, probability: 0.7, conviction: 'ALTA', status: 'void'
        }, {
            id: 'btts-void-2', match_id: 'm-btts-2', kickoff_at: '2026-12-02T22:00:00Z', home_team: 'Arsenal', away_team: 'Chelsea',
            market: 'BTTS', selection: 'YES', line: null, odds: 1.85, probability: 0.65, conviction: 'ALTA', status: 'void'
        }],
        renderHistoryPngBuffer: async input => { reportInput = input; return Buffer.from('png'); }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(harness.sentPhotos.length, 1);
    assert.deepEqual(reportInput.summaries.map(row => row.market), ['DNB', 'BTTS']);
});

test('/top y /tickets delegan el guardado prematch sin esperar la escritura', async () => {
    const calls = [];
    const harness = createHarness({
        persistPrematchPredictions: async analyzed => {
            calls.push(analyzed);
            return new Promise(() => {});
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/top' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].every(item => item.verdict.mode === 'prematch'));
    assert.ok(calls[0].length > 0);

    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].every(item => item.verdict.mode === 'prematch'));
});

test('el guardado de /tickets registra éxito y error con eventos estructurados', async () => {
    const saved = createHarness({
        persistPrematchPredictions: async () => ({ inserted: 7 })
    });
    await saved.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(saved.logs.some(entry => entry.event === 'prematch_saved' && entry.count === 7));

    const failed = createHarness({
        persistPrematchPredictions: async () => { throw new Error('write unavailable'); }
    });
    await failed.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(failed.logs.some(entry => entry.event === 'prematch_save_failed'
        && entry.error === 'write unavailable'));
});

test('/historial vuelve a liquidar pendientes en consultas consecutivas', async () => {
    const calls = [];
    const harness = createHarness({
        openPrematchCount: 2,
        prematchHistoryRows: [{
            market: '1X2', won_count: 1, decided_count: 1, void_count: 0, estimated_avg: 0.7
        }],
        settlePrematchPredictions: async (_connection, options) => {
            calls.push(options);
            return { checked_matches: 1, settled: 2, deferred: 0, errors: 0 };
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].minAgeMs, 150 * 60 * 1000);
    assert.equal(calls[0].maxMatches, 100);
    assert.equal(calls[0].timeoutMs, 9000);
    assert.equal(calls[0].concurrency, 5);
    assert.equal(harness.sentPhotos.length, 2);
    assert.match(harness.sentPhotos.at(-1).options.caption, /Historial prepartido/);
});

test('/historial no queda bloqueado si la liquidación automática supera el timeout', async () => {
    const harness = createHarness({
        openPrematchCount: 1,
        historySettlementTimeoutMs: 15,
        settlePrematchPredictions: async () => new Promise(() => {})
    });
    const startedAt = Date.now();
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.ok(Date.now() - startedAt < 500);
    assert.ok(harness.logs.some(entry => entry.event === 'prematch_settlement_timeout'));
    assert.match(harness.sentPhotos.at(-1).options.caption, /Historial prepartido/);
});

test('/historial también aplica el timeout a la consulta de pendientes', async () => {
    const harness = createHarness({
        neverResolveOpenPrematchCount: true,
        historySettlementTimeoutMs: 15
    });
    const startedAt = Date.now();
    await harness.handler({ message: { chat: { id: 99 }, text: '/historial' } });
    assert.ok(Date.now() - startedAt < 500);
    assert.ok(harness.logs.some(entry => entry.event === 'prematch_settlement_timeout'));
    assert.match(harness.sentPhotos.at(-1).options.caption, /Historial prepartido/);
});

test('callback acknowledgement is sent before scoreboard or analysis work', async () => {
    const harness = createHarness();
    await harness.handler({
        callback_query: {
            id: 'cb-immediate',
            data: 'm:eng.1:401',
            message: { chat: { id: 99 } }
        }
    });
    const ackIndex = harness.events.indexOf('callbackAck');
    assert.ok(ackIndex >= 0);
    assert.ok(ackIndex < harness.events.indexOf('scoreboard'));
    assert.ok(harness.events.indexOf('scoreboard') < harness.events.indexOf('analysis'));
});

test('top stays bounded by four concurrent analyses and returns on its timeout', async () => {
    const fixtures = Array.from({ length: 10 }, (_, index) =>
        fixture(600 + index, `Home ${index}`, `Away ${index}`));
    const bounded = createHarness({ fixtures, analysisDelayMs: 8 });
    await bounded.handler({ message: { chat: { id: 99 }, text: '/top' } });
    assert.ok(bounded.maxConcurrentAnalysis() <= 4);

    const timed = createHarness({ fixtures, neverResolveAnalysis: true, topTimeoutMs: 15 });
    const started = Date.now();
    await timed.handler({ message: { chat: { id: 99 }, text: '/top' } });
    assert.ok(Date.now() - started < 1000);
    assert.match(timed.sent.at(-1).text, /límite de tiempo/);
    assertHumanText(timed.sent.at(-1).text);
});

test('top falls back to probability without odds and fits at most ten matches', async () => {
    const fixtures = Array.from({ length: 12 }, (_, index) =>
        fixture(600 + index, `Home ${index}`, `Away ${index}`));
    fixtures[2] = {
        ...fixtures[2],
        esEnVivo: true,
        estado: '37′',
        local: { ...fixtures[2].local, goles: 1 },
        visitante: { ...fixtures[2].visitante, goles: 0 }
    };
    const harness = createHarness({
        fixtures,
        topPickOverrides: {
            '600': [{ market_key: 'OVER_UNDER', selection: 'OVER', line: 1.5, probability: 0.99, conviction: 'ALTA' }],
            '601': [{ market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.7, conviction: 'ALTA' }]
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/top' } });
    const result = harness.sent.at(-1);
    const rows = result.text.split('\n').slice(1);
    assert.equal(rows.length, 10);
    assert.match(rows[0], /^• 10:00 · <b>Home 0 vs Away 0<\/b>/);
    assert.match(rows[0], /Más de 1\.5 goles/);
    assert.match(rows[1], /Más de 2\.5 goles/);
    assert.match(result.text, /En vivo · minuto 37 · marcador 1-0/);
    assert.equal(result.options.reply_markup.inline_keyboard.length, 10);
    assert.deepEqual(result.options.reply_markup.inline_keyboard[0][0], {
        text: 'Home 0 vs Away 0',
        callback_data: 'm:eng.1:600'
    });
    for (const [index, [button]] of result.options.reply_markup.inline_keyboard.entries()) {
        assert.match(button.text, /Home \d+ vs Away \d+/);
        assert.ok(Array.from(button.text).length <= 42);
        assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64);
        assert.match(result.text.split('\n')[index + 1], new RegExp(button.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        assert.notEqual(button.text, 'Ver análisis');
    }
    assertHumanText(result.text);
});

test('menu contains exactly the seven requested visible commands', async () => {
    assert.deepEqual(TELEGRAM_COMMANDS, [
        { command: 'hoy', description: 'Partidos de hoy' },
        { command: 'vivo', description: 'Partidos jugándose ahora' },
        { command: 'top', description: 'Mejores jugadas de hoy' },
        { command: 'tickets', description: 'Armar tickets combinados de hoy' },
        { command: 'combinada', description: 'Combinada del día desde las jugadas guardadas' },
        { command: 'historial', description: 'Cómo vienen los aciertos' },
        { command: 'ayuda', description: 'Cómo usar el bot' }
    ]);
    assert.equal(new Set(TELEGRAM_COMMANDS.map(item => item.command)).size, 7);
});

test('help and start stay within five clean lines while compatibility aliases still work', async () => {
    const harness = createHarness({ historyRows: [] });
    await harness.handler({ message: { chat: { id: 99 }, text: '/ayuda' } });
    const help = harness.sent.at(-1).text;
    assert.equal(help.split('\n').length, 5);
    assert.match(help, /\/tickets — Tickets combinados de hoy/);
    assertHumanText(help);
    await harness.handler({ message: { chat: { id: 99 }, text: '/start' } });
    assert.equal(harness.sent.at(-1).text, help);
    await harness.handler({ message: { chat: { id: 99 }, text: '/partidos' } });
    assert.match(harness.sent.at(-1).text, /Partidos de hoy/);
    await harness.handler({ message: { chat: { id: 99 }, text: '/rendimiento' } });
    assert.equal(harness.sentPhotos.length, 1);
    assert.equal(harness.sentPhotos[0].options.reply_markup.inline_keyboard.length, 2);
});

test('/tickets arma tickets combinados con cuota verificada y botones sin duplicar', async () => {
    const harness = createHarness({
        topPickOverrides: {
            '401': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.85 }],
            '402': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.10 }],
            '404': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.90 }]
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.equal(harness.sent[0].text, 'Armando tickets con las mejores jugadas de hoy...');
    const message = harness.sent.at(-1);
    assert.match(message.text, /Tickets de hoy/);
    assert.match(message.text, /Conservador/);
    assert.match(message.text, /Cuota alta/);
    assert.match(message.text, /Cuota total \d+\.\d{2}/);
    assert.match(message.text, /Probabilidad combinada \d+%/);
    assert.match(message.text, /10:00/);
    assert.match(message.text, /Gana Chelsea/);
    assertHumanText(message.text);

    const buttons = message.options.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.length >= 2);
    const callbackIds = buttons.map(button => button.callback_data);
    assert.equal(new Set(callbackIds).size, callbackIds.length, 'botones duplicados');
    for (const button of buttons) {
        assert.ok(Array.from(button.text).length <= 42);
        assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64);
        assert.match(button.callback_data, /^m:/);
    }
});

test('/tickets conserva los partidos válidos si un análisis individual falla', async () => {
    const harness = createHarness({
        analysisErrors: ['402'],
        topPickOverrides: {
            '401': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.85 }],
            '402': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.10 }],
            '404': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.90 }]
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    const result = harness.sent.at(-1);
    assert.match(result.text, /Tickets de hoy/);
    assert.match(result.text, /Gana Chelsea/);
    assert.ok(!result.text.includes('Gana Manchester City'));
    assert.ok(harness.logs.some(entry => entry.event === 'telegram_tickets_match_failed'
        && entry.match_id === '402'));
    const funnel = harness.logs.find(entry => entry.event === 'tickets_funnel');
    assert.equal(funnel.analysis_failed_count, 1);
});

test('/tickets conserva los partidos válidos cuando una consulta de cuotas se cuelga', async () => {
    const harness = createHarness({
        neverResolveMatches: ['402'],
        matchAnalysisTimeoutMs: 10,
        topPickOverrides: {
            '401': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.85 }],
            '402': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.10 }],
            '404': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.90 }]
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.match(harness.sent.at(-1).text, /Tickets de hoy/);
    const funnel = harness.logs.find(entry => entry.event === 'tickets_funnel');
    assert.equal(funnel.analysis_failed_count, 1);
});

test('/tickets logs the full unexpected command error and replies with its fallback', async () => {
    const harness = createHarness({ sendMessageErrorOnce: new Error('telegram transport failed') });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    const failure = harness.logs.find(entry => entry.event === 'tickets_command_failed');
    assert.equal(failure.error, 'telegram transport failed');
    assert.match(failure.stack, /telegram transport failed/);
    assert.equal(harness.sent.at(-1).text, 'No pude completar esa consulta. Intentá nuevamente en unos minutos.');
});

test('/tickets prefiltra 5Dollar sin cuota verificada antes de analizar y analiza máximo 18 en orden', async () => {
    const fixtures = Array.from({ length: 22 }, (_, index) => fixture(
        700 + index,
        'Home ' + index,
        'Away ' + index,
        { fecha: new Date(Date.parse('2026-12-04T12:00:00Z') + index * 60_000) }
    ));
    const catalog = fixtures.map((item, index) => ({
        id: 'fd-' + item.id,
        kickoff_utc: item.fecha.toISOString(),
        status: 'scheduled',
        teams: { home: { name: item.local.nombre }, away: { name: item.visitante.nombre } },
        verifiedOdds: index !== 1 && index !== 20
    }));
    const topPickOverrides = Object.fromEntries(fixtures.map(item => [String(item.id), [{
        market_key: '1X2', selection: 'HOME', probability: 0.75,
        conviction: 'ALTA', market_odds: 1.8
    }]]));
    const harness = createHarness({
        fixtures,
        fiveDollarFixtures: catalog,
        analysisDelayMs: 5,
        topPickOverrides
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.equal(harness.analyzed.length, 18);
    assert.deepEqual(harness.analyzed.map(item => item.matchId),
        ['700', ...Array.from({ length: 17 }, (_, i) => String(702 + i))]);
    assert.ok(harness.maxConcurrentAnalysis() <= 5);
    assert.equal(harness.maxConcurrentAnalysis(), 5);
    assert.ok(harness.events.indexOf('fiveDollarCatalog') < harness.events.indexOf('scoreboard'));
    assert.ok(harness.events.indexOf('scoreboard') < harness.events.indexOf('analysis'));
    const stageNames = harness.logs.filter(item => item.event === 'tickets_stage').map(item => item.stage);
    assert.deepEqual(stageNames, ['catalog_ok', 'analysis_ok', 'sent']);
});

test('/tickets devuelve tickets parciales cuando vence el presupuesto global', async () => {
    const harness = createHarness({
        neverResolveMatches: ['402'],
        ticketsBudgetMs: 30,
        topPickOverrides: {
            '401': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.85 }],
            '402': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.10 }],
            '404': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA', market_odds: 1.90 }]
        }
    });
    const started = Date.now();
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.ok(Date.now() - started < 500);
    assert.match(harness.sent.at(-1).text, /Tickets de hoy/);
    assert.match(harness.sent.at(-1).text, /resultados parciales/);
});

test('/tickets responde aunque el catálogo no termine de cargar', async () => {
    const harness = createHarness({
        neverResolveCatalog: true,
        ticketsCatalogTimeoutMs: 100,
        ticketsResponseTimeoutMs: 20
    });
    const started = Date.now();
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.ok(Date.now() - started < 500);
    assert.equal(harness.sent.at(-1).text, 'Hoy no hay suficientes jugadas fuertes con cuota verificada para armar tickets seguros.');
    assert.ok(harness.logs.some(item => item.event === 'tickets_stage' && item.stage === 'sent'));
});

test('/tickets responde claro cuando no hay jugadas con cuota verificada', async () => {
    const harness = createHarness({
        topPickOverrides: {
            '401': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA' }],
            '402': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA' }],
            '404': [{ market_key: '1X2', selection: 'HOME', probability: 0.75, conviction: 'ALTA' }]
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    assert.equal(harness.sent[0].text, 'Armando tickets con las mejores jugadas de hoy...');
    assert.equal(harness.sent.at(-1).text, 'Hoy no hay suficientes jugadas fuertes con cuota verificada para armar tickets seguros.');
    const funnel = harness.logs.filter(item => item.event === 'tickets_funnel');
    assert.equal(funnel.length, 1);
    assert.deepEqual({
        prematch_total: funnel[0].prematch_total,
        complete_count: funnel[0].complete_count,
        five_dollar_key_present: funnel[0].five_dollar_key_present,
        five_dollar_fixtures_count: funnel[0].five_dollar_fixtures_count,
        five_dollar_matched_count: funnel[0].five_dollar_matched_count,
        legs_with_odds_count: funnel[0].legs_with_odds_count,
        tickets_built_count: funnel[0].tickets_built_count
    }, {
        prematch_total: 3,
        complete_count: 3,
        five_dollar_key_present: true,
        five_dollar_fixtures_count: 0,
        five_dollar_matched_count: 0,
        legs_with_odds_count: 0,
        tickets_built_count: 0
    });
});

test('/tickets funnel counts the 5Dollar catalog and successful name matches', async () => {
    const harness = createHarness({
        fiveDollarKey: true,
        analysisDiagnostics: {
            '401': { fixtures_count: 8, fixture_matched: true },
            '402': { fixtures_count: 8, fixture_matched: false },
            '404': { fixtures_count: 8, fixture_matched: true }
        }
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/tickets' } });
    const funnel = harness.logs.filter(item => item.event === 'tickets_funnel');
    assert.equal(funnel.length, 1);
    assert.equal(funnel[0].five_dollar_key_present, true);
    assert.equal(funnel[0].five_dollar_fixtures_count, 8);
    assert.equal(funnel[0].five_dollar_matched_count, 2);
    assert.equal(funnel[0].prematch_total, 3);
});

test('empty live scoreboard and unmatched free text get clear responses', async () => {
    const harness = createHarness({ fixtures: [] });
    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    assert.equal(harness.sent.at(-1).text, 'No hay partidos en vivo ahora mismo.');
    await harness.handler({ message: { chat: { id: 99 }, text: 'River Plate' } });
    assert.equal(harness.sent.at(-1).text, 'No encontré partidos de ese equipo hoy en las ligas monitoreadas.');
    assertHumanText(harness.sent.at(-1).text);
});

test('today list orders local kickoff times and labels missing times honestly', async () => {
    const fixtures = [
        fixture(701, 'Later', 'Away', { fecha: new Date('2026-04-04T20:00:00Z') }),
        fixture(702, 'Earlier', 'Away', { fecha: new Date('2026-04-04T15:00:00Z') }),
        fixture(703, 'No time', 'Away', { fecha: new Date(Number.NaN) })
    ];
    const harness = createHarness({ fixtures });
    await harness.handler({ message: { chat: { id: 99 }, text: '/hoy' } });
    const buttons = harness.sent[0].options.reply_markup.inline_keyboard.flat()
        .map(button => button.text);
    assert.deepEqual(buttons, [
        '10:00 · Earlier vs Away',
        '15:00 · Later vs Away',
        '— · No time vs Away'
    ]);
    assert.doesNotMatch(harness.sent[0].text, /Earlier|Later|No time/);
});

test('fixture lists use canonical competition names and callback slugs, hiding zero red cards', async () => {
    const fixtures = [
        fixture(801, 'Bayer Leverkusen', 'RB Leipzig', {
            ligaId: 'ger.dfb_pokal',
            ligaNombre: 'German Cup',
            esEnVivo: true,
            estado: '45′'
        }),
        fixture(802, 'Ceuta', 'Cádiz', {
            ligaId: 'esp.copa_del_rey',
            ligaNombre: 'Spanish Copa del Rey',
            esEnVivo: true,
            estado: '30′'
        })
    ];
    const harness = createHarness({ fixtures });
    await harness.handler({ message: { chat: { id: 99 }, text: '/hoy' } });
    const todayMessage = harness.sent.at(-1);
    assert.match(todayMessage.text, /Partidos de hoy/);
    assert.doesNotMatch(todayMessage.text, /Bayer|Leverkusen|German Cup|Round Of 16|Second Round/);
    assert.equal(todayMessage.options.reply_markup.inline_keyboard[0][0].text, "45' · Bayer Leverkusen 0-0 RB Leipzig");
    assert.equal(todayMessage.options.reply_markup.inline_keyboard[0][0].callback_data, 'm:ger.dfb_pokal:801');

    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    const liveMessage = harness.sent.at(-1);
    assert.doesNotMatch(liveMessage.text, /Bayer|Leverkusen|German Cup|Sin expulsiones/i);
    assert.equal(liveMessage.options.reply_markup.inline_keyboard[0][0].callback_data, 'm:ger.dfb_pokal:801');
});

test('fixture lists paginate by editing one message and omit oversized callback payloads', async () => {
    const manyFixtures = Array.from({ length: 25 }, (_, index) =>
        fixture(500 + index, `Local ${index}`, `Visita ${index}`));
    manyFixtures[0].ligaId = `eng.${'x'.repeat(70)}`;
    manyFixtures[0].ligaNombre = '2026-27-english-premier-league';
    const harness = createHarness({ fixtures: manyFixtures });
    await harness.handler({ message: { chat: { id: 99 }, text: '/hoy' } });
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0].text, /página 1 de 3/);
    assert.doesNotMatch(harness.sent[0].text, /Local 1|English Premier League/);
    assert.deepEqual(harness.sent[0].options.reply_markup.inline_keyboard.at(-1), [
        { text: 'Siguiente', callback_data: 'p:today:2' }
    ]);
    const firstPageId = harness.sent[0].messageId;
    await harness.handler({
        callback_query: {
            id: 'next-page',
            data: 'p:today:2',
            message: {
                chat: { id: 99 },
                message_id: firstPageId,
                reply_markup: harness.sent[0].options.reply_markup
            }
        }
    });
    assert.equal(harness.edited.length, 1);
    assert.equal(harness.edited[0].messageId, firstPageId);
    assert.match(harness.edited[0].text, /página 2 de 3/);
    assert.deepEqual(harness.edited[0].options.reply_markup.inline_keyboard.at(-1), [
        { text: 'Anterior', callback_data: 'p:today:1' },
        { text: 'Siguiente', callback_data: 'p:today:3' }
    ]);
    for (const message of [...harness.sent, ...harness.edited]) {
        assert.ok(message.text.length <= 4096);
        assert.ok(message.options.reply_markup.inline_keyboard.length <= 13);
        for (const button of allButtons([message])) {
            assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64);
            assert.ok(Array.from(button.text).length <= 42);
            assert.notEqual(button.text, 'Ver análisis');
        }
        assertHumanText(message.text);
    }
    assert.equal(harness.sent[0].options.reply_markup.inline_keyboard.length, 12);
});

test('live fixture pagination edits the original message and retains the total count', async () => {
    const fixtures = Array.from({ length: 13 }, (_, index) =>
        fixture(900 + index, `Home ${index}`, `Away ${index}`, {
            esEnVivo: true,
            estado: '42′',
            local: { id: `h-${index}`, nombre: `Home ${index}`, goles: 1, rojas: 0 },
            visitante: { id: `a-${index}`, nombre: `Away ${index}`, goles: 0, rojas: 0 }
        }));
    const harness = createHarness({ fixtures });
    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    const original = harness.sent[0];
    assert.match(original.text, /Partidos en vivo · página 1 de 2 \(13\)/);
    assert.deepEqual(original.options.reply_markup.inline_keyboard.at(-1), [
        { text: 'Siguiente', callback_data: 'p:live:2' },
        { text: '🔄 Actualizar', callback_data: 'v:1' }
    ]);

    await harness.handler({
        callback_query: {
            id: 'next-live-page',
            data: 'p:live:2',
            message: {
                chat: { id: 99 },
                message_id: original.messageId,
                reply_markup: original.options.reply_markup
            }
        }
    });
    assert.equal(harness.edited[0].messageId, original.messageId);
    assert.match(harness.edited[0].text, /Partidos en vivo · página 2 de 2 \(13\)/);
    assert.deepEqual(harness.edited[0].options.reply_markup.inline_keyboard.at(-1), [
        { text: 'Anterior', callback_data: 'p:live:1' },
        { text: '🔄 Actualizar', callback_data: 'v:2' }
    ]);
});

test('/vivo and its refresh button bypass the prematch scoreboard cache', async () => {
    const harness = createHarness();
    await harness.handler({ message: { chat: { id: 99 }, text: '/hoy' } });
    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    assert.equal(harness.scoreboardCalls.length, 2);
    assert.equal(harness.scoreboardCalls[0].options, undefined);
    assert.deepEqual(harness.scoreboardCalls[1].options, { bypassCache: true });
    const liveMessage = harness.sent.at(-1);
    assert.deepEqual(liveMessage.options.reply_markup.inline_keyboard.at(-1), [
        { text: '🔄 Actualizar', callback_data: 'v:1' }
    ]);

    await harness.handler({
        callback_query: {
            id: 'refresh-live-list',
            data: 'v:1',
            message: {
                chat: { id: 99 },
                message_id: liveMessage.messageId,
                reply_markup: liveMessage.options.reply_markup
            }
        }
    });
    assert.deepEqual(harness.scoreboardCalls.at(-1).options, { bypassCache: true });
    assert.equal(harness.edited.at(-1).messageId, liveMessage.messageId);
});

test('5Dollar live feed overrides stale ESPN score and minute on /vivo', async () => {
    const kickoff = new Date('2026-04-04T15:00:00Z');
    const staleEspnFixture = fixture(403, 'Arsenal', 'Liverpool', {
        esEnVivo: true,
        estado: '68′',
        fecha: kickoff,
        local: { id: 'h-403', nombre: 'Arsenal', goles: 0, rojas: 0 },
        visitante: { id: 'a-403', nombre: 'Liverpool', goles: 1, rojas: 0 }
    });
    const fiveDollarFixture = {
        id: 'fd-403',
        kickoff_ts: kickoff.getTime() / 1000,
        status: 'in_play',
        minute: 76,
        score: { home: 1, away: 1 },
        teams: { home: { name: 'Arsenal' }, away: { name: 'Liverpool' } }
    };
    const harness = createHarness({
        fixtures: [staleEspnFixture],
        fiveDollarKey: true,
        fiveDollarFixtures: [fiveDollarFixture]
    });
    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].text,
        "76' · Arsenal 1-1 Liverpool");
    assert.deepEqual(harness.fiveDollarCalls[0], { soloEnVivo: true, opts: {} });
});

test('live analysis refresh bypasses caches and acknowledges unchanged Telegram edits cleanly', async () => {
    const harness = createHarness({ editNotModified: true });
    await harness.handler({
        callback_query: {
            id: 'refresh-no-change',
            data: 'r:eng.1:403',
            message: { chat: { id: 99 }, message_id: 44, text: 'previous rendered text' }
        }
    });
    assert.equal(harness.analyzed.at(-1).bypassCache, true);
    assert.ok(harness.dbCalls.some(call =>
        call[0] === 'callback' && call[1] === 'refresh-no-change'
        && call[2]?.text === 'Sin cambios todavía'));
    assert.ok(allButtons(harness.sent).every(button =>
        Buffer.byteLength(button.callback_data, 'utf8') <= 64));
});

test('free-text search with multiple team matches returns inline choices', async () => {
    const harness = createHarness();
    await harness.handler({ message: { chat: { id: 99 }, text: 'Manchester' } });
    const sent = harness.sent.at(-1);
    assert.match(sent.text, /Encontré varios partidos/);
    assert.doesNotMatch(sent.text, /Manchester|Chelsea/);
    assert.match(sent.options.reply_markup.inline_keyboard[0][0].text, /^10:00 · Manchester City vs Manchester Uni…$/);
    assert.equal(sent.options.reply_markup.inline_keyboard[1][0].text, '10:00 · Manchester United vs Everton');
    assert.deepEqual(harness.analyzed, []);
});

test('formatter escapes HTML and explicitly advises when there is no clear pick', () => {
    const text = formatVerdict({
        mode: 'prematch',
        data_quality: 'minimal',
        match: { home: '<Chelsea & Co>', away: 'Palace', league: 'Liga <1>', kickoff: null },
        expected_goals: { home: 1.2, away: 0.8 },
        top_picks: [],
        reasons: ['Forma <reciente> & datos limitados']
    });
    assert.match(text, /&lt;Chelsea &amp; Co&gt;/);
    assert.match(text, /&lt;1&gt;/);
    assert.match(text, /Sin jugada clara en este partido — mejor no entrar/);
    assertHumanText(text);
    assert.ok(!text.includes('<Chelsea'));
    assert.ok(text.length <= 4096);
});

test('data warnings precede recommendations and empty avoid sections are omitted', () => {
    const partial = verdict({ matchId: '401' });
    partial.data_quality = 'partial';
    partial.markets = {};
    partial.reasons = ['No hay datos de enfrentamientos directos.', 'Faltan datos recientes de la tabla.'];
    const text = formatVerdict(partial);
    assert.ok(text.indexOf('⚠️') < text.indexOf('<b>Jugadas recomendadas</b>'));
    assert.doesNotMatch(text, /<b>Mejor evitar<\/b>|<b>Por qué<\/b>|No hay datos/i);

    const noRedCards = verdict({ matchId: '403' });
    noRedCards.match.stats.redCardsHome = 0;
    noRedCards.match.stats.redCardsAway = 0;
    assert.doesNotMatch(formatVerdict(noRedCards), /sin expulsiones/i);
});

test('formatter displays real opening prices and discarded market warnings', () => {
    const text = formatVerdict({
        mode: 'prematch',
        data_quality: 'complete',
        match: { home: { name: 'Chelsea' }, away: { name: 'Palace' }, league: 'Premier League' },
        expected_goals: { home: 1.8, away: 0.9 },
        available_market_odds: { H: 1.63, D: 4.1, A: 5.2 },
        top_picks: [{
            market_key: '1X2',
            selection: 'HOME',
            probability: 0.64,
            conviction: 'ALTA'
        }],
        markets: {
            '1X2': {
                HOME: { market_key: '1X2', selection: 'HOME', conviction: 'ALTA', probability: 0.64 },
                DRAW: { market_key: '1X2', selection: 'DRAW', conviction: 'DESCARTAR', probability: 0.21 },
                AWAY: { market_key: '1X2', selection: 'AWAY', conviction: 'DESCARTAR', probability: 0.15 }
            }
        },
        reasons: ['Chelsea suma respaldo de tabla y goles esperados 1.80-0.90.']
    });
    assert.match(text, /cuota 1\.63/);
    assert.match(text, /Mejor evitar/);
    assert.match(text, /Empate/);
    assertHumanText(text);
});

test('formatter translates table, form, head-to-head and all market selections into plain Spanish', () => {
    const context = verdict({ matchId: '401' });
    const text = formatVerdict({
        ...context,
        top_picks: [
            { market_key: '1X2', selection: 'HOME', probability: 0.67, conviction: 'ALTA' },
            { market_key: 'DOUBLE_CHANCE', selection: '1X', probability: 0.81, conviction: 'ALTA' },
            { market_key: 'DNB', selection: 'HOME', probability: 0.73, conviction: 'MEDIA' },
            { market_key: 'BTTS', selection: 'YES', probability: 0.66, conviction: 'MEDIA' },
            { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.65, conviction: 'MEDIA' }
        ],
        markets: {}
    });
    assert.match(text, /Chelsea gana o empata/);
    assert.equal((text.match(/Chelsea gana o empata/g) || []).length, 1);
    assert.doesNotMatch(text, /Gana Chelsea|si empatan se devuelve/);
    assert.match(text, /Ambos equipos anotan/);
    assert.match(text, /Más de 2\.5 goles/);
    assert.match(text, /En la tabla, Chelsea está en el puesto 11/);
    assert.match(text, /En sus últimos 5 partidos en casa/);
    assert.match(text, /En los últimos 5 cruces/);
    assertHumanText(text);
});

test('formatter colapsa variantes direccionales según convicción, ventaja y probabilidad', () => {
    const picks = [
        { market_key: '1X2', selection: 'HOME', probability: 0.95, edge: 0.10, conviction: 'ALTA' },
        { market_key: 'DNB', selection: 'HOME', probability: 0.80, edge: 0.30, conviction: 'ALTA' },
        { market_key: 'DOUBLE_CHANCE', selection: '1X', probability: 0.99, edge: 0.90, conviction: 'MEDIA' },
        { market_key: '1X2', selection: 'AWAY', probability: 0.90, edge: 0.25, conviction: 'ALTA' },
        { market_key: 'DNB', selection: 'AWAY', probability: 0.60, edge: 0.15, conviction: 'ALTA' },
        { market_key: 'DOUBLE_CHANCE', selection: 'X2', probability: 0.80, edge: 0.40, conviction: 'ALTA' },
        { market_key: 'BTTS', selection: 'YES', probability: 0.66, conviction: 'ALTA' },
        { market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.65, conviction: 'MEDIA' }
    ];
    const text = formatVerdict({
        mode: 'prematch',
        data_quality: 'complete',
        match: { home: 'Chelsea', away: 'Crystal Palace', league: 'Premier League' },
        expected_goals: { home: 1.8, away: 0.9 },
        top_picks: picks,
        markets: {},
        reasons: []
    });
    assert.match(text, /Gana Chelsea \(si empatan se devuelve\) · 80%/);
    assert.match(text, /Crystal Palace gana o empata · 80%/);
    assert.equal((text.match(/Chelsea gana o empata|Gana Chelsea/g) || []).length, 1);
    assert.equal((text.match(/Crystal Palace gana o empata|Gana Crystal Palace/g) || []).length, 1);
    assert.match(text, /Ambos equipos anotan/);
    assert.match(text, /Más de 2\.5 goles/);
    assert.doesNotMatch(text, /95%|90%|99%/);
});

test('formatter uses LA_TIMEZONE and renders expected goals once with the total', () => {
    const previousTimezone = process.env.LA_TIMEZONE;
    process.env.LA_TIMEZONE = 'America/Lima';
    try {
        const text = formatVerdict({
            mode: 'prematch',
            data_quality: 'complete',
            match: {
                home: 'Chelsea',
                away: 'Crystal Palace',
                league: 'Premier League',
                kickoff: '2026-12-02T19:30:00Z'
            },
            expected_goals: { home: 2.2, away: 1.3 },
            top_picks: [],
            reasons: ['H2H (5 cruces). Goles esperados: λ 2.20-1.30 (total 3.50).']
        });
        assert.match(text, /PREVIA · 2\/12, 14:30/);
        assert.doesNotMatch(text, /UTC/);
        assert.match(text, /PREVIA · 2\/12, 14:30/);
        assert.doesNotMatch(text, /Goles esperados|λ/);
        assertHumanText(text);
    } finally {
        if (previousTimezone === undefined) delete process.env.LA_TIMEZONE;
        else process.env.LA_TIMEZONE = previousTimezone;
    }
});

test('league slugs with consecutive hyphens render as readable names', () => {
    assert.equal(humanLeagueName('playoffs---semifinals'), 'Playoffs — Semifinals');
    assert.equal(humanLeagueName('2026-27-laliga'), 'LaLiga');
});

test('live analysis and alert explain current and unavailable match statistics honestly', () => {
    const liveVerdict = verdict({ matchId: '403' });
    liveVerdict.match.stats.deltas = {
        delta_sot_home_10: 2,
        delta_sot_away_10: 1,
        delta_dangerous_attacks_home_10: 8,
        delta_dangerous_attacks_away_10: 3
    };
    const rendered = formatVerdict(liveVerdict);
    const why = rendered.split('<b>Por qué</b>\n')[1].split('\n\n<b>Mejor evitar</b>')[0];
    assert.equal((why.match(/•/g) || []).length, 6);
    assert.match(why, /Marcador al 37': Arsenal 1-0 Liverpool/);
    assert.match(why, /Tiros: 11 a 5 \(al arco: 4 a 1\)/);
    assert.match(why, /Posesión: 62% vs 38% · Córners: 4 a 2/);
    assert.match(why, /Ataques peligrosos: 29 a 12/);
    assert.match(why, /Últimos 10 min: Tiros al arco 2 a 1 · Ataques peligrosos 8 a 3/);
    assert.doesNotMatch(why, /Faltas:/);
    assertHumanText(rendered);

    const alert = formatLiveAlert({
        market_key: 'OVER_UNDER',
        selection: 'OVER',
        line: 2.5,
        p_model: 0.72,
        minute: 37,
        score_home: 1,
        score_away: 0,
        context_json: JSON.stringify({
            home_team: 'Arsenal',
            away_team: 'Liverpool',
            league_name: '2026-27-english-premier-league',
            sot_home: 4,
            sot_away: 1,
            dangerous_attacks_home: 29,
            dangerous_attacks_away: 12,
            red_cards_home: 0,
            red_cards_away: 1
        })
    }, { dryRun: true });
    assert.match(alert, /<b>\[Modo prueba\]<\/b>/);
    assert.match(alert, /Ataques peligrosos: 29 a 12/);
    assertHumanText(alert);
});

test('avoid list never contradicts away or over recommendations', () => {
    const discardedAway = { market_key: '1X2', selection: 'AWAY', probability: 0.2, conviction: 'DESCARTAR' };
    const discardedDraw = { market_key: '1X2', selection: 'DRAW', probability: 0.3, conviction: 'DESCARTAR' };
    const discardedOver = { market_key: 'OVER_UNDER', selection: 'OVER', line: 3.5, probability: 0.4, conviction: 'DESCARTAR' };
    const discardedUnder = { market_key: 'OVER_UNDER', selection: 'UNDER', line: 3.5, probability: 0.4, conviction: 'DESCARTAR' };
    for (const recommendation of [
        { market_key: 'DNB', selection: 'AWAY', probability: 0.72, conviction: 'ALTA' },
        { market_key: 'DOUBLE_CHANCE', selection: 'X2', probability: 0.81, conviction: 'ALTA' }
    ]) {
        const rendered = formatVerdict({
            ...verdict({ matchId: '401' }),
            top_picks: [recommendation],
            markets: {
                '1X2': { AWAY: discardedAway, DRAW: discardedDraw },
                OVER_UNDER: { '3.5': { line: 3.5, OVER: discardedOver, UNDER: discardedUnder } }
            }
        });
        const avoid = rendered.split('<b>Mejor evitar</b>\n')[1] || '';
        assert.doesNotMatch(avoid, /Gana Crystal Palace/);
        if (recommendation.market_key === 'DNB') {
            assert.match(avoid, /Empate/);
        } else {
            assert.doesNotMatch(avoid, /Empate/);
        }
    }

    const overRecommendation = formatVerdict({
        ...verdict({ matchId: '401' }),
        top_picks: [{ market_key: 'OVER_UNDER', selection: 'OVER', line: 2.5, probability: 0.72, conviction: 'ALTA' }],
        markets: {
            OVER_UNDER: { '3.5': { line: 3.5, OVER: discardedOver, UNDER: discardedUnder } }
        }
    });
    const avoid = overRecommendation.split('<b>Mejor evitar</b>\n')[1] || '';
    assert.doesNotMatch(avoid, /Más de 3\.5 goles/);
    assert.match(avoid, /Menos de 3\.5 goles/);

    const recommendedDraw = formatVerdict({
        ...verdict({ matchId: '401' }),
        top_picks: [{ market_key: '1X2', selection: 'DRAW', probability: 0.4, conviction: 'MEDIA' }],
        markets: {
            DOUBLE_CHANCE: {
                '12': { market_key: 'DOUBLE_CHANCE', selection: '12', probability: 0.3, conviction: 'DESCARTAR' }
            }
        }
    });
    const drawAvoid = recommendedDraw.split('<b>Mejor evitar</b>\n')[1] || '';
    assert.match(drawAvoid, /Cualquiera gana \(sin empate\)/);
});

test('formatter muestra solo la variante direccional peor puntuada y conserva mercados independientes', () => {
    const discarded = [
        { market_key: '1X2', selection: 'AWAY', probability: 0.40, edge: -0.10, conviction: 'DESCARTAR' },
        { market_key: 'DNB', selection: 'AWAY', probability: 0.20, edge: 0.20, conviction: 'DESCARTAR' },
        { market_key: 'DOUBLE_CHANCE', selection: 'X2', probability: 0.35, edge: -0.40, conviction: 'DESCARTAR' },
        { market_key: 'BTTS', selection: 'YES', probability: 0.10, edge: -0.80, conviction: 'DESCARTAR' }
    ];
    const text = formatVerdict({
        mode: 'prematch',
        data_quality: 'complete',
        match: { home: { name: 'Chelsea' }, away: { name: 'Crystal Palace' }, leagueName: 'Premier League' },
        expected_goals: { home: 1.8, away: 0.9 },
        top_picks: [],
        markets: {
            '1X2': { AWAY: discarded[0] },
            DNB: { AWAY: discarded[1] },
            DOUBLE_CHANCE: { X2: discarded[2] },
            BTTS: { YES: discarded[3] }
        },
        avoid: discarded,
        reasons: []
    });
    const avoid = text.split('<b>Mejor evitar</b>\n')[1] || '';
    assert.match(avoid, /Crystal Palace gana o empata/);
    assert.doesNotMatch(avoid, /Gana Crystal Palace/);
    assert.equal((avoid.match(/Crystal Palace/g) || []).length, 1);
    assert.match(avoid, /Ambos equipos anotan/);
});

test('live quality warning identifies missing data and lists only available facts', () => {
    const partial = verdict({ matchId: '403' });
    partial.data_quality = 'partial';
    partial.missing_data = ['ataques peligrosos', 'ritmo de los últimos 10 min'];
    partial.match.stats = {
        shotsOnTargetHome: 4,
        shotsOnTargetAway: 1,
        totalShotsHome: 11,
        totalShotsAway: 5,
        possessionHome: 62,
        possessionAway: 38,
        redCardsHome: 0,
        redCardsAway: 0,
        deltas: {}
    };
    const rendered = formatVerdict(partial);
    assert.match(rendered, /⚠️ Sin ataques peligrosos ni ritmo de los últimos 10 min; análisis basado en tiros, posesión y marcador\./);
    assert.ok(rendered.indexOf('⚠️') < rendered.indexOf('<b>Jugadas recomendadas</b>'));
    const why = rendered.split('<b>Por qué</b>\n')[1].split('\n\n')[0];
    assert.doesNotMatch(why, /No hay datos|no disponible/i);
    assert.doesNotMatch(rendered, /Sin expulsiones/i);
});

test('formatter and Telegram client keep messages within the 4096-character limit', async () => {
    const longVerdict = {
        mode: 'prematch',
        data_quality: 'complete',
        match: { home: 'H'.repeat(10000), away: 'A'.repeat(10000), league: 'L'.repeat(10000) },
        expected_goals: { home: 1, away: 1 },
        top_picks: Array.from({ length: 30 }, () => ({
            market_key: 'BTTS',
            selection: 'YES',
            probability: 0.67,
            conviction: 'ALTA'
        })),
        reasons: Array.from({ length: 20 }, () => 'R'.repeat(10000))
    };
    assert.ok(formatVerdict(longVerdict).length <= 4096);
    assert.equal(limitMessageLength('x'.repeat(5000)).length, 4096);
    const safeHtml = limitMessageLength(`<b>${'x'.repeat(5000)}</b>`, 'HTML');
    assert.ok(safeHtml.length <= 4096);
    assert.match(safeHtml, /^<b>.*…<\/b>$/);

    let requestBody;
    const client = createTelegramClient({
        token: 'unit-test-token',
        logger: { error() {} },
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return { ok: true, json: async () => ({ ok: true, result: {} }) };
        }
    });
    await client.sendMessage('99', 'x'.repeat(5000), { parse_mode: 'HTML' });
    assert.equal(requestBody.text.length, 4096);
    assert.equal(requestBody.parse_mode, 'HTML');
});

test('Telegram client uploads PNG and XLSX using native multipart bodies', async () => {
    const requests = [];
    const client = createTelegramClient({
        token: 'unit-test-token',
        logger: { error() {} },
        fetchImpl: async (url, options) => {
            requests.push({ url, options });
            return { ok: true, json: async () => ({ ok: true, result: {} }) };
        }
    });
    await client.sendPhoto('99', Buffer.from('png'), {
        filename: 'historial_jugadas.png', caption: 'Historial',
        reply_markup: { inline_keyboard: [[{ text: 'Descargar', callback_data: 'historial_xlsx:2026-12-04' }]] }
    });
    await client.editMessageMedia('99', 42, Buffer.from('new-png'), {
        filename: 'historial_jugadas.png', caption: 'Historial actualizado',
        reply_markup: { inline_keyboard: [[{ text: 'Fecha', callback_data: 'historial_cal:2026-12:2026-12-04' }]] }
    });
    await client.sendDocument('99', Buffer.from('xlsx'), { filename: 'historial_jugadas.xlsx' });
    await client.editMessageReplyMarkup('99', 42, { inline_keyboard: [[{ text: 'Volver', callback_data: 'historial_back:2026-12-04' }]] });
    assert.equal(requests.length, 4);
    const [photo, editedPhoto, document] = requests.slice(0, 3).map(item => item.options.body);
    assert.ok(photo instanceof FormData);
    assert.ok(editedPhoto instanceof FormData);
    assert.ok(document instanceof FormData);
    assert.equal(photo.get('chat_id'), '99');
    assert.equal(photo.get('photo').name, 'historial_jugadas.png');
    assert.equal(photo.get('photo').type, 'image/png');
    assert.equal(photo.get('caption'), 'Historial');
    assert.equal(JSON.parse(photo.get('reply_markup')).inline_keyboard[0][0].callback_data, 'historial_xlsx:2026-12-04');
    assert.match(requests[1].url, /\/editMessageMedia$/);
    assert.equal(editedPhoto.get('message_id'), '42');
    assert.equal(JSON.parse(editedPhoto.get('media')).media, 'attach://photo');
    assert.equal(editedPhoto.get('photo').name, 'historial_jugadas.png');
    assert.equal(JSON.parse(editedPhoto.get('reply_markup')).inline_keyboard[0][0].callback_data,
        'historial_cal:2026-12:2026-12-04');
    assert.equal(document.get('document').name, 'historial_jugadas.xlsx');
    assert.match(document.get('document').type, /spreadsheetml\.sheet/);
    assert.match(requests[3].url, /\/editMessageReplyMarkup$/);
    assert.equal(JSON.parse(requests[3].options.body).message_id, 42);
    assert.doesNotMatch(requests[0].options.headers?.['Content-Type'] || '', /application\/json/);
});

test('webhook secret is stable and URL-safe; Telegram API errors are surfaced', async () => {
    const first = getWebhookSecret('token', {});
    assert.equal(first, getWebhookSecret('token', {}));
    assert.match(first, /^[A-Za-z0-9_-]+$/);
    assert.equal(getWebhookSecret('token', { LA_WEBHOOK_SECRET: 'explicit' }), 'explicit');

    const client = createTelegramClient({
        token: 'unit-test-token',
        logger: { error() {} },
        fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({ ok: false, description: 'blocked by Telegram' })
        })
    });
    await assert.rejects(client.sendMessage('99', 'message'), /blocked by Telegram/);
});

test('startup registers the configured webhook and bot commands, but not during tests', async () => {
    const calls = [];
    const logger = { info: message => calls.push(['info', JSON.parse(message)]), error() {} };
    const telegram = {
        webhookSecret: 'derived-secret',
        async setWebhook(url, options) {
            calls.push(['webhook', url, options]);
        },
        async setMyCommands(commands) {
            calls.push(['commands', commands]);
        }
    };
    const configured = await registerTelegramWebhook({
        env: {
            RENDER_EXTERNAL_URL: 'https://bot.example.test/',
            LA_BOT_TOKEN: 'test-token'
        },
        logger,
        telegram
    });
    assert.equal(configured, true);
    assert.deepEqual(calls[0], ['webhook', 'https://bot.example.test/telegram-webhook', { secretToken: 'derived-secret' }]);
    assert.deepEqual(calls[1][0], 'commands');
    assert.deepEqual(calls[1], ['commands', TELEGRAM_COMMANDS]);

    const skipped = await registerTelegramWebhook({
        env: {
            RENDER_EXTERNAL_URL: 'https://bot.example.test',
            LA_BOT_TOKEN: 'test-token',
            NODE_TEST_CONTEXT: 'child-v8'
        },
        logger,
        telegram
    });
    assert.equal(skipped, false);
});

test('no-pick verdict remains an explicit safe recommendation', async () => {
    const harness = createHarness({ hasPick: false });
    await harness.handler({
        callback_query: {
            id: 'cb-no-pick',
            data: 'm:eng.1:401',
            message: { chat: { id: 99 } }
        }
    });
    assert.match(harness.sent.at(-1).text, /Sin jugada clara en este partido — mejor no entrar/);
});
