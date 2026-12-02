'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTelegramClient, getWebhookSecret, limitMessageLength } = require('../src/telegram/client');
const { createBotHandler } = require('../src/telegram/bot');
const { formatVerdict } = require('../src/telegram/formatter');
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

function verdict(input, hasPick = true) {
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
                shotsOnTargetHome: 4,
                shotsOnTargetAway: 1,
                dangerousAttacksHome: 29,
                dangerousAttacksAway: 12,
                redCardsHome: 0,
                redCardsAway: 1
            }
        },
        expected_goals: { home: 1.7, away: 0.9 },
        top_picks: hasPick ? [{
            market_key: '1X2',
            selection: 'HOME',
            probability: 0.67,
            conviction: 'ALTA'
        }] : [],
        reasons: ['Local: 4 tiros al arco y 29 ataques peligrosos; visita: 1 tiro al arco.']
    };
}

function createHarness({ hasPick = true } = {}) {
    const fixtures = [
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
    const sent = [];
    const analyzed = [];
    const scoreboardCalls = [];
    const dbCalls = [];
    const telegram = {
        async sendMessage(chatId, text, options) {
            sent.push({ chatId, text, options });
            return { ok: true };
        },
        async sendChatAction() {},
        async answerCallbackQuery(id) {
            dbCalls.push(['callback', id]);
        }
    };
    const handler = createBotHandler({
        env: { LA_CHAT_ID: '99', LA_BOT_TOKEN: 'unit-test-token' },
        logger: { error() {} },
        telegram,
        espn: {
            norm: value => String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
            async obtenerPartidosPorFecha(date) {
                scoreboardCalls.push(date);
                return fixtures;
            }
        },
        predictor: {
            async analyzeMatch(input) {
                analyzed.push(input);
                return verdict(input, hasPick);
            }
        },
        db: {
            async openDb(options) {
                dbCalls.push(['openDb', options]);
                return { close: async () => dbCalls.push(['close']) };
            },
            async query(_connection, sql) {
                dbCalls.push(['query', sql]);
                return {
                    rows: [{
                        market_key: '1X2',
                        conviction: 'ALTA',
                        settled: 4,
                        won: 3,
                        lost: 1,
                        void: 0,
                        profit_1u: 1.5
                    }]
                };
            }
        }
    });
    return { handler, sent, analyzed, scoreboardCalls, dbCalls };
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
    assert.match(harness.sent.at(-1).text, /Chelsea vs Crystal Palace/);
    assert.equal(harness.sent.at(-1).options.reply_markup.inline_keyboard[0][0].callback_data, 'm:eng.1:401');

    await harness.handler({ message: { chat: { id: 99 }, text: '/partidos' } });
    assert.match(harness.sent.at(-1).text, /Premier League/);

    await harness.handler({ message: { chat: { id: 99 }, text: '/vivo' } });
    assert.match(harness.sent.at(-1).text, /Arsenal vs Liverpool/);
    assert.match(harness.sent.at(-1).text, /Rojas 0-1/);

    await harness.handler({ message: { chat: { id: 99 }, text: '/top' } });
    assert.match(harness.sent.at(-1).text, /ALTA/);
    assert.ok(harness.sent.at(-1).options.reply_markup.inline_keyboard.length > 0);

    await harness.handler({ message: { chat: { id: 99 }, text: '/rendimiento' } });
    assert.match(harness.sent.at(-1).text, /multimarket-v1/);
    assert.match(harness.sent.at(-1).text, /profit_1u 1\.50/);
    assert.deepEqual(harness.dbCalls[0], ['openDb', { readOnly: true }]);
    assert.match(harness.dbCalls[1][1], /^\s*SELECT/i);

    await harness.handler({ message: { chat: { id: 99 }, text: 'chelsea' } });
    assert.match(harness.sent.at(-1).text, /Jugadas con respaldo/);
    assert.match(harness.sent.at(-1).text, /Goles esperados/);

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
            message: { chat: { id: 99 } }
        }
    });
    assert.match(harness.sent.at(-1).text, /EN VIVO/);
    assert.equal(harness.analyzed.find(item => item.matchId === '403')?.leagueSlug, 'eng.1');
});

test('free-text search with multiple team matches returns inline choices', async () => {
    const harness = createHarness();
    await harness.handler({ message: { chat: { id: 99 }, text: 'Manchester' } });
    const sent = harness.sent.at(-1);
    assert.match(sent.text, /Manchester City vs Manchester United/);
    assert.ok(sent.options.reply_markup.inline_keyboard.length > 0);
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
    assert.match(text, /Sin jugada clara — mejor no tocar/);
    assert.ok(!text.includes('<Chelsea'));
    assert.ok(text.length <= 4096);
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
    assert.match(text, /Qué evitar/);
    assert.match(text, /1X2: Empate/);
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
        assert.match(text, /Goles esperados \(λ\): 2\.20-1\.30 \(total 3\.50\)/);
        assert.equal((text.match(/Goles esperados/g) || []).length, 1);
    } finally {
        if (previousTimezone === undefined) delete process.env.LA_TIMEZONE;
        else process.env.LA_TIMEZONE = previousTimezone;
    }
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
    assert.ok(calls[1][1].some(command => command.command === 'hoy'));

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
    assert.match(harness.sent.at(-1).text, /Sin jugada clara — mejor no tocar/);
});
