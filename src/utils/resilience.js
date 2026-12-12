// @ts-check
'use strict';

/**
 * Utilidades de resiliencia y observabilidad en memoria:
 *  - Cortacircuitos (circuit breaker) por proveedor externo (ESPN, FiveDollar, Telegram)
 *  - Métricas de latencia, errores y último ciclo del collector
 *  - Logger JSON estructurado uniforme
 */

const STARTED_AT_MS = Date.now();

/**
 * @typedef {'closed' | 'open' | 'half_open'} CircuitState
 */

/**
 * @typedef {Object} CircuitBreakerOptions
 * @property {string} name
 * @property {number} [failureThreshold]
 * @property {number} [cooldownMs]
 * @property {() => number} [nowFn]
 */

/**
 * @typedef {Object} FailureRecord
 * @property {string} [reason]
 * @property {number | null} [status]
 * @property {number | null} [latencyMs]
 * @property {boolean} [tripImmediately]
 */

/**
 * @param {any} logger
 * @param {'info' | 'warn' | 'error'} level
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
 */
function logEvent(logger, level, event, fields = {}) {
    const target = logger || console;
    const write = target?.[level] || target?.log;
    if (typeof write !== 'function') return;
    write.call(target, JSON.stringify({
        ts: new Date().toISOString(),
        level,
        event,
        ...fields
    }));
}

/**
 * @param {CircuitBreakerOptions} options
 */
function createCircuitBreaker({
    name,
    failureThreshold = 5,
    cooldownMs = 60_000,
    nowFn = () => Date.now()
}) {
    /** @type {CircuitState} */
    let state = 'closed';
    let consecutiveFailures = 0;
    let openUntilMs = 0;
    let requestsOk = 0;
    let requestsError = 0;
    let shortCircuited = 0;
    let totalLatencyMs = 0;
    let latencySamples = 0;
    /** @type {number | null} */
    let lastLatencyMs = null;
    /** @type {string | null} */
    let lastOkAt = null;
    /** @type {string | null} */
    let lastErrorAt = null;
    /** @type {string | null} */
    let lastError = null;
    /** @type {number | null} */
    let lastStatus = null;

    /** @param {number | null | undefined} latencyMs */
    function trackLatency(latencyMs) {
        const value = Number(latencyMs);
        if (latencyMs === null || latencyMs === undefined || !Number.isFinite(value) || value < 0) return;
        const rounded = Math.round(value);
        lastLatencyMs = rounded;
        totalLatencyMs += rounded;
        latencySamples++;
    }

    function canRequest() {
        if (state === 'closed') return true;
        const now = nowFn();
        if (state === 'open') {
            if (now >= openUntilMs) {
                state = 'half_open';
                return true;
            }
            return false;
        }
        // half_open permite un intento de sondeo
        return true;
    }

    /** @param {{ latencyMs?: number | null }} [info] */
    function recordSuccess(info = {}) {
        const now = nowFn();
        state = 'closed';
        consecutiveFailures = 0;
        openUntilMs = 0;
        requestsOk++;
        lastOkAt = new Date(now).toISOString();
        trackLatency(info.latencyMs);
    }

    /** @param {FailureRecord} [info] */
    function recordFailure(info = {}) {
        const now = nowFn();
        requestsError++;
        consecutiveFailures++;
        lastErrorAt = new Date(now).toISOString();
        lastError = info.reason ? String(info.reason).slice(0, 200) : 'unknown_error';
        lastStatus = info.status !== undefined && info.status !== null && Number.isFinite(Number(info.status))
            ? Number(info.status)
            : null;
        trackLatency(info.latencyMs);

        if (info.tripImmediately || state === 'half_open' || consecutiveFailures >= failureThreshold) {
            state = 'open';
            openUntilMs = now + cooldownMs;
        }
    }

    function recordShortCircuit() {
        shortCircuited++;
    }

    function snapshot() {
        const now = nowFn();
        const effectiveState = state === 'open' && now >= openUntilMs ? 'half_open' : state;
        return {
            name,
            state: effectiveState,
            consecutive_failures: consecutiveFailures,
            open_until_utc: effectiveState === 'open' && openUntilMs > 0
                ? new Date(openUntilMs).toISOString()
                : null,
            requests_ok: requestsOk,
            requests_error: requestsError,
            short_circuited: shortCircuited,
            avg_latency_ms: latencySamples > 0 ? Math.round(totalLatencyMs / latencySamples) : null,
            last_latency_ms: lastLatencyMs,
            last_ok_at: lastOkAt,
            last_error_at: lastErrorAt,
            last_error: lastError,
            last_status: lastStatus
        };
    }

    function reset() {
        state = 'closed';
        consecutiveFailures = 0;
        openUntilMs = 0;
        requestsOk = 0;
        requestsError = 0;
        shortCircuited = 0;
        totalLatencyMs = 0;
        latencySamples = 0;
        lastLatencyMs = null;
        lastOkAt = null;
        lastErrorAt = null;
        lastError = null;
        lastStatus = null;
    }

    return {
        name,
        canRequest,
        recordSuccess,
        recordFailure,
        recordShortCircuit,
        snapshot,
        reset
    };
}

/** @type {Record<string, ReturnType<typeof createCircuitBreaker>>} */
const PROVIDERS = {
    espn: createCircuitBreaker({ name: 'espn', failureThreshold: 5, cooldownMs: 45_000 }),
    five_dollar: createCircuitBreaker({ name: 'five_dollar', failureThreshold: 4, cooldownMs: 60_000 }),
    telegram: createCircuitBreaker({ name: 'telegram', failureThreshold: 5, cooldownMs: 30_000 }),
    deepseek: createCircuitBreaker({ name: 'deepseek', failureThreshold: 3, cooldownMs: 180_000 }),
    // Capa opcional y no bloqueante: si 365Scores empieza a fallar, el breaker
    // deja de intentarlo una ventana sin afectar ESPN/5Dollar.
    scores365: createCircuitBreaker({ name: 'scores365', failureThreshold: 5, cooldownMs: 60_000 })
};

/**
 * @param {'espn' | 'five_dollar' | 'telegram' | 'deepseek' | 'scores365'} name
 */
function getProviderBreaker(name) {
    return PROVIDERS[name];
}

function getProviderSnapshots() {
    /** @type {Record<string, ReturnType<ReturnType<typeof createCircuitBreaker>['snapshot']>>} */
    const out = {};
    for (const [key, breaker] of Object.entries(PROVIDERS)) {
        out[key] = breaker.snapshot();
    }
    return out;
}

function resetAllProviders() {
    for (const breaker of Object.values(PROVIDERS)) {
        breaker.reset();
    }
}

const tickState = {
    ticksTotal: 0,
    ticksFailed: 0,
    /** @type {string | null} */
    lastTickAt: null,
    /** @type {boolean | null} */
    lastTickOk: null,
    /** @type {number | null} */
    lastTickDurationMs: null,
    /** @type {number | null} */
    lastTickActiveMatches: null,
    /** @type {string | null} */
    lastTickError: null
};

/** @param {any} run */
function recordTickRun(run) {
    tickState.ticksTotal++;
    tickState.lastTickAt = new Date().toISOString();
    tickState.lastTickOk = true;
    tickState.lastTickDurationMs = Number.isFinite(Number(run?.duration_ms))
        ? Math.round(Number(run.duration_ms))
        : null;
    tickState.lastTickActiveMatches = Number.isFinite(Number(run?.active_matches))
        ? Number(run.active_matches)
        : null;
    tickState.lastTickError = null;
}

/** @param {unknown} error */
function recordTickError(error) {
    tickState.ticksTotal++;
    tickState.ticksFailed++;
    tickState.lastTickAt = new Date().toISOString();
    tickState.lastTickOk = false;
    tickState.lastTickError = error instanceof Error ? error.message : String(error || 'tick_failed');
}

function resetTickMetrics() {
    tickState.ticksTotal = 0;
    tickState.ticksFailed = 0;
    tickState.lastTickAt = null;
    tickState.lastTickOk = null;
    tickState.lastTickDurationMs = null;
    tickState.lastTickActiveMatches = null;
    tickState.lastTickError = null;
}

const prematchSyncState = {
    runsTotal: 0,
    runsFailed: 0,
    /** @type {string | null} */
    lastAt: null,
    /** @type {boolean | null} */
    lastOk: null,
    /** @type {number | null} */
    lastDurationMs: null,
    /** @type {number | null} */
    lastInserted: null,
    /** @type {number | null} */
    lastSettled: null,
    /** @type {string | null} */
    lastError: null
};

/** @param {any} summary */
function recordPrematchSync(summary) {
    prematchSyncState.runsTotal++;
    prematchSyncState.lastAt = new Date().toISOString();
    prematchSyncState.lastOk = true;
    prematchSyncState.lastDurationMs = Number.isFinite(Number(summary?.duration_ms))
        ? Math.round(Number(summary.duration_ms))
        : null;
    prematchSyncState.lastInserted = Number.isFinite(Number(summary?.inserted))
        ? Number(summary.inserted)
        : 0;
    prematchSyncState.lastSettled = Number.isFinite(Number(summary?.settled))
        ? Number(summary.settled)
        : 0;
    prematchSyncState.lastError = null;
}

/** @param {unknown} error */
function recordPrematchSyncError(error) {
    prematchSyncState.runsTotal++;
    prematchSyncState.runsFailed++;
    prematchSyncState.lastAt = new Date().toISOString();
    prematchSyncState.lastOk = false;
    prematchSyncState.lastError = error instanceof Error ? error.message : String(error || 'prematch_sync_failed');
}

function resetPrematchSyncMetrics() {
    prematchSyncState.runsTotal = 0;
    prematchSyncState.runsFailed = 0;
    prematchSyncState.lastAt = null;
    prematchSyncState.lastOk = null;
    prematchSyncState.lastDurationMs = null;
    prematchSyncState.lastInserted = null;
    prematchSyncState.lastSettled = null;
    prematchSyncState.lastError = null;
}

/**
 * Audita la configuración operativa sin exponer secretos.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
function getConfigHealth(env = process.env) {
    const tursoUrl = Boolean(String(env.LA_TURSO_URL || '').trim());
    const tursoToken = Boolean(String(env.LA_TURSO_AUTH_TOKEN || '').trim());
    const tursoConfigured = tursoUrl && tursoToken;
    const tursoPartial = (tursoUrl && !tursoToken) || (!tursoUrl && tursoToken);
    const d1Vars = [
        String(env.LA_D1_ACCOUNT_ID || '').trim(),
        String(env.LA_D1_DATABASE_ID || '').trim(),
        String(env.LA_D1_API_TOKEN || '').trim()
    ];
    const d1Configured = d1Vars.every(Boolean);
    const d1Partial = d1Vars.some(Boolean) && !d1Configured;
    const fiveDollarConfigured = Boolean(String(env.FIVE_DOLLAR_API_KEY || '').trim());
    const telegramTokenConfigured = Boolean(String(env.LA_BOT_TOKEN || '').trim());
    const telegramChatConfigured = Boolean(String(env.LA_CHAT_ID || '').trim());
    const tickTokenConfigured = Boolean(String(env.LA_TICK_TOKEN || '').trim());
    const dryRun = String(env.LA_DRY_RUN || '1') !== '0';
    const collectorEnabled = String(env.LA_ENABLED || '1') !== '0';
    const internalScheduler = String(env.LA_INTERNAL_SCHEDULER || '0') === '1';
    const deepseekConfigured = Boolean(String(env.DEEPSEEK_API_KEY || '').trim());
    const aiEnabled = deepseekConfigured && String(env.LA_AI_ENABLED || '1') !== '0';
    const aiModel = String(env.DEEPSEEK_MODEL || 'deepseek-flash').trim() || 'deepseek-flash';
    const isProduction = Boolean(env.RENDER || env.RENDER_EXTERNAL_URL || env.NODE_ENV === 'production');

    /** @type {string[]} */
    const warnings = [];
    if (d1Partial) {
        warnings.push('d1_config_partial_missing_account_database_or_token');
    }
    if (tursoPartial) {
        warnings.push('turso_config_partial_missing_url_or_token');
    } else if (!tursoConfigured && !d1Configured && isProduction) {
        warnings.push('turso_not_configured_ephemeral_disk');
    }
    if (!fiveDollarConfigured) warnings.push('five_dollar_api_key_missing');
    if (telegramTokenConfigured && !telegramChatConfigured) warnings.push('telegram_chat_id_missing');
    if (!tickTokenConfigured) warnings.push('la_tick_token_missing');
    if (!collectorEnabled) warnings.push('collector_disabled_by_LA_ENABLED');

    return {
        storage: d1Configured ? 'cloudflare_d1' : (tursoConfigured ? 'turso' : 'sqlite_local'),
        turso_configured: tursoConfigured,
        d1_configured: d1Configured,
        five_dollar_configured: fiveDollarConfigured,
        telegram_configured: telegramTokenConfigured && telegramChatConfigured,
        tick_token_configured: tickTokenConfigured,
        collector_enabled: collectorEnabled,
        dry_run: dryRun,
        internal_scheduler: internalScheduler,
        deepseek_configured: deepseekConfigured,
        ai_enabled: aiEnabled,
        ai_model: aiModel,
        warnings
    };
}

function getRuntimeSnapshot() {
    const mem = process.memoryUsage();
    return {
        started_at: new Date(STARTED_AT_MS).toISOString(),
        uptime_sec: Math.round((Date.now() - STARTED_AT_MS) / 1000),
        memory_mb: {
            rss: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
            heap_used: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10
        },
        ticks: {
            total: tickState.ticksTotal,
            failed: tickState.ticksFailed,
            last_at: tickState.lastTickAt,
            last_ok: tickState.lastTickOk,
            last_duration_ms: tickState.lastTickDurationMs,
            last_active_matches: tickState.lastTickActiveMatches,
            last_error: tickState.lastTickError
        },
        prematch_sync: {
            total: prematchSyncState.runsTotal,
            failed: prematchSyncState.runsFailed,
            last_at: prematchSyncState.lastAt,
            last_ok: prematchSyncState.lastOk,
            last_duration_ms: prematchSyncState.lastDurationMs,
            last_inserted: prematchSyncState.lastInserted,
            last_settled: prematchSyncState.lastSettled,
            last_error: prematchSyncState.lastError
        },
        providers: getProviderSnapshots()
    };
}

module.exports = {
    logEvent,
    createCircuitBreaker,
    getProviderBreaker,
    getProviderSnapshots,
    resetAllProviders,
    recordTickRun,
    recordTickError,
    resetTickMetrics,
    recordPrematchSync,
    recordPrematchSyncError,
    resetPrematchSyncMetrics,
    getConfigHealth,
    getRuntimeSnapshot
};
