// @ts-check
'use strict';

require('./src/db/env').loadEnv();

const { createServer } = require('./src/server');
const { createTelegramClient, getWebhookSecret } = require('./src/telegram/client');
const { ensureSchemaSafe } = require('./src/db/db');
const { TELEGRAM_COMMANDS } = require('./src/telegram/bot');
const { createInternalScheduler } = require('./src/live/scheduler');
const { getConfigHealth, logEvent } = require('./src/utils/resilience');
const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';

/**
 * @param {{ env?: NodeJS.ProcessEnv, logger?: any, telegram?: any }} [options]
 */
async function registerTelegramWebhook({ env = process.env, logger = console, telegram = null } = {}) {
    if (!env.RENDER_EXTERNAL_URL || !env.LA_BOT_TOKEN || env.NODE_TEST_CONTEXT) return Promise.resolve(false);
    const client = telegram || createTelegramClient({
        token: env.LA_BOT_TOKEN,
        webhookSecret: getWebhookSecret(env.LA_BOT_TOKEN, env),
        logger
    });
    const baseUrl = new URL(env.RENDER_EXTERNAL_URL);
    if (baseUrl.protocol !== 'https:') throw new Error('RENDER_EXTERNAL_URL_must_use_https');
    const webhookUrl = `${baseUrl.toString().replace(/\/+$/, '')}/telegram-webhook`;
    const startupRetryDelays = [1500, 4000, 8000];
    const webhookOptions = telegram
        ? { secretToken: client.webhookSecret }
        : { secretToken: client.webhookSecret, retryDelays: startupRetryDelays };
    const results = await Promise.allSettled([
        client.setWebhook(webhookUrl, webhookOptions),
        telegram
            ? client.setMyCommands(TELEGRAM_COMMANDS)
            : client.setMyCommands(TELEGRAM_COMMANDS, { retryDelays: startupRetryDelays })
    ]);
    for (const [index, result] of results.entries()) {
        const operation = index === 0 ? 'set_webhook' : 'set_commands';
        if (result.status === 'fulfilled') {
            logEvent(logger, 'info', 'telegram_startup_configured', { operation });
        } else {
            logEvent(logger, 'error', 'telegram_startup_failed', {
                operation,
                error: String(result.reason?.message || result.reason)
            });
        }
    }
    return true;
}

/**
 * Instala manejadores SIGTERM/SIGINT para cerrar el servidor de forma limpia
 * al desplegar o reiniciar en Render.
 * @param {any} server
 * @param {{ logger?: any, timeoutMs?: number, exit?: (code: number) => void, targetProcess?: NodeJS.Process }} [options]
 */
function installGracefulShutdown(server, {
    logger = console,
    timeoutMs = 10_000,
    exit = code => process.exit(code),
    targetProcess = process
} = {}) {
    let triggered = false;
    /** @param {string} signal */
    const onSignal = (signal) => {
        if (triggered) return;
        triggered = true;
        logEvent(logger, 'info', 'process_signal_received', { signal });
        Promise.resolve()
            .then(() => (typeof server?.shutdown === 'function' ? server.shutdown({ timeoutMs }) : undefined))
            .then(result => exit(result?.timedOut ? 1 : 0))
            .catch(error => {
                logEvent(logger, 'error', 'server_shutdown_failed', {
                    error: error instanceof Error ? error.message : String(error)
                });
                exit(1);
            });
    };
    targetProcess.on('SIGTERM', () => onSignal('SIGTERM'));
    targetProcess.on('SIGINT', () => onSignal('SIGINT'));
    return onSignal;
}

function startServer() {
    const configHealth = getConfigHealth();
    const scheduler = !process.env.NODE_TEST_CONTEXT && configHealth.internal_scheduler
        ? createInternalScheduler({ logger: console })
        : null;
    const server = createServer({ scheduler });
    server.listen(port, host, () => {
        logEvent(console, 'info', 'server_started', {
            host,
            port,
            storage: configHealth.storage,
            dry_run: configHealth.dry_run,
            internal_scheduler: Boolean(scheduler)
        });
        if (configHealth.warnings.length) {
            logEvent(console, 'warn', 'config_health_warnings', {
                warnings: configHealth.warnings
            });
        }
    });
    if (!process.env.NODE_TEST_CONTEXT) {
        installGracefulShutdown(server);
        if (scheduler) scheduler.start();
    }
    // La migracion de esquema arranca con el servidor: la base de produccion
    // se auto-repara en el primer boot tras el deploy, sin perder datos.
    void ensureSchemaSafe();
    void registerTelegramWebhook().catch(error => {
        logEvent(console, 'error', 'telegram_startup_failed', {
            error: error instanceof Error ? error.message : String(error)
        });
    });
    return server;
}

if (require.main === module) startServer();

module.exports = { registerTelegramWebhook, installGracefulShutdown, startServer };
