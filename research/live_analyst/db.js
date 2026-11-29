'use strict';

/**
 * db.js — capa única de acceso a SQLite para F0.
 *
 * Objetivo: que collector.js nunca escriba SQL suelto. Cuando se migre a Turso,
 * se reemplaza esta implementación por un adapter HTTP con las mismas funciones.
 *
 * No importa ni escribe nada de producción. DB por defecto:
 *   research/live_analyst/data/live_analyst.sqlite  (gitignored)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DEFAULT_DB_PATH = path.join(ROOT, 'data', 'live_analyst.sqlite');
const SCHEMA_PATH = path.join(ROOT, 'schema.sql');

function nowIso() {
    return new Date().toISOString();
}

function ensureDir(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function initSchema(db, schemaPath = SCHEMA_PATH) {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(fs.readFileSync(schemaPath, 'utf8'));
    return db;
}

function openDb(dbPath = process.env.LA_DB_PATH || DEFAULT_DB_PATH) {
    ensureDir(dbPath);
    const db = new DatabaseSync(dbPath);
    initSchema(db);
    return db;
}

function withTransaction(db, fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
        const result = fn();
        db.exec('COMMIT;');
        return result;
    } catch (err) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw err;
    }
}

/**
 * Ejecuta fn dentro de un SAVEPOINT. Si fn falla, revierte solo ese savepoint
 * y deja intacta la transacción externa (snapshot/cierre).
 */
function withSavepoint(db, name, fn) {
    const safe = String(name || 'sp').replace(/[^a-zA-Z0-9_]/g, '_');
    db.exec(`SAVEPOINT ${safe};`);
    try {
        const result = fn();
        db.exec(`RELEASE ${safe};`);
        return result;
    } catch (err) {
        try { db.exec(`ROLLBACK TO ${safe};`); } catch (_) {}
        try { db.exec(`RELEASE ${safe};`); } catch (_) {}
        throw err;
    }
}

function snapshotId(matchId, period, minute) {
    return crypto.createHash('sha1')
        .update(`${matchId}|${period}|${minute}`)
        .digest('hex');
}

function alertId(parts) {
    return crypto.createHash('sha1')
        .update(JSON.stringify(parts))
        .digest('hex');
}

function _clean(value) {
    return value === undefined ? null : value;
}

/** UPSERT genérico para tablas internas (nombres controlados por el código). */
function upsert(db, table, row, conflictCols) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    if (!cols.length) throw new Error(`upsert ${table}: fila vacía`);
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols
        .filter(c => !conflictCols.includes(c))
        .map(c => `${c} = excluded.${c}`)
        .join(', ');
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
                 ON CONFLICT(${conflictCols.join(', ')}) DO UPDATE SET ${updates}`;
    return db.prepare(sql).run(...cols.map(c => _clean(row[c])));
}

function upsertMatch(db, row) {
    return upsert(db, 'matches', row, ['match_id']);
}

function upsertSnapshot(db, row) {
    return upsert(db, 'snapshots', row, ['match_id', 'period', 'minute']);
}

function upsertSnapshotMarket(db, row) {
    return upsert(db, 'snapshot_markets', row, ['snapshot_id', 'market_key', 'selection', 'bookmaker']);
}

function deleteSnapshotMarkets(db, snapshotId) {
    return db.prepare('DELETE FROM snapshot_markets WHERE snapshot_id = ?').run(String(snapshotId));
}

function upsertPrediction(db, row) {
    return upsert(db, 'model_predictions', row, ['prediction_id']);
}

function ensureModelRegistry(db, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const sql = `INSERT INTO model_registry (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(model_version) DO NOTHING`;
    return db.prepare(sql).run(...cols.map(c => _clean(row[c])));
}

function getModelRegistry(db, version) {
    return db.prepare('SELECT * FROM model_registry WHERE model_version = ?').get(String(version));
}

/** Inserta una alerta solo si su alert_id determinístico no existe. */
function insertAlertIfAbsent(db, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const sql = `INSERT INTO alerts (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(alert_id) DO NOTHING`;
    return db.prepare(sql).run(...cols.map(c => _clean(row[c])));
}

function getAlert(db, alertId) {
    return db.prepare('SELECT * FROM alerts WHERE alert_id = ?').get(String(alertId));
}

function getLastAlertAt(db, matchId, marketKey) {
    const row = db.prepare(`
        SELECT created_at FROM alerts
        WHERE match_id = ? AND market_key = ?
        ORDER BY created_at DESC LIMIT 1
    `).get(String(matchId), String(marketKey));
    return row?.created_at || null;
}

function countAlertsForMatch(db, matchId) {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE match_id = ?')
        .get(String(matchId)).n);
}

function markAlertSent(db, alertId, attempts = 1) {
    return db.prepare(`
        UPDATE alerts
        SET sent_at = ?, send_error = NULL, send_attempts = ?
        WHERE alert_id = ?
    `).run(nowIso(), Number(attempts), String(alertId));
}

function markAlertError(db, alertId, error, attempts = 0) {
    return db.prepare(`
        UPDATE alerts
        SET send_error = ?, send_attempts = ?
        WHERE alert_id = ?
    `).run(String(error || 'send_error'), Number(attempts), String(alertId));
}

function recordRun(db, row) {
    return upsert(db, 'collector_runs', row, ['run_id']);
}

function getMatch(db, matchId) {
    return db.prepare('SELECT * FROM matches WHERE match_id = ?').get(String(matchId));
}

function getRecentSnapshots(db, matchId, period, fromIso, toIso, limit = 12) {
    return db.prepare(`
        SELECT * FROM snapshots
        WHERE match_id = ? AND period = ?
          AND captured_at_utc >= ? AND captured_at_utc <= ?
        ORDER BY captured_at_utc DESC
        LIMIT ?
    `).all(String(matchId), String(period), String(fromIso), String(toIso), Number(limit));
}

function getLastSnapshots(db, matchId, limit = 3) {
    return db.prepare(`
        SELECT * FROM snapshots
        WHERE match_id = ?
        ORDER BY captured_at_utc DESC
        LIMIT ?
    `).all(String(matchId), Number(limit));
}

function getPendingMatches(db, sinceIso, limit = 12) {
    return db.prepare(`
        SELECT * FROM matches
        WHERE status IN ('live', 'ht')
          AND kickoff_utc >= ?
        ORDER BY kickoff_utc ASC
        LIMIT ?
    `).all(String(sinceIso), Number(limit));
}

function updateMatchHT(db, matchId, htHome, htAway, snapshotAt) {
    db.prepare(`
        UPDATE matches
        SET status = 'ht', ht_home = ?, ht_away = ?, last_snapshot_at = ?
        WHERE match_id = ?
    `).run(htHome, htAway, snapshotAt, String(matchId));
}

function updateMatchFT(db, matchId, {
    ftHome, ftAway, ft90Home, ft90Away, snapshotAt, closedAt
}) {
    db.prepare(`
        UPDATE matches
        SET status = 'ft',
            ft_home = ?, ft_away = ?,
            ft90_home = ?, ft90_away = ?,
            last_snapshot_at = ?, closed_at = ?
        WHERE match_id = ?
    `).run(
        ftHome, ftAway, ft90Home, ft90Away,
        snapshotAt, closedAt || nowIso(), String(matchId)
    );
}

function markAbandoned(db, matchId, snapshotAt) {
    db.prepare(`
        UPDATE matches
        SET status = 'abandoned', last_snapshot_at = ?, closed_at = ?
        WHERE match_id = ?
    `).run(snapshotAt, nowIso(), String(matchId));
}

/**
 * Liquida M2 (Under 0.5 HT) al descanso.
 * Si el marcador HT es 0-0: won y profit = cuota-1; si no: lost y -1.
 */
function settleHTAlerts(db, matchId, htHome, htAway) {
    return db.prepare(`
        UPDATE alerts
        SET status = CASE WHEN ? = 0 AND ? = 0 THEN 'won' ELSE 'lost' END,
            profit_1u = CASE
                WHEN verdict <> 'ENTRAR' THEN 0.0
                WHEN ? = 0 AND ? = 0 THEN (COALESCE(market_odds, min_odds) - 1.0)
                ELSE -1.0
            END,
            settled_at = ?,
            settlement_basis = 'HT_0_0'
        WHERE match_id = ?
          AND market_key = 'HT_UNDER_0_5'
          AND status = 'open'
    `).run(Number(htHome), Number(htAway), Number(htHome), Number(htAway), nowIso(), String(matchId));
}

/**
 * Liquida M1 (Over current+0.5) y M3 (Team Over current+0.5) a los 90'.
 * Si ft90 es null (no reconstruible), deja void.
 */
function settleFTAlerts(db, matchId, ft90Home, ft90Away) {
    if (ft90Home === null || ft90Away === null || ft90Home === undefined || ft90Away === undefined) {
        return voidOpenAlerts(db, matchId, 'ft90_missing');
    }
    const h = Number(ft90Home);
    const a = Number(ft90Away);
    return db.prepare(`
        UPDATE alerts
        SET status = CASE
                WHEN market_key = 'OVER_CURRENT_PLUS_0_5'
                     AND (? + ?) > line THEN 'won'
                WHEN market_key = 'OVER_CURRENT_PLUS_0_5'
                     AND (? + ?) <= line THEN 'lost'
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5'
                     AND selection = 'home' AND ? > line THEN 'won'
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5'
                     AND selection = 'away' AND ? > line THEN 'won'
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5' THEN 'lost'
                ELSE 'void'
            END,
            profit_1u = CASE
                WHEN verdict <> 'ENTRAR' THEN 0.0
                WHEN market_key = 'OVER_CURRENT_PLUS_0_5' AND (? + ?) > line
                    THEN (COALESCE(market_odds, min_odds) - 1.0)
                WHEN market_key = 'OVER_CURRENT_PLUS_0_5' AND (? + ?) <= line
                    THEN -1.0
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5'
                     AND selection = 'home' AND ? > line
                    THEN (COALESCE(market_odds, min_odds) - 1.0)
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5'
                     AND selection = 'away' AND ? > line
                    THEN (COALESCE(market_odds, min_odds) - 1.0)
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5' THEN -1.0
                ELSE 0.0
            END,
            settled_at = ?,
            settlement_basis = CASE
                WHEN market_key = 'OVER_CURRENT_PLUS_0_5' THEN 'FT90_TOTAL_GT_LINE'
                WHEN market_key = 'TEAM_OVER_CURRENT_PLUS_0_5' THEN 'FT90_TEAM_GT_LINE'
                ELSE settlement_basis
            END
        WHERE match_id = ?
          AND market_key IN ('OVER_CURRENT_PLUS_0_5','TEAM_OVER_CURRENT_PLUS_0_5')
          AND status = 'open'
    `).run(
        h, a, h, a, h, a, h, a, h, a, h, a,
        nowIso(), String(matchId)
    );
}

function voidOpenAlerts(db, matchId, reason) {
    return db.prepare(`
        UPDATE alerts
        SET status = 'void',
            profit_1u = 0.0,
            settled_at = ?,
            settlement_basis = COALESCE(settlement_basis, ?)
        WHERE match_id = ? AND status = 'open'
    `).run(nowIso(), String(reason || 'void'), String(matchId));
}

/** Voids only one open market, e.g. M2 if HT was never captured. */
function voidOpenAlertsForMarket(db, matchId, marketKey, reason) {
    return db.prepare(`
        UPDATE alerts
        SET status = 'void',
            profit_1u = 0.0,
            settled_at = ?,
            settlement_basis = COALESCE(settlement_basis, ?)
        WHERE match_id = ? AND market_key = ? AND status = 'open'
    `).run(nowIso(), String(reason || 'void_market'), String(matchId), String(marketKey));
}

function summary(db) {
    const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
    return {
        matches: count('matches'),
        snapshots: count('snapshots'),
        markets: count('snapshot_markets'),
        predictions: count('model_predictions'),
        alerts: count('alerts'),
        runs: count('collector_runs')
    };
}

module.exports = {
    ROOT,
    DEFAULT_DB_PATH,
    SCHEMA_PATH,
    openDb,
    initSchema,
    withTransaction,
    withSavepoint,
    snapshotId,
    alertId,
    upsertMatch,
    upsertSnapshot,
    upsertSnapshotMarket,
    deleteSnapshotMarkets,
    upsertPrediction,
    ensureModelRegistry,
    getModelRegistry,
    insertAlertIfAbsent,
    getAlert,
    getLastAlertAt,
    countAlertsForMatch,
    markAlertSent,
    markAlertError,
    recordRun,
    getMatch,
    getRecentSnapshots,
    getLastSnapshots,
    getPendingMatches,
    updateMatchHT,
    updateMatchFT,
    markAbandoned,
    settleHTAlerts,
    settleFTAlerts,
    voidOpenAlerts,
    voidOpenAlertsForMarket,
    summary,
    nowIso
};
