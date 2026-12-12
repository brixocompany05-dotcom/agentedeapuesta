#!/usr/bin/env node
'use strict';

// En tests nunca se carga .env (mismo criterio que collector.js): LA_TURSO_*
// local no debe desviar los SQLite temporales de la suite hacia Turso real.
if (!process.env.NODE_TEST_CONTEXT) require('../db/env').loadEnv();

/**
 * report.js — reporte rápido del radar PAPER sobre SQLite local o Turso LA_*.
 * Solo lectura. Métricas de volumen y tasa de acierto (won/lost/void).
 * No toca DB de producción ni Telegram.
 */

const fs = require('fs');
const path = require('path');
const db = require('../db/db');

function argValue(argv, flag) {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

function pct(v) {
    return Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : 'n/d';
}

async function main(argv = process.argv.slice(2)) {
    const dbPath = argValue(argv, '--db') || process.env.LA_DB_PATH || db.DEFAULT_DB_PATH;
    const tursoConfigured = typeof db.hasRemoteDatabaseConfig === 'function' ? db.hasRemoteDatabaseConfig() : Boolean(process.env.LA_TURSO_URL && process.env.LA_TURSO_AUTH_TOKEN);
    if (!tursoConfigured && dbPath !== ':memory:' && !fs.existsSync(dbPath)) {
        console.log(`Sin DB en ${dbPath}. Corré primero el collector.`);
        return 0;
    }
    const conn = await db.openDb({ dbPath, readOnly: true });
    try {
        const q = async (sql, ...params) => {
            const rows = (await db.query(conn, sql, params)).rows;
            return rows[0] || null;
        };
        const all = async (sql, ...params) => (await db.query(conn, sql, params)).rows;

        console.log('=== LIVE ANALYST — REPORT ===');
        console.log(`DB: ${conn.kind === 'turso' ? 'Turso (LA_*)' : conn.kind === 'd1' ? 'Cloudflare D1 (LA_D1_*)' : path.resolve(dbPath)}`);

        const snapshots = Number((await q('SELECT COUNT(*) AS n FROM snapshots'))?.n || 0);
        console.log(`\nSnapshots: ${snapshots}`);
        for (const r of await all(`
            SELECT COALESCE(delta_quality, 'missing') AS q, COUNT(*) AS n
            FROM snapshots GROUP BY COALESCE(delta_quality, 'missing') ORDER BY q
        `)) {
            console.log(`  delta_quality ${r.q}: ${r.n}`);
        }

        console.log('\nPredicciones por mercado/veredicto:');
        const predRows = await all(`
            SELECT market_key, verdict, COUNT(*) AS n
            FROM model_predictions GROUP BY market_key, verdict ORDER BY market_key, verdict
        `);
        if (!predRows.length) console.log('  (sin model_predictions)');
        for (const r of predRows) console.log(`  ${r.market_key} ${r.verdict}: ${r.n}`);

        console.log('\nAlerts por veredicto/estado:');
        const alertRows = await all(`
            SELECT verdict, status, COUNT(*) AS n
            FROM alerts GROUP BY verdict, status ORDER BY verdict, status
        `);
        if (!alertRows.length) console.log('  (sin alerts)');
        for (const r of alertRows) console.log(`  ${r.verdict} ${r.status}: n=${r.n}`);

        const count = async (sql, ...params) => Number((await q(sql, ...params))?.n || 0);
        const won = await count("SELECT COUNT(*) AS n FROM alerts WHERE status='won'");
        const lost = await count("SELECT COUNT(*) AS n FROM alerts WHERE status='lost'");
        const voided = await count("SELECT COUNT(*) AS n FROM alerts WHERE status='void'");
        const open = await count("SELECT COUNT(*) AS n FROM alerts WHERE status='open'");
        const settled = won + lost;
        const hit = settled ? won / settled : null;
        console.log('\nLiquidación de alertas:');
        console.log(`  won=${won} lost=${lost} void=${voided} open=${open}`);
        console.log(`  hit_rate=${pct(hit)} (sobre won+lost=${settled})`);

        const m2Window = await count(`
            SELECT COUNT(*) AS n FROM snapshots
            WHERE score_home=0 AND score_away=0 AND minute BETWEEN 25 AND 35 AND period='1H'
        `);
        const m2Preds = await count("SELECT COUNT(*) AS n FROM model_predictions WHERE market_key='HT_UNDER_0_5'");
        const m2Alerts = await count("SELECT COUNT(*) AS n FROM alerts WHERE market_key='HT_UNDER_0_5'");
        console.log('\nCobertura M2 (0-0, 25-35, 1H):');
        console.log(`  snapshots_ventana=${m2Window}`);
        console.log(`  predicciones_M2=${m2Preds} alerts_M2=${m2Alerts}`);

        console.log('\nModelos:');
        for (const r of await all('SELECT model_version, train_n, active, created_at FROM model_registry ORDER BY model_version')) {
            console.log(`  ${r.model_version} active=${r.active} train_n=${r.train_n} created=${r.created_at}`);
        }
        console.log('\nNota: solo tasa de acierto won/lost; no hay P/L ni cuotas.');
    } finally {
        await conn.close();
    }
    return 0;
}

if (require.main === module) {
    main().then(code => process.exit(code)).catch(err => {
        console.error(`report.js falló: ${err.message}`);
        process.exit(1);
    });
}

module.exports = { main };
