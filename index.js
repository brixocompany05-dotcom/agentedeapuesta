'use strict';

require('./src/db/env').loadEnv();

const { createServer } = require('./src/server');
const { createTelegramClient, getWebhookSecret } = require('./src/telegram/client');
const { ensureSchemaSafe } = require('./src/db/db');
const { TELEGRAM_COMMANDS } = require('./src/telegram/bot');
const port = Number(process.env.PORT) || 3000;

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
    const results = await Promise.allSettled([
        client.setWebhook(webhookUrl, { secretToken: client.webhookSecret }),
        client.setMyCommands(TELEGRAM_COMMANDS)
    ]);
    for (const [index, result] of results.entries()) {
        const operation = index === 0 ? 'set_webhook' : 'set_commands';
        if (result.status === 'fulfilled') {
            logger.info(JSON.stringify({ event: 'telegram_startup_configured', operation }));
        } else {
            logger.error(JSON.stringify({
                event: 'telegram_startup_failed',
                operation,
                error: String(result.reason?.message || result.reason)
            }));
        }
    }
    return true;
}

function startServer() {
    const server = createServer();
    server.listen(port);
    // La migracion de esquema arranca con el servidor: la base de produccion
    // se auto-repara en el primer boot tras el deploy, sin perder datos.
    void ensureSchemaSafe();
    void registerTelegramWebhook().catch(error => {
        console.error(JSON.stringify({
            event: 'telegram_startup_failed',
            error: String(error.message || error)
        }));
    });
    return server;
}

if (require.main === module) startServer();

module.exports = { registerTelegramWebhook, startServer };
