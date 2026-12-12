'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../src/db/db');
const { migrateDatabase, orderTablesByParents } = require('../src/db/migrate');

test('orderTablesByParents pone padres antes que hijas', () => {
    const ordered = orderTablesByParents(
        ['x_child', 'x_parent', 'a_alone'],
        new Map([
            ['x_child', ['x_parent']],
            ['x_parent', []],
            ['a_alone', []]
        ])
    );
    assert.ok(ordered.indexOf('x_parent') < ordered.indexOf('x_child'));
    assert.equal(ordered.length, 3);
});

test('migrateDatabase copia filas sqlite->sqlite respetando FK y valores', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-db-'));
    const sourcePath = path.join(dir, 'source.sqlite');
    const targetPath = path.join(dir, 'target.sqlite');
    const source = await db.openDb({ dbPath: sourcePath });
    const target = await db.openDb({ dbPath: targetPath });
    try {
        await source.exec(`
            CREATE TABLE x_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES x_parent(id), val REAL, note TEXT);
            CREATE TABLE x_parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        `);
        await source.query('INSERT INTO x_parent (id, name) VALUES (?, ?)', [1, 'uno']);
        await source.query('INSERT INTO x_parent (id, name) VALUES (?, ?)', [2, 'dos']);
        await source.query('INSERT INTO x_child (id, parent_id, val, note) VALUES (?, ?, ?, ?)', [10, 2, 1.5, null]);
        await source.query('INSERT INTO x_child (id, parent_id, val, note) VALUES (?, ?, ?, ?)', [11, 1, 0.25, 'hola']);

        await target.exec(`
            CREATE TABLE x_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES x_parent(id), val REAL, note TEXT);
            CREATE TABLE x_parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
        `);

        const result = await migrateDatabase(source, target, { batchSize: 1 });
        assert.equal(result.tables.x_parent, 2);
        assert.equal(result.tables.x_child, 2);
        assert.equal(result.totalRows, 4);

        const parents = await target.query('SELECT id, name FROM x_parent ORDER BY id');
        assert.deepEqual(parents.rows.map(row => ({ ...row })), [{ id: 1, name: 'uno' }, { id: 2, name: 'dos' }]);
        const children = await target.query('SELECT id, parent_id, val, note FROM x_child ORDER BY id');
        assert.deepEqual(children.rows.map(row => ({ ...row })), [
            { id: 10, parent_id: 2, val: 1.5, note: null },
            { id: 11, parent_id: 1, val: 0.25, note: 'hola' }
        ]);

        const target2 = await db.openDb({ dbPath: path.join(dir, 'target2.sqlite') });
        try {
            await target2.exec(`
                CREATE TABLE x_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES x_parent(id), val REAL, note TEXT);
                CREATE TABLE x_parent (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
            `);
            const partial = await migrateDatabase(source, target2, { excludeTables: ['x_child'] });
            assert.equal(partial.tables.x_parent, 2);
            assert.equal(partial.tables.x_child, undefined);
            assert.equal(partial.totalRows, 2);
        } finally {
            await target2.close().catch(() => {});
        }
    } finally {
        await source.close().catch(() => {});
        await target.close().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
