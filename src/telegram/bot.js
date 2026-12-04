'use strict';

const ESPN = require('../providers/espn_cliente');
const FIVE_DOLLAR = require('../providers/five_dollar_cliente');
const database = require('../db/db');
const predictionService = require('../engine/service');
const { settlePendingPrematchPredictions } = require('../live/settlement');
const { compareTopPicks } = predictionService;
const { buildTickets, legsFromVerdict } = require('../engine/tickets');
const { createTelegramClient } = require('./client');
const historyReport = require('./history_report');
const {
    escapeHtml,
    fixtureButtonLabel,
    formatTickets,
    formatVerdict,
    flattenMarkets,
    marketName,
    percent,
    selectionName
} = require('./formatter');

const PREMATCH_CACHE_MS = 4 * 60 * 1000;
const LIVE_CACHE_MS = 30 * 1000;
const MAX_FIXTURES_PER_MESSAGE = 12;
const MAX_TOP_MATCHES = 10;
const TOP_CONCURRENCY = 4;
const TOP_TIMEOUT_MS = 30 * 1000;
const MATCH_ANALYSIS_TIMEOUT_MS = 20 * 1000;
const TICKETS_MAX_MATCHES = 18;
const TICKETS_CONCURRENCY = 5;
const TICKETS_BUDGET_MS = 18 * 1000;
const TICKETS_RESPONSE_TIMEOUT_MS = 22 * 1000;
const PREMATCH_HISTORY_SETTLEMENT_TIMEOUT_MS = 12 * 1000;
const HISTORY_TIME_ZONE = 'America/Lima';
const NO_TICKETS_MESSAGE = 'Hoy no hay suficientes jugadas fuertes con cuota verificada para armar tickets seguros.';

const TELEGRAM_COMMANDS = [
    { command: 'hoy', description: 'Partidos de hoy' },
    { command: 'vivo', description: 'Partidos jugándose ahora' },
    { command: 'top', description: 'Mejores jugadas de hoy' },
    { command: 'tickets', description: 'Armar tickets combinados de hoy' },
    { command: 'historial', description: 'Cómo vienen los aciertos' },
    { command: 'ayuda', description: 'Cómo usar el bot' }
];

function logError(logger, event, error, extra = {}) {
    logger.error(JSON.stringify({
        event,
        ...extra,
        error: String(error?.message || error)
    }));
}

function logInfo(logger, event, fields = {}) {
    const write = logger.info || logger.log || logger.warn || logger.error;
    if (typeof write !== 'function') return;
    write.call(logger, JSON.stringify({ event, ...fields }));
}

function todayLocal(timeZone = process.env.LA_TIMEZONE || 'America/Lima', date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function isIsoCalendarDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const date = new Date(`${value}T12:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function shiftCalendarDay(value, offset) {
    const date = new Date(`${value}T12:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
}

function shiftCalendarMonth(value, offset) {
    const date = new Date(`${value}-01T12:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + offset);
    return date.toISOString().slice(0, 7);
}

function historyDateLabel(value) {
    const [year, month, day] = value.split('-');
    return `${day}/${month}/${year}`;
}

function fixtureIsLive(fixture) {
    return Boolean(fixture?.esEnVivo);
}

function fixtureTitle(fixture) {
    const home = String(fixture.local?.nombre || 'Local');
    const away = String(fixture.visitante?.nombre || 'Visitante');
    return `${home.slice(0, 100)} vs ${away.slice(0, 100)}`;
}

function fixtureTime(fixture, timeZone = process.env.LA_TIMEZONE || 'America/Lima', parseMinute) {
    if (fixtureIsLive(fixture)) {
        const minute = Number(fixture.minuto)
            || Number(parseMinute?.(fixture.estado)?.minuto)
            || Number(String(fixture.estado || '').match(/\d+/)?.[0])
            || 0;
        const minuteLabel = /half.?time|descanso|entretiempo/i.test(String(fixture.estado || ''))
            ? 'al descanso'
            : minute ? `minuto ${minute}` : 'minuto no disponible';
        return `${minuteLabel} · marcador ${fixture.local?.goles ?? 0}-${fixture.visitante?.goles ?? 0}`;
    }
    const date = new Date(fixture.fecha);
    if (Number.isNaN(date.getTime())) return 'hora por confirmar';
    return new Intl.DateTimeFormat('es-ES', {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone
    }).format(date);
}

function fixtureButton(fixture, label, { refresh = false } = {}) {
    if (!/^[a-z0-9_-]+\.[a-z0-9._-]+$/i.test(String(fixture.ligaId || ''))) return null;
    const callbackData = `${refresh ? 'r' : 'm'}:${fixture.ligaId}:${fixture.id}`;
    if (!label || Array.from(label).length > 42 || Buffer.byteLength(callbackData, 'utf8') > 64) return null;
    return { text: label, callback_data: callbackData };
}

function paginationButton(kind, page, label) {
    const callbackData = `p:${kind}:${page}`;
    if (Buffer.byteLength(callbackData, 'utf8') > 64) return null;
    return { text: label, callback_data: callbackData };
}

function chunk(items, size) {
    const pages = [];
    for (let index = 0; index < items.length; index += size) pages.push(items.slice(index, index + size));
    return pages;
}

function buildFixturePage(fixtures, {
    live = false,
    page = 1,
    pageCount = 1,
    totalCount = fixtures.length,
    title,
    kind = live ? 'live' : 'today',
    timeZone,
    parseMinute,
    refreshLive = false
} = {}) {
    const heading = title || (live ? 'Partidos en vivo' : 'Partidos de hoy');
    const pageTitle = `${heading} · página ${page} de ${pageCount}${live ? ` (${totalCount})` : ''}`;
    const lines = [`<b>${escapeHtml(pageTitle)}</b>`, 'Tocá un partido para ver el análisis:'];
    const keyboard = [];
    for (const fixture of fixtures) {
        const label = fixtureButtonLabel(fixture, { timeZone, parseMinute });
        const button = fixtureButton(fixture, label);
        if (button) keyboard.push([button]);
    }
    if (page > 1 || page < pageCount || (live && refreshLive)) {
        const navigation = [];
        if (page > 1) navigation.push(paginationButton(kind, page - 1, 'Anterior'));
        if (page < pageCount) navigation.push(paginationButton(kind, page + 1, 'Siguiente'));
        if (live && refreshLive) {
            const callbackData = `v:${page}`;
            if (Buffer.byteLength(callbackData, 'utf8') <= 64) {
                navigation.push({ text: '🔄 Actualizar', callback_data: callbackData });
            }
        }
        keyboard.push(navigation.filter(Boolean));
    }
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

function fixtureMatchInput(fixture) {
    return {
        matchId: String(fixture.id),
        leagueSlug: fixture.ligaId,
        leagueName: fixture.ligaNombre,
        homeTeamId: fixture.local?.id || undefined,
        awayTeamId: fixture.visitante?.id || undefined,
        homeTeamName: fixture.local?.nombre || undefined,
        awayTeamName: fixture.visitante?.nombre || undefined,
        fiveDollarFixture: fixture.fiveDollarFixture || undefined,
        fiveDollarFixturesCount: fixture.fiveDollarFixturesCount || undefined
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
            return Boolean(candidate) && (candidate.includes(target) || target.includes(candidate));
        });
}

function sortFixturesByKickoff(fixtures) {
    return fixtures.slice().sort((left, right) => {
        const leftTime = new Date(left.fecha).getTime();
        const rightTime = new Date(right.fecha).getTime();
        const safeLeft = Number.isFinite(leftTime) ? leftTime : Number.MAX_SAFE_INTEGER;
        const safeRight = Number.isFinite(rightTime) ? rightTime : Number.MAX_SAFE_INTEGER;
        return safeLeft - safeRight;
    });
}

function convictionName(conviction) {
    return ({ ALTA: 'Fuerte', MEDIA: 'Posible', DESCARTAR: 'No recomendada' })[conviction] || 'Sin evaluar';
}

function countLabel(value, singular, plural) {
    const count = Number(value) || 0;
    return `${count} ${count === 1 ? singular : plural}`;
}

function createBotHandler(dependencies = {}) {
    const espn = dependencies.espn || ESPN;
    const fiveDollar = dependencies.fiveDollar || FIVE_DOLLAR;
    const predictor = dependencies.predictor || predictionService;
    const db = dependencies.db || database;
    const env = dependencies.env || process.env;
    const logger = dependencies.logger || console;
    const now = dependencies.now || Date.now;
    const timeZone = env.LA_TIMEZONE || 'America/Lima';
    const topConcurrency = dependencies.topConcurrency || TOP_CONCURRENCY;
    const topTimeoutMs = dependencies.topTimeoutMs || TOP_TIMEOUT_MS;
    const matchAnalysisTimeoutMs = dependencies.matchAnalysisTimeoutMs || MATCH_ANALYSIS_TIMEOUT_MS;
    const ticketsBudgetMs = dependencies.ticketsBudgetMs || TICKETS_BUDGET_MS;
    const ticketsResponseTimeoutMs = dependencies.ticketsResponseTimeoutMs || TICKETS_RESPONSE_TIMEOUT_MS;
    const ticketsCatalogTimeoutMs = dependencies.ticketsCatalogTimeoutMs || 4500;
    const settlePrematch = dependencies.settlePrematchPredictions || settlePendingPrematchPredictions;
    const historySettlementTimeoutMs = dependencies.historySettlementTimeoutMs
        || PREMATCH_HISTORY_SETTLEMENT_TIMEOUT_MS;
    const cache = dependencies.cache || new Map();
    const historySettlementInFlight = new Map();
    const telegram = dependencies.telegram || createTelegramClient({
        token: env.LA_BOT_TOKEN,
        fetchImpl: dependencies.fetchImpl,
        logger
    });
    const renderHistoryPngBuffer = dependencies.renderHistoryPngBuffer || historyReport.renderHistoryPngBuffer;
    const renderHistoryXlsxBuffer = dependencies.renderHistoryXlsxBuffer || historyReport.renderHistoryXlsxBuffer;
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

    function fiveDollarConfigured() {
        return Boolean(fiveDollar.obtenerFiveDollarApiKey?.());
    }

    function findFiveDollarMatch(fixtures, espnFixture) {
        const home = espnFixture.local?.nombre || '';
        const away = espnFixture.visitante?.nombre || '';
        if (typeof fiveDollar.buscarFixtureEnLista === 'function') {
            return fiveDollar.buscarFixtureEnLista(fixtures, home, away, {
                fecha: espnFixture.fecha,
                esEnVivo: true
            });
        }
        return (fixtures || []).find(item => {
            const candidateHome = normalize(item?.teams?.home?.name || item?.home_team?.name);
            const candidateAway = normalize(item?.teams?.away?.name || item?.away_team?.name);
            const targetHome = normalize(home);
            const targetAway = normalize(away);
            return candidateHome && candidateAway
                && (candidateHome.includes(targetHome) || targetHome.includes(candidateHome))
                && (candidateAway.includes(targetAway) || targetAway.includes(candidateAway));
        }) || null;
    }

    function findPrematchFiveDollarMatch(fixtures, espnFixture) {
        const home = espnFixture.local?.nombre || '';
        const away = espnFixture.visitante?.nombre || '';
        const kickoff = Date.parse(espnFixture.fecha || '');
        const matches = (fixtures || []).filter(item => {
            const candidateHome = item?.teams?.home?.name || item?.home_team?.name || '';
            const candidateAway = item?.teams?.away?.name || item?.away_team?.name || '';
            const namesMatch = typeof fiveDollar.coincideEquipo === 'function'
                ? fiveDollar.coincideEquipo(candidateHome, home) && fiveDollar.coincideEquipo(candidateAway, away)
                : normalize(candidateHome) === normalize(home) && normalize(candidateAway) === normalize(away);
            const candidateKickoff = fiveDollar.fixtureKickoffMs?.(item)
                ?? Date.parse(item?.kickoff_utc || item?.kickoff || item?.date || '');
            const kickoffMatches = !Number.isFinite(kickoff) || !Number.isFinite(candidateKickoff)
                || Math.abs(candidateKickoff - kickoff) <= 4 * 60 * 60 * 1000;
            return namesMatch && kickoffMatches;
        });
        return matches.sort((left, right) => {
            const leftKickoff = fiveDollar.fixtureKickoffMs?.(left)
                ?? Date.parse(left?.kickoff_utc || left?.kickoff || left?.date || '');
            const rightKickoff = fiveDollar.fixtureKickoffMs?.(right)
                ?? Date.parse(right?.kickoff_utc || right?.kickoff || right?.date || '');
            return Math.abs(leftKickoff - kickoff) - Math.abs(rightKickoff - kickoff);
        })[0] || null;
    }

    function mergeLiveFixture(espnFixture, fiveDollarFixture) {
        if (!fiveDollarFixture) return espnFixture;
        const live = fiveDollar.extraerDatosEnVivoFixture(fiveDollarFixture);
        return {
            ...espnFixture,
            esEnVivo: true,
            esFinal: false,
            estado: live.minute === null ? espnFixture.estado : `${live.minute}'`,
            minuto: live.minute ?? espnFixture.minuto,
            local: {
                ...espnFixture.local,
                ...(live.scoreHome === null ? {} : { goles: live.scoreHome }),
                ...(live.redCardsHome === null ? {} : { rojas: live.redCardsHome })
            },
            visitante: {
                ...espnFixture.visitante,
                ...(live.scoreAway === null ? {} : { goles: live.scoreAway }),
                ...(live.redCardsAway === null ? {} : { rojas: live.redCardsAway })
            }
        };
    }

    async function loadFixtures(kind, date, { bypassCache = false, signal } = {}) {
        if (kind !== 'live') {
            const requestOptions = {
                ...(bypassCache ? { bypassCache: true } : {}),
                ...(signal ? { signal } : {})
            };
            return sortFixturesByKickoff(await espn.obtenerPartidosPorFecha(
                date, Object.keys(requestOptions).length ? requestOptions : undefined
            ));
        }
        let fiveDollarFixtures = [];
        if (fiveDollarConfigured()) {
            try {
                fiveDollarFixtures = await fiveDollar.obtenerFixturesHoy({
                    soloEnVivo: true,
                    opts: {}
                });
            } catch (error) {
                logError(logger, 'telegram_live_five_dollar_failed', error);
            }
        }
        const espnFixtures = await espn.obtenerPartidosPorFecha(date, { bypassCache: true });
        return sortFixturesByKickoff(espnFixtures.map(fixture =>
            mergeLiveFixture(fixture, findFiveDollarMatch(fiveDollarFixtures, fixture))));
    }

    async function getFixtures(kind = 'today', options = {}) {
        const date = todayLocal(timeZone, new Date(now()));
        if (options.bypassCache || options.signal) {
            return loadFixtures(kind, date, options);
        }
        const live = kind === 'live';
        return cached(`scoreboard:${kind}:${date}`, live ? LIVE_CACHE_MS : PREMATCH_CACHE_MS,
            () => loadFixtures(kind, date, options));
    }

    async function getAnalysis(fixture, { bypassCache = false, signal } = {}) {
        const live = fixtureIsLive(fixture);
        const input = { ...fixtureMatchInput(fixture), bypassCache, timeZone, signal };
        const key = `analysis:${live ? 'live' : 'prematch'}:${input.leagueSlug}:${input.matchId}`;
        if (bypassCache) return predictor.analyzeMatch(input);
        return cached(key, live ? LIVE_CACHE_MS : PREMATCH_CACHE_MS,
            () => predictor.analyzeMatch(input));
    }

    function persistPrematchInBackground(analyzed) {
        if (typeof predictor.persistPrematchPredictions !== 'function') return;
        const prematch = analyzed.filter(item => item.verdict?.mode === 'prematch');
        if (!prematch.length) return;
        setImmediate(() => {
            Promise.resolve()
                .then(() => predictor.persistPrematchPredictions(prematch, { db }))
                .then(result => logInfo(logger, 'prematch_saved', {
                    count: Number(result?.inserted) || 0
                }))
                .catch(error => logError(logger, 'prematch_save_failed', error));
        });
    }

    async function settleOldPrematchBeforeHistory(readConnection, localDate) {
        const nowMs = Number(now());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(localDate || ''))) return;
        let task = historySettlementInFlight.get(localDate);
        if (!task) {
            const minAgeMs = 150 * 60 * 1000;
            const cutoff = new Date(nowMs - minAgeMs).toISOString();
            task = (async () => {
                const result = await db.query(readConnection, `
                    SELECT COUNT(*) AS open_count
                    FROM prematch_predictions
                    WHERE status = 'open' AND kickoff_at <= ?
                      AND DATE(datetime(kickoff_at, '-5 hours')) = ?
                `, [cutoff, localDate]);
                const openFound = Number(result.rows?.[0]?.open_count) || 0;
                if (!openFound) {
                    logInfo(logger, 'prematch_settlement_run', { open_found: 0, settled: 0 });
                    return;
                }

                const connection = await db.openDb();
                try {
                    return await settlePrematch(connection, {
                        db,
                        espn,
                        now,
                        minAgeMs,
                        localDate,
                        maxMatches: 100,
                        concurrency: 5,
                        deadline: Date.now() + historySettlementTimeoutMs - 500,
                        timeoutMs: 9000,
                        logger
                    });
                } finally {
                    await connection.close();
                }
            })();
            historySettlementInFlight.set(localDate, task);
            task.finally(() => {
                if (historySettlementInFlight.get(localDate) === task) historySettlementInFlight.delete(localDate);
            }).catch(() => {});
        }

        let timer;
        const outcome = await Promise.race([
            task.then(value => ({ value }), error => ({ error })),
            new Promise(resolve => {
                timer = setTimeout(() => resolve({ timedOut: true }), historySettlementTimeoutMs);
            })
        ]);
        clearTimeout(timer);
        if (outcome.timedOut) {
            logError(logger, 'prematch_settlement_timeout', new Error('prematch settlement timed out'), {
                timeout_ms: historySettlementTimeoutMs
            });
        } else if (outcome.error) {
            logError(logger, 'prematch_settlement_run', outcome.error, {
                open_found: null,
                settled: 0
            });
        }
    }

    async function sendAnalysis(chatId, fixture, { editMessageId, currentText, bypassCache = false } = {}) {
        if (typeof telegram.sendChatAction === 'function') {
            await telegram.sendChatAction(chatId, 'typing');
        }
        const verdict = await getAnalysis(fixture, { bypassCache });
        const text = formatVerdict(verdict);
        const options = { parse_mode: 'HTML' };
        if (fixtureIsLive(fixture)) {
            const refreshButton = fixtureButton(fixture, '🔄 Actualizar', { refresh: true });
            options.reply_markup = { inline_keyboard: refreshButton ? [[refreshButton]] : [] };
        }
        if (editMessageId !== undefined && typeof telegram.editMessageText === 'function') {
            if (text === currentText) return false;
            try {
                await telegram.editMessageText(chatId, editMessageId, text, options);
            } catch (error) {
                if (/message is not modified/i.test(String(error?.message || error))) return false;
                throw error;
            }
        } else {
            await telegram.sendMessage(chatId, text, options);
        }
        return true;
    }

    async function sendFixtureList(chatId, fixtures, options = {}) {
        if (!fixtures.length) {
            await telegram.sendMessage(chatId, options.emptyText, { parse_mode: 'HTML' });
            return;
        }
        const pages = chunk(fixtures, MAX_FIXTURES_PER_MESSAGE);
        const payload = buildFixturePage(pages[0], {
            ...options,
            page: 1,
            pageCount: pages.length,
            totalCount: fixtures.length,
            kind: options.live ? 'live' : 'today',
            refreshLive: Boolean(options.live),
            timeZone,
            parseMinute: espn.parsearMinuto
        });
        await telegram.sendMessage(chatId, payload.text, {
            parse_mode: 'HTML',
            reply_markup: payload.reply_markup
        });
    }

    async function editFixturePage(chatId, messageId, kind, requestedPage) {
        const live = kind === 'live';
        const fixtures = (await getFixtures(kind, { bypassCache: live })).filter(fixture => live
            ? fixtureIsLive(fixture)
            : !fixture.esFinal);
        if (!fixtures.length) {
            const text = live
                ? 'No hay partidos en vivo ahora mismo.'
                : 'No hay partidos programados hoy en las ligas monitoreadas.';
            try {
                await telegram.editMessageText(chatId, messageId, text, {
                    reply_markup: { inline_keyboard: [] }
                });
                return true;
            } catch (error) {
                if (/message is not modified/i.test(String(error?.message || error))) return false;
                throw error;
            }
        }
        const pages = chunk(fixtures, MAX_FIXTURES_PER_MESSAGE);
        const page = Math.min(Math.max(1, requestedPage), pages.length);
        const payload = buildFixturePage(pages[page - 1], {
            live,
            page,
            pageCount: pages.length,
            totalCount: fixtures.length,
            kind,
            refreshLive: live,
            timeZone,
            parseMinute: espn.parsearMinuto
        });
        try {
            await telegram.editMessageText(chatId, messageId, payload.text, {
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup
            });
            return true;
        } catch (error) {
            if (/message is not modified/i.test(String(error?.message || error))) return false;
            throw error;
        }
    }

    async function showToday(chatId) {
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        await sendFixtureList(chatId, fixtures, {
            title: 'Partidos de hoy',
            emptyText: 'No hay partidos programados hoy en las ligas monitoreadas.'
        });
    }

    async function showLive(chatId) {
        const fixtures = (await getFixtures('live', { bypassCache: true })).filter(fixture => fixtureIsLive(fixture));
        await sendFixtureList(chatId, fixtures, {
            live: true,
            title: 'Partidos en vivo',
            emptyText: 'No hay partidos en vivo ahora mismo.'
        });
    }

    async function showTop(chatId) {
        await telegram.sendMessage(chatId, 'Estoy analizando los partidos de hoy. Puede tardar unos segundos.');
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        if (!fixtures.length) {
            await telegram.sendMessage(chatId, 'No hay partidos programados hoy en las ligas monitoreadas.');
            return;
        }
        const { analyzed, result, failed } = await analyzeTodayFixtures(fixtures, {
            event: 'telegram_top_match_failed'
        });
        persistPrematchInBackground(analyzed);
        const hasHigh = analyzed.some(item => item.verdict.top_picks?.some(pick => pick.conviction === 'ALTA'));
        const wantedConviction = hasHigh ? 'ALTA' : 'MEDIA';
        const qualifying = analyzed.map(item => ({
            ...item,
            pick: (item.verdict.top_picks || [])
                .filter(pick => pick.conviction === wantedConviction)
                .sort(compareTopPicks)[0]
        })).filter(item => item.pick)
            .sort((left, right) => compareTopPicks(left.pick, right.pick))
            .slice(0, MAX_TOP_MATCHES);
        if (!qualifying.length) {
            const suffix = result === 'timeout'
                ? '\nSe alcanzó el límite de tiempo; no pude revisar todos los partidos.'
                : failed ? '\nNo pude revisar todos los partidos.' : '';
            await telegram.sendMessage(chatId, `No encontré jugadas fuertes ni posibles en los partidos de hoy.${suffix}`);
            return;
        }
        const lines = qualifying.map(({ fixture, verdict, pick }) => {
            const time = fixtureIsLive(fixture)
                ? `En vivo · ${fixtureTime(fixture, timeZone, espn.parsearMinuto)}`
                : fixtureTime(fixture, timeZone, espn.parsearMinuto);
            return `• ${escapeHtml(time)} · <b>${escapeHtml(fixtureTitle(fixture))}</b> · ${escapeHtml(convictionName(wantedConviction))} · ${escapeHtml(selectionName(pick, verdict.match))} · ${Math.round(pick.probability * 100)}%`;
        });
        const keyboard = qualifying.map(({ fixture }) => fixtureButton(
            fixture,
            fixtureButtonLabel(fixture, { includeTime: false })
        )).filter(Boolean).map(button => [button]);
        const status = result === 'timeout' || failed
            ? '\nEl análisis llegó al límite de tiempo; estos son resultados parciales.'
            : '';
        await telegram.sendMessage(chatId, `<b>Mejores jugadas de hoy</b>\n${lines.join('\n')}${status}`, {
            parse_mode: 'HTML',
            reply_markup: { inline_keyboard: keyboard }
        });
    }

    /**
     * Analiza los partidos de hoy en paralelo con limite de tiempo.
     * Lo usan /top y /tickets.
     */
    async function analyzeTodayFixtures(fixtures, {
        event,
        concurrency = topConcurrency,
        timeoutMs = topTimeoutMs,
        bypassCache = false
    }) {
        const verdicts = new Array(fixtures.length);
        let next = 0;
        let timedOut = false;
        let failed = 0;
        const controller = new AbortController();
        const matchTimeouts = new Set();
        const workers = Array.from({ length: Math.min(concurrency, fixtures.length) }, async () => {
            while (!timedOut && next < fixtures.length) {
                const index = next++;
                let matchTimeout;
                try {
                    verdicts[index] = await Promise.race([
                        getAnalysis(fixtures[index], { bypassCache, signal: controller.signal }),
                        new Promise((_, reject) => {
                            matchTimeout = setTimeout(() => reject(new Error('match_analysis_timeout')), matchAnalysisTimeoutMs);
                            matchTimeouts.add(matchTimeout);
                        })
                    ]);
                } catch (error) {
                    failed++;
                    logError(logger, event, error, { match_id: fixtures[index].id });
                } finally {
                    clearTimeout(matchTimeout);
                    matchTimeouts.delete(matchTimeout);
                }
            }
        });
        let timeout;
        const result = await Promise.race([
            Promise.allSettled(workers).then(() => 'complete'),
            new Promise(resolve => {
                timeout = setTimeout(() => {
                    timedOut = true;
                    controller.abort(new Error('analysis_budget_exhausted'));
                    resolve('timeout');
                }, Math.max(0, timeoutMs));
            })
        ]);
        clearTimeout(timeout);
        if (result === 'timeout') controller.abort(new Error('analysis_budget_exhausted'));
        for (const handle of matchTimeouts) clearTimeout(handle);
        matchTimeouts.clear();
        return {
            analyzed: fixtures.map((fixture, index) => ({ fixture, verdict: verdicts[index] }))
                .filter(item => item.verdict),
            result,
            failed
        };
    }

    async function showTickets(chatId) {
        const startedAt = Date.now();
        const commandController = new AbortController();
        let responsePromise = null;
        let budgetTimeout;
        const respond = (message, options) => {
            if (responsePromise) return responsePromise;
            responsePromise = Promise.resolve(telegram.sendMessage(chatId, message, options))
                .then(result => {
                    logInfo(logger, 'tickets_stage', {
                        stage: 'sent',
                        duration_ms: Date.now() - startedAt,
                        response_sent: true
                    });
                    return result;
                })
                .catch(error => {
                    responsePromise = null;
                    throw error;
                });
            return responsePromise;
        };
        budgetTimeout = setTimeout(() => {
            commandController.abort(new Error('tickets_response_deadline'));
            respond(NO_TICKETS_MESSAGE).catch(error =>
                logError(logger, 'tickets_timeout_reply_failed', error));
        }, ticketsResponseTimeoutMs);
        try {
            await telegram.sendMessage(chatId, 'Armando tickets con las mejores jugadas de hoy...');
            const today = todayLocal(timeZone, new Date(now()));
            const catalogStartedAt = Date.now();
            let catalog = [];
            if (fiveDollarConfigured()) {
                const catalogController = new AbortController();
                const catalogSignal = AbortSignal.any([catalogController.signal, commandController.signal]);
                let catalogTimeout;
                const catalogResult = await Promise.race([
                    fiveDollar.obtenerFixturesHoy({
                        fecha: today,
                        timeZone,
                        opts: { timeoutMs: 4500, signal: catalogSignal }
                    }),
                    new Promise((_, reject) => {
                        catalogTimeout = setTimeout(() => {
                            catalogController.abort(new Error('five_dollar_catalog_timeout'));
                            reject(new Error('five_dollar_catalog_timeout'));
                        }, Math.min(4500, ticketsCatalogTimeoutMs));
                    })
                ]).catch(error => {
                    logError(logger, 'tickets_catalog_failed', error);
                    return [];
                }).finally(() => clearTimeout(catalogTimeout));
                catalog = Array.isArray(catalogResult) ? catalogResult : [];
            }

            let scoreboard = [];
            if (catalog.length && !commandController.signal.aborted) {
                try {
                    scoreboard = await getFixtures('today', {
                        bypassCache: true,
                        signal: commandController.signal
                    });
                } catch (error) {
                    logError(logger, 'telegram_tickets_fixtures_failed', error);
                }
            }
            const eligible = [];
            for (const fixture of scoreboard.filter(item => !item.esFinal && !fixtureIsLive(item))) {
                const catalogFixture = findPrematchFiveDollarMatch(catalog, fixture);
                if (!catalogFixture) continue;
                const normalizedOdds = fiveDollar.normalizarCuotasFixture?.(catalogFixture);
                const hasVerifiedOdds = normalizedOdds?.fuente === '5dollarfootballapi'
                    && (normalizedOdds.markets || []).some(quote =>
                        !quote.derived
                        && ['opening', 'closing'].includes(String(quote.phase || '').toLowerCase())
                        && Number(quote.price) > 1
                        && Boolean(quote.bookmaker));
                if (!hasVerifiedOdds) continue;
                eligible.push({
                    ...fixture,
                    fiveDollarFixture: catalogFixture,
                    fiveDollarFixturesCount: catalog.length
                });
            }
            const orderedFixtures = eligible
                .sort((left, right) => Date.parse(left.fecha) - Date.parse(right.fecha))
                .slice(0, TICKETS_MAX_MATCHES);
            const logFunnel = ({ fixtures = [], analyzed = [], legs = [], tickets = [], failed = 0, result = 'complete' } = {}) => {
                const prematchAnalyzed = analyzed.filter(item => item.verdict?.mode === 'prematch');
                const diagnostics = prematchAnalyzed.map(item => item.verdict?.five_dollar_diagnostics || {});
                logInfo(logger, 'tickets_funnel', {
                    prematch_total: fixtures.filter(fixture => !fixtureIsLive(fixture)).length,
                    complete_count: prematchAnalyzed.filter(item => item.verdict.data_quality === 'complete').length,
                    five_dollar_key_present: fiveDollarConfigured(),
                    five_dollar_fixtures_count: diagnostics.reduce((maximum, item) =>
                        Math.max(maximum, Number(item.fixtures_count) || 0), 0),
                    five_dollar_matched_count: diagnostics.filter(item => item.fixture_matched).length,
                    legs_with_odds_count: legs.length,
                    tickets_built_count: tickets.length,
                    analysis_failed_count: failed,
                    analysis_timed_out: result === 'timeout'
                });
            };
            logInfo(logger, 'tickets_stage', {
                stage: 'catalog_ok',
                duration_ms: Date.now() - catalogStartedAt,
                catalog_count: catalog.length,
                fixtures_with_verified_odds: eligible.length,
                analysis_candidates: orderedFixtures.length,
                max_candidates: TICKETS_MAX_MATCHES
            });

            if (!orderedFixtures.length || commandController.signal.aborted) {
                logFunnel({ fixtures: orderedFixtures });
                await respond(NO_TICKETS_MESSAGE);
                return;
            }
            const analysisStartedAt = Date.now();
            const remainingBudget = Math.max(0, startedAt + ticketsBudgetMs - Date.now());
            const { analyzed, result, failed } = await analyzeTodayFixtures(orderedFixtures, {
                event: 'telegram_tickets_match_failed',
                concurrency: TICKETS_CONCURRENCY,
                timeoutMs: remainingBudget,
                bypassCache: true
            });
            logInfo(logger, 'tickets_stage', {
                stage: 'analysis_ok',
                duration_ms: Date.now() - analysisStartedAt,
                analyzed_count: analyzed.length,
                failed_count: failed,
                timed_out: result === 'timeout'
            });
            persistPrematchInBackground(analyzed);
            const legs = analyzed.flatMap(item => legsFromVerdict(item.verdict));
            const tickets = buildTickets(legs);
            logFunnel({ fixtures: orderedFixtures, analyzed, legs, tickets, failed, result });
            if (Date.now() - startedAt >= ticketsResponseTimeoutMs) {
                await respond(NO_TICKETS_MESSAGE);
                return;
            }
            if (!tickets.length) {
                await respond(NO_TICKETS_MESSAGE);
                return;
            }
            const ticketText = formatTickets(tickets, { timeZone });
            const seen = new Set();
            const keyboard = [];
            for (const ticket of tickets) {
                for (const leg of ticket.legs) {
                    if (seen.has(leg.match_id)) continue;
                    seen.add(leg.match_id);
                    const fixture = analyzed.find(item => String(item.fixture.id) === String(leg.match_id))?.fixture;
                    if (!fixture) continue;
                    const button = fixtureButton(fixture, fixtureButtonLabel(fixture, {
                        timeZone,
                        parseMinute: espn.parsearMinuto
                    }));
                    if (button) keyboard.push([button]);
                }
            }
            const status = result === 'timeout' || failed
                ? '\nEl análisis llegó al límite de tiempo; estos son resultados parciales.'
                : '';
            await respond(ticketText + status, {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: keyboard }
            });
        } finally {
            clearTimeout(budgetTimeout);
        }
    }
    async function queryPrematchHistory(connection, selectedDate) {
        const hasDate = /^\d{4}-\d{2}-\d{2}$/.test(String(selectedDate || ''));
        const dateClause = hasDate ? "AND DATE(datetime(kickoff_at, '-5 hours')) = ?" : '';
        const dateParams = hasDate ? [selectedDate] : [];
        const [summary, recent] = await Promise.all([
            db.query(connection, `
                SELECT market,
                       SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS won_count,
                       SUM(CASE WHEN status IN ('won', 'lost') THEN 1 ELSE 0 END) AS decided_count,
                       SUM(CASE WHEN status = 'void' THEN 1 ELSE 0 END) AS void_count,
                       AVG(CASE WHEN status IN ('won', 'lost') THEN probability ELSE NULL END) AS estimated_avg
                FROM prematch_predictions
                WHERE status IN ('won', 'lost', 'void')
                  AND conviction IN ('ALTA', 'MEDIA')
                  ${dateClause}
                GROUP BY market
                ORDER BY decided_count DESC, market
            `, dateParams),
            db.query(connection, `
                SELECT id, home_team, away_team, kickoff_at, market, selection, line, odds, probability, status
                FROM prematch_predictions
                WHERE conviction IN ('ALTA', 'MEDIA')
                  AND status IN ('won', 'lost', 'void', 'open')
                  ${dateClause}
                ORDER BY kickoff_at DESC, id DESC
            `, dateParams)
        ]);
        return { summary: summary.rows || [], recent: recent.rows || [] };
    }

    async function queryLatestPrematchHistoryDate(connection) {
        const result = await db.query(connection, `
            SELECT MAX(DATE(datetime(kickoff_at, '-5 hours'))) AS local_date
            FROM prematch_predictions
            WHERE conviction IN ('ALTA', 'MEDIA')
              AND status IN ('won', 'lost', 'void', 'open')
              AND DATE(datetime(kickoff_at, '-5 hours')) IS NOT NULL
        `);
        const value = result.rows?.[0]?.local_date;
        return isIsoCalendarDate(value) ? value : null;
    }

    function historyKeyboard(selectedDate) {
        const today = todayLocal(HISTORY_TIME_ZONE, new Date(Number(now())));
        return { inline_keyboard: [
            [
                { text: '◀️', callback_data: `historial_date:${shiftCalendarDay(selectedDate, -1)}` },
                { text: `📅 ${historyDateLabel(selectedDate)}`, callback_data: `historial_cal:${selectedDate.slice(0, 7)}:${selectedDate}` },
                selectedDate === today
                    ? { text: '·', callback_data: 'historial_noop' }
                    : { text: '▶️', callback_data: `historial_date:${shiftCalendarDay(selectedDate, 1)}` }
            ],
            [{ text: '📥 Descargar Excel (.xlsx)', callback_data: `historial_xlsx:${selectedDate}` }]
        ] };
    }

    function historyCalendarKeyboard(month, selectedDate) {
        const [year, monthNumber] = month.split('-').map(Number);
        const monthStart = new Date(Date.UTC(year, monthNumber - 1, 1, 12));
        const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
        const firstWeekday = (monthStart.getUTCDay() + 6) % 7;
        const monthLabel = new Intl.DateTimeFormat('es-PE', {
            month: 'long', year: 'numeric', timeZone: 'UTC'
        }).format(monthStart);
        const calendarData = (targetMonth, targetDate = selectedDate) => `historial_cal:${targetMonth}:${targetDate}`;
        const rows = [[
            { text: '‹', callback_data: calendarData(shiftCalendarMonth(month, -1)) },
            { text: monthLabel, callback_data: 'historial_noop' },
            { text: '›', callback_data: calendarData(shiftCalendarMonth(month, 1)) }
        ], 'Lu Ma Mi Ju Vi Sa Do'.split(' ').map(day => ({ text: day, callback_data: 'historial_noop' }))];
        const cells = Array(firstWeekday).fill(null);
        for (let day = 1; day <= dayCount; day++) cells.push(day);
        while (cells.length % 7) cells.push(null);
        for (let index = 0; index < cells.length; index += 7) {
            rows.push(cells.slice(index, index + 7).map(day => day
                ? { text: String(day).padStart(2, '0'), callback_data: `historial_date:${year}-${String(monthNumber).padStart(2, '0')}-${String(day).padStart(2, '0')}` }
                : { text: '·', callback_data: 'historial_noop' }));
        }
        rows.push([{ text: '↩️ Volver', callback_data: `historial_back:${selectedDate}` }]);
        return { inline_keyboard: rows };
    }

    async function updateHistoryPhoto(chatId, messageId, photo, options) {
        if (messageId !== undefined && messageId !== null && typeof telegram.editMessageMedia === 'function') {
            try {
                await telegram.editMessageMedia(chatId, messageId, photo, options);
                return;
            } catch (error) {
                logInfo(logger, 'history_photo_edit_failed', { error: String(error?.message || error) });
            }
        }
        await telegram.sendPhoto(chatId, photo, options);
    }

    async function showPerformance(chatId, requestedDate, messageId) {
        // El historial lee columnas nuevas (conviction): se migra el esquema
        // antes de abrir la conexion en modo solo lectura.
        await database.ensureSchemaSafe(db, logger);
        const connection = await db.openDb({ readOnly: true });
        try {
            const latestDate = await queryLatestPrematchHistoryDate(connection);
            const todayIso = todayLocal(HISTORY_TIME_ZONE, new Date(Number(now())));
            const selectedDate = isIsoCalendarDate(requestedDate)
                ? requestedDate : (latestDate || todayIso);
            await settleOldPrematchBeforeHistory(connection, selectedDate);
            const [result, prematchHistory] = await Promise.all([
                db.query(connection, `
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
                `),
                queryPrematchHistory(connection, selectedDate)
            ]);
            const rows = result.rows || [];
            const prematchRows = prematchHistory.summary;
            const recentPrematchRows = prematchHistory.recent;
            const lines = ['<b>Historial de aciertos</b>'];
            if (!rows.length) {
                lines.push('Aún no hay partidos con resultado confirmado para las jugadas en vivo.');
            } else {
                const count = key => rows.reduce((sum, row) => sum + (Number(row[key]) || 0), 0);
                const totalSettled = count('settled');
                const won = count('won');
                const lost = count('lost');
                const voided = count('void');
                const accuracy = won + lost ? `${(100 * won / (won + lost)).toFixed(1)}%` : 'sin datos';
                lines.push(
                    `Con resultado confirmado: ${totalSettled} · Aciertos: ${won} · Fallos: ${lost} · Anulados: ${voided}`,
                    `Precisión (sin anulados): ${accuracy}`,
                    '',
                    '<b>Por tipo de jugada</b>'
                );
            }
            for (const row of rows) {
                const rowWon = Number(row.won) || 0;
                const rowLost = Number(row.lost) || 0;
                const rowVoid = Number(row.void) || 0;
                const decisive = rowWon + rowLost;
                const rowAccuracy = decisive ? `${(100 * rowWon / decisive).toFixed(1)}%` : 'sin datos';
                const profitValue = row.profit_1u === null || row.profit_1u === undefined || row.profit_1u === ''
                    ? null
                    : Number(row.profit_1u);
                const profit = profitValue !== null && Number.isFinite(profitValue)
                    ? `${profitValue > 0 ? '+' : ''}${profitValue.toFixed(2)} unidades`
                    : 'sin datos';
                lines.push(`• ${escapeHtml(marketName(row.market_key))} · ${escapeHtml(convictionName(row.conviction))}: ${countLabel(row.settled, 'resultado', 'resultados')}, ${countLabel(rowWon, 'acierto', 'aciertos')}, ${countLabel(rowLost, 'fallo', 'fallos')}, ${countLabel(rowVoid, 'anulado', 'anulados')} (${rowAccuracy}; balance ${profit}).`);
            }
            if (prematchRows.length) {
                lines.push('', '<b>Prepartido por mercado (jugadas recomendadas)</b>');
                for (const row of prematchRows) {
                    const won = Number(row.won_count) || 0;
                    const decided = Number(row.decided_count) || 0;
                    const voided = Number(row.void_count) || 0;
                    const name = escapeHtml(marketName(row.market));
                    if (!decided && voided > 0) {
                        const reason = row.market === 'DNB' ? ' por empate' : '';
                        lines.push(`- ${name}: ${countLabel(voided, 'devuelta', 'devueltas')}${reason} (sin ganadas ni perdidas aún)`);
                        continue;
                    }
                    const accuracy = decided ? `${(100 * won / decided).toFixed(1)}%` : 'sin datos';
                    const average = row.estimated_avg === null || row.estimated_avg === undefined
                        ? null : Number(row.estimated_avg);
                    const estimated = average !== null && Number.isFinite(average)
                        ? `${(100 * average).toFixed(1)}%` : 'sin datos';
                    const voidLabel = voided > 0 ? ` · ${countLabel(voided, 'devuelta', 'devueltas')}` : '';
                    lines.push(`- ${name}: ${won} de ${decided} ganadas (${accuracy}) · Bot estimaba: ${estimated}${voidLabel}`);
                }
            }
            if (recentPrematchRows.length) {
                lines.push('', '<b>Jugadas del período</b>');
                const resultIcons = { won: '✅', lost: '❌', void: '⚪', open: '🟠 PENDIENTE' };
                for (const row of recentPrematchRows) {
                    const home = String(row.home_team || 'Local');
                    const away = String(row.away_team || 'Visita');
                    const selection = selectionName({
                        market_key: row.market,
                        selection: row.selection,
                        line: row.line
                    }, { home, away });
                    const odds = Number(row.odds);
                    const oddsLabel = Number.isFinite(odds) && odds > 1
                        ? ` · cuota ${odds.toFixed(2)}` : '';
                    lines.push(`${resultIcons[row.status] || '⚪'} ${escapeHtml(home)} vs ${escapeHtml(away)} · ${escapeHtml(selection)}${oddsLabel} (${escapeHtml(percent(row.probability))})`);
                }
            }
            const fallbackText = lines.join('\n');
            try {
                const image = await renderHistoryPngBuffer({
                    rows: recentPrematchRows, summaries: prematchRows, timeZone: HISTORY_TIME_ZONE,
                    selectedDate
                });
                const photoOptions = {
                    filename: 'historial_jugadas.png',
                    caption: `Historial prepartido · ${historyDateLabel(selectedDate)}`,
                    reply_markup: historyKeyboard(selectedDate)
                };
                await updateHistoryPhoto(chatId, messageId, image, photoOptions);
                return;
            } catch (error) {
                logger.error(JSON.stringify({
                    event: 'history_png_failed',
                    error: String(error?.message || error),
                    stack: error?.stack || null
                }));
            }
            await telegram.sendMessage(chatId, fallbackText, {
                parse_mode: 'HTML', reply_markup: historyKeyboard(selectedDate)
            });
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
                '<b>Comandos</b>\n/hoy — Partidos de hoy · /vivo — Partidos en juego · /top — Mejores jugadas de hoy\n/tickets — Tickets combinados de hoy\n/historial — Cómo vienen los aciertos · /ayuda — Cómo usar el bot\nTambién podés escribir el nombre de un equipo.',
                { parse_mode: 'HTML' });
            return;
        }
        if (['hoy', 'partidos'].includes(command)) return showToday(chatId);
        if (command === 'vivo') return showLive(chatId);
        if (command === 'top') return showTop(chatId);
        if (command === 'tickets') {
            try {
                return await showTickets(chatId);
            } catch (error) {
                logger.error(JSON.stringify({
                    event: 'tickets_command_failed',
                    error: String(error?.message || error),
                    stack: error?.stack || null
                }));
                await telegram.sendMessage(chatId, 'No pude completar esa consulta. Intentá nuevamente en unos minutos.');
                return;
            }
        }
        if (['rendimiento', 'historial'].includes(command)) {
            const argument = text.replace(/^\/[^\s@]+(?:@[^\s]+)?\s*/, '').trim().toLowerCase();
            if (!argument) return showPerformance(chatId);
            if (/^\d{4}-\d{2}-\d{2}$/.test(argument)
                && isIsoCalendarDate(argument)) return showPerformance(chatId, argument);
            await telegram.sendMessage(chatId, 'Usá /historial o /historial YYYY-MM-DD.');
            return;
        }
        if (command) {
            await telegram.sendMessage(chatId, 'Comando no reconocido. Usá /ayuda para ver las opciones.');
            return;
        }

        const query = plainSearchText(text);
        if (!query) {
            await telegram.sendMessage(chatId, 'Escribí el nombre de un equipo para buscar sus partidos de hoy.');
            return;
        }
        const fixtures = (await getFixtures('today')).filter(fixture => !fixture.esFinal);
        const matches = fixtures.filter(fixture => matchesTeam(fixture, query, normalize));
        if (matches.length === 1) {
            await sendAnalysis(chatId, matches[0]);
        } else if (matches.length > 1) {
            const payload = buildFixturePage(matches.slice(0, MAX_FIXTURES_PER_MESSAGE), {
                title: 'Encontré varios partidos',
                timeZone,
                parseMinute: espn.parsearMinuto
            });
            await telegram.sendMessage(chatId, payload.text, {
                parse_mode: 'HTML',
                reply_markup: payload.reply_markup
            });
        } else {
            await telegram.sendMessage(chatId, 'No encontré partidos de ese equipo hoy en las ligas monitoreadas.');
        }
    }

    async function handleCallback(callback) {
        const chatId = callback.message?.chat?.id;
        if (chatId === undefined || chatId === null) return;
        const answerCallback = async text => {
            if (typeof telegram.answerCallbackQuery !== 'function') return;
            try {
                await telegram.answerCallbackQuery(callback.id, text ? { text } : {});
            } catch (error) {
                logError(logger, 'telegram_callback_ack_failed', error, { callback_query_id: callback.id });
            }
        };
        const data = String(callback.data || '');
        if (data === 'historial_noop') {
            await answerCallback();
            return;
        }
        const calendar = data.match(/^historial_cal:(\d{4}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
        if (calendar && isIsoCalendarDate(`${calendar[1]}-01`) && isIsoCalendarDate(calendar[2])) {
            await answerCallback();
            const markup = historyCalendarKeyboard(calendar[1], calendar[2]);
            try {
                if (typeof telegram.editMessageReplyMarkup === 'function') {
                    await telegram.editMessageReplyMarkup(chatId, callback.message.message_id, markup);
                } else {
                    throw new Error('telegram_edit_reply_markup_unavailable');
                }
            } catch (error) {
                logError(logger, 'history_calendar_edit_failed', error);
                await telegram.sendMessage(chatId, 'Elegí una fecha:', { reply_markup: markup });
            }
            return;
        }
        const historyBack = data.match(/^historial_back:(\d{4}-\d{2}-\d{2})$/);
        if (historyBack && isIsoCalendarDate(historyBack[1])) {
            await answerCallback();
            const markup = historyKeyboard(historyBack[1]);
            try {
                if (typeof telegram.editMessageReplyMarkup !== 'function') throw new Error('telegram_edit_reply_markup_unavailable');
                await telegram.editMessageReplyMarkup(chatId, callback.message.message_id, markup);
            } catch (error) {
                logError(logger, 'history_calendar_close_failed', error);
                await telegram.sendMessage(chatId, `Fecha activa: ${historyDateLabel(historyBack[1])}`, { reply_markup: markup });
            }
            return;
        }
        const historyDate = data.match(/^historial_date:(\d{4}-\d{2}-\d{2})$/);
        if (historyDate) {
            await answerCallback();
            if (isIsoCalendarDate(historyDate[1])) {
                await showPerformance(chatId, historyDate[1], callback.message.message_id);
            }
            return;
        }
        const historyXlsx = data.match(/^historial_xlsx:(\d{4}-\d{2}-\d{2})$/);
        if (historyXlsx && isIsoCalendarDate(historyXlsx[1])) {
            const selectedDate = historyXlsx[1];
            await answerCallback('Preparando el Excel');
            await database.ensureSchemaSafe(db, logger);
            const connection = await db.openDb({ readOnly: true });
            try {
                await settleOldPrematchBeforeHistory(connection, selectedDate);
                const history = await queryPrematchHistory(connection, selectedDate);
                const document = await renderHistoryXlsxBuffer({
                    rows: history.recent, summaries: history.summary, timeZone: HISTORY_TIME_ZONE,
                    selectedDate
                });
                if (typeof telegram.sendDocument !== 'function') throw new Error('telegram_send_document_unavailable');
                await telegram.sendDocument(chatId, document, {
                    filename: 'historial_jugadas.xlsx',
                    caption: 'Historial de jugadas prepartido'
                });
            } catch (error) {
                logError(logger, 'history_xlsx_generation_failed', error);
                await telegram.sendMessage(chatId, 'No pude preparar el Excel del historial. Intentá nuevamente en unos minutos.');
            } finally {
                await connection.close();
            }
            return;
        }
        const refreshLivePage = data.match(/^v:([1-9]\d*)$/);
        if (refreshLivePage) {
            try {
                const changed = await editFixturePage(
                    chatId, callback.message.message_id, 'live', Number(refreshLivePage[1])
                );
                await answerCallback(changed ? undefined : 'Sin cambios todavía');
            } catch (error) {
                await answerCallback('No se pudo actualizar');
                throw error;
            }
            return;
        }
        const pageMatch = String(callback.data || '').match(/^p:(today|live):([1-9]\d*)$/);
        if (pageMatch) {
            await answerCallback();
            await editFixturePage(chatId, callback.message.message_id, pageMatch[1], Number(pageMatch[2]));
            return;
        }
        const match = data.match(/^([mr]):([^:]+):([0-9]+)$/);
        if (!match) {
            await answerCallback();
            await telegram.sendMessage(chatId, 'No pude abrir ese partido. Volvé a consultar la lista de hoy.');
            return;
        }
        const [, callbackKind, leagueSlug, matchId] = match;
        const isRefresh = callbackKind === 'r';
        if (!isRefresh) await answerCallback();
        const freshFixtures = await getFixtures('live', { bypassCache: true });
        const fixtures = freshFixtures.some(item => String(item.id) === matchId)
            ? freshFixtures
            : await getFixtures('today');
        const fixture = fixtures.find(item => String(item.id) === matchId && String(item.ligaId) === leagueSlug);
        if (!fixture || fixture.esFinal) {
            await telegram.sendMessage(chatId, 'No pude encontrar ese partido en el marcador de hoy.');
            return;
        }
        try {
            const changed = await sendAnalysis(chatId, fixture, {
                editMessageId: isRefresh ? callback.message.message_id : undefined,
                currentText: callback.message?.text,
                bypassCache: isRefresh
            });
            if (isRefresh) await answerCallback(changed ? undefined : 'Sin cambios todavía');
        } catch (error) {
            if (isRefresh) await answerCallback('No se pudo actualizar');
            throw error;
        }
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
    MATCH_ANALYSIS_TIMEOUT_MS,
    TICKETS_MAX_MATCHES,
    TICKETS_CONCURRENCY,
    TICKETS_BUDGET_MS,
    TICKETS_RESPONSE_TIMEOUT_MS,
    createBotHandler,
    handleTelegramUpdate: update => defaultHandler(update),
};
