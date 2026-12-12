'use strict';

/**
 * db.js — capa única y asíncrona para live_analyst.
 *
 * Backends:
 *  - Cloudflare D1 HTTP si existen LA_D1_* (prioridad sobre Turso).
 *  - Turso HTTP si existen LA_TURSO_URL y LA_TURSO_AUTH_TOKEN.
 *  - SQLite local (node:sqlite) para desarrollo/tests si no existen.
 *
 * La conexión remota requiere exclusivamente la configuración LA_*.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { TursoConnection } = require('./turso_backend');
const { D1Connection } = require('./d1_backend');
const { SCHEMA_COLUMNS, createSchemaMigrations } = require('./schema_migrations');
const { computeClvPct } = require('../live/settlement');

const ROOT = __dirname;
const DEFAULT_DB_PATH = path.join(ROOT, 'data', 'live_analyst.sqlite');
const SCHEMA_PATH = path.join(ROOT, 'schema.sql');

function nowIso() {
    return new Date().toISOString();
}

function ensureDir(filePath) {
    if (filePath === ':memory:') return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

class SqliteConnection {
    constructor(dbPath, { readOnly = false } = {}) {
        this.kind = 'sqlite';
        this.path = dbPath;
        this.readOnly = readOnly;
        this.raw = readOnly
            ? new DatabaseSync(dbPath, { readOnly: true })
            : new DatabaseSync(dbPath);
    }

    async query(sql, args = []) {
        const stmt = this.raw.prepare(String(sql));
        const isRead = /^\s*(select|pragma|with|explain)\b/i.test(String(sql));
        if (isRead) {
            return { rows: stmt.all(...(args || [])), changes: 0, lastInsertRowid: null };
        }
        const r = stmt.run(...(args || []));
        return { rows: [], changes: Number(r.changes || 0), lastInsertRowid: r.lastInsertRowid ?? null };
    }

    async exec(sql) {
        this.raw.exec(String(sql));
        return { rows: [], changes: 0 };
    }

    async begin() { this.raw.exec('BEGIN IMMEDIATE;'); }
    async commit() { this.raw.exec('COMMIT;'); }
    async rollback() { this.raw.exec('ROLLBACK;'); }
    async close() { this.raw.close(); }
}

const {
    tableExists,
    ensureColumn,
    ensureSchema,
    initSchema
} = createSchemaMigrations({
    query,
    get: _get,
    rows: _rows,
    withTransaction,
    schemaPath: SCHEMA_PATH
});

/** Lee la configuración D1 del entorno sin exponer valores. */
function d1Config(env = process.env) {
    const accountId = String(env.LA_D1_ACCOUNT_ID || '').trim();
    const databaseId = String(env.LA_D1_DATABASE_ID || '').trim();
    const apiToken = String(env.LA_D1_API_TOKEN || '').trim();
    return {
        accountId,
        databaseId,
        apiToken,
        any: Boolean(accountId || databaseId || apiToken),
        configured: Boolean(accountId && databaseId && apiToken)
    };
}

/** True si hay backend remoto configurado (D1 completo o Turso completo/parcial). */
function hasRemoteDatabaseConfig(env = process.env) {
    if (d1Config(env).any) return true;
    return Boolean(String(env.LA_TURSO_URL || '').trim() || String(env.LA_TURSO_AUTH_TOKEN || '').trim());
}

async function openDb(options = {}) {
    const opts = typeof options === 'string' ? { dbPath: options } : (options || {});
    const dbPath = opts.dbPath || process.env.LA_DB_PATH || DEFAULT_DB_PATH;
    const readOnly = Boolean(opts.readOnly);
    const d1 = d1Config();
    if (d1.any) {
        if (!d1.configured) {
            throw new Error('LA_D1_ACCOUNT_ID, LA_D1_DATABASE_ID y LA_D1_API_TOKEN deben estar todos definidos');
        }
        const conn = new D1Connection({
            accountId: d1.accountId,
            databaseId: d1.databaseId,
            apiToken: d1.apiToken,
            fetchImpl: opts.fetchImpl
        });
        if (!readOnly) await initSchema(conn);
        return conn;
    }
    const url = String(process.env.LA_TURSO_URL || '').trim();
    const token = String(process.env.LA_TURSO_AUTH_TOKEN || '').trim();

    if (url || token) {
        if (!url || !token) {
            throw new Error('LA_TURSO_URL y LA_TURSO_AUTH_TOKEN deben estar ambos definidos');
        }
        const conn = new TursoConnection({ url, token, fetchImpl: opts.fetchImpl });
        if (!readOnly) await initSchema(conn);
        return conn;
    }

    ensureDir(dbPath);
    const conn = new SqliteConnection(dbPath, { readOnly });
    if (!readOnly) await initSchema(conn);
    return conn;
}

let schemaReadyPromise = null;

/**
 * Deja el esquema migrado antes de leer.
 *
 * Abre una conexion con escritura (que corre initSchema de forma
 * idempotente) y la cierra. El resultado se memoiza por proceso: en
 * produccion se paga una sola vez por arranque.
 */
async function ensureSchemaReady(options = {}) {
    if (!schemaReadyPromise) {
        schemaReadyPromise = (async () => {
            const url = String(process.env.LA_TURSO_URL || '').trim();
            const token = String(process.env.LA_TURSO_AUTH_TOKEN || '').trim();
            const dbPath = options.dbPath || process.env.LA_DB_PATH || DEFAULT_DB_PATH;
            // Sin backend remoto y sin archivo local no hay base que migrar:
            // no se crea una base vacia de la nada.
            if (!url && !token && !d1Config().any && !fs.existsSync(dbPath)) return false;
            const conn = await openDb({ ...options, readOnly: false });
            try {
                await initSchema(conn);
            } finally {
                try { await conn.close(); } catch (_) {}
            }
            return true;
        })().catch(error => {
            schemaReadyPromise = null;
            throw error;
        });
    }
    return schemaReadyPromise;
}

/**
 * Ejecuta la migracion sin romper el flujo que la pidio: si falla se
 * registra y el flujo sigue (una base ya migrada sigue leyendose bien).
 */
async function ensureSchemaSafe(database = null, logger = console) {
    try {
        if (database) {
            if (typeof database.ensureSchemaReady !== 'function') return false;
            await database.ensureSchemaReady();
            return true;
        }
        await ensureSchemaReady();
        return true;
    } catch (error) {
        const message = JSON.stringify({
            event: 'schema_migration_failed',
            error: String(error?.message || error)
        });
        if (logger && typeof logger.error === 'function') logger.error(message);
        else console.error(message);
        return false;
    }
}

async function withTransaction(conn, fn) {
    await conn.begin();
    try {
        const result = await fn();
        await conn.commit();
        return result;
    } catch (err) {
        try { await conn.rollback(); } catch (_) {}
        throw err;
    }
}

async function withSavepoint(conn, name, fn) {
    // D1 REST es sin sesión: un SAVEPOINT no sobrevive entre llamadas HTTP.
    // Se ejecuta fn directamente; los INSERT son de una sola sentencia.
    if (conn.kind === 'd1') return fn();
    const safe = String(name || 'sp').replace(/[^a-zA-Z0-9_]/g, '_');
    await conn.query(`SAVEPOINT ${safe};`);
    try {
        const result = await fn();
        await conn.query(`RELEASE ${safe};`);
        return result;
    } catch (err) {
        try { await conn.query(`ROLLBACK TO ${safe};`); } catch (_) {}
        try { await conn.query(`RELEASE ${safe};`); } catch (_) {}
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

async function query(conn, sql, args = []) {
    return conn.query(sql, args || []);
}

async function _rows(conn, sql, args = []) {
    const r = await query(conn, sql, args);
    return r.rows;
}

async function _get(conn, sql, args = []) {
    const rows = await _rows(conn, sql, args);
    return rows[0] || null;
}

/** UPSERT genérico para tablas internas (nombres controlados por el código). */
async function upsert(conn, table, row, conflictCols) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    if (!cols.length) throw new Error(`upsert ${table}: fila vacía`);
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols
        .filter(c => !conflictCols.includes(c))
        .map(c => `${c} = excluded.${c}`)
        .join(', ');
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
                 ON CONFLICT(${conflictCols.join(', ')}) DO UPDATE SET ${updates}`;
    return query(conn, sql, cols.map(c => _clean(row[c])));
}

/**
 * Upsert de partidos con dos garantías de auditoría:
 *  - created_at se escribe solo en el INSERT (no se pisa en ticks posteriores).
 *  - open_* conserva la primera captura (COALESCE); un tick sin apertura no la borra.
 */
async function upsertMatch(conn, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    if (!cols.length) throw new Error('upsert matches: fila vacía');
    const openCols = [
        'open_home', 'open_draw', 'open_away', 'open_over', 'open_under',
        'open_line', 'open_bookmaker', 'open_captured_at'
    ];
    const updates = cols
        .filter(c => c !== 'match_id' && c !== 'created_at')
        .map(c => openCols.includes(c)
            ? `${c} = COALESCE(matches.${c}, excluded.${c})`
            : `${c} = excluded.${c}`)
        .join(', ');
    const sql = `INSERT INTO matches (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(match_id) DO UPDATE SET ${updates}`;
    return query(conn, sql, cols.map(c => _clean(row[c])));
}

async function upsertSnapshot(conn, row) {
    return upsert(conn, 'snapshots', row, ['match_id', 'period', 'minute']);
}

async function upsertPrediction(conn, row) {
    return upsert(conn, 'model_predictions', row, ['prediction_id']);
}

function prematchPredictionId(row) {
    const line = row.line === null || row.line === undefined ? -1 : Number(row.line);
    return crypto.createHash('sha256')
        .update([
            String(row.match_id), String(row.market), String(row.selection),
            String(line), String(row.model_version)
        ].join('|'))
        .digest('hex');
}

function prematchPredictionInsertStatement(row) {
    const lineKey = row.line === null || row.line === undefined ? -1 : Number(row.line);
    if (!Number.isFinite(lineKey)) throw new Error('insert prematch_predictions: línea inválida');
    const normalizedRow = { ...row, line_key: lineKey };
    const cols = Object.keys(normalizedRow).filter(key => normalizedRow[key] !== undefined);
    if (!cols.length) throw new Error('insert prematch_predictions: fila vacía');
    return {
        sql: 'INSERT INTO prematch_predictions (' + cols.join(', ') + ') VALUES ('
            + cols.map(() => '?').join(', ') + ') ON CONFLICT DO NOTHING',
        args: cols.map(key => _clean(normalizedRow[key]))
    };
}

/** Inserta una prediccion prematch solo si no existe la misma señal/modelo. */
async function insertPrematchPrediction(conn, row) {
    const statement = prematchPredictionInsertStatement(row);
    return query(conn, statement.sql, statement.args);
}

/** Guarda todas las filas en una llamada batch remota o una transacción local. */
async function insertPrematchPredictionsBatch(conn, rows) {
    const statements = (Array.isArray(rows) ? rows : []).map(prematchPredictionInsertStatement);
    if (!statements.length) return { changes: 0 };
    if ((conn.kind === 'turso' || conn.kind === 'd1') && typeof conn.batch === 'function') {
        return conn.batch(statements, 'write');
    }
    return withTransaction(conn, async () => {
        let changes = 0;
        for (const statement of statements) {
            const result = await query(conn, statement.sql, statement.args);
            changes += Number(result?.changes) || 0;
        }
        return { changes };
    });
}

async function getPendingPrematchPredictions(conn, cutoffIso, limit = 30, options = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30)));
    const dayFilter = /^\d{4}-\d{2}-\d{2}$/.test(String(options.localDate || ''))
        ? "AND DATE(datetime(kickoff_at, '-5 hours')) = ?" : '';
    const params = [String(cutoffIso)];
    if (dayFilter) params.push(String(options.localDate));
    return _rows(conn, `
        SELECT id, match_id, kickoff_at, market, selection, line, odds
        FROM prematch_predictions
        WHERE status = 'open' AND kickoff_at <= ? ${dayFilter}
        ORDER BY kickoff_at DESC, match_id ASC
        LIMIT ${safeLimit}
    `, params);
}

/**
 * Cuota de CIERRE (closing) para un mercado prepartido: la fila más reciente
 * de `snapshot_markets` en fase 'closing' del mismo partido/mercado/selección
 * y línea (tolerancia 1e-6; línea null/undefined busca 0). Null si no hay.
 */
async function findClosingOddsForPrematch(conn, matchId, market, selection, line) {
    const targetLine = Number.isFinite(Number(line)) ? Number(line) : 0;
    const row = await _get(conn, `
        SELECT price
        FROM snapshot_markets
        WHERE match_id = ? AND market_phase = 'closing' AND price > 1
          AND UPPER(market_key) = UPPER(?) AND LOWER(selection) = LOWER(?)
          AND ABS(line - ?) < 1e-6
        ORDER BY source_ts_utc DESC
        LIMIT 1
    `, [String(matchId), String(market || ''), String(selection || ''), targetLine]);
    const price = row ? Number(row.price) : NaN;
    return Number.isFinite(price) && price > 1 ? price : null;
}

async function settlePrematchPrediction(conn, id, status, profit1u, settledAt, clv = null) {
    if (!['won', 'lost', 'void'].includes(status)) {
        throw new Error(`invalid prematch prediction status: ${status}`);
    }
    const closingOdds = clv && Number.isFinite(Number(clv.closingOdds)) && Number(clv.closingOdds) > 1
        ? Number(clv.closingOdds) : null;
    const clvPct = clv && Number.isFinite(Number(clv.clvPct)) ? Number(clv.clvPct) : null;
    const sets = ['status = ?', 'profit_1u = ?', 'settled_at = ?'];
    const params = [status, profit1u, String(settledAt || nowIso())];
    if (closingOdds !== null) {
        sets.push('closing_odds = ?');
        params.push(closingOdds);
    }
    if (clvPct !== null) {
        sets.push('clv_pct = ?');
        params.push(clvPct);
    }
    params.push(String(id));
    return query(conn, `
        UPDATE prematch_predictions
        SET ${sets.join(', ')}
        WHERE id = ? AND status = 'open'
    `, params);
}

/**
 * Idempotente por la PK real de snapshot_markets:
 * (snapshot_id, market_key, selection, bookmaker).
 */
async function upsertMarket(conn, row) {
    return upsert(conn, 'snapshot_markets', row,
        ['snapshot_id', 'market_key', 'selection', 'bookmaker']);
}

async function ensureModelRegistry(conn, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const sql = `INSERT INTO model_registry (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(model_version) DO NOTHING`;
    return query(conn, sql, cols.map(c => _clean(row[c])));
}

async function getModelRegistry(conn, version) {
    return _get(conn, 'SELECT * FROM model_registry WHERE model_version = ?', [String(version)]);
}

function upsertStatement(table, row, conflictCols) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    if (!cols.length) throw new Error(`upsert ${table}: fila vacía`);
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols
        .filter(c => !conflictCols.includes(c))
        .map(c => `${c} = excluded.${c}`)
        .join(', ');
    return {
        sql: `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})
              ON CONFLICT(${conflictCols.join(', ')}) DO UPDATE SET ${updates}`,
        args: cols.map(c => _clean(row[c]))
    };
}

async function upsertMany(conn, table, rows, conflictCols) {
    const list = (Array.isArray(rows) ? rows : []).filter(row => row && typeof row === 'object');
    if (!list.length) return { changes: 0 };
    const statements = list.map(row => upsertStatement(table, row, conflictCols));
    if ((conn.kind === 'turso' || conn.kind === 'd1') && typeof conn.batch === 'function') {
        let changes = 0;
        for (let i = 0; i < statements.length; i += 200) {
            const result = await conn.batch(statements.slice(i, i + 200), 'write');
            changes += Number(result?.changes) || 0;
        }
        return { changes };
    }
    return withTransaction(conn, async () => {
        let changes = 0;
        for (const statement of statements) {
            const result = await query(conn, statement.sql, statement.args);
            changes += Number(result?.changes) || 0;
        }
        return { changes };
    });
}

async function upsertHistoricalMatches(conn, rows) {
    const now = nowIso();
    const normalized = (Array.isArray(rows) ? rows : []).map(row => ({
        ...row,
        created_at: row.created_at || now,
        updated_at: now
    }));
    return upsertMany(conn, 'historical_matches', normalized, ['source', 'source_match_id']);
}

async function getHistoricalMatches(conn, competitionKey = null, options = {}) {
    const clauses = [];
    const params = [];
    if (competitionKey) { clauses.push('competition_key = ?'); params.push(String(competitionKey)); }
    if (options.before) { clauses.push('kickoff_utc < ?'); params.push(String(options.before)); }
    if (options.after) { clauses.push('kickoff_utc >= ?'); params.push(String(options.after)); }
    const safeLimit = Math.max(1, Math.min(200000, Math.trunc(Number(options.limit) || 100000)));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return _rows(conn, `
        SELECT * FROM historical_matches
        ${where}
        ORDER BY kickoff_utc ASC
        LIMIT ${safeLimit}
    `, params);
}

async function listHistoricalCompetitionKeys(conn) {
    const rows = await _rows(conn, `
        SELECT competition_key, COUNT(*) AS n
        FROM historical_matches
        GROUP BY competition_key
        ORDER BY competition_key ASC
    `);
    return rows.map(row => String(row.competition_key));
}

async function upsertTeamRatings(conn, rows) {
    const now = nowIso();
    const normalized = (Array.isArray(rows) ? rows : []).map(row => ({
        ...row,
        updated_at: row.updated_at || now
    }));
    return upsertMany(conn, 'team_ratings', normalized, ['competition_key', 'team_key', 'as_of']);
}

async function deleteTeamRatingsForCompetitionAsOf(conn, competitionKey, asOf) {
    return query(conn, `
        DELETE FROM team_ratings
        WHERE competition_key = ? AND as_of = ?
    `, [String(competitionKey), String(asOf)]);
}

async function getTeamRatings(conn, competitionKey, options = {}) {
    const asOf = options.asOf ? String(options.asOf) : null;
    const cutoff = asOf || '9999-12-31T23:59:59.999Z';
    const latest = await _get(conn, `
        SELECT MAX(as_of) AS as_of FROM team_ratings
        WHERE competition_key = ? AND as_of <= ?
    `, [String(competitionKey), cutoff]);
    if (!latest?.as_of) return [];
    return _rows(conn, `
        SELECT * FROM team_ratings
        WHERE competition_key = ? AND as_of = ?
        ORDER BY team_name ASC
    `, [String(competitionKey), String(latest.as_of)]);
}

async function upsertPlayerProfiles(conn, rows) {
    const now = nowIso();
    const normalized = (Array.isArray(rows) ? rows : []).map(row => ({
        ...row,
        expected_starter: row.expected_starter || row.expectedStarter ? 1 : 0,
        updated_at: row.updated_at || now
    }));
    return upsertMany(conn, 'player_profiles', normalized, ['competition_key', 'player_key']);
}

async function getPlayerProfiles(conn, competitionKey, teamKey = null) {
    if (teamKey) {
        return _rows(conn, `
            SELECT * FROM player_profiles
            WHERE competition_key = ? AND team_key = ?
            ORDER BY COALESCE(contribution_share, 0) DESC, player_name ASC
        `, [String(competitionKey), String(teamKey)]);
    }
    return _rows(conn, `
        SELECT * FROM player_profiles
        WHERE competition_key = ?
        ORDER BY team_key ASC, COALESCE(contribution_share, 0) DESC, player_name ASC
    `, [String(competitionKey)]);
}

async function upsertModelVersion(conn, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const updates = cols
        .filter(c => c !== 'model_version')
        .map(c => `${c} = excluded.${c}`)
        .join(', ');
    const sql = `INSERT INTO model_registry (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(model_version) DO UPDATE SET ${updates}`;
    return query(conn, sql, cols.map(c => _clean(row[c])));
}

async function getLatestModelVersion(conn) {
    return _get(conn, `
        SELECT * FROM model_registry
        ORDER BY created_at DESC, model_version DESC
        LIMIT 1
    `);
}

async function getActiveModelVersion(conn) {
    return _get(conn, `
        SELECT * FROM model_registry
        WHERE active = 1
        ORDER BY created_at DESC, model_version DESC
        LIMIT 1
    `);
}

async function listModelVersions(conn, options = {}) {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(Number(options.limit) || 100)));
    return _rows(conn, `
        SELECT * FROM model_registry
        ORDER BY created_at DESC, model_version DESC
        LIMIT ${safeLimit}
    `);
}

async function setModelVersionActive(conn, version, active = true, mode = null) {
    const sets = ['active = ?'];
    const params = [active ? 1 : 0];
    if (mode) { sets.push('mode = ?'); params.push(String(mode)); }
    params.push(String(version));
    return query(conn, `UPDATE model_registry SET ${sets.join(', ')} WHERE model_version = ?`, params);
}

/** Inserta una alerta solo si su alert_id determinístico no existe. */
async function insertAlertIfAbsent(conn, row) {
    const cols = Object.keys(row).filter(k => row[k] !== undefined);
    const sql = `INSERT INTO alerts (${cols.join(', ')})
                 VALUES (${cols.map(() => '?').join(', ')})
                 ON CONFLICT(alert_id) DO NOTHING`;
    return query(conn, sql, cols.map(c => _clean(row[c])));
}

async function getAlert(conn, alertIdValue) {
    return _get(conn, 'SELECT * FROM alerts WHERE alert_id = ?', [String(alertIdValue)]);
}

async function getLastAlertAt(conn, matchId, marketKey) {
    const row = await _get(conn, `
        SELECT created_at FROM alerts
        WHERE match_id = ? AND market_key = ?
        ORDER BY created_at DESC LIMIT 1
    `, [String(matchId), String(marketKey)]);
    return row?.created_at || null;
}

/**
 * Última alerta de la misma señal (partido + mercado + selección + línea).
 * Se usa para deduplicar alertas sin depender del cooldown legacy.
 */
async function getLastAlertForMarket(conn, matchId, marketKey, { line = null, selection = null } = {}) {
    let sql = `
        SELECT alert_id, match_id, market_key, selection, line, verdict, created_at
        FROM alerts
        WHERE match_id = ? AND market_key = ?
    `;
    const args = [String(matchId), String(marketKey)];
    if (line !== null && line !== undefined) {
        sql += ' AND line = ?';
        args.push(Number(line));
    }
    if (selection !== null && selection !== undefined) {
        sql += ' AND selection = ?';
        args.push(String(selection));
    }
    sql += ' ORDER BY created_at DESC LIMIT 1';
    return _get(conn, sql, args);
}

async function getAlertsForMatch(conn, matchId) {
    return _rows(conn, `
        SELECT alert_id, match_id, market_key, selection, line, verdict, created_at
        FROM alerts
        WHERE match_id = ?
        ORDER BY created_at DESC
    `, [String(matchId)]);
}

async function countAlertsForMatch(conn, matchId) {
    const row = await _get(conn, 'SELECT COUNT(*) AS n FROM alerts WHERE match_id = ?', [String(matchId)]);
    return Number(row?.n || 0);
}

async function markAlertSent(conn, alertIdValue, attempts = 1) {
    return query(conn, `
        UPDATE alerts
        SET sent_at = ?, send_error = NULL, send_attempts = ?
        WHERE alert_id = ?
    `, [nowIso(), Number(attempts), String(alertIdValue)]);
}

async function markAlertError(conn, alertIdValue, error, attempts = 0) {
    return query(conn, `
        UPDATE alerts
        SET send_error = ?, send_attempts = ?
        WHERE alert_id = ?
    `, [String(error || 'send_error'), Number(attempts), String(alertIdValue)]);
}

async function recordRun(conn, row) {
    return upsert(conn, 'collector_runs', row, ['run_id']);
}

async function getMatch(conn, matchId) {
    return _get(conn, 'SELECT * FROM matches WHERE match_id = ?', [String(matchId)]);
}

async function getRecentSnapshots(conn, matchId, period, fromIso, toIso, limit = 12) {
    return _rows(conn, `
        SELECT * FROM snapshots
        WHERE match_id = ? AND period = ?
          AND captured_at_utc >= ? AND captured_at_utc <= ?
        ORDER BY captured_at_utc DESC
        LIMIT ?
    `, [String(matchId), String(period), String(fromIso), String(toIso), Number(limit)]);
}

async function getLastSnapshots(conn, matchId, limit = 3) {
    return _rows(conn, `
        SELECT * FROM snapshots
        WHERE match_id = ?
        ORDER BY captured_at_utc DESC
        LIMIT ?
    `, [String(matchId), Number(limit)]);
}

async function getPendingAlerts(conn, limit = 10) {
    return _rows(conn, `
        SELECT * FROM alerts
        WHERE status = 'open'
          AND sent_at IS NULL
          AND conviction = 'ALTA'
          AND valid_until > ?
          AND (send_error IS NULL OR send_error <> 'dry_run')
        ORDER BY created_at ASC
        LIMIT ?
    `, [nowIso(), Number(limit)]);
}

async function getPendingMatches(conn, sinceIso, limit = 12) {
    return _rows(conn, `
        SELECT * FROM matches
        WHERE status IN ('live', 'ht')
          AND kickoff_utc >= ?
        ORDER BY kickoff_utc ASC
        LIMIT ?
    `, [String(sinceIso), Number(limit)]);
}

async function updateMatchHT(conn, matchId, htHome, htAway, snapshotAt) {
    return query(conn, `
        UPDATE matches
        SET status = 'ht', ht_home = ?, ht_away = ?, last_snapshot_at = ?
        WHERE match_id = ?
    `, [htHome, htAway, snapshotAt, String(matchId)]);
}

async function updateMatchFT(conn, matchId, {
    ftHome, ftAway, ft90Home, ft90Away, htHome = null, htAway = null,
    snapshotAt, closedAt
}) {
    return query(conn, `
        UPDATE matches
        SET status = 'ft',
            ft_home = ?, ft_away = ?,
            ft90_home = ?, ft90_away = ?,
            ht_home = COALESCE(?, ht_home),
            ht_away = COALESCE(?, ht_away),
            last_snapshot_at = ?, closed_at = ?
        WHERE match_id = ?
    `, [
        ftHome, ftAway, ft90Home, ft90Away,
        htHome, htAway,
        snapshotAt, closedAt || nowIso(), String(matchId)
    ]);
}

async function markAbandoned(conn, matchId, snapshotAt) {
    return query(conn, `
        UPDATE matches
        SET status = 'abandoned', last_snapshot_at = ?, closed_at = ?
        WHERE match_id = ?
    `, [snapshotAt, nowIso(), String(matchId)]);
}

async function settleHTAlerts(conn, matchId, htHome, htAway) {
    return query(conn, `
        UPDATE alerts
        SET status = CASE WHEN ? = 0 AND ? = 0 THEN 'won' ELSE 'lost' END,
            profit_1u = CASE
                WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL
                WHEN ? = 0 AND ? = 0 THEN ROUND(market_odds - 1, 4)
                ELSE -1
            END,
            settled_at = ?,
            settlement_basis = 'HT_0_0'
        WHERE match_id = ?
          AND market_key = 'HT_UNDER_0_5'
          AND status = 'open'
    `, [
        Number(htHome), Number(htAway),
        Number(htHome), Number(htAway),
        nowIso(), String(matchId)
    ]);
}

function ftOutcomeSql() {
    const goalLine = `CASE
        WHEN a.market_key IN ('OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
            THEN COALESCE(a.line,
                CAST(json_extract(a.context_json, '$.initial_goals') AS REAL)
                + CAST(json_extract(a.context_json, '$.goal_delta') AS REAL))
        ELSE a.line
    END`;
    return `CASE
        WHEN a.market_key = '1X2' AND upper(a.selection) = 'HOME' THEN CASE WHEN s.home > s.away THEN 'won' ELSE 'lost' END
        WHEN a.market_key = '1X2' AND upper(a.selection) = 'DRAW' THEN CASE WHEN s.home = s.away THEN 'won' ELSE 'lost' END
        WHEN a.market_key = '1X2' AND upper(a.selection) = 'AWAY' THEN CASE WHEN s.home < s.away THEN 'won' ELSE 'lost' END
        WHEN a.market_key = 'DOUBLE_CHANCE' AND upper(a.selection) = '1X' THEN CASE WHEN s.home >= s.away THEN 'won' ELSE 'lost' END
        WHEN a.market_key = 'DOUBLE_CHANCE' AND upper(a.selection) = 'X2' THEN CASE WHEN s.away >= s.home THEN 'won' ELSE 'lost' END
        WHEN a.market_key = 'DOUBLE_CHANCE' AND upper(a.selection) = '12' THEN CASE WHEN s.home <> s.away THEN 'won' ELSE 'lost' END
        WHEN a.market_key IN ('DNB', 'DNB_HOME', 'DNB_AWAY') THEN
            CASE WHEN s.home = s.away THEN 'void'
                 WHEN upper(a.selection) IN ('HOME', 'DNB_HOME') THEN CASE WHEN s.home > s.away THEN 'won' ELSE 'lost' END
                 WHEN upper(a.selection) IN ('AWAY', 'DNB_AWAY') THEN CASE WHEN s.away > s.home THEN 'won' ELSE 'lost' END
                 ELSE 'void' END
        WHEN a.market_key = 'BTTS' AND upper(a.selection) = 'YES' THEN CASE WHEN s.home > 0 AND s.away > 0 THEN 'won' ELSE 'lost' END
        WHEN a.market_key = 'BTTS' AND upper(a.selection) = 'NO' THEN CASE WHEN s.home = 0 OR s.away = 0 THEN 'won' ELSE 'lost' END
        WHEN a.market_key IN ('OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
             AND upper(a.selection) = 'OVER' AND s.home + s.away > ${goalLine} THEN 'won'
        WHEN a.market_key IN ('OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
             AND upper(a.selection) = 'UNDER' AND s.home + s.away < ${goalLine} THEN 'won'
        WHEN a.market_key IN ('OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
             AND s.home + s.away = ${goalLine} THEN 'void'
        WHEN a.market_key IN ('OVER_UNDER', 'OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5') THEN 'lost'
        WHEN a.market_key = 'TEAM_OVER_CURRENT_PLUS_0_5' AND lower(a.selection) = 'home'
             THEN CASE WHEN s.home > a.line THEN 'won' ELSE 'lost' END
        WHEN a.market_key = 'TEAM_OVER_CURRENT_PLUS_0_5' AND lower(a.selection) = 'away'
             THEN CASE WHEN s.away > a.line THEN 'won' ELSE 'lost' END
        ELSE 'void'
    END`;
}

async function settleOpenRowsAtFT(conn, table, idColumn, matchId, ft90Home, ft90Away) {
    const home = Number(ft90Home);
    const away = Number(ft90Away);
    const settledAt = nowIso();
    const outcome = ftOutcomeSql();
    const liveGoals = (await query(conn, `
        SELECT market_key, line, context_json, score_home, score_away
        FROM ${table}
        WHERE match_id = ? AND status = 'open'
          AND market_key IN ('OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
    `, [String(matchId)])).rows || [];
    for (const row of liveGoals) {
        let context;
        try {
            context = JSON.parse(row.context_json || '{}');
        } catch {
            throw new Error(`Cannot settle ${row.market_key}: invalid context_json`);
        }
        const expectedDelta = row.market_key === 'OVER_CURRENT_PLUS_0_5' ? 0.5 : 1.5;
        // Filas legacy (p. ej. predicciones DESCARTAR con contexto compacto)
        // pueden no traer initial_goals/goal_delta: se derivan del marcador
        // guardado en la propia fila y del delta propio del mercado. Sin este
        // fallback la liquidación FT lanzaba error y toda la persistencia del
        // cierre hacía rollback, dejando alertas/predicciones en 'open'.
        const rowInitialGoals = row.score_home !== null && row.score_home !== undefined
            && row.score_away !== null && row.score_away !== undefined
            && Number.isFinite(Number(row.score_home)) && Number.isFinite(Number(row.score_away))
            ? Number(row.score_home) + Number(row.score_away) : NaN;
        const initialGoals = context.initial_goals === null || context.initial_goals === undefined
            ? rowInitialGoals : Number(context.initial_goals);
        const delta = context.goal_delta === null || context.goal_delta === undefined
            ? expectedDelta : Number(context.goal_delta);
        const absoluteLine = context.absolute_line === null || context.absolute_line === undefined
            ? NaN : Number(context.absolute_line);
        if (!Number.isFinite(initialGoals) || initialGoals < 0
            || !Number.isFinite(delta) || Math.abs(delta - expectedDelta) > 1e-9) {
            throw new Error(`Cannot settle ${row.market_key}: initial_goals and goal_delta are required`);
        }
        const expectedLine = initialGoals + delta;
        if ((row.line !== null && row.line !== undefined
                && Math.abs(Number(row.line) - expectedLine) > 1e-9)
            || (context.absolute_line !== null && context.absolute_line !== undefined
                && (!Number.isFinite(absoluteLine) || Math.abs(absoluteLine - expectedLine) > 1e-9))) {
            throw new Error(`Cannot settle ${row.market_key}: line is inconsistent with initial_goals + goal_delta`);
        }
    }
    const cte = `WITH score(home, away) AS (VALUES (?, ?)),
        outcomes AS (
            SELECT a.${idColumn} AS row_id, ${outcome} AS result
            FROM ${table} a CROSS JOIN score s
            WHERE a.match_id = ? AND a.status = 'open'
              AND a.market_key <> 'HT_UNDER_0_5'
        )`;
    return query(conn, `${cte}
        UPDATE ${table}
        SET status = (SELECT result FROM outcomes WHERE row_id = ${table}.${idColumn}),
            line = COALESCE(line,
                CAST(json_extract(context_json, '$.initial_goals') AS REAL)
                + CAST(json_extract(context_json, '$.goal_delta') AS REAL)),
            context_json = CASE
                WHEN line IS NULL AND market_key IN ('OVER_CURRENT_PLUS_0_5', 'OVER_CURRENT_PLUS_1_5')
                    THEN json_set(context_json, '$.absolute_line',
                        CAST(json_extract(context_json, '$.initial_goals') AS REAL)
                        + CAST(json_extract(context_json, '$.goal_delta') AS REAL))
                ELSE context_json
            END,
            profit_1u = CASE
                WHEN (SELECT result FROM outcomes WHERE row_id = ${table}.${idColumn}) = 'void' THEN 0
                WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL
                WHEN (SELECT result FROM outcomes WHERE row_id = ${table}.${idColumn}) = 'won'
                    THEN ROUND(market_odds - 1, 4)
                WHEN (SELECT result FROM outcomes WHERE row_id = ${table}.${idColumn}) = 'lost' THEN -1
                ELSE 0
            END,
            settled_at = ?,
            settlement_basis = 'FT90_MULTIMARKET'
        WHERE match_id = ? AND status = 'open'
          AND market_key <> 'HT_UNDER_0_5'
          AND EXISTS (SELECT 1 FROM outcomes WHERE row_id = ${table}.${idColumn})
    `, [home, away, String(matchId), settledAt, String(matchId)]);
}

async function settleFTAlerts(conn, matchId, ft90Home, ft90Away) {
    if (ft90Home === null || ft90Away === null || ft90Home === undefined || ft90Away === undefined) {
        return voidOpenAlerts(conn, matchId, 'ft90_missing');
    }
    return settleOpenRowsAtFT(conn, 'alerts', 'alert_id', matchId, ft90Home, ft90Away);
}

/**
 * CLV en vivo para las ALERTA liquidadas de un partido: busca en
 * `snapshot_markets` (fase inplay) la cuota más tardía dentro de la ventana
 * de 1–15 minutos posterior a la alerta CON EL MISMO MARCADOR del momento de
 * la alerta. Así se mide el movimiento real de mercado antes de que ocurra
 * un gol, no el precio post-gol. Persiste closing_odds/clv_pct por fila.
 * @returns {Promise<number>} filas actualizadas
 */
async function backfillLiveClvForMatch(conn, matchId) {
    const rows = await _rows(conn, `
        SELECT prediction_id, market_key, selection, line, minute, score_home, score_away, market_odds
        FROM model_predictions
        WHERE match_id = ? AND verdict = 'ALERTA' AND market_odds > 1 AND closing_odds IS NULL
    `, [String(matchId)]);
    let updated = 0;
    for (const row of rows || []) {
        const lineVal = Number.isFinite(Number(row.line)) ? Number(row.line) : 0;
        const closingRow = await _get(conn, `
            SELECT sm.price AS price
            FROM snapshot_markets sm
            INNER JOIN snapshots s ON s.snapshot_id = sm.snapshot_id
            WHERE sm.match_id = ? AND sm.market_phase = 'inplay' AND sm.price > 1
              AND UPPER(sm.market_key) = UPPER(?) AND LOWER(sm.selection) = LOWER(?)
              AND ABS(sm.line - ?) < 1e-6
              AND s.minute > ? AND s.minute <= ? + 15
              AND s.score_home = ? AND s.score_away = ?
            ORDER BY s.minute DESC, s.captured_at_utc DESC
            LIMIT 1
        `, [
            String(matchId),
            String(row.market_key || ''),
            String(row.selection || ''),
            lineVal,
            Number(row.minute),
            Number(row.minute),
            Number(row.score_home),
            Number(row.score_away)
        ]);
        const closingOdds = closingRow ? Number(closingRow.price) : NaN;
        if (!Number.isFinite(closingOdds) || !(closingOdds > 1)) continue;
        const clvPct = computeClvPct(row.market_odds, closingOdds);
        if (clvPct === null) continue;
        const result = await query(conn, `
            UPDATE model_predictions
            SET closing_odds = ?, clv_pct = ?
            WHERE prediction_id = ?
        `, [closingOdds, clvPct, String(row.prediction_id)]);
        updated += Number(result?.changes) || 0;
    }
    return updated;
}

async function settleFTModelPredictions(conn, matchId, ft90Home, ft90Away) {
    if (ft90Home === null || ft90Away === null || ft90Home === undefined || ft90Away === undefined) {
        return voidOpenModelPredictions(conn, matchId, 'ft90_missing');
    }
    const result = await settleOpenRowsAtFT(conn, 'model_predictions', 'prediction_id', matchId, ft90Home, ft90Away);
    try {
        await backfillLiveClvForMatch(conn, matchId);
    } catch (_) {
        // El CLV es medición accesoria: nunca debe romper la liquidación FT.
    }
    return result;
}

async function settleHTModelPredictions(conn, matchId, htHome, htAway) {
    return query(conn, `
        UPDATE model_predictions
        SET status = CASE WHEN ? = 0 AND ? = 0 THEN 'won' ELSE 'lost' END,
            profit_1u = CASE WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL
                WHEN ? = 0 AND ? = 0 THEN ROUND(market_odds - 1, 4) ELSE -1 END,
            settled_at = ?, settlement_basis = 'HT_0_0'
        WHERE match_id = ? AND market_key = 'HT_UNDER_0_5' AND status = 'open'
    `, [Number(htHome), Number(htAway), Number(htHome), Number(htAway), nowIso(), String(matchId)]);
}

async function voidOpenAlerts(conn, matchId, reason) {
    return query(conn, `
        UPDATE alerts
        SET status = 'void',
            profit_1u = CASE
                WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL
                ELSE 0
            END,
            settled_at = ?,
            settlement_basis = COALESCE(settlement_basis, ?)
        WHERE match_id = ? AND status = 'open'
    `, [nowIso(), String(reason || 'void'), String(matchId)]);
}

async function voidOpenAlertsForMarket(conn, matchId, marketKey, reason) {
    return query(conn, `
        UPDATE alerts
        SET status = 'void',
            profit_1u = CASE
                WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL
                ELSE 0
            END,
            settled_at = ?,
            settlement_basis = COALESCE(settlement_basis, ?)
        WHERE match_id = ? AND market_key = ? AND status = 'open'
    `, [nowIso(), String(reason || 'void_market'), String(matchId), String(marketKey)]);
}

async function voidOpenModelPredictions(conn, matchId, reason) {
    return query(conn, `
        UPDATE model_predictions
        SET status = 'void',
            profit_1u = CASE WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL ELSE 0 END,
            settled_at = ?, settlement_basis = ?
        WHERE match_id = ? AND status = 'open'
    `, [nowIso(), String(reason || 'void'), String(matchId)]);
}

async function voidOpenModelPredictionsForMarket(conn, matchId, marketKey, reason) {
    return query(conn, `
        UPDATE model_predictions
        SET status = 'void',
            profit_1u = CASE WHEN market_odds IS NULL OR market_odds <= 1 THEN NULL ELSE 0 END,
            settled_at = ?, settlement_basis = ?
        WHERE match_id = ? AND market_key = ? AND status = 'open'
    `, [nowIso(), String(reason || 'void_market'), String(matchId), String(marketKey)]);
}

async function summary(conn) {
    const count = async (table) => {
        const row = await _get(conn, `SELECT COUNT(*) AS n FROM ${table}`);
        return Number(row?.n || 0);
    };
    return {
        matches: await count('matches'),
        snapshots: await count('snapshots'),
        markets: await count('snapshot_markets'),
        predictions: await count('model_predictions'),
        alerts: await count('alerts'),
        runs: await count('collector_runs')
    };
}

async function acquireLock(conn, lockKey, ownerId, ttlMs = 5 * 60 * 1000) {
    const now = nowIso();
    const expires = new Date(Date.now() + Math.max(1000, Number(ttlMs) || 0)).toISOString();
    return withTransaction(conn, async () => {
        await query(conn, 'DELETE FROM la_locks WHERE lock_key = ? AND expires_at <= ?', [String(lockKey), now]);
        const inserted = await query(conn, `
            INSERT INTO la_locks (lock_key, owner_id, expires_at)
            VALUES (?, ?, ?)
            ON CONFLICT(lock_key) DO NOTHING
        `, [String(lockKey), String(ownerId), expires]);
        if (Number(inserted.changes || 0) > 0) return true;
        const row = await _get(conn, 'SELECT owner_id FROM la_locks WHERE lock_key = ?', [String(lockKey)]);
        return row?.owner_id === String(ownerId);
    });
}

async function releaseLock(conn, lockKey, ownerId) {
    return query(conn, 'DELETE FROM la_locks WHERE lock_key = ? AND owner_id = ?', [String(lockKey), String(ownerId)]);
}

module.exports = {
    ROOT,
    DEFAULT_DB_PATH,
    SCHEMA_PATH,
    openDb,
    d1Config,
    hasRemoteDatabaseConfig,
    initSchema,
    ensureSchema,
    ensureSchemaReady,
    ensureSchemaSafe,
    ensureColumn,
    tableExists,
    SCHEMA_COLUMNS,
    withTransaction,
    withSavepoint,
    query,
    snapshotId,
    alertId,
    upsertMatch,
    upsertSnapshot,
    upsertPrediction,
    prematchPredictionId,
    insertPrematchPrediction,
    insertPrematchPredictionsBatch,
    getPendingPrematchPredictions,
    settlePrematchPrediction,
    findClosingOddsForPrematch,
    backfillLiveClvForMatch,
    upsertMarket,
    ensureModelRegistry,
    getModelRegistry,
    upsertHistoricalMatches,
    getHistoricalMatches,
    listHistoricalCompetitionKeys,
    upsertTeamRatings,
    deleteTeamRatingsForCompetitionAsOf,
    getTeamRatings,
    upsertPlayerProfiles,
    getPlayerProfiles,
    upsertModelVersion,
    getLatestModelVersion,
    getActiveModelVersion,
    listModelVersions,
    setModelVersionActive,
    insertAlertIfAbsent,
    getAlert,
    getLastAlertAt,
    getLastAlertForMarket,
    getAlertsForMatch,
    countAlertsForMatch,
    markAlertSent,
    markAlertError,
    recordRun,
    getMatch,
    getRecentSnapshots,
    getLastSnapshots,
    getPendingAlerts,
    getPendingMatches,
    updateMatchHT,
    updateMatchFT,
    markAbandoned,
    settleHTAlerts,
    settleFTAlerts,
    settleFTModelPredictions,
    settleHTModelPredictions,
    voidOpenAlerts,
    voidOpenAlertsForMarket,
    voidOpenModelPredictions,
    voidOpenModelPredictionsForMarket,
    summary,
    acquireLock,
    releaseLock,
    nowIso
};
