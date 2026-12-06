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

const DIVISION_TO_SLUG = {
    ENG: 'eng.1', SP1: 'esp.1', D1: 'ger.1', I1: 'ita.1', F1: 'fra.1',
    N1: 'ned.1', P1: 'por.1', B1: 'bel.1', T1: 'tur.1', SC0: 'sco.1',
    USA: 'usa.1', ARG: 'arg.1', BRA: 'bra.1', MEX: 'mex.1', RUS: 'rus.1',
    AUT: 'aut.1', SUI: 'sui.1', DEN: 'den.1', SWE: 'swe.1', NOR: 'nor.1',
    FIN: 'fin.1', JPN: 'jpn.1', KOR: 'kor.1', CHN: 'chn.1', IND: 'ind.1'
};

function footballDataUrl(division, season) {
    const div = String(division || '').trim().toUpperCase();
    const sea = String(season || '').trim();
    if (!div || !sea) return null;
    return `${FOOTBALL_DATA_BASE}/${encodeURIComponent(sea)}/${encodeURIComponent(div)}.csv`;
}

function competitionKeyForDivision(division, leagueName = '') {
    const div = String(division || '').trim().toUpperCase();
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
    closingHome: ['PSH', 'PH', 'PSC H', 'ClosingHome'],
    closingDraw: ['PSD', 'PD', 'ClosingDraw'],
    closingAway: ['PSA', 'PA', 'ClosingAway']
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
    const out = [];
    for (const row of rows.slice(1)) {
        const value = field => (colIdx[field] >= 0 ? row[colIdx[field]] : null);
        const match = normalizeHistoricalMatch({
            source: 'football-data',
            sourceMatchId: `${competitionKey}|${parseFootballDataDate(row[dateIdx]) || ''}|${row[homeIdx] || ''}|${row[awayIdx] || ''}`,
            competitionKey,
            leagueName: opts.leagueName || null,
            season,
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
    DIVISION_TO_SLUG,
    footballDataUrl,
    competitionKeyForDivision,
    parseCsvText,
    parseFootballDataDate,
    parseFootballDataCsv,
    fetchFootballDataCsv
};
