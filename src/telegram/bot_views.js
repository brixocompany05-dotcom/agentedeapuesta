// @ts-check
'use strict';

/**
 * Helpers puros de vistas, fechas, paginación, búsqueda y teclados inline
 * para el bot de Telegram.
 */

const { escapeHtml, fixtureButtonLabel } = require('./formatter');

/**
 * @param {Console | { error: (msg: string) => void }} logger
 * @param {string} event
 * @param {unknown} error
 * @param {Record<string, unknown>} [extra]
 */
function logError(logger, event, error, extra = {}) {
    const errObj = /** @type {{ message?: unknown } | null} */ (error && typeof error === 'object' ? error : null);
    logger.error(JSON.stringify({
        event,
        ...extra,
        error: String(errObj?.message || error)
    }));
}

/**
 * @param {Record<string, unknown>} logger
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
 */
function logInfo(logger, event, fields = {}) {
    const write = logger.info || logger.log || logger.warn || logger.error;
    if (typeof write !== 'function') return;
    write.call(logger, JSON.stringify({ event, ...fields }));
}

/**
 * @param {string} [timeZone]
 * @param {Date} [date]
 * @returns {string}
 */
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

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isIsoCalendarDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const date = new Date(`${value}T12:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * @param {string} value
 * @param {number} offset
 * @returns {string}
 */
function shiftCalendarDay(value, offset) {
    const date = new Date(`${value}T12:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
}

/**
 * @param {string} value
 * @param {number} offset
 * @returns {string}
 */
function shiftCalendarMonth(value, offset) {
    const date = new Date(`${value}-01T12:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + offset);
    return date.toISOString().slice(0, 7);
}

/**
 * @param {string} value
 * @returns {string}
 */
function historyDateLabel(value) {
    const [year, month, day] = value.split('-');
    return `${day}/${month}/${year}`;
}

/**
 * @param {any} fixture
 * @returns {boolean}
 */
function fixtureIsLive(fixture) {
    return Boolean(fixture?.esEnVivo);
}

/**
 * @param {any} fixture
 * @returns {string}
 */
function fixtureTitle(fixture) {
    const home = String(fixture.local?.nombre || 'Local');
    const away = String(fixture.visitante?.nombre || 'Visitante');
    return `${home.slice(0, 100)} vs ${away.slice(0, 100)}`;
}

/**
 * @param {any} fixture
 * @param {string} [timeZone]
 * @param {(estado: string) => { minuto?: number } | null} [parseMinute]
 * @returns {string}
 */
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

/**
 * @param {any} fixture
 * @param {string} label
 * @param {{ refresh?: boolean }} [options]
 */
function fixtureButton(fixture, label, { refresh = false } = {}) {
    if (!/^[a-z0-9_-]+\.[a-z0-9._-]+$/i.test(String(fixture.ligaId || ''))) return null;
    const callbackData = `${refresh ? 'r' : 'm'}:${fixture.ligaId}:${fixture.id}`;
    if (!label || Array.from(label).length > 42 || Buffer.byteLength(callbackData, 'utf8') > 64) return null;
    return { text: label, callback_data: callbackData };
}

/**
 * @param {string} kind
 * @param {number} page
 * @param {string} label
 */
function paginationButton(kind, page, label) {
    const callbackData = `p:${kind}:${page}`;
    if (Buffer.byteLength(callbackData, 'utf8') > 64) return null;
    return { text: label, callback_data: callbackData };
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} size
 * @returns {T[][]}
 */
function chunk(items, size) {
    /** @type {T[][]} */
    const pages = [];
    for (let index = 0; index < items.length; index += size) pages.push(items.slice(index, index + size));
    return pages;
}

/**
 * @param {any[]} fixtures
 * @param {{
 *   live?: boolean,
 *   page?: number,
 *   pageCount?: number,
 *   totalCount?: number,
 *   title?: string,
 *   kind?: string,
 *   timeZone?: string,
 *   parseMinute?: (estado: string) => { minuto?: number } | null,
 *   refreshLive?: boolean
 * }} [options]
 */
function buildFixturePage(fixtures, {
    live = false,
    page = 1,
    pageCount = 1,
    totalCount = fixtures.length,
    title,
    kind = live ? 'live' : 'today',
    timeZone,
    refreshLive = false
} = {}) {
    const heading = title || (live ? 'Partidos en vivo' : 'Partidos de hoy');
    const pageTitle = `${heading} · página ${page} de ${pageCount}${live ? ` (${totalCount})` : ''}`;
    const lines = [`<b>${escapeHtml(pageTitle)}</b>`, 'Tocá un partido para ver el análisis:'];
    const keyboard = [];
    for (const fixture of fixtures) {
        const label = fixtureButtonLabel(fixture, { timeZone });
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

/**
 * @param {any} fixture
 */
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

/**
 * @param {string} text
 * @returns {string | null}
 */
function commandName(text) {
    const first = String(text || '').trim().split(/\s+/, 1)[0].toLowerCase();
    return first.startsWith('/') ? first.slice(1).split('@', 1)[0] : null;
}

/**
 * @param {string} text
 * @returns {string}
 */
function plainSearchText(text) {
    return String(text || '').trim().replace(/^\/\S+\s*/, '');
}

/**
 * @param {any} fixture
 * @param {string} query
 * @param {(text: string) => string} normalizer
 * @returns {boolean}
 */
function matchesTeam(fixture, query, normalizer) {
    const target = normalizer(query);
    if (!target) return false;
    return [fixture.local?.nombre, fixture.visitante?.nombre]
        .some(name => {
            const candidate = normalizer(name);
            return Boolean(candidate) && (candidate.includes(target) || target.includes(candidate));
        });
}

/**
 * @param {any[]} fixtures
 * @returns {any[]}
 */
function sortFixturesByKickoff(fixtures) {
    return fixtures.slice().sort((left, right) => {
        const leftTime = new Date(left.fecha).getTime();
        const rightTime = new Date(right.fecha).getTime();
        const safeLeft = Number.isFinite(leftTime) ? leftTime : Number.MAX_SAFE_INTEGER;
        const safeRight = Number.isFinite(rightTime) ? rightTime : Number.MAX_SAFE_INTEGER;
        return safeLeft - safeRight;
    });
}

/**
 * @param {string} conviction
 * @returns {string}
 */
function convictionName(conviction) {
    /** @type {Record<string, string>} */
    const map = { ALTA: 'Fuerte', MEDIA: 'Posible', DESCARTAR: 'No recomendada' };
    return map[conviction] || 'Sin evaluar';
}

/**
 * @param {number} value
 * @param {string} singular
 * @param {string} plural
 * @returns {string}
 */
function countLabel(value, singular, plural) {
    const count = Number(value) || 0;
    return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * @param {string} selectedDate
 * @param {string} today
 */
function buildHistoryKeyboard(selectedDate, today) {
    return {
        inline_keyboard: [
            [
                { text: '◀️', callback_data: `historial_date:${shiftCalendarDay(selectedDate, -1)}` },
                { text: `📅 ${historyDateLabel(selectedDate)}`, callback_data: `historial_cal:${selectedDate.slice(0, 7)}:${selectedDate}` },
                selectedDate === today
                    ? { text: '·', callback_data: 'historial_noop' }
                    : { text: '▶️', callback_data: `historial_date:${shiftCalendarDay(selectedDate, 1)}` }
            ],
            [
                { text: '📥 Excel del día', callback_data: `historial_xlsx:${selectedDate}` },
                { text: '📊 Excel completo', callback_data: 'historial_xlsx_all' }
            ]
        ]
    };
}

/**
 * @param {string} month
 * @param {string} selectedDate
 */
function buildHistoryCalendarKeyboard(month, selectedDate) {
    const [year, monthNumber] = month.split('-').map(Number);
    const monthStart = new Date(Date.UTC(year, monthNumber - 1, 1, 12));
    const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
    const firstWeekday = (monthStart.getUTCDay() + 6) % 7;
    const monthLabel = new Intl.DateTimeFormat('es-PE', {
        month: 'long', year: 'numeric', timeZone: 'UTC'
    }).format(monthStart);
    const calendarData = (/** @type {string} */ targetMonth, targetDate = selectedDate) => `historial_cal:${targetMonth}:${targetDate}`;
    const rows = [[
        { text: '‹', callback_data: calendarData(shiftCalendarMonth(month, -1)) },
        { text: monthLabel, callback_data: 'historial_noop' },
        { text: '›', callback_data: calendarData(shiftCalendarMonth(month, 1)) }
    ], 'Lu Ma Mi Ju Vi Sa Do'.split(' ').map(day => ({ text: day, callback_data: 'historial_noop' }))];
    /** @type {(number | null)[]} */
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

function buildMainKeyboard() {
    return {
        inline_keyboard: [
            [
                { text: 'Hoy', callback_data: 'menu:hoy' },
                { text: 'En vivo', callback_data: 'menu:vivo' },
                { text: 'Top', callback_data: 'menu:top' }
            ],
            [
                { text: '🎯 Combinada', callback_data: 'menu:combinada' },
                { text: 'Tickets', callback_data: 'menu:tickets' }
            ],
            [
                { text: 'Historial', callback_data: 'menu:historial' }
            ]
        ]
    };
}

module.exports = {
    logError,
    logInfo,
    todayLocal,
    isIsoCalendarDate,
    shiftCalendarDay,
    shiftCalendarMonth,
    historyDateLabel,
    fixtureIsLive,
    fixtureTitle,
    fixtureTime,
    fixtureButton,
    paginationButton,
    chunk,
    buildFixturePage,
    fixtureMatchInput,
    commandName,
    plainSearchText,
    matchesTeam,
    sortFixturesByKickoff,
    convictionName,
    countLabel,
    buildHistoryKeyboard,
    buildHistoryCalendarKeyboard,
    buildMainKeyboard
};
