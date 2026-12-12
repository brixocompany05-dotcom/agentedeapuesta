'use strict';

/**
 * Rescata los datos de la base Turso (LA_TURSO_*) hacia Cloudflare D1 (LA_D1_*).
 * Uso:
 *   node scripts/migrate_turso_to_d1.js --dry-run   (solo conteos, no escribe)
 *   node scripts/migrate_turso_to_d1.js             (copia; exige destino vacío o --force)
 *
 * Requiere cuota de Turso liberada (reset mensual o plan pago): con la cuota
 * agotada, Turso bloquea hasta el primer SELECT.
 */

require('../src/db/env').loadEnv();
const { TursoConnection } = require('../src/db/turso_backend');
const { D1Connection } = require('../src/db/d1_backend');
const { initSchema } = require('../src/db/db');
const { listTables, countRows, migrateDatabase } = require('../src/db/migrate');

async function main() {
    const tursoUrl = String(process.env.LA_TURSO_URL || '').trim();
    const tursoToken = String(process.env.LA_TURSO_AUTH_TOKEN || '').trim();
    const accountId = String(process.env.LA_D1_ACCOUNT_ID || '').trim();
    const databaseId = String(process.env.LA_D1_DATABASE_ID || '').trim();
    const d1Token = String(process.env.LA_D1_API_TOKEN || '').trim();
    const missing = [];
    if (!tursoUrl) missing.push('LA_TURSO_URL');
    if (!tursoToken) missing.push('LA_TURSO_AUTH_TOKEN');
    if (!accountId) missing.push('LA_D1_ACCOUNT_ID');
    if (!databaseId) missing.push('LA_D1_DATABASE_ID');
    if (!d1Token) missing.push('LA_D1_API_TOKEN');
    if (missing.length) throw new Error(`Faltan variables: ${missing.join(', ')}`);

    const dryRun = process.argv.includes('--dry-run');
    const force = process.argv.includes('--force');
    // snapshots/snapshot_markets son el feed crudo del colector (volumen
    // enorme): por defecto no se migran para no chocar con la cuota de
    // escritura diaria de D1. Usá --include-snapshots para traerlas igual.
    const excludeTables = process.argv.includes('--include-snapshots')
        ? []
        : ['snapshots', 'snapshot_markets'];
    const source = new TursoConnection({ url: tursoUrl, token: tursoToken });
    const target = new D1Connection({ accountId, databaseId, apiToken: d1Token });
    try {
        const tables = (await listTables(source)).filter(table => !excludeTables.includes(table));
        if (excludeTables.length) {
            console.log(JSON.stringify({ event: 'migrate_excluding_tables', tables: excludeTables }));
        }
        const counts = {};
        let total = 0;
        for (const table of tables) {
            counts[table] = await countRows(source, table);
            total += counts[table];
        }
        console.log(JSON.stringify({ event: 'turso_source_counts', tables: counts, totalRows: total }, null, 2));
        if (dryRun) return;

        await initSchema(target);
        const targetTables = await listTables(target);
        let targetRows = 0;
        for (const table of targetTables) targetRows += await countRows(target, table);
        if (targetRows > 0 && !force) {
            throw new Error(`El destino D1 ya tiene ${targetRows} filas; abortando (usá --force para sobrescribir con INSERT OR REPLACE).`);
        }
        const result = await migrateDatabase(source, target, { logger: console, excludeTables });
        console.log(JSON.stringify({ event: 'migrate_turso_to_d1_done', ...result }, null, 2));
    } finally {
        await source.close().catch(() => {});
        await target.close().catch(() => {});
    }
}

main().catch(error => {
    console.error(JSON.stringify({ event: 'migrate_turso_to_d1_failed', error: String(error?.message || error) }));
    process.exit(1);
});
