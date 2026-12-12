'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    D1Connection,
    buildD1QueryUrl,
    encodeD1Param
} = require('../src/db/d1_backend');
const db = require('../src/db/db');

const D1_ENV_KEYS = ['LA_D1_ACCOUNT_ID', 'LA_D1_DATABASE_ID', 'LA_D1_API_TOKEN', 'LA_TURSO_URL', 'LA_TURSO_AUTH_TOKEN'];

function snapshotEnv() {
    return Object.fromEntries(D1_ENV_KEYS.map(key => [key, process.env[key]]));
}

function restoreEnv(prev) {
    for (const key of D1_ENV_KEYS) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
    }
}

function response(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload)
    };
}

function d1Result({ rows = [], changes = 0, lastRowId = null } = {}) {
    return {
        success: true,
        results: rows,
        meta: { changes, last_row_id: lastRowId, rows_read: rows.length, rows_written: changes }
    };
}

function okPayload(entries) {
    return { success: true, errors: [], messages: [], result: entries };
}

test('buildD1QueryUrl y encodeD1Param normalizan ids y valores', () => {
    assert.equal(
        buildD1QueryUrl({ accountId: 'acc 1', databaseId: 'db-1' }),
        'https://api.cloudflare.com/client/v4/accounts/acc%201/d1/database/db-1/query'
    );
    assert.throws(() => buildD1QueryUrl({ accountId: '', databaseId: 'db-1' }), /LA_D1_ACCOUNT_ID/);
    assert.equal(encodeD1Param(undefined), null);
    assert.equal(encodeD1Param(true), 1);
    assert.equal(encodeD1Param(false), 0);
    assert.equal(encodeD1Param(1.5), 1.5);
    assert.equal(encodeD1Param('x'), 'x');
});

test('query D1 decodifica filas, changes y last_row_id', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return response(okPayload([d1Result({ rows: [{ a: 1, b: null }], changes: 0 })]));
    };
    const conn = new D1Connection({ accountId: 'acc', databaseId: 'db-1', apiToken: 'tok', fetchImpl });
    assert.equal(conn.kind, 'd1');
    const res = await conn.query('SELECT ? AS a, ? AS b', [1, undefined]);
    assert.deepEqual(res.rows, [{ a: 1, b: null }]);
    assert.match(calls[0].url, /accounts\/acc\/d1\/database\/db-1\/query$/);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
    assert.deepEqual(calls[0].body, { sql: 'SELECT ? AS a, ? AS b', params: [1, null] });
});

test('batch D1 envía todas las sentencias en una sola petición', async () => {
    const calls = [];
    const conn = new D1Connection({
        accountId: 'acc',
        databaseId: 'db-1',
        apiToken: 'tok',
        fetchImpl: async (_url, init) => {
            calls.push(JSON.parse(init.body));
            return response(okPayload([d1Result({ changes: 1 }), d1Result({ changes: 2, lastRowId: 9 })]));
        }
    });
    const result = await conn.batch([
        { sql: 'INSERT INTO t VALUES (?)', args: ['a'] },
        { sql: 'INSERT INTO t VALUES (?)', args: ['b'] }
    ], 'write');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].batch.map(s => s.sql), ['INSERT INTO t VALUES (?)', 'INSERT INTO t VALUES (?)']);
    assert.equal(result.changes, 3);
    assert.equal(result.results[1].lastInsertRowid, 9);
});

test('exec D1 manda el SQL múltiple en una llamada y begin/commit son compatibles', async () => {
    const bodies = [];
    const conn = new D1Connection({
        accountId: 'acc',
        databaseId: 'db-1',
        apiToken: 'tok',
        fetchImpl: async (_url, init) => {
            bodies.push(JSON.parse(init.body));
            return response(okPayload([d1Result({ changes: 1 }), d1Result({ changes: 2 })]));
        }
    });
    await conn.begin();
    await assert.rejects(() => conn.begin(), /transacción ya abierta/);
    const res = await conn.exec('CREATE TABLE a(x); CREATE TABLE b(y);');
    assert.equal(res.changes, 3);
    assert.equal(bodies[0].sql, 'CREATE TABLE a(x); CREATE TABLE b(y);');
    await conn.commit();
    await conn.rollback();
    await conn.close();
    await assert.rejects(() => conn.query('SELECT 1'), /cerrada/);
});

test('errores HTTP y de la API de D1 se propagan con mensaje', async () => {
    const apiError = new D1Connection({
        accountId: 'acc', databaseId: 'db-1', apiToken: 'tok',
        fetchImpl: async () => response({ success: false, errors: [{ code: 7500, message: 'boom d1' }], result: null }, 400)
    });
    await assert.rejects(() => apiError.query('SELECT 1'), /boom d1/);

    const entryError = new D1Connection({
        accountId: 'acc', databaseId: 'db-1', apiToken: 'tok',
        fetchImpl: async () => response(okPayload([{ success: false, results: [], meta: {} }]))
    });
    await assert.rejects(() => entryError.query('SELECT 1'), /D1 statement failed/);
});

test('withSavepoint sobre D1 no envía SAVEPOINT (REST sin sesión)', async () => {
    const sqls = [];
    const conn = new D1Connection({
        accountId: 'acc',
        databaseId: 'db-1',
        apiToken: 'tok',
        fetchImpl: async (_url, init) => {
            sqls.push(JSON.parse(init.body).sql);
            return response(okPayload([d1Result({ changes: 1 })]));
        }
    });
    const out = await db.withSavepoint(conn, 'prediction_0', async () => {
        await conn.query('INSERT INTO t VALUES (1)');
        return 'saved';
    });
    assert.equal(out, 'saved');
    assert.ok(!sqls.some(sql => /SAVEPOINT/i.test(sql)));
});

test('openDb elige D1 con LA_D1_* (prioridad sobre Turso) e inicializa schema', async () => {
    const prev = snapshotEnv();
    process.env.LA_D1_ACCOUNT_ID = 'acc-test';
    process.env.LA_D1_DATABASE_ID = 'db-test';
    process.env.LA_D1_API_TOKEN = 'd1-token';
    process.env.LA_TURSO_URL = 'libsql://old.turso.io';
    process.env.LA_TURSO_AUTH_TOKEN = 'turso-token';
    const bodies = [];
    const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        const count = Array.isArray(body.batch) ? body.batch.length : 1;
        return response(okPayload(Array.from({ length: count }, () => d1Result())));
    };
    try {
        const conn = await db.openDb({ fetchImpl });
        assert.equal(conn.kind, 'd1');
        assert.match(conn.url, /api\.cloudflare\.com\/client\/v4\/accounts\/acc-test\/d1\/database\/db-test\/query$/);
        assert.ok(bodies.length >= 1);
        assert.equal(db.hasRemoteDatabaseConfig(), true);
        await conn.close();
    } finally {
        restoreEnv(prev);
    }
});

test('openDb rechaza configuración D1 parcial', async () => {
    const prev = snapshotEnv();
    process.env.LA_D1_ACCOUNT_ID = 'acc-test';
    delete process.env.LA_D1_DATABASE_ID;
    delete process.env.LA_D1_API_TOKEN;
    delete process.env.LA_TURSO_URL;
    delete process.env.LA_TURSO_AUTH_TOKEN;
    try {
        await assert.rejects(() => db.openDb(), /LA_D1_ACCOUNT_ID, LA_D1_DATABASE_ID y LA_D1_API_TOKEN/);
    } finally {
        restoreEnv(prev);
    }
});
