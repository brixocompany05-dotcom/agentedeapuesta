-- F0 schema — Analista de Eventos en Vivo
-- SQLite local. Mismas tablas/columnas que MVP_DESIGN.md, listas para migrar
-- a Turso sin reescribir queries (db.js es la única capa de acceso).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS matches (
  match_id          TEXT PRIMARY KEY,
  source_fixture_id TEXT,
  five_dollar_fixture_id TEXT,
  league_id         TEXT NOT NULL,
  league_name       TEXT,
  season            TEXT,
  kickoff_utc       TEXT NOT NULL,
  home_team         TEXT NOT NULL,
  away_team         TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'scheduled',
  ht_home           INTEGER,
  ht_away           INTEGER,
  ft90_home         INTEGER,
  ft90_away         INTEGER,
  ft_home           INTEGER,
  ft_away           INTEGER,
  first_goal_minute INTEGER,
  -- Fuerza previa pre-partido (solo apertura ESPN, nunca cierre: leakage).
  open_home         REAL,
  open_draw         REAL,
  open_away         REAL,
  open_over         REAL,
  open_under        REAL,
  open_line         REAL,
  open_bookmaker    TEXT,
  open_captured_at  TEXT,
  last_snapshot_at  TEXT,
  closed_at         TEXT,
  coverage_json     TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id               TEXT PRIMARY KEY,
  match_id                  TEXT NOT NULL REFERENCES matches(match_id),
  league_id                 TEXT NOT NULL,
  league_name               TEXT,
  season                    TEXT,
  kickoff_utc               TEXT NOT NULL,
  captured_at_utc           TEXT NOT NULL,
  source_ts_utc             TEXT,
  period                    TEXT NOT NULL,
  minute                    INTEGER NOT NULL,
  is_final                  INTEGER NOT NULL DEFAULT 0,
  status                    TEXT NOT NULL,
  score_home                INTEGER NOT NULL,
  score_away                INTEGER NOT NULL,
  red_home                  INTEGER NOT NULL DEFAULT 0,
  red_away                  INTEGER NOT NULL DEFAULT 0,
  last_goal_ts_utc          TEXT,
  last_red_ts_utc           TEXT,

  xg_home                   REAL,
  xg_away                   REAL,
  xgot_home                 REAL,
  xgot_away                 REAL,
  shots_home                INTEGER,
  shots_away                INTEGER,
  sot_home                  INTEGER,
  sot_away                  INTEGER,
  shots_in_box_home         INTEGER,
  shots_in_box_away         INTEGER,
  big_chances_home          INTEGER,
  big_chances_away          INTEGER,
  big_chances_missed_home   INTEGER,
  big_chances_missed_away   INTEGER,
  touches_box_home          INTEGER,
  touches_box_away          INTEGER,
  corners_home              INTEGER,
  corners_away              INTEGER,
  possession_home           REAL,
  possession_away           REAL,
  dangerous_attacks_home    INTEGER,
  dangerous_attacks_away    INTEGER,
  espn_xg_text_home         REAL,
  espn_xg_text_away         REAL,
  espn_shots_in_box_home    INTEGER,
  espn_shots_in_box_away    INTEGER,
  espn_big_chances_home     INTEGER,
  espn_big_chances_away     INTEGER,

  delta_window_min          REAL,
  delta_baseline_snapshot_id TEXT,
  delta_quality             TEXT,
  delta_xg_home_10          REAL,
  delta_xg_away_10          REAL,
  delta_shots_home_10       REAL,
  delta_shots_away_10       REAL,
  delta_xgot_home_10        REAL,
  delta_xgot_away_10        REAL,
  delta_shots_in_box_home_10 REAL,
  delta_shots_in_box_away_10 REAL,
  delta_touches_box_home_10 REAL,
  delta_touches_box_away_10 REAL,
  delta_sot_home_10         REAL,
  delta_sot_away_10         REAL,
  delta_big_chances_home_10 REAL,
  delta_big_chances_away_10 REAL,
  delta_corners_home_10     REAL,
  delta_corners_away_10     REAL,
  delta_dangerous_attacks_home_10 REAL,
  delta_dangerous_attacks_away_10 REAL,
  delta_espn_xg_text_home_10 REAL,
  delta_espn_xg_text_away_10 REAL,
  delta_espn_shots_in_box_home_10 REAL,
  delta_espn_shots_in_box_away_10 REAL,
  delta_espn_big_chances_home_10 REAL,
  delta_espn_big_chances_away_10 REAL,

  pressure_home             REAL,
  pressure_away             REAL,
  pressure_source           TEXT,
  pressure_source_home      TEXT,
  pressure_source_away      TEXT,
  telemetria_disponible     INTEGER,
  data_quality              TEXT NOT NULL,
  raw_json                  TEXT,
  created_at                TEXT NOT NULL,
  UNIQUE (match_id, period, minute)
);

CREATE TABLE IF NOT EXISTS snapshot_markets (
  snapshot_id     TEXT NOT NULL REFERENCES snapshots(snapshot_id) ON DELETE CASCADE,
  match_id        TEXT NOT NULL,
  market_key      TEXT NOT NULL,
  selection       TEXT NOT NULL,
  line            REAL NOT NULL,
  price           REAL,
  bookmaker       TEXT NOT NULL DEFAULT 'Bet365',
  suspended       INTEGER NOT NULL DEFAULT 0,
  implied_prob    REAL,
  source_ts_utc   TEXT,
  derived         INTEGER NOT NULL DEFAULT 0,
  market_phase    TEXT,
  source_bookmaker TEXT,
  PRIMARY KEY (snapshot_id, market_key, selection, bookmaker)
);

CREATE TABLE IF NOT EXISTS model_predictions (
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
  -- Columnas legacy de odds: se conservan nullable para lectura histórica,
  -- pero el modelo actual no las escribe.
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
);

-- Pronósticos prepartido originados por /top y /tickets. Se mantienen
-- separados de model_predictions, que sigue ligado a snapshots en vivo.
CREATE TABLE IF NOT EXISTS prematch_predictions (
  id                TEXT PRIMARY KEY,
  match_id          TEXT NOT NULL,
  league_slug       TEXT NOT NULL,
  home_team         TEXT NOT NULL,
  away_team         TEXT NOT NULL,
  kickoff_at        TEXT NOT NULL,
  market            TEXT NOT NULL,
  selection         TEXT NOT NULL,
  line              REAL,
  line_key          REAL NOT NULL DEFAULT -1,
  probability       REAL NOT NULL,
  p_base            REAL,
  ai_applied        INTEGER NOT NULL DEFAULT 0,
  odds              REAL,
  fair_odds_market  REAL,
  conviction        TEXT,
  model_version     TEXT NOT NULL,
  data_quality      TEXT,
  status            TEXT NOT NULL DEFAULT 'open',
  profit_1u         REAL,
  settled_at        TEXT,
  closing_odds      REAL,
  clv_pct           REAL,
  is_primary        INTEGER NOT NULL DEFAULT 0,
  p_calibrated      REAL,
  ml_model_version  TEXT,
  created_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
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
  -- Columnas legacy de odds: nullable, solo lectura histórica.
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
);

CREATE TABLE IF NOT EXISTS collector_runs (
  run_id            TEXT PRIMARY KEY,
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  mode              TEXT NOT NULL,
  active_matches    INTEGER DEFAULT 0,
  snapshots_written INTEGER DEFAULT 0,
  markets_written   INTEGER DEFAULT 0,
  predictions       INTEGER DEFAULT 0,
  alerts_total      INTEGER DEFAULT 0,
  alerts_open       INTEGER DEFAULT 0,
  -- Columnas legacy de counters de odds/5Dollar: nullable, solo lectura histórica.
  alerts_entrar     INTEGER DEFAULT 0,
  alerts_no_entrar  INTEGER DEFAULT 0,
  five_dollar_calls INTEGER DEFAULT 0,
  errors            INTEGER DEFAULT 0,
  duration_ms       INTEGER,
  notes             TEXT
);

CREATE TABLE IF NOT EXISTS league_coverage (
  league_id          TEXT PRIMARY KEY,
  league_name        TEXT,
  priority           INTEGER NOT NULL,
  has_bet365_live    INTEGER NOT NULL DEFAULT 0,
  has_xgot_live      INTEGER NOT NULL DEFAULT 0,
  has_espn_telemetry INTEGER NOT NULL DEFAULT 0,
  eligible           INTEGER NOT NULL DEFAULT 0,
  matches_30d        INTEGER DEFAULT 0,
  complete_rate_30d  REAL DEFAULT 0,
  last_success_at    TEXT,
  updated_at         TEXT
);

CREATE TABLE IF NOT EXISTS model_registry (
  model_version    TEXT PRIMARY KEY,
  created_at       TEXT NOT NULL,
  train_n          INTEGER,
  params_json      TEXT NOT NULL,
  brier            REAL,
  bss              REAL,
  calibration_json TEXT,
  active           INTEGER NOT NULL DEFAULT 0,
  metrics_json     TEXT,
  mode             TEXT NOT NULL DEFAULT 'shadow',
  train_window_json TEXT
);

-- Fase 1: partidos históricos enriquecidos (365Scores/ESPN/Football-Data).
CREATE TABLE IF NOT EXISTS historical_matches (
  source            TEXT NOT NULL,
  source_match_id   TEXT NOT NULL,
  competition_key   TEXT NOT NULL,
  country           TEXT,
  league_slug       TEXT,
  league_name       TEXT,
  season            TEXT,
  kickoff_utc       TEXT NOT NULL,
  home_team_id      TEXT,
  away_team_id      TEXT,
  home_team         TEXT NOT NULL,
  away_team         TEXT NOT NULL,
  home_goals        INTEGER NOT NULL,
  away_goals        INTEGER NOT NULL,
  xg_home           REAL,
  xg_away           REAL,
  xgot_home         REAL,
  xgot_away         REAL,
  shots_home        REAL,
  shots_away        REAL,
  sot_home          REAL,
  sot_away          REAL,
  big_chances_home  REAL,
  big_chances_away  REAL,
  opening_home      REAL,
  opening_draw      REAL,
  opening_away      REAL,
  closing_home      REAL,
  closing_draw      REAL,
  closing_away      REAL,
  raw_json          TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (source, source_match_id)
);

-- Fase 1: ratings ajustados por rival por equipo y fecha de cálculo.
CREATE TABLE IF NOT EXISTS team_ratings (
  competition_key    TEXT NOT NULL,
  team_key           TEXT NOT NULL,
  team_id            TEXT,
  team_name          TEXT NOT NULL,
  as_of              TEXT NOT NULL,
  attack_home        REAL,
  defense_home       REAL,
  attack_away        REAL,
  defense_away       REAL,
  attack_overall     REAL,
  defense_overall    REAL,
  elo                REAL,
  games              INTEGER,
  effective_games    REAL,
  xg_coverage        REAL,
  level              INTEGER,
  league_home_rate   REAL,
  league_away_rate   REAL,
  updated_at         TEXT NOT NULL,
  PRIMARY KEY (competition_key, team_key, as_of)
);

-- Fase 2: perfiles individuales para impacto de bajas (xG+xA / rating).
CREATE TABLE IF NOT EXISTS player_profiles (
  competition_key     TEXT NOT NULL,
  team_key            TEXT NOT NULL,
  team_id             TEXT,
  team_name           TEXT,
  player_key          TEXT NOT NULL,
  player_name         TEXT NOT NULL,
  position            TEXT,
  xg                  REAL,
  xa                  REAL,
  rating              REAL,
  contribution_share  REAL,
  importance          REAL,
  expected_starter    INTEGER NOT NULL DEFAULT 0,
  season              TEXT,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (competition_key, player_key)
);

CREATE INDEX IF NOT EXISTS idx_snap_match_time
  ON snapshots(match_id, captured_at_utc DESC);
CREATE INDEX IF NOT EXISTS idx_snap_period
  ON snapshots(match_id, period, minute);
-- Sin este índice, las consultas por partido/fase del colector (apertura/
-- cierre) hacen full scan de snapshot_markets en cada tick: era el mayor
-- consumo de row reads contra Turso/D1.
CREATE INDEX IF NOT EXISTS idx_snapshot_markets_match_phase
  ON snapshot_markets(match_id, market_phase, source_ts_utc DESC);
CREATE INDEX IF NOT EXISTS idx_pred_market
  ON model_predictions(market_key, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_prematch_predictions_dedupe
  ON prematch_predictions(match_id, market, selection, line_key, model_version);
CREATE INDEX IF NOT EXISTS idx_prematch_predictions_pending
  ON prematch_predictions(status, kickoff_at);
CREATE INDEX IF NOT EXISTS idx_prematch_predictions_history
  ON prematch_predictions(status, market, created_at);
CREATE INDEX IF NOT EXISTS idx_alert_status
  ON alerts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_alert_match
  ON alerts(match_id, market_key, created_at);
CREATE INDEX IF NOT EXISTS idx_matches_kickoff
  ON matches(kickoff_utc, status);
CREATE INDEX IF NOT EXISTS idx_historical_matches_comp_time
  ON historical_matches(competition_key, kickoff_utc);
CREATE INDEX IF NOT EXISTS idx_team_ratings_comp_asof
  ON team_ratings(competition_key, as_of);
CREATE INDEX IF NOT EXISTS idx_player_profiles_comp_team
  ON player_profiles(competition_key, team_key);

CREATE TABLE IF NOT EXISTS la_locks (
  lock_key    TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_la_locks_expires
  ON la_locks(expires_at);
