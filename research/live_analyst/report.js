#!/usr/bin/env node
'use strict';

require('./env').loadEnv();

/**
 * report.js — reporte rápido F1 sobre la SQLite local.
 * Solo lectura. No toca DB de producción ni Telegram.
 *
 * Uso:
 *   node research/live_analyst/report.js
 *   node research/live_analyst/report.js --db research/live_analyst/data/live_analyst.sqlite
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const db = require('./db');

function argValue(argv, flag) {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

function pct(v) {
    return Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : 'n/d';
}

function main(argv = process.argv.slice(2)) {
    const dbPath = argValue(argv, '--db') || process.env.LA_DB_PATH || db.DEFAULT_DB_PATH;
    if (!fs.existsSync(dbPath)) {
        console.log(`Sin DB en ${dbPath}. Corré primero el collector.`);
        return 0;
    }
    const conn = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const q = (sql, ...params) => conn.prepare(sql).get(...params);
        const all = (sql, ...params) => conn.prepare(sql).all(...params);

        console.log('=== LIVE ANALYST F1 — REPORT ===');
        console.log(`DB: ${path.resolve(dbPath)}`);

        const snapshots = Number(q('SELECT COUNT(*) AS n FROM snapshots').n);
        console.log(`\nSnapshots: ${snapshots}`);
        for (const r of all(`
            SELECT COALESCE(delta_quality, 'missing') AS q, COUNT(*) AS n
            FROM snapshots GROUP BY COALESCE(delta_quality, 'missing') ORDER BY q
        `)) {
            console.log(`  delta_quality ${r.q}: ${r.n}`);
        }

        console.log('\nPredicciones por mercado/veredicto:');
        const predRows = all(`
            SELECT market_key, verdict, COUNT(*) AS n
            FROM model_predictions GROUP BY market_key, verdict ORDER BY market_key, verdict
        `);
        if (!predRows.length) console.log('  (sin model_predictions)');
        for (const r of predRows) console.log(`  ${r.market_key} ${r.verdict}: ${r.n}`);

        console.log('\nAlerts:');
        const alertRows = all(`
            SELECT verdict, status, COUNT(*) AS n, COALESCE(SUM(profit_1u), 0) AS profit
            FROM alerts GROUP BY verdict, status ORDER BY verdict, status
        `);
        if (!alertRows.length) console.log('  (sin alerts)');
        for (const r of alertRows) {
            console.log(`  ${r.verdict} ${r.status}: n=${r.n} profit=${Number(r.profit).toFixed(2)}u`);
        }

        const won = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='ENTRAR' AND status='won'").n);
        const lost = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='ENTRAR' AND status='lost'").n);
        const voided = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='ENTRAR' AND status='void'").n);
        const open = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='ENTRAR' AND status='open'").n);
        const profit = Number(q("SELECT COALESCE(SUM(profit_1u),0) AS p FROM alerts WHERE verdict='ENTRAR' AND status IN ('won','lost')").p);
        const settled = won + lost;
        const hit = settled ? won / settled : null;
        const roi = settled ? profit / settled : null;
        console.log('\nLiquidación ENTRAR:');
        console.log(`  won=${won} lost=${lost} void=${voided} open=${open}`);
        console.log(`  acierto=${pct(hit)} ROI flat 1u=${pct(roi)} profit=${profit.toFixed(2)}u`);

        const noEntrar = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='NO ENTRAR - mal precio'").n);
        const noEntrarWon = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='NO ENTRAR - mal precio' AND status='won'").n);
        const noEntrarLost = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE verdict='NO ENTRAR - mal precio' AND status='lost'").n);
        console.log('\nNO ENTRAR - mal precio:');
        console.log(`  total=${noEntrar} habría_ganado=${noEntrarWon} habría_perdido=${noEntrarLost}`);

        const m2Window = Number(q(`
            SELECT COUNT(*) AS n FROM snapshots
            WHERE score_home=0 AND score_away=0 AND minute BETWEEN 20 AND 32 AND period='1H'
        `).n);
        const m2WithLine = Number(q(`
            SELECT COUNT(DISTINCT s.snapshot_id) AS n
            FROM snapshots s
            JOIN snapshot_markets m ON m.snapshot_id = s.snapshot_id
            WHERE s.score_home=0 AND s.score_away=0 AND s.minute BETWEEN 20 AND 32
              AND s.period='1H' AND m.market_key='HT_UNDER_0_5'
        `).n);
        const m2Preds = Number(q("SELECT COUNT(*) AS n FROM model_predictions WHERE market_key='HT_UNDER_0_5'").n);
        const m2Alerts = Number(q("SELECT COUNT(*) AS n FROM alerts WHERE market_key='HT_UNDER_0_5'").n);
        console.log('\nCobertura M2 (0-0, 20-32, 1H):');
        console.log(`  snapshots_ventana=${m2Window} con_linea_0.5=${m2WithLine} linea_faltante=${Math.max(0, m2Window - m2WithLine)}`);
        console.log(`  predicciones_M2=${m2Preds} alerts_M2=${m2Alerts}`);

        console.log('\nModelos:');
        for (const r of all('SELECT model_version, train_n, active, created_at FROM model_registry ORDER BY model_version')) {
            console.log(`  ${r.model_version} active=${r.active} train_n=${r.train_n} created=${r.created_at}`);
        }
        console.log('\nNota: ROI de alerts ENTRAR; NO ENTRAR se audita aparte y nunca cuenta como apuesta.');
    } finally {
        conn.close();
    }
    return 0;
}

if (require.main === module) {
    try { process.exit(main()); } catch (err) {
        console.error(`report.js falló: ${err.message}`);
        process.exit(1);
    }
}

module.exports = { main };
