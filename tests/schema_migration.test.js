'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const db = require('../src/db/db');

/**
 * Esquema anterior a multimarket-v1: replica la base creada por una version
 * previa del bot. No tiene market_phase, conviction, status ni las columnas
 * de goles/telemetria que agrega la version actual.
 */
const LEGACY_SCHEMA = [
    'CREATE TABLE matches (',
    '  match_id TEXT PRIMARY KEY, source_fixture_id TEXT, five_dollar_fixture_id TEXT,',
    '  league_id TEXT NOT NULL, league_name TEXT, season TEXT, kickoff_utc TEXT NOT NULL,',
    '  home_team TEXT NOT NULL, away_team TEXT NOT NULL,',
    '  status TEXT NOT NULL DEFAULT \'scheduled\',',
    '  ht_home INTEGER, ht_away INTEGER, ft90_home INTEGER, ft90_away INTEGER,',
    '  ft_home INTEGER, ft_away INTEGER, first_goal_minute INTEGER,',
    '  last_snapshot_at TEXT, closed_at TEXT, coverage_json TEXT, created_at TEXT NOT NULL',
    ');',
    'CREATE TABLE snapshots (',
    '  snapshot_id TEXT PRIMARY KEY, match_id TEXT NOT NULL, league_id TEXT NOT NULL,',
    '  league_name TEXT, season TEXT, kickoff_utc TEXT NOT NULL, captured_at_utc TEXT NOT NULL,',
    '  source_ts_utc TEXT, period TEXT NOT NULL, minute INTEGER NOT NULL,',
    '  is_final INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,',
    '  score_home INTEGER NOT NULL, score_away INTEGER NOT NULL,',
    '  red_home INTEGER NOT NULL DEFAULT 0, red_away INTEGER NOT NULL DEFAULT 0,',
    '  last_goal_ts_utc TEXT, last_red_ts_utc TEXT,',
    '  xg_home REAL, xg_away REAL, xgot_home REAL, xgot_away REAL,',
    '  shots_home INTEGER, shots_away INTEGER, sot_home INTEGER, sot_away INTEGER,',
    '  shots_in_box_home INTEGER, shots_in_box_away INTEGER,',
    '  big_chances_home INTEGER, big_chances_away INTEGER,',
    '  big_chances_missed_home INTEGER, big_chances_missed_away INTEGER,',
    '  touches_box_home INTEGER, touches_box_away INTEGER,',
    '  corners_home INTEGER, corners_away INTEGER,',
    '  possession_home REAL, possession_away REAL,',
    '  dangerous_attacks_home INTEGER, dangerous_attacks_away INTEGER,',
    '  delta_window_min REAL, delta_baseline_snapshot_id TEXT, delta_quality TEXT,',
    '  delta_xg_home_10 REAL, delta_xg_away_10 REAL,',
    '  delta_shots_home_10 REAL, delta_shots_away_10 REAL,',
    '  data_quality TEXT NOT NULL, raw_json TEXT, created_at TEXT NOT NULL,',
    '  UNIQUE (match_id, period, minute)',
    ');',
    'CREATE TABLE snapshot_markets (',
    '  snapshot_id TEXT NOT NULL, match_id TEXT NOT NULL, market_key TEXT NOT NULL,',
    '  selection TEXT NOT NULL, line REAL NOT NULL, price REAL,',
    '  bookmaker TEXT NOT NULL DEFAULT \'Bet365\', suspended INTEGER NOT NULL DEFAULT 0,',
    '  implied_prob REAL, source_ts_utc TEXT,',
    '  PRIMARY KEY (snapshot_id, market_key, selection, bookmaker)',
    ');',
    'CREATE TABLE model_predictions (',
    '  prediction_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL, match_id TEXT NOT NULL,',
    '  market_key TEXT NOT NULL, selection TEXT NOT NULL, line REAL NOT NULL,',
    '  minute INTEGER NOT NULL, score_home INTEGER NOT NULL, score_away INTEGER NOT NULL,',
    '  p_model REAL NOT NULL, fair_odds REAL, min_odds REAL, market_odds REAL,',
    '  bookmaker TEXT, edge_pct REAL, passes_context INTEGER, passes_price INTEGER,',
    '  verdict TEXT NOT NULL, model_version TEXT NOT NULL,',
    '  context_json TEXT NOT NULL, created_at TEXT NOT NULL',
    ');',
    'CREATE TABLE alerts (',
    '  alert_id TEXT PRIMARY KEY, prediction_id TEXT NOT NULL, snapshot_id TEXT NOT NULL,',
    '  match_id TEXT NOT NULL, league_id TEXT NOT NULL, market_key TEXT NOT NULL,',
    '  selection TEXT NOT NULL, line REAL NOT NULL, minute INTEGER NOT NULL,',
    '  period TEXT NOT NULL, score_home INTEGER NOT NULL, score_away INTEGER NOT NULL,',
    '  p_model REAL NOT NULL, fair_odds REAL, min_odds REAL, market_odds REAL,',
    '  bookmaker TEXT, edge_pct REAL, verdict TEXT NOT NULL, confidence TEXT NOT NULL,',
    '  context_json TEXT NOT NULL, model_version TEXT NOT NULL, data_quality TEXT NOT NULL,',
    '  created_at TEXT NOT NULL, valid_until TEXT NOT NULL, sent_at TEXT,',
    '  send_attempts INTEGER NOT NULL DEFAULT 0, send_error TEXT',
    ');',
    'CREATE TABLE collector_runs (',
    '  run_id TEXT PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT,',
    '  mode TEXT NOT NULL, active_matches INTEGER DEFAULT 0,',
    '  snapshots_written INTEGER DEFAULT 0, markets_written INTEGER DEFAULT 0,',
    '  predictions INTEGER DEFAULT 0, alerts_entrar INTEGER DEFAULT 0,',
    '  alerts_no_entrar INTEGER DEFAULT 0, five_dollar_calls INTEGER DEFAULT 0,',
    '  errors INTEGER DEFAULT 0, duration_ms INTEGER, notes TEXT',
    ');',
    'CREATE TABLE league_coverage (',
    '  league_id TEXT PRIMARY KEY, league_name TEXT, priority INTEGER NOT NULL,',
    '  has_bet365_live INTEGER NOT NULL DEFAULT 0, has_xgot_live INTEGER NOT NULL DEFAULT 0,',
    '  has_espn_telemetry INTEGER NOT NULL DEFAULT 0, eligible INTEGER NOT NULL DEFAULT 0,',
    '  matches_30d INTEGER DEFAULT 0, complete_rate_30d REAL DEFAULT 0,',
    '  last_success_at TEXT, updated_at TEXT',
    ');',
    'CREATE TABLE model_registry (',
    '  model_version TEXT PRIMARY KEY, created_at TEXT NOT NULL, train_n INTEGER,',
    '  params_json TEXT NOT NULL, brier REAL, bss REAL, calibration_json TEXT,',
    '  active INTEGER NOT NULL DEFAULT 0',
    ');',
    'CREATE TABLE la_locks (',
    '  lock_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, expires_at TEXT NOT NULL',
    ');'
].join('\n');

/** Lectura de snapshots del motor: usa sm.market_phase (error de produccion). */
const ENGINE_SNAPSHOT_MARKETS_QUERY = [
    'SELECT sm.market_key, sm.selection, sm.line, sm.price, sm.bookmaker,',
    '       sm.source_ts_utc, s.captured_at_utc',
    'FROM snapshot_markets sm',
    'JOIN snapshots s ON s.snapshot_id = sm.snapshot_id',
    'WHERE s.match_id = ? AND s.captured_at_utc >= ?',
    "  AND sm.market_phase = 'inplay'",
    '  AND COALESCE(sm.suspended, 0) = 0',
    'ORDER BY COALESCE(sm.source_ts_utc, s.captured_at_utc) DESC'
].join('\n');

/** Consulta de /historial en Telegram: usa conviction (error de produccion). */
const HISTORY_QUERY = [
    'SELECT market_key, conviction,',
    '       COUNT(*) AS settled,',
    "       SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS won,",
    "       SUM(CASE WHEN status = 'lost' THEN 1 ELSE 0 END) AS lost,",
    "       SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void,",
    '       SUM(profit_1u) AS profit_1u',
    'FROM model_predictions',
    "WHERE model_version = 'multimarket-v1'",
    "  AND status IN ('won', 'lost', 'void')",
    'GROUP BY market_key, conviction',
    'ORDER BY settled DESC, market_key, conviction'
].join('\n');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-schema-migration-'));
    return { dir, file: path.join(dir, 'legacy.sqlite') };
}

/** Crea la base con el esquema legacy y algunas filas previas. */
function createLegacyDb(file) {
    const raw = new DatabaseSync(file);
    raw.exec(LEGACY_SCHEMA);
    raw.exec(
        'INSERT INTO matches (match_id, league_id, kickoff_utc, home_team, away_team, created_at)' +
        " VALUES ('legacy-match', 'eng.1', '2026-01-01T00:00:00.000Z', 'Local', 'Visitante', '2026-01-01T00:00:00.000Z')"
    );
    raw.exec(
        'INSERT INTO snapshots (snapshot_id, match_id, league_id, kickoff_utc, captured_at_utc, period, minute, status, score_home, score_away, data_quality, created_at)' +
        " VALUES ('legacy-snapshot', 'legacy-match', 'eng.1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:20:00.000Z', '1H', 20, 'live', 1, 0, 'partial', '2026-01-01T00:20:00.000Z')"
    );
    raw.exec(
        'INSERT INTO snapshot_markets (snapshot_id, match_id, market_key, selection, line, price, bookmaker)' +
        " VALUES ('legacy-snapshot', 'legacy-match', 'OVER_UNDER', 'OVER', 2.5, 1.9, 'Bet365')"
    );
    raw.exec(
        'INSERT INTO model_predictions (prediction_id, snapshot_id, match_id, market_key, selection, line, minute, score_home, score_away, p_model, verdict, model_version, context_json, created_at)' +
        " VALUES ('legacy-prediction', 'legacy-snapshot', 'legacy-match', 'OVER_UNDER', 'OVER', 2.5, 20, 1, 0, 0.55, 'ALERTA', 'multimarket-v1', '{}', '2026-01-01T00:20:00.000Z')"
    );
    raw.exec(
        'INSERT INTO alerts (alert_id, prediction_id, snapshot_id, match_id, league_id, market_key, selection, line, minute, period, score_home, score_away, p_model, verdict, confidence, context_json, model_version, data_quality, created_at, valid_until)' +
        " VALUES ('legacy-alert', 'legacy-prediction', 'legacy-snapshot', 'legacy-match', 'eng.1', 'OVER_UNDER', 'OVER', 2.5, 20, '1H', 1, 0, 0.55, 'ALERTA', 'ALTA', '{}', 'multimarket-v1', 'partial', '2026-01-01T00:20:00.000Z', '2026-01-01T00:22:00.000Z')"
    );
    raw.close();
}

/** Conexion cruda sobre el archivo legacy: permite llamar ensureSchema sin initSchema. */
function rawConn(file) {
    const raw = new DatabaseSync(file);
    return {
        kind: 'sqlite',
        async query(sql, args = []) {
            const stmt = raw.prepare(String(sql));
            if (/^\s*(select|pragma|with|explain)\b/i.test(String(sql))) {
                return { rows: stmt.all(...(args || [])), changes: 0, lastInsertRowid: null };
            }
            const result = stmt.run(...(args || []));
            return { rows: [], changes: Number(result.changes || 0), lastInsertRowid: result.lastInsertRowid ?? null };
        },
        async exec(sql) { raw.exec(String(sql)); return { rows: [], changes: 0 }; },
        async close() { raw.close(); }
    };
}

async function columnsOf(conn, table) {
    const rows = await db.query(conn, 'PRAGMA table_info(' + table + ')');
    return rows.rows.map(row => row.name);
}

test('la migracion agrega las columnas faltantes y conserva las filas previas', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const conn = await db.openDb(file);
    try {
        for (const [table, columns] of Object.entries(db.SCHEMA_COLUMNS)) {
            const existing = new Set(await columnsOf(conn, table));
            for (const [column] of columns) {
                assert.ok(
                    existing.has(column),
                    'falta la columna ' + table + '.' + column + ' tras la migracion'
                );
            }
        }

        const counts = await db.summary(conn);
        assert.equal(counts.matches, 1);
        assert.equal(counts.snapshots, 1);
        assert.equal(counts.markets, 1);
        assert.equal(counts.predictions, 1);
        assert.equal(counts.alerts, 1);

        const market = await db.query(conn,
            'SELECT market_key, selection, line, price, bookmaker FROM snapshot_markets WHERE match_id = ?',
            ['legacy-match']);
        assert.equal(market.rows[0].market_key, 'OVER_UNDER');
        assert.equal(Number(market.rows[0].price), 1.9);

        const prediction = await db.query(conn,
            'SELECT prediction_id, market_key, status FROM model_predictions WHERE prediction_id = ?',
            ['legacy-prediction']);
        assert.equal(prediction.rows[0].prediction_id, 'legacy-prediction');
        assert.equal(prediction.rows[0].status, 'open');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('tras la migracion la lectura de snapshots y /historial no fallan', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const conn = await db.openDb(file);
    try {
        // market_phase nace vacia en la base vieja: el collector la escribe en cada tick.
        await db.query(conn, "UPDATE snapshot_markets SET market_phase = 'inplay' WHERE snapshot_id = ?", ['legacy-snapshot']);
        const markets = await db.query(conn, ENGINE_SNAPSHOT_MARKETS_QUERY, [
            'legacy-match',
            '2026-01-01T00:00:00.000Z'
        ]);
        assert.equal(markets.rows.length, 1);
        assert.equal(markets.rows[0].market_key, 'OVER_UNDER');

        const history = await db.query(conn, HISTORY_QUERY);
        assert.ok(Array.isArray(history.rows));

        await db.query(conn,
            'UPDATE model_predictions SET status = ?, conviction = ?, profit_1u = ? WHERE prediction_id = ?',
            ['won', 'ALTA', 0.9, 'legacy-prediction']);
        const settled = await db.query(conn, HISTORY_QUERY);
        assert.equal(settled.rows.length, 1);
        assert.equal(settled.rows[0].conviction, 'ALTA');
        assert.equal(Number(settled.rows[0].profit_1u), 0.9);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('la migracion es idempotente: repetarla no cambia nada', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const conn = await db.openDb(file);
    try {
        const before = await columnsOf(conn, 'snapshot_markets');
        const prematchBefore = await columnsOf(conn, 'prematch_predictions');
        await db.initSchema(conn);
        await db.initSchema(conn);
        await db.ensureSchema(conn);
        const after = await columnsOf(conn, 'snapshot_markets');
        const prematchAfter = await columnsOf(conn, 'prematch_predictions');
        assert.deepEqual(after.sort(), before.sort());
        assert.deepEqual(prematchAfter.sort(), prematchBefore.sort());
        for (const column of [
            'id', 'match_id', 'league_slug', 'home_team', 'away_team', 'kickoff_at',
            'market', 'selection', 'line', 'line_key', 'probability', 'odds', 'fair_odds_market',
            'conviction', 'model_version', 'data_quality', 'status', 'profit_1u',
            'settled_at', 'created_at'
        ]) {
            assert.ok(prematchAfter.includes(column), `falta prematch_predictions.${column}`);
        }
        const dedupeIndex = await db.query(conn,
            "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_prematch_predictions_dedupe'");
        assert.match(dedupeIndex.rows[0].sql, /line_key/i);
        assert.equal((await db.summary(conn)).predictions, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migración elimina duplicados prematch, conserva el más antiguo y aplica deduplicación única', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const raw = new DatabaseSync(file);
    raw.exec(`
        CREATE TABLE prematch_predictions (
            id TEXT PRIMARY KEY,
            match_id TEXT NOT NULL,
            league_slug TEXT NOT NULL,
            home_team TEXT NOT NULL,
            away_team TEXT NOT NULL,
            kickoff_at TEXT NOT NULL,
            market TEXT NOT NULL,
            selection TEXT NOT NULL,
            line REAL,
            probability REAL NOT NULL,
            odds REAL,
            fair_odds_market REAL,
            conviction TEXT,
            model_version TEXT NOT NULL,
            data_quality TEXT,
            status TEXT NOT NULL DEFAULT 'open',
            profit_1u REAL,
            settled_at TEXT,
            created_at TEXT NOT NULL
        );
        INSERT INTO prematch_predictions
            (id, match_id, league_slug, home_team, away_team, kickoff_at, market,
             selection, line, probability, model_version, status, created_at)
        VALUES
            ('older-id', 'duplicate-match', 'eng.1', 'Home', 'Away', '2026-12-01T18:00:00.000Z',
             'DNB', 'HOME', NULL, 0.72, 'multimarket-v1', 'won', '2026-12-01T17:00:00.000Z'),
            ('newer-id', 'duplicate-match', 'eng.1', 'Home', 'Away', '2026-12-01T18:00:00.000Z',
             'DNB', 'HOME', -1, 0.72, 'multimarket-v1', 'lost', '2026-12-01T18:01:00.000Z');
    `);
    raw.close();

    const conn = await db.openDb(file);
    try {
        const rows = await db.query(conn,
            'SELECT id, line, line_key, status FROM prematch_predictions WHERE match_id = ?',
            ['duplicate-match']);
        assert.equal(rows.rows.length, 1);
        assert.equal(rows.rows[0].id, 'older-id');
        assert.equal(rows.rows[0].status, 'won');
        assert.equal(Number(rows.rows[0].line_key), -1);

        const duplicateInsert = await db.insertPrematchPrediction(conn, {
            id: 'third-id',
            match_id: 'duplicate-match',
            league_slug: 'eng.1',
            home_team: 'Home',
            away_team: 'Away',
            kickoff_at: '2026-12-01T18:00:00.000Z',
            market: 'DNB',
            selection: 'HOME',
            line: null,
            line_key: 123,
            probability: 0.72,
            model_version: 'multimarket-v1',
            created_at: '2026-12-01T18:02:00.000Z'
        });
        assert.equal(duplicateInsert.changes, 0);
        assert.equal((await db.query(conn,
            'SELECT COUNT(*) AS count FROM prematch_predictions WHERE match_id = ?',
            ['duplicate-match'])).rows[0].count, 1);

        await db.initSchema(conn);
        await db.initSchema(conn);
        assert.equal((await db.query(conn,
            'SELECT COUNT(*) AS count FROM prematch_predictions WHERE match_id = ?',
            ['duplicate-match'])).rows[0].count, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('ensureSchema reporta las columnas que agrega y repara una base vieja', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const conn = rawConn(file);
    try {
        const added = await db.ensureSchema(conn);
        assert.ok(added.includes('snapshot_markets.market_phase'));
        assert.ok(added.includes('model_predictions.conviction'));
        assert.ok(added.includes('alerts.status'));
        assert.ok(added.includes('snapshots.pressure_home'));
        assert.ok(added.includes('model_predictions.profit_1u'));

        // Idempotente: una segunda pasada no agrega nada.
        assert.deepEqual(await db.ensureSchema(conn), []);

        assert.equal((await db.summary(conn)).predictions, 1);
        assert.equal((await db.summary(conn)).alerts, 1);

        await db.query(conn, "UPDATE snapshot_markets SET market_phase = 'inplay' WHERE snapshot_id = ?", ['legacy-snapshot']);
        const markets = await db.query(conn, ENGINE_SNAPSHOT_MARKETS_QUERY, [
            'legacy-match',
            '2026-01-01T00:00:00.000Z'
        ]);
        assert.equal(markets.rows.length, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('la conexion en modo solo lectura lee snapshots despues de migrar', async () => {
    const { dir, file } = tempDb();
    createLegacyDb(file);
    const writable = await db.openDb(file);
    await db.query(writable, "UPDATE snapshot_markets SET market_phase = 'inplay' WHERE snapshot_id = ?", ['legacy-snapshot']);
    await writable.close();
    const readOnly = await db.openDb({ dbPath: file, readOnly: true });
    try {
        const markets = await db.query(readOnly, ENGINE_SNAPSHOT_MARKETS_QUERY, [
            'legacy-match',
            '2026-01-01T00:00:00.000Z'
        ]);
        assert.equal(markets.rows.length, 1);
        const history = await db.query(readOnly, HISTORY_QUERY);
        assert.ok(Array.isArray(history.rows));
    } finally {
        await readOnly.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('la spec de migracion cubre todas las columnas migrables de schema.sql', () => {
    const sql = fs.readFileSync(db.SCHEMA_PATH, 'utf8').replace(/\r\n/g, '\n');
    const tables = {};
    const re = /CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\);/g;
    let match;
    while ((match = re.exec(sql)) !== null) {
        const columns = [];
        for (const rawLine of match[2].split('\n')) {
            const line = rawLine.trim().replace(/,\s*$/, '').trim();
            if (!line || line.startsWith('--')) continue;
            const upper = line.toUpperCase();
            if (upper.startsWith('UNIQUE') || upper.startsWith('PRIMARY KEY')
                || upper.startsWith('FOREIGN KEY') || upper.startsWith('CHECK')) continue;
            const column = /^(\w+)\s+(.+)$/.exec(line);
            if (!column) continue;
            const definition = column[2].trim();
            const migrable = !(/NOT\s+NULL/i.test(definition) && !/DEFAULT/i.test(definition))
                && !/REFERENCES/i.test(definition)
                && !/PRIMARY KEY/i.test(definition);
            if (migrable) columns.push(column[1]);
        }
        tables[match[1]] = columns;
    }

    for (const [table, columns] of Object.entries(tables)) {
        const spec = new Set((db.SCHEMA_COLUMNS[table] || []).map(entry => entry[0]));
        for (const column of columns) {
            assert.ok(
                spec.has(column),
                'la migracion no cubre ' + table + '.' + column + ' de schema.sql'
            );
        }
        for (const [column] of db.SCHEMA_COLUMNS[table] || []) {
            assert.ok(
                columns.includes(column),
                'la migracion declara ' + table + '.' + column + ' que no existe en schema.sql'
            );
        }
    }
});
