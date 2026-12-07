'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { selectDailyParlay, formatParlayMessage } = require('../src/telegram/parlay');
const { createBotHandler } = require('../src/telegram/bot');

const NOW = Date.parse('2026-12-06T15:00:00.000Z');

function row(overrides = {}) {
    return {
        match_id: 'm1',
        home_team: 'Arsenal',
        away_team: 'Chelsea',
        league_slug: 'eng.1',
        kickoff_at: '2026-12-06T20:00:00.000Z',
        market: '1X2',
        selection: 'HOME',
        line: null,
        odds: 1.7,
        probability: 0.7,
        conviction: 'ALTA',
        status: 'open',
        ...overrides
    };
}

const strongRows = [
    row({ match_id: 'm1', market: 'DOUBLE_CHANCE', selection: '1X', odds: 1.45, probability: 0.78 }),
    row({ match_id: 'm1', market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 1.6, probability: 0.7 }),
    row({ match_id: 'm2', home_team: 'Liverpool', away_team: 'Everton', market: 'BTTS', selection: 'YES', line: null, odds: 1.65, probability: 0.72 }),
    row({ match_id: 'm3', home_team: 'Filler FC', away_team: 'Weak FC', odds: 1.3, probability: 0.9 }),
    row({ match_id: 'm4', home_team: 'Low Prob FC', away_team: 'Weak FC', odds: 1.8, probability: 0.6 }),
    row({ match_id: 'm5', home_team: 'Media FC', away_team: 'Weak FC', odds: 1.8, probability: 0.8, conviction: 'MEDIA' })
];

test('parlay: arma doble con maximo 1 pata por partido y descarta relleno', () => {
    const parlay = selectDailyParlay(strongRows, { now: NOW });
    assert.equal(parlay.status, 'ready');
    assert.equal(parlay.double.legs.length, 2);
    assert.deepEqual(parlay.double.legs.map(leg => leg.match_id), ['m1', 'm2']);
    assert.equal(parlay.double.legs[0].market_key, 'DOUBLE_CHANCE');
    assert.ok(Math.abs(parlay.double.combinedOdds - 1.45 * 1.65) < 1e-9);
    assert.ok(Math.abs(parlay.double.combinedProb - 0.78 * 0.72) < 1e-9);
    assert.equal(parlay.optionalTriple, null);
});

test('parlay: single_only con una sola pata fuerte (no inventa segunda)', () => {
    const rows = [strongRows[0], ...strongRows.slice(3)];
    const parlay = selectDailyParlay(rows, { now: NOW });
    assert.equal(parlay.status, 'single_only');
    assert.equal(parlay.reason, 'only_one_strong_leg');
    assert.equal(parlay.legs.length, 1);
    const text = formatParlayMessage(parlay, { dateStr: '2026-12-06', tz: 'America/Lima' });
    assert.match(text, /no fuerces combinada \(mejor simple\)/);
});

test('parlay: none con cero patas y mensaje honesto', () => {
    const parlay = selectDailyParlay([row({ odds: 1.2 }), row({ match_id: 'mx', status: 'won' })], { now: NOW });
    assert.equal(parlay.status, 'none');
    assert.deepEqual(parlay.legs, []);
    const text = formatParlayMessage(parlay, { dateStr: '2026-12-06', tz: 'America/Lima' });
    assert.match(text, /no hay al menos 2 jugadas ALTA/);
    assert.match(text, /Mejor esperar/);
});

test('parlay: optionalTriple solo con tercera pata valida distinta', () => {
    const rows = [...strongRows, row({ match_id: 'm6', home_team: 'Sevilla', away_team: 'Betis', market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: 1.5, probability: 0.7 })];
    const parlay = selectDailyParlay(rows, { now: NOW });
    assert.equal(parlay.status, 'ready');
    assert.ok(parlay.optionalTriple);
    assert.equal(parlay.optionalTriple.thirdLeg.match_id, 'm6');
    assert.equal(parlay.optionalTriple.legs.length, 3);
    const text = formatParlayMessage(parlay, { dateStr: '2026-12-06', tz: 'America/Lima' });
    assert.match(text, /Combinada del día \(doble\)/);
    assert.match(text, /Cuota combinada: 2\.39/);
    assert.match(text, /Opcional 3 patas \(más riesgo\): \+ Sevilla vs Betis/);
});

test('parlay: filtra partidos ya iniciados salvo fecha pasada', () => {
    const started = row({ kickoff_at: '2026-12-06T14:00:00.000Z' });
    assert.equal(selectDailyParlay([started], { now: NOW }).status, 'none');
    assert.equal(selectDailyParlay([started], { now: NOW, allowStarted: true }).status, 'single_only');
});

function botHarness(rows, opts = {}) {
    const sent = [];
    const telegram = {
        async sendMessage(chatId, text, options) { sent.push({ chatId, text, options }); return { ok: true, result: { message_id: sent.length } }; },
        async sendChatAction() {},
        async answerCallbackQuery() {}
    };
    const handler = createBotHandler({
        env: { LA_CHAT_ID: '99', LA_BOT_TOKEN: 'test', LA_TIMEZONE: 'America/Lima' },
        logger: { error() {}, info() {}, warn() {} },
        telegram,
        now: () => NOW,
        db: {
            async openDb() { return { async close() {} }; },
            async query(_conn, sql) {
                if (/FROM\s+prematch_predictions/i.test(sql)) {
                    if (opts.failQuery) throw new Error('db down');
                    return { rows };
                }
                return { rows: [] };
            }
        }
    });
    return { handler, sent };
}

test('bot: /combinada responde con la doble del dia desde prematch guardado', async () => {
    const { handler, sent } = botHarness(strongRows);
    await handler({ message: { chat: { id: 99 }, text: '/combinada' } });
    const text = sent.at(-1).text;
    assert.match(text, /Combinada del día \(doble\)/);
    assert.match(text, /Arsenal vs Chelsea/);
    assert.match(text, /Cuota combinada:/);
    const buttons = sent.at(-1).options.reply_markup.inline_keyboard.flat();
    assert.ok(buttons.some(button => button.callback_data === 'menu:combinada'));
});

test('bot: boton menu:combinada ejecuta el mismo handler', async () => {
    const { handler, sent } = botHarness(strongRows);
    await handler({ callback_query: { id: 'cb1', data: 'menu:combinada', message: { chat: { id: 99 }, message_id: 7 } } });
    assert.match(sent.at(-1).text, /Combinada del día/);
});

test('parlay: fecha pasada permite won/lost y hoy los excluye', () => {
    const rows = [
        row({ match_id: 'p1', status: 'won', kickoff_at: '2026-12-05T20:00:00.000Z' }),
        row({ match_id: 'p2', status: 'lost', home_team: 'Liverpool', away_team: 'Everton', market: 'BTTS', selection: 'YES', odds: 1.65, probability: 0.72, kickoff_at: '2026-12-05T22:00:00.000Z' })
    ];
    assert.equal(selectDailyParlay(rows, { now: NOW, dateStr: '2026-12-05' }).status, 'none');
    const past = selectDailyParlay(rows, { now: NOW, dateStr: '2026-12-05', allowStarted: true });
    assert.equal(past.status, 'ready');
    assert.deepEqual(past.double.legs.map(leg => leg.match_id).sort(), ['p1', 'p2']);
});

test('bot: /combinada en fecha pasada revisa filas won/lost', async () => {
    const rows = [
        row({ match_id: 'p1', status: 'won', kickoff_at: '2026-12-05T20:00:00.000Z' }),
        row({ match_id: 'p2', status: 'lost', home_team: 'Liverpool', away_team: 'Everton', market: 'BTTS', selection: 'YES', odds: 1.65, probability: 0.72, kickoff_at: '2026-12-05T22:00:00.000Z' })
    ];
    const { handler, sent } = botHarness(rows);
    await handler({ message: { chat: { id: 99 }, text: '/combinada 2026-12-05' } });
    assert.match(sent.at(-1).text, /Combinada del día \(doble\) · 2026-12-05/);
});

test('bot: callback menu:combinada con error de DB responde sin lanzar', async () => {
    const { handler, sent } = botHarness([], { failQuery: true });
    await handler({ callback_query: { id: 'cb2', data: 'menu:combinada', message: { chat: { id: 99 }, message_id: 9 } } });
    assert.match(sent.at(-1).text, /No pude armar la combinada/);
});

