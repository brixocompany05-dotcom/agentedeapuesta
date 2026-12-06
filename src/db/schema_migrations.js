'use strict';

/**
 * schema_migrations.js — definiciones de columnas y migraciones idempotentes
 * del esquema (SQLite local y Turso HTTP).
 */

const fs = require('fs');
const { splitSqlStatements } = require('./turso_backend');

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
        ['closing_odds', 'REAL'],
        ['clv_pct', 'REAL'],
    ],
    prematch_predictions: [
        ['line', 'REAL'],
        ['line_key', 'REAL NOT NULL DEFAULT -1'],
        ['p_base', 'REAL'],
        ['ai_applied', 'INTEGER NOT NULL DEFAULT 0'],
        ['odds', 'REAL'],
        ['fair_odds_market', 'REAL'],
        ['conviction', 'TEXT'],
        ['data_quality', 'TEXT'],
        ["status", "TEXT NOT NULL DEFAULT 'open'"],
        ['profit_1u', 'REAL'],
        ['settled_at', 'TEXT'],
        ['closing_odds', 'REAL'],
        ['clv_pct', 'REAL'],
        ['is_primary', 'INTEGER NOT NULL DEFAULT 0'],
        ['p_calibrated', 'REAL'],
        ['ml_model_version', 'TEXT'],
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
        ['metrics_json', 'TEXT'],
        ["mode", "TEXT NOT NULL DEFAULT 'shadow'"],
        ['train_window_json', 'TEXT'],
    ],
    historical_matches: [
        ['country', 'TEXT'],
        ['league_slug', 'TEXT'],
        ['league_name', 'TEXT'],
        ['season', 'TEXT'],
        ['home_team_id', 'TEXT'],
        ['away_team_id', 'TEXT'],
        ['xg_home', 'REAL'],
        ['xg_away', 'REAL'],
        ['xgot_home', 'REAL'],
        ['xgot_away', 'REAL'],
        ['shots_home', 'REAL'],
        ['shots_away', 'REAL'],
        ['sot_home', 'REAL'],
        ['sot_away', 'REAL'],
        ['big_chances_home', 'REAL'],
        ['big_chances_away', 'REAL'],
        ['opening_home', 'REAL'],
        ['opening_draw', 'REAL'],
        ['opening_away', 'REAL'],
        ['closing_home', 'REAL'],
        ['closing_draw', 'REAL'],
        ['closing_away', 'REAL'],
        ['raw_json', 'TEXT'],
    ],
    team_ratings: [
        ['team_id', 'TEXT'],
        ['attack_home', 'REAL'],
        ['defense_home', 'REAL'],
        ['attack_away', 'REAL'],
        ['defense_away', 'REAL'],
        ['attack_overall', 'REAL'],
        ['defense_overall', 'REAL'],
        ['elo', 'REAL'],
        ['games', 'INTEGER'],
        ['effective_games', 'REAL'],
        ['xg_coverage', 'REAL'],
        ['level', 'INTEGER'],
        ['league_home_rate', 'REAL'],
        ['league_away_rate', 'REAL'],
    ],
    player_profiles: [
        ['team_id', 'TEXT'],
        ['team_name', 'TEXT'],
        ['position', 'TEXT'],
        ['xg', 'REAL'],
        ['xa', 'REAL'],
        ['rating', 'REAL'],
        ['contribution_share', 'REAL'],
        ['importance', 'REAL'],
        ["expected_starter", "INTEGER NOT NULL DEFAULT 0"],
        ['season', 'TEXT'],
    ],
};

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
    'settlement_basis', 'profit_1u', 'closing_odds', 'clv_pct'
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
  closing_odds    REAL,
  clv_pct         REAL,
  context_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
)`;
}

function createSchemaMigrations({ query, get, rows, withTransaction, schemaPath }) {
    async function tableExists(conn, table) {
        const row = await get(conn,
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            [String(table)]);
        return Boolean(row?.name);
    }

    async function tableSql(conn, table) {
        const row = await get(conn, 'SELECT sql FROM sqlite_master WHERE type = \'table\' AND name = ?', [String(table)]);
        return row?.sql || '';
    }

    async function tableColumns(conn, table) {
        const colRows = await rows(conn, `PRAGMA table_info(${String(table).replace(/[^a-zA-Z0-9_]/g, '')})`);
        return colRows.map(r => r.name);
    }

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

    async function ensureColumn(conn, table, column, definition) {
        const result = await addColumn(conn, table, column, definition);
        return Boolean(result.added);
    }

    async function ensurePrematchPredictionDeduplication(conn, forceCleanup = false) {
        if (!(await tableColumns(conn, 'prematch_predictions')).length) return;

        const existingIndex = await get(conn,
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_prematch_predictions_dedupe'");
        const indexSql = String(existingIndex?.sql || '');
        const indexIsCurrent = /CREATE\s+UNIQUE\s+INDEX/i.test(indexSql)
            && /ON\s+prematch_predictions\s*\(\s*match_id\s*,\s*market\s*,\s*selection\s*,\s*line_key\s*,\s*model_version\s*\)/i.test(indexSql);
        if (indexIsCurrent && !forceCleanup) return;
        await withTransaction(conn, async () => {
            if (indexSql && !indexIsCurrent) {
                await conn.exec('DROP INDEX IF EXISTS idx_prematch_predictions_dedupe;');
            }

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

    async function ensureSchema(conn) {
        const added = [];
        for (const [table, columns] of Object.entries(SCHEMA_COLUMNS)) {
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

    function schemaPhases() {
        const statements = splitSqlStatements(fs.readFileSync(schemaPath, 'utf8'));
        const tables = [];
        const rest = [];
        for (const statement of statements) {
            if (/^\s*CREATE\s+TABLE/i.test(statement)) tables.push(statement);
            else rest.push(statement);
        }
        return { tables: tables.join(';\n') + ';', rest: rest.join(';\n') + ';' };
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

    async function initSchema(conn) {
        if (conn.kind === 'sqlite' && !conn.readOnly) {
            await conn.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
        }
        const schema = schemaPhases();
        await conn.exec(schema.tables);
        await ensureSchema(conn);
        await conn.exec(schema.rest);
        if (await tableExists(conn, 'model_predictions')) {
            await query(conn, "UPDATE model_predictions SET status = 'open' WHERE status IS NULL");
        }
        await ensureAlertsSchema(conn);
        await ensurePredictionsSchema(conn);
        return conn;
    }

    return {
        tableExists,
        tableSql,
        tableColumns,
        addColumn,
        ensureColumn,
        ensureSchema,
        initSchema,
        ensureAlertsSchema,
        ensurePredictionsSchema
    };
}

module.exports = {
    SCHEMA_COLUMNS,
    ALERTS_COLUMNS,
    PREDICTIONS_COLUMNS,
    createSchemaMigrations
};
