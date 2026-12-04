// @ts-check
'use strict';

/**
 * Definiciones compartidas de tipos JSDoc para verificación estática incremental
 * con TypeScript (`npm run typecheck`) sin paso de compilación en producción.
 */

/**
 * @typedef {Object} FixtureTeam
 * @property {string} [nombre]
 * @property {number | null} [goles]
 * @property {number | null} [rojas]
 */

/**
 * @typedef {Object} Fixture
 * @property {string | number} [id]
 * @property {string | number} [partidoId]
 * @property {string} [ligaId]
 * @property {string | null} [ligaNombre]
 * @property {string} [fecha]
 * @property {string} [estado]
 * @property {number | null} [minuto]
 * @property {boolean} [esEnVivo]
 * @property {boolean} [esFinal]
 * @property {FixtureTeam} [local]
 * @property {FixtureTeam} [visitante]
 * @property {string} [homeTeam]
 * @property {string} [awayTeam]
 * @property {string} [leagueName]
 * @property {string} [kickoffUtc]
 * @property {string} [status]
 */

/**
 * @typedef {Object} MarketPick
 * @property {string} market_key
 * @property {string} selection
 * @property {number} line
 * @property {number | null} price
 * @property {string} bookmaker
 * @property {string} [source_bookmaker]
 * @property {string} [market_phase]
 * @property {number} [derived]
 * @property {number} [suspended]
 * @property {number | null} [implied_prob]
 * @property {string} [source_ts_utc]
 */

/**
 * @typedef {Object} Verdict
 * @property {string} [verdict]
 * @property {string} [conviction]
 * @property {number | null} [p_model]
 * @property {number | null} [edge_pct]
 * @property {boolean} [is_diagnostic]
 * @property {string} [summary]
 */

/**
 * @typedef {Object} SnapshotRow
 * @property {string} snapshot_id
 * @property {string} match_id
 * @property {string} league_id
 * @property {string | null} league_name
 * @property {string} season
 * @property {string} kickoff_utc
 * @property {string} captured_at_utc
 * @property {'1H' | 'HT' | '2H' | 'FT'} period
 * @property {number} minute
 * @property {number} is_final
 * @property {'live' | 'ht' | 'ft' | 'abandoned'} status
 * @property {number} score_home
 * @property {number} score_away
 * @property {'complete' | 'partial' | 'missing'} data_quality
 */

/**
 * @typedef {Object} CollectorRun
 * @property {string} run_id
 * @property {string} mode
 * @property {boolean} enabled
 * @property {boolean} dry_run
 * @property {number} active_matches
 * @property {number} snapshots_written
 * @property {number} markets_written
 * @property {number} predictions
 * @property {number} alerts_total
 * @property {number} alerts_open
 * @property {number} errors
 * @property {number} duration_ms
 */

module.exports = {};
