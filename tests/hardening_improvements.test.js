'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { pruneMap, setBounded } = require('../src/utils/ttl_cache');
const { createBotHandler } = require('../src/telegram/bot');
const tickRouter = require('../src/live/tick_router');
const espn = require('../src/providers/espn_cliente');
const espnMatching = require('../src/providers/espn_matching');
const db = require('../src/db/db');
const { SCHEMA_COLUMNS } = require('../src/db/schema_migrations');
const espnLiveParsers = require('../src/providers/espn_live_parsers');
const collector = require('../src/live/collector');
const collectorRows = require('../src/live/collector_rows');
const botViews = require('../src/telegram/bot_views');

test('ttl_cache prunes expired entries and enforces maxEntries bound', () => {
    const map = new Map();
    setBounded(map, 'a', { ts: 100 }, { now: 100, maxEntries: 3, isExpired: (v, n) => n - v.ts >= 50 });
    setBounded(map, 'b', { ts: 120 }, { now: 120, maxEntries: 3, isExpired: (v, n) => n - v.ts >= 50 });
    setBounded(map, 'c', { ts: 130 }, { now: 130, maxEntries: 3, isExpired: (v, n) => n - v.ts >= 50 });
    assert.equal(map.size, 3);

    // Entry 'a' expires at t=155, so adding 'd' removes 'a' and keeps b, c, d.
    setBounded(map, 'd', { ts: 155 }, { now: 155, maxEntries: 3, isExpired: (v, n) => n - v.ts >= 50 });
    assert.deepEqual([...map.keys()], ['b', 'c', 'd']);

    // Adding 'e' while all entries are fresh evicts the oldest ('b').
    setBounded(map, 'e', { ts: 160 }, { now: 160, maxEntries: 3, isExpired: (v, n) => n - v.ts >= 50 });
    assert.deepEqual([...map.keys()], ['c', 'd', 'e']);

    const removed = pruneMap(map, { maxEntries: 1 });
    assert.equal(removed, 2);
    assert.deepEqual([...map.keys()], ['e']);
});

test('telegram bot fails closed when LA_CHAT_ID is unset or blank', async () => {
    const sent = [];
    const warnings = [];
    const handler = createBotHandler({
        env: { LA_BOT_TOKEN: 'unit-test-token' },
        logger: {
            info() {},
            warn(msg) { warnings.push(msg); },
            error() {}
        },
        telegram: {
            async sendMessage(chatId, text) { sent.push({ chatId, text }); }
        }
    });

    await handler({ message: { chat: { id: 12345 }, text: '/hoy' } });
    await handler({ message: { chat: { id: 67890 }, text: '/vivo' } });

    assert.equal(sent.length, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /telegram_chat_id_missing_rejecting_update/);
});

test('telegram bot logs mismatched chat id once and still fails closed', async () => {
    const sent = [];
    const warnings = [];
    const handler = createBotHandler({
        env: { LA_BOT_TOKEN: 'unit-test-token', LA_CHAT_ID: '111' },
        logger: {
            info() {},
            warn(msg) { warnings.push(msg); },
            error() {}
        },
        telegram: {
            async sendMessage(chatId, text) { sent.push({ chatId, text }); }
        }
    });

    await handler({ message: { chat: { id: 222 }, text: '/start' } });
    await handler({ message: { chat: { id: 222 }, text: '/hoy' } });

    assert.equal(sent.length, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /telegram_chat_id_mismatch_rejecting_update/);
    assert.match(warnings[0], /"received_chat_id":"222"/);
});

test('tick_router logs structured error on unexpected tick failure', async () => {
    const prev = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = 'test-tick-secret';
    tickRouter._resetInFlightForTests();
    const errors = [];
    const server = http.createServer((req, res) => tickRouter.handle(req, res, {
        openDb: async () => ({ close: async () => {} }),
        acquireLock: async () => true,
        releaseLock: async () => {},
        runOnce: async () => { throw new Error('simulated_collector_boom'); },
        logger: { error(msg) { errors.push(msg); } }
    }));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const { port } = server.address();
        const res = await fetch(`http://127.0.0.1:${port}/internal/live-analyst/tick`, {
            method: 'POST',
            headers: { 'x-la-token': 'test-tick-secret' }
        });
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { ok: false, error: 'tick_failed' });
        assert.equal(errors.length, 1);
        const parsed = JSON.parse(errors[0]);
        assert.equal(parsed.event, 'tick_failed');
        assert.equal(parsed.error, 'simulated_collector_boom');
    } finally {
        if (prev === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prev;
        await new Promise(resolve => server.close(resolve));
    }
});

test('modularized espn_matching, espn_live_parsers, collector_rows, and schema_migrations preserve facade exports', () => {
    assert.equal(espn.norm, espnMatching.norm);
    assert.equal(espn.coincideNombre, espnMatching.coincideNombre);
    assert.equal(espn.parsearMinuto, espnMatching.parsearMinuto);
    assert.equal(espn.resumirIncidenciasVivas, espnMatching.resumirIncidenciasVivas);
    assert.equal(espn.extraerContextoVivoESPN, espnLiveParsers.extraerContextoVivoESPN);
    assert.equal(espn.extraerContextoEliminatoriaESPN, espnLiveParsers.extraerContextoEliminatoriaESPN);
    assert.equal(espn.combinarCuotasConFiveDollar, espnLiveParsers.combinarCuotasConFiveDollar);
    assert.equal(collector.matchRowFromInfo, collectorRows.matchRowFromInfo);
    assert.equal(collector.snapshotRowFromInfo, collectorRows.snapshotRowFromInfo);
    assert.equal(collector.buildMarketRows, collectorRows.buildMarketRows);
    assert.equal(collector.qualityFor, collectorRows.qualityFor);
    assert.equal(collector.edgePct, collectorRows.edgePct);
    assert.equal(db.SCHEMA_COLUMNS, SCHEMA_COLUMNS);
});

test('bot_views pagination and calendar helpers format pages and dates consistently', () => {
    assert.equal(botViews.isIsoCalendarDate('2026-04-12'), true);
    assert.equal(botViews.isIsoCalendarDate('2026-02-30'), false);
    assert.equal(botViews.shiftCalendarDay('2026-04-01', -1), '2026-03-31');
    assert.equal(botViews.shiftCalendarMonth('2026-01', -1), '2025-12');
    assert.equal(botViews.commandName('/vivo@AgenteBot extra'), 'vivo');
    assert.equal(botViews.plainSearchText('/hoy'), '');
    assert.equal(botViews.plainSearchText('Arsenal vs Chelsea'), 'Arsenal vs Chelsea');

    const fixtures = Array.from({ length: 4 }, (_, idx) => ({
        id: `m-${idx + 1}`,
        ligaId: 'eng.1',
        local: { nombre: `Home ${idx + 1}` },
        visitante: { nombre: `Away ${idx + 1}` },
        fecha: `2026-04-12T${String(10 + idx).padStart(2, '0')}:00:00Z`
    }));
    const page = botViews.buildFixturePage(fixtures, {
        page: 2,
        pageCount: 2,
        totalCount: 12,
        title: 'Partidos de hoy',
        kind: 'today'
    });
    assert.match(page.text, /página 2 de 2/);
    assert.ok(page.reply_markup.inline_keyboard.length > 0);
});
