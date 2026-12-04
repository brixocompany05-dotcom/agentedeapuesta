'use strict';

/**
 * db.js — capa única y asíncrona para live_analyst.
 *
 * Backends:
 *  - Turso HTTP si existen LA_TURSO_URL y LA_TURSO_AUTH_TOKEN.
 *  - SQLite local (node:sqlite) para desarrollo/tests si no existen.
 *
 * La conexión remota requiere exclusivamente la configuración LA_*.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { TursoConnection, splitSqlStatements } = require('./turso_backend');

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

/**
 * Columnas que el esquema actual necesita en cada tabla.
 *
 * `CREATE TABLE IF NOT EXISTS` no agrega columnas a las bases creadas por
 * versiones anteriores, así que `ensureSchema()` completa cada tabla con
 * ALTER TABLE. Solo se listan las columnas que SQLite puede agregar a una
 * tabla con datos: las NOT NULL sin DEFAULT (nucleo del esquema original)
 * y las que declaran REFERENCES quedan fuera.
 */
const SCHEMA_COLUMNS = {
    matches: [
        ['source_fixture_id', 'TEXT'],
        ['five_dollar_fixture_id', 'TEXT'],
        ['league_name', 'TEXT'],
        ['season', 'TEXT'],
        ["status", "TEXT NOT NULL DEFAULT 'scheduled'"],
        ['ht_home', 'INTEGER'],
        ['ht_away', 'INTEGER'],
        ['ft90_home', 'INTEGER'],
        ['ft90_away', 'INTEGER'],
        ['ft_home', 'INTEGER'],
        ['ft_away', 'INTEGER'],
        ['first_goal_minute', 'INTEGER'],
        ['open_home', 'REAL'],
        ['open_draw', 'REAL'],
        ['open_away', 'REAL'],
        ['open_over', 'REAL'],
        ['open_under', 'REAL'],
        ['open_line', 'REAL'],
        ['open_bookmaker', 'TEXT'],
        ['open_captured_at', 'TEXT'],
        ['last_snapshot_at', 'TEXT'],
        ['closed_at', 'TEXT'],
        ['coverage_json', 'TEXT'],
    ],
    snapshots: [
        ['league_name', 'TEXT'],
        ['season', 'TEXT'],
        ['source_ts_utc', 'TEXT'],
        ['is_final', 'INTEGER NOT NULL DEFAULT 0'],
        ['red_home', 'INTEGER NOT NULL DEFAULT 0'],
        ['red_away', 'INTEGER NOT NULL DEFAULT 0'],
        ['last_goal_ts_utc', 'TEXT'],
        ['last_red_ts_utc', 'TEXT'],
        ['xg_home', 'REAL'],
        ['xg_away', 'REAL'],
        ['xgot_home', 'REAL'],
        ['xgot_away', 'REAL'],
        ['shots_home', 'INTEGER'],
        ['shots_away', 'INTEGER'],
        ['sot_home', 'INTEGER'],
        ['sot_away', 'INTEGER'],
        ['shots_in_box_home', 'INTEGER'],
        ['shots_in_box_away', 'INTEGER'],
        ['big_chances_home', 'INTEGER'],
        ['big_chances_away', 'INTEGER'],
        ['big_chances_missed_home', 'INTEGER'],
        ['big_chances_missed_away', 'INTEGER'],
        ['touches_box_home', 'INTEGER'],
        ['touches_box_away', 'INTEGER'],
        ['corners_home', 'INTEGER'],
        ['corners_away', 'INTEGER'],
        ['possession_home', 'REAL'],
        ['possession_away', 'REAL'],
        ['dangerous_attacks_home', 'INTEGER'],
        ['dangerous_attacks_away', 'INTEGER'],
        ['espn_xg_text_home', 'REAL'],
        ['espn_xg_text_away', 'REAL'],
        ['espn_shots_in_box_home', 'INTEGER'],
        ['espn_shots_in_box_away', 'INTEGER'],
        ['espn_big_chances_home', 'INTEGER'],
        ['espn_big_chances_away', 'INTEGER'],
        ['delta_window_min', 'REAL'],
        ['delta_baseline_snapshot_id', 'TEXT'],
        ['delta_quality', 'TEXT'],
        ['delta_xg_home_10', 'REAL'],
        ['delta_xg_away_10', 'REAL'],
        ['delta_shots_home_10', 'REAL'],
        ['delta_shots_away_10', 'REAL'],
        ['delta_xgot_home_10', 'REAL'],
        ['delta_xgot_away_10', 'REAL'],
        ['delta_shots_in_box_home_10', 'REAL'],
        ['delta_shots_in_box_away_10', 'REAL'],
        ['delta_touches_box_home_10', 'REAL'],
        ['delta_touches_box_away_10', 'REAL'],
        ['delta_sot_home_10', 'REAL'],
        ['delta_sot_away_10', 'REAL'],
        ['delta_big_chances_home_10', 'REAL'],
        ['delta_big_chances_away_10', 'REAL'],
        ['delta_corners_home_10', 'REAL'],
        ['delta_corners_away_10', 'REAL'],
        ['delta_dangerous_attacks_home_10', 'REAL'],
        ['delta_dangerous_attacks_away_10', 'REAL'],
        ['delta_espn_xg_text_home_10', 'REAL'],
        ['delta_espn_xg_text_away_10', 'REAL'],
        ['delta_espn_shots_in_box_home_10', 'REAL'],
        ['delta_espn_shots_in_box_away_10', 'REAL'],
        ['delta_espn_big_chances_home_10', 'REAL'],
        ['delta_espn_big_chances_away_10', 'REAL'],
        ['pressure_home', 'REAL'],
        ['pressure_away', 'REAL'],
        ['pressure_source', 'TEXT'],
        ['pressure_source_home', 'TEXT'],
        ['pressure_source_away', 'TEXT'],
        ['telemetria_disponible', 'INTEGER'],
        ['raw_json', 'TEXT'],
    ],
    snapshot_markets: [
        ['price', 'REAL'],
        ["bookmaker", "TEXT NOT NULL DEFAULT 'Bet365'"],
        ['suspended', 'INTEGER NOT NULL DEFAULT 0'],
        ['implied_prob', 'REAL'],
        ['source_ts_utc', 'TEXT'],
        ['derived', 'INTEGER NOT NULL DEFAULT 0'],
        ['market_phase', 'TEXT'],
        ['source_bookmaker', 'TEXT'],
    ],
    model_predictions: [
        ['fair_odds', 'REAL'],
        ['min_odds', 'REAL'],
        ['market_odds', 'REAL'],
        ['bookmaker', 'TEXT'],
        ['edge_pct', 'REAL'],
        ['passes_context', 'INTEGER'],
        ['passes_price', 'INTEGER'],
        ['reason_codes', 'TEXT'],
        ['conviction', 'TEXT'],
        ['mode', 'TEXT'],
        ['reasons_json', 'TEXT'],
        ["status", "TEXT NOT NULL DEFAULT 'open'"],
        ['settled_at', 'TEXT'],
        ['settlement_basis', 'TEXT'],
        ['profit_1u', 'REAL'],
    ],
    prematch_predictions: [
        ['line', 'REAL'],
        ['line_key', 'REAL NOT NULL DEFAULT -1'],
        ['odds', 'REAL'],
        ['fair_odds_market', 'REAL'],
        ['conviction', 'TEXT'],
        ['data_quality', 'TEXT'],
        ["status", "TEXT NOT NULL DEFAULT 'open'"],
        ['profit_1u', 'REAL'],
        ['settled_at', 'TEXT'],
    ],
    alerts: [
        ['fair_odds', 'REAL'],
        ['min_odds', 'REAL'],
        ['market_odds', 'REAL'],
        ['bookmaker', 'TEXT'],
        ['edge_pct', 'REAL'],
        ['reason_codes', 'TEXT'],
        ['conviction', 'TEXT'],
        ['mode', 'TEXT'],
        ['reasons_json', 'TEXT'],
        ["status", "TEXT NOT NULL DEFAULT 'open'"],
        ['settled_at', 'TEXT'],
        ['settlement_basis', 'TEXT'],
        ['profit_1u', 'REAL'],
        ['sent_at', 'TEXT'],
        ['send_attempts', 'INTEGER NOT NULL DEFAULT 0'],
        ['send_error', 'TEXT'],
    ],
    collector_runs: [
        ['finished_at', 'TEXT'],
        ['active_matches', 'INTEGER DEFAULT 0'],
        ['snapshots_written', 'INTEGER DEFAULT 0'],
        ['markets_written', 'INTEGER DEFAULT 0'],
        ['predictions', 'INTEGER DEFAULT 0'],
        ['alerts_total', 'INTEGER DEFAULT 0'],
        ['alerts_open', 'INTEGER DEFAULT 0'],
        ['alerts_entrar', 'INTEGER DEFAULT 0'],
        ['alerts_no_entrar', 'INTEGER DEFAULT 0'],
        ['five_dollar_calls', 'INTEGER DEFAULT 0'],
        ['errors', 'INTEGER DEFAULT 0'],
        ['duration_ms', 'INTEGER'],
        ['notes', 'TEXT'],
    ],
    league_coverage: [
        ['league_name', 'TEXT'],
        ['has_bet365_live', 'INTEGER NOT NULL DEFAULT 0'],
        ['has_xgot_live', 'INTEGER NOT NULL DEFAULT 0'],
        ['has_espn_telemetry', 'INTEGER NOT NULL DEFAULT 0'],
        ['eligible', 'INTEGER NOT NULL DEFAULT 0'],
        ['matches_30d', 'INTEGER DEFAULT 0'],
        ['complete_rate_30d', 'REAL DEFAULT 0'],
        ['last_success_at', 'TEXT'],
        ['updated_at', 'TEXT'],
    ],
    model_registry: [
        ['train_n', 'INTEGER'],
        ['brier', 'REAL'],
        ['bss', 'REAL'],
        ['calibration_json', 'TEXT'],
        ['active', 'INTEGER NOT NULL DEFAULT 0'],
    ],
};

/** ¿La tabla existe en el backend actual? */
async function tableExists(conn, table) {
    const row = await _get(conn,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [String(table)]);
    return Boolean(row?.name);
}

/**
 * ALTER TABLE aditivo e idempotente.
 *
 * Devuelve { added } si la columna quedo agregada, { exists } si otra
 * instancia la agrego antes (error de columna duplicada: es el caso
 * esperado con dos procesos arrancando a la vez) y { skipped } si la tabla
 * todavia no existe en el backend.
 */
async function addColumn(conn, table, column, definition) {
    const safeTable = String(table).replace(/[^a-zA-Z0-9_]/g, '');
    const safeColumn = String(column).replace(/[^a-zA-Z0-9_]/g, '');
    const safeDefinition = String(definition || 'TEXT').replace(/[^a-zA-Z0-9_ ()']/g, '');
    try {
        await conn.query(`ALTER TABLE ${safeTable} ADD COLUMN ${safeColumn} ${safeDefinition}`);
        return { added: true, exists: true };
    } catch (err) {
        const msg = String(err?.message || '');
        if (/duplicate column|already exists|columna duplicada/i.test(msg)) {
            return { added: false, exists: true };
        }
        if (/no such table|tabla no existe/i.test(msg)) {
            return { added: false, exists: false };
        }
        throw err;
    }
}

/** Alias compatible con la firma publica ensureColumn. */
async function ensureColumn(conn, table, column, definition) {
    const result = await addColumn(conn, table, column, definition);
    return Boolean(result.added);
}

/**
 * Migracion automatica e idempotente del esquema.
 *
 * Para cada tabla consulta PRAGMA table_info y ejecuta ALTER TABLE ADD
 * COLUMN solo para las columnas que faltan. La única limpieza de filas
 * elimina duplicados lógicos de pronósticos prepartido.
 */
async function ensureSchema(conn) {
    const added = [];
    for (const [table, columns] of Object.entries(SCHEMA_COLUMNS)) {
        // PRAGMA table_info devuelve las columnas actuales de la tabla. Si el
        // backend no las reporta, se intentan todas y se descartan los
        // duplicados: el ALTER es idempotente en cualquier caso.
        const existing = new Set(await tableColumns(conn, table));
        for (const [column, definition] of columns) {
            if (existing.has(column)) continue;
            const result = await addColumn(conn, table, column, definition);
            if (result.added) added.push(`${table}.${column}`);
            if (result.exists) existing.add(column);
        }
    }
    await ensurePrematchPredictionDeduplication(
        conn, added.includes('prematch_predictions.line_key')
    );
    return added;
}

async function ensurePrematchPredictionDeduplication(conn, forceCleanup = false) {
    if (!(await tableColumns(conn, 'prematch_predictions')).length) return;

    const existingIndex = await _get(conn,
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_prematch_predictions_dedupe'");
    const indexSql = String(existingIndex?.sql || '');
    const indexIsCurrent = /CREATE\s+UNIQUE\s+INDEX/i.test(indexSql)
        && /ON\s+prematch_predictions\s*\(\s*match_id\s*,\s*market\s*,\s*selection\s*,\s*line_key\s*,\s*model_version\s*\)/i.test(indexSql);
    if (indexIsCurrent && !forceCleanup) return;
    await withTransaction(conn, async () => {
        if (indexSql && !indexIsCurrent) {
            await conn.exec('DROP INDEX IF EXISTS idx_prematch_predictions_dedupe;');
        }

        // Conserva la fila con la fecha de guardado más antigua por clave lógica.
        await query(conn, `
            DELETE FROM prematch_predictions
            WHERE id IN (
                SELECT duplicate.id
                FROM prematch_predictions AS duplicate
                INNER JOIN prematch_predictions AS keeper
                    ON keeper.match_id = duplicate.match_id
                    AND keeper.market = duplicate.market
                    AND keeper.selection = duplicate.selection
                    AND COALESCE(keeper.line, -1) = COALESCE(duplicate.line, -1)
                    AND keeper.model_version = duplicate.model_version
                    AND (
                        keeper.created_at < duplicate.created_at
                        OR (keeper.created_at = duplicate.created_at AND keeper.id < duplicate.id)
                    )
            )
        `);
        await query(conn, `
            UPDATE prematch_predictions
            SET line_key = COALESCE(line, -1)
            WHERE line_key IS NULL OR line_key <> COALESCE(line, -1)
        `);
        await conn.exec(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_prematch_predictions_dedupe
            ON prematch_predictions(match_id, market, selection, line_key, model_version);
        `);
    });
}

/**
 * Divide schema.sql en dos fases: tablas e indices.
 * Los indices referencian columnas que agrega la migracion (alerts.status,
 * model_predictions.created_at...), asi que en una base vieja el esquema
 * tiene que completarse antes de crearlos.
 */
function schemaPhases() {
    const statements = splitSqlStatements(fs.readFileSync(SCHEMA_PATH, 'utf8'));
    const tables = [];
    const rest = [];
    for (const statement of statements) {
        if (/^\s*CREATE\s+TABLE/i.test(statement)) tables.push(statement);
        else rest.push(statement);
    }
    return { tables: tables.join(';\n') + ';', rest: rest.join(';\n') + ';' };
}

async function initSchema(conn) {
    if (conn.kind === 'sqlite') {
        if (!conn.readOnly) {
            await conn.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        }
    }
    const schema = schemaPhases();
    // 1) Tablas: CREATE TABLE IF NOT EXISTS no agrega columnas a bases
    // creadas por versiones anteriores.
    await conn.exec(schema.tables);
    // 2) Migracion aditiva e idempotente de columnas (SQLite y Turso).
    await ensureSchema(conn);
    // 3) Indices: ya pueden referenciar las columnas migradas.
    await conn.exec(schema.rest);
    if (await tableExists(conn, 'model_predictions')) {
        await query(conn, "UPDATE model_predictions SET status = 'open' WHERE status IS NULL");
    }
    await ensureAlertsSchema(conn);
    await ensurePredictionsSchema(conn);
    return conn;
}

async function tableSql(conn, table) {
    const row = await _get(conn, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [String(table)]);
    return row?.sql || '';
}

async function tableColumns(conn, table) {
    const rows = await _rows(conn, `PRAGMA table_info(${String(table).replace(/[^a-zA-Z0-9_]/g, '')})`);
    return rows.map(r => r.name);
}

const ALERTS_COLUMNS = [
    'alert_id', 'prediction_id', 'snapshot_id', 'match_id', 'league_id',
    'market_key', 'selection', 'line', 'minute', 'period', 'score_home',
    'score_away', 'p_model', 'fair_odds', 'min_odds', 'market_odds',
    'bookmaker', 'edge_pct', 'verdict', 'confidence', 'context_json',
    'reason_codes', 'model_version', 'data_quality', 'created_at',
    'valid_until', 'status', 'settled_at', 'settlement_basis', 'profit_1u',
    'sent_at', 'send_attempts', 'send_error', 'conviction', 'mode', 'reasons_json'
];

const PREDICTIONS_COLUMNS = [
    'prediction_id', 'snapshot_id', 'match_id', 'market_key', 'selection',
    'line', 'minute', 'score_home', 'score_away', 'p_model', 'fair_odds',
    'min_odds', 'market_odds', 'bookmaker', 'edge_pct', 'passes_context', 'passes_price',
    'verdict', 'model_version', 'reason_codes', 'context_json', 'created_at',
    'conviction', 'mode', 'reasons_json', 'status', 'settled_at',
    'settlement_basis', 'profit_1u'
];

function alertsCreateSql(table = 'alerts') {
    return `CREATE TABLE ${table} (
  alert_id          TEXT PRIMARY KEY,
  prediction_id     TEXT NOT NULL,
  snapshot_id       TEXT NOT NULL,
  match_id          TEXT NOT NULL,
  league_id         TEXT NOT NULL,
  market_key        TEXT NOT NULL,
  selection         TEXT NOT NULL,
  line              REAL NOT NULL,
  minute            INTEGER NOT NULL,
  period            TEXT NOT NULL,
  score_home        INTEGER NOT NULL,
  score_away        INTEGER NOT NULL,
  p_model           REAL NOT NULL,
  fair_odds         REAL,
  min_odds          REAL,
  market_odds       REAL,
  bookmaker         TEXT,
  edge_pct          REAL,
  verdict           TEXT NOT NULL,
  confidence        TEXT NOT NULL,
  context_json      TEXT NOT NULL,
  reason_codes      TEXT,
  model_version     TEXT NOT NULL,
  data_quality      TEXT NOT NULL,
  conviction        TEXT,
  mode              TEXT,
  reasons_json      TEXT,
  created_at        TEXT NOT NULL,
  valid_until       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open',
  settled_at        TEXT,
  settlement_basis  TEXT,
  profit_1u         REAL,
  sent_at           TEXT,
  send_attempts     INTEGER NOT NULL DEFAULT 0,
  send_error        TEXT
)`;
}

function predictionsCreateSql(table = 'model_predictions') {
    return `CREATE TABLE ${table} (
  prediction_id   TEXT PRIMARY KEY,
  snapshot_id     TEXT NOT NULL REFERENCES snapshots(snapshot_id) ON DELETE CASCADE,
  match_id        TEXT NOT NULL,
  market_key      TEXT NOT NULL,
  selection       TEXT NOT NULL,
  line            REAL NOT NULL,
  minute          INTEGER NOT NULL,
  score_home      INTEGER NOT NULL,
  score_away      INTEGER NOT NULL,
  p_model         REAL NOT NULL,
  fair_odds       REAL,
  min_odds        REAL,
  market_odds     REAL,
  bookmaker       TEXT,
  edge_pct        REAL,
  passes_context  INTEGER,
  passes_price    INTEGER,
  verdict         TEXT NOT NULL,
  model_version   TEXT NOT NULL,
  reason_codes    TEXT,
  conviction      TEXT,
  mode            TEXT,
  reasons_json    TEXT,
  status          TEXT NOT NULL DEFAULT 'open',
  settled_at      TEXT,
  settlement_basis TEXT,
  profit_1u       REAL,
  context_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
)`;
}

async function rebuildTable(conn, table, desiredColumns, createSql, indexes = []) {
    const existing = await tableColumns(conn, table);
    if (!existing.length) return false;
    const cols = desiredColumns.filter(c => existing.includes(c));
    if (!cols.length) return false;
    const tmp = `${table}__new`;
    await conn.exec(`DROP TABLE IF EXISTS ${tmp};`);
    await conn.exec(createSql(tmp));
    const colList = cols.join(', ');
    await conn.query(`INSERT INTO ${tmp} (${colList}) SELECT ${colList} FROM ${table};`);
    await conn.exec(`DROP TABLE ${table};`);
    await conn.exec(`ALTER TABLE ${tmp} RENAME TO ${table};`);
    for (const idx of indexes) await conn.exec(idx);
    return true;
}

async function ensureAlertsSchema(conn) {
    const sql = await tableSql(conn, 'alerts');
    if (!sql) return;
    const needsRebuild = /CHECK\s*\(/i.test(sql)
        || /fair_odds\s+REAL\s+NOT\s+NULL/i.test(sql)
        || /min_odds\s+REAL\s+NOT\s+NULL/i.test(sql);
    if (!needsRebuild) return;
    await rebuildTable(conn, 'alerts', ALERTS_COLUMNS, alertsCreateSql, [
        'CREATE INDEX IF NOT EXISTS idx_alert_status ON alerts(status, created_at);',
        'CREATE INDEX IF NOT EXISTS idx_alert_match ON alerts(match_id, market_key, created_at);'
    ]);
}

async function ensurePredictionsSchema(conn) {
    const sql = await tableSql(conn, 'model_predictions');
    if (!sql) return;
    const needsRebuild = /fair_odds\s+REAL\s+NOT\s+NULL/i.test(sql)
        || /min_odds\s+REAL\s+NOT\s+NULL/i.test(sql)
        || /passes_price\s+INTEGER\s+NOT\s+NULL/i.test(sql);
    if (!needsRebuild) return;
    await rebuildTable(conn, 'model_predictions', PREDICTIONS_COLUMNS, predictionsCreateSql, [
        'CREATE INDEX IF NOT EXISTS idx_pred_market ON model_predictions(market_key, created_at);'
    ]);
}

async function openDb(options = {}) {
    const opts = typeof options === 'string' ? { dbPath: options } : (options || {});
    const dbPath = opts.dbPath || process.env.LA_DB_PATH || DEFAULT_DB_PATH;
    const readOnly = Boolean(opts.readOnly);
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
            // Sin Turso y sin archivo local no hay base que migrar: no se crea
            // una base vacia de la nada.
            if (!url && !token && !fs.existsSync(dbPath)) return false;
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
    if (conn.kind === 'turso' && typeof conn.batch === 'function') {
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

async function settlePrematchPrediction(conn, id, status, profit1u, settledAt) {
    if (!['won', 'lost', 'void'].includes(status)) {
        throw new Error(`invalid prematch prediction status: ${status}`);
    }
    return query(conn, `
        UPDATE prematch_predictions
        SET status = ?, profit_1u = ?, settled_at = ?
        WHERE id = ? AND status = 'open'
    `, [status, profit1u, String(settledAt || nowIso()), String(id)]);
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
        SELECT market_key, line, context_json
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
        const initialGoals = context.initial_goals === null || context.initial_goals === undefined
            ? NaN : Number(context.initial_goals);
        const delta = context.goal_delta === null || context.goal_delta === undefined
            ? NaN : Number(context.goal_delta);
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

async function settleFTModelPredictions(conn, matchId, ft90Home, ft90Away) {
    if (ft90Home === null || ft90Away === null || ft90Home === undefined || ft90Away === undefined) {
        return voidOpenModelPredictions(conn, matchId, 'ft90_missing');
    }
    return settleOpenRowsAtFT(conn, 'model_predictions', 'prediction_id', matchId, ft90Home, ft90Away);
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
    upsertMarket,
    ensureModelRegistry,
    getModelRegistry,
    insertAlertIfAbsent,
    getAlert,
    getLastAlertAt,
    getLastAlertForMarket,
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
