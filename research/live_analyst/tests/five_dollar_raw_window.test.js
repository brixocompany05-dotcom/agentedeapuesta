'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fiveRaw = require('../five_dollar_raw');

test('la ventana late cubre 6h antes de medianoche UTC', () => {
    const now = Date.parse('2026-11-30T15:05:00.000Z');
    const today = fiveRaw.fixtureWindow(false, now);
    const late = fiveRaw.fixtureWindow(true, now);
    assert.equal(today.end_time - today.start_time, 24 * 60 * 60);
    assert.equal(late.end_time - late.start_time, 24 * 60 * 60);
    assert.equal(today.start_time - late.start_time, 6 * 60 * 60);
    assert.equal(new Date(today.start_time * 1000).getUTCHours(), 0);
});

test('getFixtures envía start_time/end_time y distingue la ventana late', async () => {
    const prevKey = process.env.FIVE_DOLLAR_API_KEY;
    const prevFetch = global.fetch;
    const urls = [];
    process.env.FIVE_DOLLAR_API_KEY = 'test-key';
    global.fetch = async (url) => {
        urls.push(String(url));
        return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ success: 1, data: [], pagination: { has_more: false } })
        };
    };
    try {
        fiveRaw.clearCache();
        await fiveRaw.getFixtures({ force: true });
        await fiveRaw.getFixtures({ force: true, lateWindow: true });
        assert.equal(urls.length, 2);
        const first = new URL(urls[0]);
        const second = new URL(urls[1]);
        assert.ok(first.searchParams.get('start_time'));
        assert.ok(first.searchParams.get('end_time'));
        assert.equal(
            Number(first.searchParams.get('start_time')) - Number(second.searchParams.get('start_time')),
            6 * 60 * 60
        );
        assert.equal(
            Number(first.searchParams.get('end_time')) - Number(first.searchParams.get('start_time')),
            24 * 60 * 60
        );
    } finally {
        fiveRaw.clearCache();
        global.fetch = prevFetch;
        if (prevKey === undefined) delete process.env.FIVE_DOLLAR_API_KEY;
        else process.env.FIVE_DOLLAR_API_KEY = prevKey;
    }
});
