'use strict';

const ESPN = require('../providers/espn_cliente');
const database = require('../db/db');
const predictionService = require('../engine/service');
const { createTelegramClient } = require('./client');
const { escapeHtml, formatVerdict, flattenMarkets, marketName, selectionName } = require('./formatter');

const PREMATCH_CACHE_MS = 4 * 60 * 1000;
const LIVE_CACHE_MS = 30 * 1000;
const MAX_FIXTURES_PER_MESSAGE = 12;
const TOP_CONCURRENCY = 4;
const TOP_TIMEOUT_MS = 45 * 1000;

const TELEGRAM_COMMANDS = [
    { command: 'start', description: 'Ver ayuda y comandos' },
    { command: 'ayuda', description: 'Ver ayuda y comandos' },
    { command: 'hoy', description: 'Partidos de hoy' },
    { command: 'partidos', description: 'Partidos de hoy' },
    { command: 'vivo', description: 'Partidos en vivo' },
    { command: 'top', description: 'Mejores respaldos de hoy' },
    { command: 'rendimiento', description: 'Rendimiento del modelo' },
    { command: 'historial', description: 'Rendimiento del modelo' }
];

function logError(logger, event, error, extra = {}) {
    logger.error(JSON.stringify({
        event,
        ...extra,
        error: String(error?.message || error)
    }));
}

function todayUtc() {
    return new Date().toISOString().slice(0, 10);
}

function fixtureIsLive(fixture) {
    return Boolean(fixture?.esEnVivo);
}

function fixtureTitle(fixture) {
    return `${fixture.local?.nombre || 'Local'} vs ${fixture.visitante?.nombre || 'Visitante'}`;
}

function fixtureTime(fixture) {
    if (fixtureIsLive(fixture)) {
        return `${fixture.estado || 'EN VIVO'} · ${fixture.local?.goles ?? 0}-${fixture.visitante?.goles ?? 0}`;
    }
    const date = new Date(fixture.fecha);
    if (Number.isNaN(date.getTime())) return 'horario n/d';
    return new Intl.DateTimeFormat('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'UTC'
    }).format(date) + ' UTC';
}

function fixtureButton(fixture, label = 'Ver análisis') {
    const callbackData = `m:${fixture.ligaId}:${fixture.id}`;
    if (Buffer.byteLength(callbackData, 'utf8') > 64) return null;
    return { text: label, callback_data: callbackData };
}

function chunk(items, size) {
    const pages = [];
    for (let index = 0; index < items.length; index += size) pages.push(items.slice(index, index + size));
    return pages;
}

function buildFixturePage(fixtures, { live = false } = {}) {
    const lines = [];
    const keyboard = [];
    let activeLeague = null;
    for (const fixture of fixtures) {
        const league = fixture.ligaNombre || fixture.ligaId || 'Fútbol';
        if (league !== activeLeague) {
            lines.push(`<b>${escapeHtml(league)}</b>`);
            activeLeague = league;
        }
        const reds = live ? ` · Rojas ${(Number(fixture.local?.rojas) || 0)}-${(Number(fixture.visitante?.rojas) || 0)}` : '';
        lines.push(`• ${escapeHtml(fixtureTitle(fixture))} · ${escapeHtml(fixtureTime(fixture))}${reds}`);
        const button = fixtureButton(fixture);
        if (button) keyboard.push([button]);
    }
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

function fixtureMatchInput(fixture) {
    return {
        matchId: String(fixture.id),
        leagueSlug: fixture.ligaId,
        leagueName: fixture.ligaNombre,
        homeTeamId: fixture.local?.id || undefined,
        awayTeamId: fixture.visitante?.id || undefined
    };
}

function commandName(text) {
    const first = String(text || '').trim().split(/\s+/, 1)[0].toLowerCase();
    return first.startsWith('/') ? first.slice(1).split('@', 1)[0] : null;
}

function plainSearchText(text) {
    return String(text || '').trim().replace(/^\/\S+\s*/, '');
}

function matchesTeam(fixture, query, normalizer) {
    const target = normalizer(query);
    if (!target) return false;
    return [fixture.local?.nombre, fixture.visitante?.nombre]
        .some(name => {
            const candidate = normalizer(name);
            return candidate.includes(target) || target.includes(candidate);
        });
}

function convictionSummary(verdict) {
    const picks = Array.isArray(verdict?.top_picks) ? verdict.top_picks : [];
    const high = picks.filter(pick => pick.conviction === 'ALTA');
    const medium = picks.filter(pick => pick.conviction === 'MEDIA');
    return high.length ? high : medium;
}

function createBotHandler(dependencies = {}) {
    const espn = dependencies.espn || ESPN;
    const predictor = dependencies.predictor || predictionService;
    const db = dependencies.db || database;
    const env = dependencies.env || process.env;
    const logger = dependencies.logger || console;
    const now = dependencies.now || Date.now;
    const cache = dependencies.cache || new Map();
    const telegram = dependencies.telegram || createTelegramClient({
        token: env.LA_BOT_TOKEN,
        fetchImpl: dependencies.fetchImpl,
        logger
    });
    const normalize = espn.norm || (value => String(value || '').toLowerCase());

    async function cached(key, ttl, loader) {
        const existing = cache.get(key);
        if (existing && existing.expiresAt > now()) return existing.value;
        const pending = Promise.resolve().then(loader);
        cache.set(key, { expiresAt: now() + ttl, value: pending });
        try {
            const value = await pending;
            cache.set(key, { expiresAt: now() + ttl, value });
            return value;
        } catch (error) {
            cache.delete(key);
            throw error;
        }
    }

    async function getFixtures(kind = 'today') {
        const date = todayUtc();
        const live = kind === 'live';
        return cached(`scoreboard:${kind}:${date}`, live ? LIVE_CACHE_MS : PREMATCH_CACHE_MS,
            () => espn.obtenerPartidosPorFecha(date));
    }

    async function getAnalysis(fixture) {
        const live = fixtureIsLive(fixture);
        const input = fixtureMatchInput(fixture);
        const key = `analysis:${live ? 'live' : 'prematch'}:${input.leagueSlug}:${input.matchId}`;
        return cached(key, live ? LIVE_CACHE_MS : PREMATCH_CACHE_MS,
            () => predictor.analyzeMatch(input));
    }

    async function sendAnalysis(chatId, fixture) {
        if (typeof telegram.sendChatAction === 'function') {
            await telegram.sendChatAction(chatId, 'typing');
        }
        const verdict = await getAnalysis(fixture);
        await telegram.sendMessage(chatId, formatVerdict(verdict), { parse_mode: 'HTML' });
    }

    async function sendFixtureList(chatId, fixtures, options = {}) {
        if (!fixtures.length) {
            await telegram.sendMessage(chatId, options.emptyText, { parse_mode: 'HTML' });
            return;
        }
        for (const page of chunk(fixtures, MAX_FIXTURES_PER_MESSAGE)) {
            const payload = buildFixturePage(page, options);
            await telegram.sendMessage(chatId, payload.text, {
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup
            });
        }
    }

    async function showToday(chatId) {
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        await sendFixtureList(chatId, fixtures, {
            emptyText: 'No hay partidos programados hoy en las ligas monitoreadas.'
        });
    }

    async function showLive(chatId) {
        const fixtures = (await getFixtures('live')).filter(fixture => fixtureIsLive(fixture));
        await sendFixtureList(chatId, fixtures, {
            live: true,
            emptyText: 'No hay partidos en vivo ahora mismo.'
        });
    }

    async function showTop(chatId) {
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        if (!fixtures.length) {
            await telegram.sendMessage(chatId, 'No hay partidos programados hoy en las ligas monitoreadas.');
            return;
        }
        const verdicts = new Array(fixtures.length);
        let next = 0;
        let timedOut = false;
        const workers = Array.from({ length: Math.min(TOP_CONCURRENCY, fixtures.length) }, async () => {
            while (!timedOut && next < fixtures.length) {
                const index = next++;
                try {
                    verdicts[index] = await getAnalysis(fixtures[index]);
                } catch (error) {
                    logError(logger, 'telegram_top_match_failed', error, { match_id: fixtures[index].id });
                }
            }
        });
        let timeout;
        const result = await Promise.race([
            Promise.all(workers).then(() => 'complete'),
            new Promise(resolve => {
                timeout = setTimeout(() => {
                    timedOut = true;
                    resolve('timeout');
                }, TOP_TIMEOUT_MS);
            })
        ]);
        clearTimeout(timeout);
        const analyzed = fixtures.map((fixture, index) => ({ fixture, verdict: verdicts[index] }))
            .filter(item => item.verdict);
        const hasHigh = analyzed.some(item => item.verdict.top_picks?.some(pick => pick.conviction === 'ALTA'));
        const wantedConviction = hasHigh ? 'ALTA' : 'MEDIA';
        const qualifying = analyzed.filter(item => item.verdict.top_picks?.some(pick => pick.conviction === wantedConviction));
        if (!qualifying.length) {
            const suffix = result === 'timeout' ? ' (análisis parcial por límite de tiempo)' : '';
            await telegram.sendMessage(chatId, `No encontré partidos con jugadas ALTA${hasHigh ? '' : ' ni MEDIA'} hoy.${suffix}`);
            return;
        }
        const pages = chunk(qualifying, MAX_FIXTURES_PER_MESSAGE);
        for (const page of pages) {
            const lines = page.map(({ fixture, verdict }) => {
                const pick = convictionSummary(verdict).find(item => item.conviction === wantedConviction);
                return `• <b>${escapeHtml(fixtureTitle(fixture))}</b> · ${escapeHtml(wantedConviction)}${pick
                    ? ` · ${escapeHtml(marketName(pick.market_key))}: ${escapeHtml(selectionName(pick, verdict.match))} ${Math.round(pick.probability * 100)}%`
                    : ''}`;
            });
            const keyboard = page.map(({ fixture }) => fixtureButton(fixture)).filter(Boolean).map(button => [button]);
            const suffix = result === 'timeout' ? '\nAnálisis parcial: se alcanzó el límite de tiempo.' : '';
            await telegram.sendMessage(chatId, `${lines.join('\n')}${suffix}`, {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: keyboard }
            });
        }
    }

    async function showPerformance(chatId) {
        const connection = await db.openDb({ readOnly: true });
        try {
            const result = await db.query(connection, `
                SELECT market_key, conviction,
                       COUNT(*) AS settled,
                       SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS won,
                       SUM(CASE WHEN status = 'lost' THEN 1 ELSE 0 END) AS lost,
                       SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void,
                       SUM(profit_1u) AS profit_1u
                FROM model_predictions
                WHERE model_version = 'multimarket-v1'
                  AND status IN ('won', 'lost', 'void')
                GROUP BY market_key, conviction
                ORDER BY settled DESC, market_key, conviction
            `);
            const rows = result.rows || [];
            const totalSettled = rows.reduce((sum, row) => sum + Number(row.settled || 0), 0);
            const won = rows.reduce((sum, row) => sum + Number(row.won || 0), 0);
            const lost = rows.reduce((sum, row) => sum + Number(row.lost || 0), 0);
            const voided = rows.reduce((sum, row) => sum + Number(row.void || 0), 0);
            const lines = [
                '<b>Rendimiento · multimarket-v1</b>',
                `Liquidadas: ${totalSettled} · Ganadas: ${won} · Perdidas: ${lost} · Nulas: ${voided}`,
                `Acierto (sin nulas): ${won + lost ? `${(100 * won / (won + lost)).toFixed(1)}%` : 'n/d'}`,
                '',
                '<b>Por mercado y convicción</b>'
            ];
            if (!rows.length) {
                lines.push('Todavía no hay predicciones liquidadas.');
            } else {
                for (const row of rows) {
                    const decisive = Number(row.won || 0) + Number(row.lost || 0);
                    const accuracy = decisive ? `${(100 * Number(row.won || 0) / decisive).toFixed(1)}%` : 'n/d';
                    const profit = row.profit_1u === null || row.profit_1u === undefined
                        ? 'n/d'
                        : Number(row.profit_1u).toFixed(2);
                    lines.push(`• ${escapeHtml(marketName(row.market_key))} · ${escapeHtml(row.conviction || 'n/d')}: ${row.settled} liq. (${row.won}G/${row.lost}P/${row.void}N), ${accuracy}, profit_1u ${profit}`);
                }
            }
            await telegram.sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' });
        } finally {
            await connection.close();
        }
    }

    async function handleMessage(message) {
        const chatId = message.chat.id;
        const text = String(message.text || '').trim();
        const command = commandName(text);
        if (['start', 'ayuda'].includes(command)) {
            await telegram.sendMessage(chatId,
                '<b>Pronosticador multimercado</b>\n/hoy — partidos de hoy\n/vivo — partidos en juego\n/top — mejores respaldos\n/rendimiento — resultados liquidados\nTambién podés escribir el nombre de un equipo.',
                { parse_mode: 'HTML' });
            return;
        }
        if (['hoy', 'partidos'].includes(command)) return showToday(chatId);
        if (command === 'vivo') return showLive(chatId);
        if (command === 'top') return showTop(chatId);
        if (['rendimiento', 'historial'].includes(command)) return showPerformance(chatId);
        if (command) {
            await telegram.sendMessage(chatId, 'Comando no reconocido. Usá /ayuda para ver las opciones.');
            return;
        }

        const query = plainSearchText(text);
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        const matches = fixtures.filter(fixture => matchesTeam(fixture, query, normalize));
        if (matches.length === 1) {
            await sendAnalysis(chatId, matches[0]);
        } else if (matches.length > 1) {
            const payload = buildFixturePage(matches.slice(0, MAX_FIXTURES_PER_MESSAGE));
            await telegram.sendMessage(chatId, payload.text, {
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup
            });
        } else {
            await telegram.sendMessage(chatId, `No encontré partidos de “${escapeHtml(query)}” hoy en las ligas monitoreadas.`);
        }
    }

    async function handleCallback(callback) {
        const chatId = callback.message?.chat?.id;
        if (chatId === undefined || chatId === null) return;
        if (typeof telegram.answerCallbackQuery === 'function') {
            try {
                await telegram.answerCallbackQuery(callback.id);
            } catch (error) {
                logError(logger, 'telegram_callback_ack_failed', error, { callback_query_id: callback.id });
            }
        }
        const match = String(callback.data || '').match(/^m:([^:]+):([0-9]+)$/);
        if (!match) return;
        const [, leagueSlug, matchId] = match;
        const freshFixtures = await getFixtures('live');
        const fixtures = freshFixtures.some(item => String(item.id) === matchId)
            ? freshFixtures
            : await getFixtures('today');
        const fixture = fixtures.find(item => String(item.id) === matchId && String(item.ligaId) === leagueSlug);
        if (!fixture || fixture.esFinal) {
            await telegram.sendMessage(chatId, 'No pude encontrar ese partido en el marcador de hoy.');
            return;
        }
        await sendAnalysis(chatId, fixture);
    }

    return async function handleTelegramUpdate(update) {
        const message = update?.message;
        const callback = update?.callback_query;
        const chatId = message?.chat?.id ?? callback?.message?.chat?.id;
        if (chatId === undefined || chatId === null) return;
        if (env.LA_CHAT_ID && String(chatId) !== String(env.LA_CHAT_ID)) return;
        try {
            if (message) await handleMessage(message);
            else if (callback) await handleCallback(callback);
        } catch (error) {
            logError(logger, 'telegram_update_failed', error, { chat_id: String(chatId) });
            await telegram.sendMessage(chatId, 'No pude completar esa consulta. Intentá nuevamente en unos minutos.');
        }
    };
}

const defaultHandler = createBotHandler();

module.exports = {
    LIVE_CACHE_MS,
    MAX_FIXTURES_PER_MESSAGE,
    PREMATCH_CACHE_MS,
    TELEGRAM_COMMANDS,
    TOP_CONCURRENCY,
    TOP_TIMEOUT_MS,
    createBotHandler,
    handleTelegramUpdate: update => defaultHandler(update),
};
