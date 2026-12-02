'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/server');

async function withServer(tickHandler, run, predictor, serverOptions = {}) {
    const server = createServer({
        ...(tickHandler ? { tickHandler } : {}),
        ...(predictor ? { predictor } : {}),
        ...serverOptions
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    try {
        return await run(`http://127.0.0.1:${address.port}`);
    } finally {
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }
}

test('GET /health and /ping return the service health payload', async () => {
    await withServer(null, async baseUrl => {
        for (const route of ['/health', '/ping']) {
            const response = await fetch(`${baseUrl}${route}`);
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), {
                ok: true,
                service: 'agente-deportivo-vivo',
                commit: process.env.RENDER_GIT_COMMIT || null
            });
        }
    });
});

test('POST tick delegates to the tick router', async () => {
    let received;
    await withServer((req, res) => {
        received = {
            method: req.method,
            url: req.url,
            token: req.headers['x-la-token']
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, routed: true }));
    }, async baseUrl => {
        const response = await fetch(`${baseUrl}/internal/live-analyst/tick`, {
            method: 'POST',
            headers: { 'x-la-token': 'test-token' }
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true, routed: true });
    });
    assert.deepEqual(received, {
        method: 'POST',
        url: '/internal/live-analyst/tick',
        token: 'test-token'
    });
});

test('POST tick without a configured token is unauthorized', async () => {
    const previousToken = process.env.LA_TICK_TOKEN;
    delete process.env.LA_TICK_TOKEN;
    try {
        await withServer(null, async baseUrl => {
            const response = await fetch(`${baseUrl}/internal/live-analyst/tick`, { method: 'POST' });
            assert.equal(response.status, 401);
            assert.deepEqual(await response.json(), { ok: false, error: 'unauthorized' });
        });
    } finally {
        if (previousToken === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = previousToken;
    }
});

test('legacy and unknown routes return 404', async () => {
    await withServer(null, async baseUrl => {
        for (const [method, route] of [
            ['GET', '/collect'],
            ['POST', '/autoanalisis'],
            ['GET', '/status'],
            ['GET', '/missing']
        ]) {
            const response = await fetch(`${baseUrl}${route}`, { method });
            assert.equal(response.status, 404, `${method} ${route}`);
            assert.deepEqual(await response.json(), { ok: false, error: 'not_found' });
        }
    });

});

test('POST /telegram-webhook rejects absent and invalid secret tokens', async () => {
    await withServer(null, async baseUrl => {
        const missing = await fetch(`${baseUrl}/telegram-webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ update_id: 1 })
        });
        assert.equal(missing.status, 401);
        assert.deepEqual(await missing.json(), { ok: false, error: 'unauthorized' });

        const invalid = await fetch(`${baseUrl}/telegram-webhook`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-telegram-bot-api-secret-token': 'wrong'
            },
            body: JSON.stringify({ update_id: 1 })
        });
        assert.equal(invalid.status, 401);
        assert.deepEqual(await invalid.json(), { ok: false, error: 'unauthorized' });
    }, null, { webhookSecret: 'correct-secret' });
});

test('POST /telegram-webhook acknowledges before asynchronous dispatch finishes', async () => {
    let dispatchedUpdate;
    let releaseDispatch;
    const dispatchGate = new Promise(resolve => { releaseDispatch = resolve; });
    await withServer(null, async baseUrl => {
        const response = await fetch(`${baseUrl}/telegram-webhook`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-telegram-bot-api-secret-token': 'correct-secret'
            },
            body: JSON.stringify({ update_id: 42, message: { text: '/hoy' } })
        });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(dispatchedUpdate, { update_id: 42, message: { text: '/hoy' } });
        releaseDispatch();
    }, null, {
        webhookSecret: 'correct-secret',
        telegramHandler: async update => {
            dispatchedUpdate = update;
            await dispatchGate;
        }
    });
});

test('prediction endpoints require x-la-token and route match/today queries', async () => {
    const previous = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = 'prediction-test-token';
    const calls = [];
    const predictor = {
        async analyzeMatch(input) {
            calls.push(['match', input]);
            return { model_version: 'multimarket-v1', match_id: input.matchId };
        },
        async analyzeTodayMatches(input) {
            calls.push(['today', input]);
            return { model_version: 'multimarket-v1', date: input.date };
        }
    };
    try {
        await withServer(null, async baseUrl => {
            for (const route of ['/internal/predict/match/401?league=eng.1', '/internal/predict/today?date=2026-11-28']) {
                const unauthorized = await fetch(`${baseUrl}${route}`);
                assert.equal(unauthorized.status, 401);
            }
            const matchResponse = await fetch(`${baseUrl}/internal/predict/match/401?league=eng.1`, {
                headers: { 'x-la-token': process.env.LA_TICK_TOKEN }
            });
            assert.deepEqual(await matchResponse.json(), { model_version: 'multimarket-v1', match_id: '401' });
            const todayResponse = await fetch(`${baseUrl}/internal/predict/today?date=2026-11-28`, {
                headers: { 'x-la-token': process.env.LA_TICK_TOKEN }
            });
            assert.deepEqual(await todayResponse.json(), { model_version: 'multimarket-v1', date: '2026-11-28' });
        }, predictor);
    } finally {
        if (previous === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = previous;
    }
    assert.deepEqual(calls, [
        ['match', { matchId: '401', leagueSlug: 'eng.1' }],
        ['today', { date: '2026-11-28' }]
    ]);
});
