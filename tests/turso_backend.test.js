'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    TursoConnection,
    normalizePipelineUrl,
    encodeArg,
    splitSqlStatements
} = require('../src/db/turso_backend');
const db = require('../src/db/db');

function response(payload, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload)
    };
}

function executeResult({ cols = [], rows = [], changes = 0 } = {}) {
    return {
        type: 'ok',
        response: {
            type: 'execute',
            result: {
                cols: cols.map(name => ({ name })),
                rows,
                affected_row_count: changes,
                last_insert_rowid: null
            }
        }
    };
}

test('normaliza libsql/https y codifica null/float/text', () => {
    assert.equal(normalizePipelineUrl('libsql://demo.turso.io'), 'https://demo.turso.io/v2/pipeline');
    assert.equal(normalizePipelineUrl('https://demo.turso.io/'), 'https://demo.turso.io/v2/pipeline');
    assert.deepEqual(encodeArg(null), { type: 'null' });
    assert.deepEqual(encodeArg(1.5), { type: 'float', value: 1.5 });
    assert.deepEqual(encodeArg('x'), { type: 'text', value: 'x' });
    assert.deepEqual(splitSqlStatements("CREATE TABLE a(x); INSERT INTO a VALUES ('a;b');"), [
        'CREATE TABLE a(x)',
        "INSERT INTO a VALUES ('a;b')"
    ]);
});

test('query envía nulls y decodifica filas', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return response({
            results: [
                executeResult({ cols: ['a', 'b'], rows: [[{ type: 'integer', value: '1' }, { type: 'null' }]] }),
                { type: 'ok', response: { type: 'close' } }
            ]
        });
    };
    const conn = new TursoConnection({ url: 'libsql://demo.turso.io', token: 't', fetchImpl });
    const res = await conn.query('SELECT ? AS a, ? AS b', [1, null]);
    assert.deepEqual(res.rows, [{ a: 1, b: null }]);
    assert.equal(calls[0].url, 'https://demo.turso.io/v2/pipeline');
    assert.deepEqual(calls[0].body.requests[0].stmt.args, [
        { type: 'integer', value: '1' },
        { type: 'null' }
    ]);
    assert.equal(calls[0].body.requests[1].type, 'close');
});

test('batch Turso envía todas las inserciones en una sola petición HTTP', async () => {
    const calls = [];
    const conn = new TursoConnection({
        url: 'https://demo.turso.io',
        token: 't',
        fetchImpl: async (_url, init) => {
            calls.push(JSON.parse(init.body));
            return response({
                results: [
                    executeResult({ changes: 1 }),
                    executeResult({ changes: 1 }),
                    { type: 'ok', response: { type: 'close' } }
                ]
            });
        }
    });
    const result = await conn.batch([
        { sql: 'INSERT INTO t VALUES (?)', args: ['a'] },
        { sql: 'INSERT INTO t VALUES (?)', args: ['b'] }
    ], 'write');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].requests.filter(request => request.type === 'execute').length, 2);
    assert.equal(result.changes, 2);
});

test('transacción usa baton para BEGIN, query y COMMIT', async () => {
    const bodies = [];
    const queue = [
        response({ baton: 'b1', results: [executeResult()] }),
        response({ baton: 'b1', results: [executeResult({ cols: ['n'], rows: [[{ type: 'integer', value: '7' }]] })] }),
        response({ baton: null, results: [executeResult()] })
    ];
    const fetchImpl = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return queue.shift();
    };
    const conn = new TursoConnection({ url: 'https://demo.turso.io', token: 't', fetchImpl });
    await conn.begin();
    const col = await conn.query('SELECT 7 AS n');
    await conn.commit();
    assert.equal(col.rows[0].n, 7);
    assert.equal(bodies[0].baton, undefined);
    assert.equal(bodies[0].requests[0].stmt.sql, 'BEGIN');
    assert.equal(bodies[1].baton, 'b1');
    assert.equal(bodies[1].requests[0].stmt.sql, 'SELECT 7 AS n');
    assert.equal(bodies[2].baton, 'b1');
    assert.equal(bodies[2].requests[0].stmt.sql, 'COMMIT');
    assert.equal(bodies[2].requests[1].type, 'close');
});

test('openDb elige Turso solo con LA_TURSO_* e inicializa schema', async () => {
    const prevUrl = process.env.LA_TURSO_URL;
    const prevToken = process.env.LA_TURSO_AUTH_TOKEN;
    process.env.LA_TURSO_URL = 'libsql://la-test.turso.io';
    process.env.LA_TURSO_AUTH_TOKEN = 'la-token';
    const bodies = [];
    const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        return response({
            baton: null,
            results: body.requests.map(r => r.type === 'execute'
                ? executeResult()
                : { type: 'ok', response: { type: 'close' } })
        });
    };
    try {
        const conn = await db.openDb({ fetchImpl });
        assert.equal(conn.kind, 'turso');
        assert.ok(bodies[0].requests.some(r => r.type === 'execute' && /CREATE TABLE IF NOT EXISTS la_locks/.test(r.stmt.sql)));
        assert.ok(bodies[0].requests.some(r => r.type === 'close'));
        await conn.close();
    } finally {
        if (prevUrl === undefined) delete process.env.LA_TURSO_URL;
        else process.env.LA_TURSO_URL = prevUrl;
        if (prevToken === undefined) delete process.env.LA_TURSO_AUTH_TOKEN;
        else process.env.LA_TURSO_AUTH_TOKEN = prevToken;
    }
});

test('openDb rechaza configuración Turso parcial', async () => {
    const prevUrl = process.env.LA_TURSO_URL;
    const prevToken = process.env.LA_TURSO_AUTH_TOKEN;
    process.env.LA_TURSO_URL = 'libsql://la-test.turso.io';
    delete process.env.LA_TURSO_AUTH_TOKEN;
    try {
        await assert.rejects(() => db.openDb(), /ambos definidos/);
    } finally {
        if (prevUrl === undefined) delete process.env.LA_TURSO_URL;
        else process.env.LA_TURSO_URL = prevUrl;
        if (prevToken === undefined) delete process.env.LA_TURSO_AUTH_TOKEN;
        else process.env.LA_TURSO_AUTH_TOKEN = prevToken;
    }
});

test('initSchema agrega columnas y tolera duplicados en Turso mock', async () => {
    let phase = 0;
    const alterStatements = [];
    const fetchImpl = async (_url, init) => {
        const body = JSON.parse(init.body);
        const sqls = (body.requests || [])
            .filter(r => r.type === 'execute')
            .map(r => r.stmt.sql);
        const alters = sqls.filter(s => /^ALTER TABLE/i.test(s));
        if (alters.length) {
            alterStatements.push(...alters);
            if (phase > 0) {
                return response({
                    results: [{ type: 'error', error: { message: 'duplicate column name: x' } }]
                });
            }
        }
        return response({
            baton: null,
            results: (body.requests || []).map(r => r.type === 'execute'
                ? executeResult()
                : { type: 'ok', response: { type: 'close' } })
        });
    };
    const conn = new TursoConnection({ url: 'https://demo.turso.io', token: 't', fetchImpl });
    await db.initSchema(conn);
    phase = 1;
    await db.initSchema(conn);
    assert.ok(alterStatements.some(s => /ADD COLUMN reason_codes/.test(s)));
    assert.ok(alterStatements.some(s => /ADD COLUMN alerts_total/.test(s)));
    assert.ok(alterStatements.some(s => /ADD COLUMN alerts_open/.test(s)));
});

test('maneja error SQL y HTTP', async () => {
    const sqlError = new TursoConnection({
        url: 'https://demo.turso.io',
        token: 't',
        fetchImpl: async () => response({ results: [{ type: 'error', error: { message: 'boom' } }] })
    });
    await assert.rejects(() => sqlError.query('SELECT 1'), /boom/);

    const httpError = new TursoConnection({
        url: 'https://demo.turso.io',
        token: 't',
        fetchImpl: async () => response({ error: 'bad' }, 500)
    });
    await assert.rejects(() => httpError.query('SELECT 1'), /HTTP 500/);
});
