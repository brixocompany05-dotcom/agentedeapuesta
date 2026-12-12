'use strict';

/**
 * Migración genérica de datos entre conexiones compatibles (query/batch/exec):
 * copia todas las tablas de origen a destino preservando valores y orden
 * padre->hijo según FK. Pensada para rescatar la base Turso bloqueada por
 * cuota hacia Cloudflare D1 una vez liberada la cuota.
 */

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(name, kind) {
    if (!IDENTIFIER_RE.test(String(name || ''))) throw new Error(`identificador ${kind} inválido: ${name}`);
    return String(name);
}

async function listTables(conn) {
    const result = await conn.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    return (result.rows || []).map(row => assertIdentifier(row.name, 'tabla'));
}

async function tableColumns(conn, table) {
    assertIdentifier(table, 'tabla');
    const result = await conn.query(`PRAGMA table_info(${table})`);
    return (result.rows || []).map(row => assertIdentifier(row.name, 'columna'));
}

async function foreignParents(conn, table) {
    assertIdentifier(table, 'tabla');
    try {
        const result = await conn.query(`PRAGMA foreign_key_list(${table})`);
        return [...new Set((result.rows || []).map(row => row.table).filter(Boolean))];
    } catch (_) {
        return [];
    }
}

/** Ordena tablas para que toda tabla padre se copie antes que sus hijas. */
function orderTablesByParents(tables, parentsByTable) {
    const known = new Set(tables);
    const remaining = new Set(tables);
    const ordered = [];
    while (remaining.size) {
        let progressed = false;
        for (const table of [...remaining].sort()) {
            const parents = (parentsByTable.get(table) || []).filter(parent => known.has(parent) && parent !== table);
            if (parents.every(parent => !remaining.has(parent))) {
                ordered.push(table);
                remaining.delete(table);
                progressed = true;
            }
        }
        if (!progressed) {
            // Ciclo de FKs: se continúa en orden alfabético.
            const [first] = [...remaining].sort();
            ordered.push(first);
            remaining.delete(first);
        }
    }
    return ordered;
}

async function countRows(conn, table) {
    assertIdentifier(table, 'tabla');
    const result = await conn.query(`SELECT COUNT(*) AS n FROM ${table}`);
    return Number(result.rows?.[0]?.n) || 0;
}

async function insertStatements(targetConn, statements, insertBatchSize) {
    if (!statements.length) return 0;
    if (typeof targetConn.batch === 'function') {
        let changes = 0;
        for (let i = 0; i < statements.length; i += insertBatchSize) {
            const result = await targetConn.batch(statements.slice(i, i + insertBatchSize), 'write');
            changes += Number(result?.changes) || 0;
        }
        return changes;
    }
    if (typeof targetConn.begin === 'function' && typeof targetConn.commit === 'function') {
        await targetConn.begin();
        try {
            let changes = 0;
            for (const statement of statements) {
                const result = await targetConn.query(statement.sql, statement.args);
                changes += Number(result?.changes) || 0;
            }
            await targetConn.commit();
            return changes;
        } catch (error) {
            try { await targetConn.rollback(); } catch (_) {}
            throw error;
        }
    }
    let changes = 0;
    for (const statement of statements) {
        const result = await targetConn.query(statement.sql, statement.args);
        changes += Number(result?.changes) || 0;
    }
    return changes;
}

/**
 * Copia todas las tablas de `sourceConn` a `targetConn`.
 * Paginación por rowid (sin OFFSET) para no re-escanear el origen.
 */
async function migrateDatabase(sourceConn, targetConn, {
    batchSize = 500,
    insertBatchSize = 200,
    excludeTables = [],
    logger = null
} = {}) {
    const excluded = new Set(excludeTables);
    const tables = (await listTables(sourceConn)).filter(table => !excluded.has(table));
    const parentsByTable = new Map();
    for (const table of tables) parentsByTable.set(table, await foreignParents(sourceConn, table));
    const ordered = orderTablesByParents(tables, parentsByTable);

    const summary = {};
    let totalRows = 0;
    for (const table of ordered) {
        const columns = await tableColumns(sourceConn, table);
        if (!columns.length) {
            summary[table] = 0;
            continue;
        }
        const columnList = columns.join(', ');
        const placeholders = columns.map(() => '?').join(', ');
        const insertSql = `INSERT OR REPLACE INTO ${table} (${columnList}) VALUES (${placeholders})`;

        let copied = 0;
        let lastRowid = null;
        for (;;) {
            const where = lastRowid === null ? '' : 'WHERE rowid > ?';
            const params = lastRowid === null ? [] : [lastRowid];
            const result = await sourceConn.query(
                `SELECT rowid AS __migrate_rowid, ${columnList} FROM ${table} ${where} ORDER BY rowid LIMIT ${Math.max(1, Math.trunc(batchSize) || 500)}`,
                params
            );
            const rows = result.rows || [];
            if (!rows.length) break;
            const statements = rows.map(row => ({
                sql: insertSql,
                args: columns.map(column => (row[column] === undefined ? null : row[column]))
            }));
            await insertStatements(targetConn, statements, Math.max(1, Math.trunc(insertBatchSize) || 200));
            copied += rows.length;
            totalRows += rows.length;
            lastRowid = rows[rows.length - 1].__migrate_rowid;
            if (rows.length < batchSize) break;
        }
        summary[table] = copied;
        if (logger && typeof logger.info === 'function') {
            logger.info(JSON.stringify({ event: 'migrate_table_done', table, rows: copied }));
        }
    }
    return { tables: summary, totalRows };
}

module.exports = {
    listTables,
    tableColumns,
    countRows,
    orderTablesByParents,
    migrateDatabase
};
