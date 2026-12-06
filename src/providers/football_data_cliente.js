'use strict';

/**
 * CLIENTE FOOTBALL-DATA.CO.UK — CSVs gratuitos históricos ($0/mes).
 * Descarga/parseo defensivo: columnas por alias (los encabezados varían por
 * temporada), fechas DD/MM/YY o ISO, cuotas de apertura y cierre (Pinnacle
 * PSH/PSD/PSA cuando existen). Nunca inventa xG: Football-Data aporta goles,
 * tiros/SOT y cuotas; el nivel 1 por xG llega desde 365Scores.
 */

const { canonicalCompetitionKey, normalizeHistoricalMatch } = require('../engine/ratings');

const FOOTBALL_DATA_BASE = 'https://www.football-data.co.uk/mmz4281';
const FOOTBALL_DATA_NEW_BASE = 'https://www.football-data.co.uk/new';

/** Ligas por temporada: /mmz4281/{season}/{div}.csv (códigos reales). */
const SEASON_DIVISION_TO_SLUG = {
    E0: 'eng.1', E1: 'eng.2', E2: 'eng.3', E3: 'eng.4',
    SP1: 'esp.1', SP2: 'esp.2', D1: 'ger.1', D2: 'ger.2',
    I1: 'ita.1', I2: 'ita.2', F1: 'fra.1', F2: 'fra.2',
    N1: 'ned.1', P1: 'por.1', B1: 'bel.1', T1: 'tur.1', G1: 'gre.1', SC0: 'sco.1'
};

/** Ligas extra: /new/{DIV}.csv (archivo único multi-temporada). */
const NEW_DIVISION_TO_SLUG = {
    USA: 'usa.1', ARG: 'arg.1', BRA: 'bra.1', MEX: 'mex.1', RUS: 'rus.1',
    AUT: 'aut.1', SWZ: 'sui.1', DNK: 'den.1', SWE: 'swe.1', NOR: 'nor.1',
    FIN: 'fin.1', JPN: 'jpn.1', KOR: 'kor.1', CHN: 'chn.1', IND: 'ind.1',
    POL: 'pol.1', ROU: 'rou.1', IRL: 'irl.1'
};

/** Alias de entrada: --division ENG descarga E0.csv y guarda eng.1. */
const DIVISION_ALIASES = {
    ENG: 'E0',
    DEN: 'DNK',
    SUI: 'SWZ'
};

const DIVISION_TO_SLUG = {
    ...SEASON_DIVISION_TO_SLUG,
    ...NEW_DIVISION_TO_SLUG,
    ENG: 'eng.1',
    DEN: 'den.1',
    SUI: 'sui.1'
};

function normalizeDivisionCode(division) {
    const raw = String(division || '').trim().toUpperCase();
    return DIVISION_ALIASES[raw] || raw;
}

function isNewDivision(division) {
    return Object.prototype.hasOwnProperty.call(NEW_DIVISION_TO_SLUG, normalizeDivisionCode(division));
}

function footballDataUrl(division, season) {
    const div = normalizeDivisionCode(division);
    if (!div) return null;
    if (Object.prototype.hasOwnProperty.call(NEW_DIVISION_TO_SLUG, div)) {
        return `${FOOTBALL_DATA_NEW_BASE}/${encodeURIComponent(div)}.csv`;
    }
    const sea = String(season || '').trim();
    if (!sea) return null;
    return `${FOOTBALL_DATA_BASE}/${encodeURIComponent(sea)}/${encodeURIComponent(div)}.csv`;
}

function competitionKeyForDivision(division, leagueName = '') {
    const div = normalizeDivisionCode(division);
    const slug = DIVISION_TO_SLUG[div];
    if (slug) return canonicalCompetitionKey({ leagueSlug: slug, leagueName: leagueName || slug });
    return canonicalCompetitionKey({ leagueName: leagueName || div || 'unknown' });
}

/** Parser CSV con comillas (suficiente para los exports de Football-Data). */
function parseCsvText(text) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    const source = String(text || '');
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (quoted) {
            if (ch === '"') {
                if (source[i + 1] === '"') { field += '"'; i++; }
                else quoted = false;
            } else field += ch;
            continue;
        }
        if (ch === '"') quoted = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (ch !== '\r') field += ch;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(cell => String(cell).trim() !== ''));
}

function parseFootballDataDate(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoDate) return `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}T00:00:00.000Z`;
    const dmy = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (!dmy) return null;
    let year = Number(dmy[3]);
    if (year < 100) year += year <= 49 ? 2000 : 1900;
    const pad = n => String(n).padStart(2, '0');
    const hour = dmy[4] ? pad(Number(dmy[4])) : '00';
    const minute = dmy[5] || '00';
    return `${year}-${pad(Number(dmy[2]))}-${pad(Number(dmy[1]))}T${hour}:${minute}:00.000Z`;
}

const COLUMN_ALIASES = {
    homeGoals: ['FTHG', 'HomeGoals', 'HG'],
    awayGoals: ['FTAG', 'AwayGoals', 'AG'],
    shotsHome: ['HS', 'HomeShots'],
    shotsAway: ['AS', 'AwayShots'],
    sotHome: ['HST', 'HomeShotsOnTarget'],
    sotAway: ['AST', 'AwayShotsOnTarget'],
    openingHome: ['B365H', 'BH', 'HomeOdds'],
    openingDraw: ['B365D', 'BD', 'DrawOdds'],
    openingAway: ['B365A', 'BA', 'AwayOdds'],
    closingHome: ['PSCH', 'PSH', 'PH', 'PSC H', 'ClosingHome'],
    closingDraw: ['PSCD', 'PSD', 'PD', 'ClosingDraw'],
    closingAway: ['PSCA', 'PSA', 'PA', 'ClosingAway']
};

/**
 * Parsea un CSV de Football-Data a partidos históricos normalizados.
 * @param {string} text @param {{ division?: string, season?: string, leagueName?: string, competitionKey?: string }} [opts]
 */
function parseFootballDataCsv(text, opts = {}) {
    const rows = parseCsvText(text);
    if (rows.length < 2) return [];
    const header = rows[0].map(cell => String(cell).trim());
    const indexOf = names => {
        for (const name of names) {
            const idx = header.findIndex(h => h.toLowerCase() === String(name).toLowerCase());
            if (idx >= 0) return idx;
        }
        return -1;
    };
    const dateIdx = indexOf(['Date']);
    const homeIdx = indexOf(['HomeTeam', 'Home', 'Team 1']);
    const awayIdx = indexOf(['AwayTeam', 'Away', 'Team 2']);
    if (dateIdx < 0 || homeIdx < 0 || awayIdx < 0) return [];
    const colIdx = {};
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) colIdx[field] = indexOf(aliases);
    const competitionKey = opts.competitionKey
        || competitionKeyForDivision(opts.division || header[indexOf(['Div'])] || '', opts.leagueName || '');
    const season = opts.season ? String(opts.season) : null;
    const seasonIdx = indexOf(['Season']);
    const seasonDigits = season ? season.replace(/\D/g, '') : '';
    const seasonMatches = rawSeason => {
        if (!season || seasonIdx < 0) return true;
        const rowYears = String(rawSeason || '').split(/\D+/).filter(Boolean).map(part => {
            const year = Number(part);
            return year < 100 ? (year <= 49 ? 2000 + year : 1900 + year) : year;
        });
        if (!rowYears.length) return true;
        if (seasonDigits.length === 4) {
            const requestedYear = Number(seasonDigits);
            if (/^(19|20)/.test(seasonDigits)) return rowYears[0] === requestedYear;
            const startShort = Number(seasonDigits.slice(0, 2));
            const endShort = Number(seasonDigits.slice(2));
            return rowYears[0] % 100 === startShort
                && (rowYears.length < 2 || rowYears[1] % 100 === endShort);
        }
        return String(rawSeason || '').replace(/\D/g, '').includes(seasonDigits);
    };
    const out = [];
    for (const row of rows.slice(1)) {
        if (!seasonMatches(seasonIdx >= 0 ? row[seasonIdx] : null)) continue;
        const value = field => (colIdx[field] >= 0 ? row[colIdx[field]] : null);
        const match = normalizeHistoricalMatch({
            source: 'football-data',
            sourceMatchId: `${competitionKey}|${parseFootballDataDate(row[dateIdx]) || ''}|${row[homeIdx] || ''}|${row[awayIdx] || ''}`,
            competitionKey,
            leagueName: opts.leagueName || null,
            season: seasonIdx >= 0 && row[seasonIdx] ? String(row[seasonIdx]) : season,
            kickoffUtc: parseFootballDataDate(row[dateIdx]),
            homeTeam: String(row[homeIdx] || '').trim(),
            awayTeam: String(row[awayIdx] || '').trim(),
            homeGoals: value('homeGoals'),
            awayGoals: value('awayGoals'),
            shotsHome: value('shotsHome'),
            shotsAway: value('shotsAway'),
            sotHome: value('sotHome'),
            sotAway: value('sotAway'),
            openingHome: value('openingHome'),
            openingDraw: value('openingDraw'),
            openingAway: value('openingAway'),
            closingHome: value('closingHome'),
            closingDraw: value('closingDraw'),
            closingAway: value('closingAway')
        });
        if (match) out.push(match);
    }
    return out;
}

/**
 * Descarga un CSV. Explícito (script/job): lanza ante HTTP no-2xx para que el
 * operador vea el fallo; en NODE_TEST_CONTEXT sin fetchImpl inyectado no hay red.
 */
async function fetchFootballDataCsv(urlOrDivision, seasonOrOpts = null, maybeOpts = {}) {
    const opts = typeof seasonOrOpts === 'object' && seasonOrOpts !== null ? seasonOrOpts : maybeOpts;
    const url = String(urlOrDivision || '').startsWith('http')
        ? String(urlOrDivision)
        : footballDataUrl(urlOrDivision, typeof seasonOrOpts === 'string' ? seasonOrOpts : opts.season);
    if (!url) throw new Error('football-data: división/temporada inválida');
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (process.env.NODE_TEST_CONTEXT && !opts.fetchImpl) {
        throw new Error('football-data: red deshabilitada en contexto de tests');
    }
    const response = await fetchImpl(url, { signal: opts.signal || AbortSignal.timeout(20000) });
    if (!response?.ok) throw new Error(`football-data HTTP ${response?.status || 'no_response'}`);
    return response.text();
}

module.exports = {
    FOOTBALL_DATA_BASE,
    FOOTBALL_DATA_NEW_BASE,
    SEASON_DIVISION_TO_SLUG,
    NEW_DIVISION_TO_SLUG,
    DIVISION_ALIASES,
    DIVISION_TO_SLUG,
    normalizeDivisionCode,
    isNewDivision,
    footballDataUrl,
    competitionKeyForDivision,
    parseCsvText,
    parseFootballDataDate,
    parseFootballDataCsv,
    fetchFootballDataCsv
};
