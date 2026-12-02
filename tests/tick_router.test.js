'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const router = require('../src/live/tick_router');

const TOKEN = 'test-tick-token';

function startServer(opts) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => router.handle(req, res, opts));
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function post(server, token) {
    const { port } = server.address();
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/internal/live-analyst/tick',
            method: 'POST',
            headers: token ? { 'x-la-token': token } : {}
        }, (res) => {
            let body = '';
            res.on('data', c => { body += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(body); } catch (_) {}
                resolve({ status: res.statusCode, body: json });
            });
        });
        req.on('error', reject);
        req.end();
    });
}

function close(server) {
    return new Promise(resolve => server.close(resolve));
}

function mockRun(overrides = {}) {
    return {
        run_id: 'run-test',
        active_matches: 2,
        snapshots_written: 2,
        predictions: 3,
        alerts_total: 1,
        alerts_open: 2,
        errors: 0,
        duration_ms: 123,
        ...overrides
    };
}

test('tick rechaza 401 sin token o token inválido', async () => {
    const prev = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = TOKEN;
    router._resetInFlightForTests();
    let openCalls = 0;
    const server = await startServer({ openDb: async () => { openCalls++; return { close: async () => {} }; } });
    try {
        assert.equal((await post(server)).status, 401);
        assert.equal((await post(server, 'wrong')).status, 401);
        assert.equal(openCalls, 0);
    } finally {
        if (prev === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prev;
        await close(server);
    }
});

test('tick ejecuta un ciclo y devuelve el resumen', async () => {
    const prev = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = TOKEN;
    router._resetInFlightForTests();
    let released = 0;
    let closed = 0;
    const conn = { close: async () => { closed++; } };
    const server = await startServer({
        openDb: async () => conn,
        acquireLock: async () => true,
        releaseLock: async () => { released++; },
        runOnce: async () => mockRun()
    });
    try {
        const res = await post(server, TOKEN);
        assert.equal(res.status, 200);
        assert.equal(res.body.ok, true);
        assert.equal(res.body.run_id, 'run-test');
        assert.equal(res.body.snapshots_written, 2);
        assert.equal(res.body.predictions, 3);
        assert.equal(res.body.alerts_total, 1);
        assert.equal(released, 1);
        assert.equal(closed, 1);
    } finally {
        if (prev === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prev;
        await close(server);
    }
});

test('dos requests concurrentes: la segunda retorna skipped sin duplicar', async () => {
    const prev = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = TOKEN;
    router._resetInFlightForTests();
    let openCalls = 0;
    let runCalls = 0;
    let releaseFirst;
    const gate = new Promise(resolve => { releaseFirst = resolve; });
    const server = await startServer({
        openDb: async () => { openCalls++; return { close: async () => {} }; },
        acquireLock: async () => true,
        releaseLock: async () => {},
        runOnce: async () => {
            runCalls++;
            await gate;
            return mockRun();
        }
    });
    try {
        const first = post(server, TOKEN);
        await new Promise(resolve => setTimeout(resolve, 30));
        const second = await post(server, TOKEN);
        assert.equal(second.status, 200);
        assert.equal(second.body.skipped, true);
        assert.equal(second.body.reason, 'lock_active');
        releaseFirst();
        const firstRes = await first;
        assert.equal(firstRes.status, 200);
        assert.equal(firstRes.body.ok, true);
        assert.equal(openCalls, 1);
        assert.equal(runCalls, 1);
    } finally {
        releaseFirst();
        if (prev === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prev;
        await close(server);
    }
});

test('si el lock persistente está activo devuelve 200 skipped', async () => {
    const prev = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = TOKEN;
    router._resetInFlightForTests();
    let runCalls = 0;
    let closed = 0;
    const server = await startServer({
        openDb: async () => ({ close: async () => { closed++; } }),
        acquireLock: async () => false,
        releaseLock: async () => { throw new Error('no debe liberar lock ajeno'); },
        runOnce: async () => { runCalls++; return mockRun(); }
    });
    try {
        const res = await post(server, TOKEN);
        assert.equal(res.status, 200);
        assert.equal(res.body.skipped, true);
        assert.equal(res.body.reason, 'lock_active');
        assert.equal(runCalls, 0);
        assert.equal(closed, 1);
    } finally {
        if (prev === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prev;
        await close(server);
    }
});
