'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createCircuitBreaker,
    recordTickRun,
    resetAllProviders,
    resetTickMetrics
} = require('../src/utils/resilience');
const { fetchFiveDollar } = require('../src/providers/five_dollar_cliente');
const { createServer } = require('../src/server');

test('circuit breaker opens at threshold, cools down to half_open, and recovers on success', () => {
    let clock = 1_000;
    const breaker = createCircuitBreaker({
        name: 'test_provider',
        failureThreshold: 3,
        cooldownMs: 10_000,
        nowFn: () => clock
    });

    assert.equal(breaker.canRequest(), true);
    breaker.recordFailure({ status: 503, reason: 'http_503', latencyMs: 120 });
    breaker.recordFailure({ status: 503, reason: 'http_503', latencyMs: 150 });
    assert.equal(breaker.snapshot().state, 'closed');

    breaker.recordFailure({ status: 503, reason: 'http_503', latencyMs: 180 });
    assert.equal(breaker.snapshot().state, 'open');
    assert.equal(breaker.canRequest(), false);
    breaker.recordShortCircuit();
    assert.equal(breaker.snapshot().short_circuited, 1);

    clock += 10_000;
    assert.equal(breaker.snapshot().state, 'half_open');
    assert.equal(breaker.canRequest(), true);

    // Probe fails in half_open -> immediately re-opens
    breaker.recordFailure({ status: 502, reason: 'http_502', latencyMs: 90 });
    assert.equal(breaker.snapshot().state, 'open');
    assert.equal(breaker.canRequest(), false);

    // After second cooldown, probe succeeds -> closes circuit
    clock += 10_000;
    assert.equal(breaker.canRequest(), true);
    breaker.recordSuccess({ latencyMs: 60 });
    const snap = breaker.snapshot();
    assert.equal(snap.state, 'closed');
    assert.equal(snap.consecutive_failures, 0);
    assert.equal(snap.requests_ok, 1);
    assert.equal(snap.requests_error, 4);
    assert.equal(snap.avg_latency_ms, 120);
});

test('five_dollar_cliente trips circuit immediately on HTTP 429 and short-circuits subsequent calls', async () => {
    let clock = 5_000;
    let fetchCalls = 0;
    const reasons = [];
    const breaker = createCircuitBreaker({
        name: 'five_dollar_test',
        failureThreshold: 4,
        cooldownMs: 30_000,
        nowFn: () => clock
    });

    const first = await fetchFiveDollar('/fixtures', {
        apiKeyOverride: 'unit-key',
        useCircuitBreaker: true,
        circuitBreaker: breaker,
        onApiResponse: info => reasons.push(info.reason),
        fetchOverride: async () => {
            fetchCalls++;
            return {
                ok: false,
                status: 429,
                async json() { return { error: { code: 'rate_limit_exceeded' } }; }
            };
        }
    });
    assert.equal(first, null);
    assert.equal(fetchCalls, 1);
    assert.equal(breaker.snapshot().state, 'open');

    // Second call during cooldown must not invoke fetch at all
    const second = await fetchFiveDollar('/fixtures', {
        apiKeyOverride: 'unit-key',
        useCircuitBreaker: true,
        circuitBreaker: breaker,
        onApiResponse: info => reasons.push(info.reason),
        fetchOverride: async () => {
            fetchCalls++;
            return { ok: true, status: 200, async json() { return { success: 1, data: [] }; } };
        }
    });
    assert.equal(second, null);
    assert.equal(fetchCalls, 1);
    assert.equal(reasons.includes('circuit_open'), true);

    // After cooldown expires, request flows again and closes circuit
    clock += 30_000;
    const third = await fetchFiveDollar('/fixtures', {
        apiKeyOverride: 'unit-key',
        useCircuitBreaker: true,
        circuitBreaker: breaker,
        fetchOverride: async () => {
            fetchCalls++;
            return { ok: true, status: 200, async json() { return { success: 1, data: [{ id: 1 }] }; } };
        }
    });
    assert.deepEqual(third, [{ id: 1 }]);
    assert.equal(fetchCalls, 2);
    assert.equal(breaker.snapshot().state, 'closed');
});

test('/internal/status requires auth, exposes runtime telemetry + DB health, and reports 503 on DB error', async () => {
    resetAllProviders();
    resetTickMetrics();
    recordTickRun({ duration_ms: 420, active_matches: 3 });

    const prevToken = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = 'status-test-secret';
    let dbHealthy = true;

    const server = createServer({
        statusProbe: async () => (dbHealthy
            ? { ok: true, latency_ms: 7, counts: { matches: 12 } }
            : { ok: false, latency_ms: 15, error: 'db_unreachable' })
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        const unauth = await fetch(`http://127.0.0.1:${port}/internal/status`);
        assert.equal(unauth.status, 401);

        const okRes = await fetch(`http://127.0.0.1:${port}/internal/status`, {
            headers: { 'x-la-token': 'status-test-secret' }
        });
        assert.equal(okRes.status, 200);
        const okBody = await okRes.json();
        assert.equal(okBody.ok, true);
        assert.equal(okBody.db.ok, true);
        assert.equal(okBody.db.counts.matches, 12);
        assert.equal(okBody.runtime.ticks.total, 1);
        assert.equal(okBody.runtime.ticks.last_active_matches, 3);
        assert.ok(okBody.runtime.providers.espn);
        assert.ok(okBody.runtime.providers.five_dollar);
        assert.ok(okBody.runtime.providers.telegram);

        dbHealthy = false;
        const degradedRes = await fetch(`http://127.0.0.1:${port}/internal/status`, {
            headers: { 'x-la-token': 'status-test-secret' }
        });
        assert.equal(degradedRes.status, 503);
        const degradedBody = await degradedRes.json();
        assert.equal(degradedBody.ok, false);
        assert.equal(degradedBody.db.error, 'db_unreachable');
    } finally {
        if (prevToken === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prevToken;
        await server.shutdown({ timeoutMs: 1000 });
    }
});

test('server graceful shutdown drains in-flight webhook tasks and logs structured prediction errors', async () => {
    const prevToken = process.env.LA_TICK_TOKEN;
    process.env.LA_TICK_TOKEN = 'shutdown-test-secret';
    const logs = [];
    let releaseWebhook;
    let webhookCompleted = false;

    const server = createServer({
        webhookSecret: 'hook-secret',
        telegramHandler: () => new Promise(resolve => {
            releaseWebhook = () => {
                webhookCompleted = true;
                resolve();
            };
        }),
        predictor: {
            async analyzeTodayMatches() { throw new Error('upstream_timeout'); }
        },
        logger: {
            info(msg) { logs.push(JSON.parse(msg)); },
            warn(msg) { logs.push(JSON.parse(msg)); },
            error(msg) { logs.push(JSON.parse(msg)); }
        }
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
        // Trigger structured error log on prediction route
        const errRes = await fetch(`http://127.0.0.1:${port}/internal/predict/today`, {
            headers: { 'x-la-token': 'shutdown-test-secret' }
        });
        assert.equal(errRes.status, 502);
        const predLog = logs.find(entry => entry.event === 'prediction_endpoint_failed');
        assert.ok(predLog);
        assert.equal(predLog.level, 'error');
        assert.equal(predLog.error, 'upstream_timeout');

        // Start a Telegram webhook whose handler stays in-flight
        const hookRes = await fetch(`http://127.0.0.1:${port}/telegram-webhook`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-telegram-bot-api-secret-token': 'hook-secret'
            },
            body: JSON.stringify({ update_id: 99 })
        });
        assert.equal(hookRes.status, 200);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(typeof releaseWebhook, 'function');

        const shutdownPromise = server.shutdown({ timeoutMs: 2000 });
        setTimeout(() => releaseWebhook(), 40);
        const result = await shutdownPromise;
        assert.equal(result.ok, true);
        assert.equal(result.timedOut, false);
        assert.equal(webhookCompleted, true);
        assert.ok(logs.some(entry => entry.event === 'server_shutdown_started'));
        assert.ok(logs.some(entry => entry.event === 'server_shutdown_complete'));
    } finally {
        if (prevToken === undefined) delete process.env.LA_TICK_TOKEN;
        else process.env.LA_TICK_TOKEN = prevToken;
    }
});
