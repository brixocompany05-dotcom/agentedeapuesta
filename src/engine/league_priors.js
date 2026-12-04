// @ts-check
'use strict';

/**
 * Priors empíricos calibrados por familia de competencia:
 * - leagueRate: goles esperados por equipo por partido (total / 2)
 * - homeShare: proporción real de goles del equipo local (~0.505 en sede neutral, ~0.575 en Sudamérica)
 * - rho: correlación de marcadores bajos Dixon-Coles (negativo aumenta 0-0 / 1-1 en ligas tácticas)
 * - cov: covarianza de ritmo compartido Bivariate Poisson (lambda3 = cov * min(lambdaH, lambdaA))
 */

/**
 * @typedef {Object} LeaguePrior
 * @property {string} profile
 * @property {number} leagueRate
 * @property {number} homeShare
 * @property {number} rho
 * @property {number} cov
 * @property {boolean} neutral
 */

/** @type {LeaguePrior} */
const DEFAULT_PRIOR = {
    profile: 'default',
    leagueRate: 1.35,
    homeShare: 0.548,
    rho: -0.10,
    cov: 0.04,
    neutral: false
};

/** @type {Record<string, Omit<LeaguePrior, 'profile' | 'neutral'>>} */
const LEAGUE_PROFILES = {
    // Ligas de ritmo muy alto / ofensivas
    'ger.1': { leagueRate: 1.56, homeShare: 0.544, rho: -0.075, cov: 0.05 },
    'ger.2': { leagueRate: 1.52, homeShare: 0.546, rho: -0.08, cov: 0.05 },
    'ned.1': { leagueRate: 1.55, homeShare: 0.546, rho: -0.075, cov: 0.05 },
    'sui.1': { leagueRate: 1.50, homeShare: 0.545, rho: -0.08, cov: 0.05 },
    'aut.1': { leagueRate: 1.48, homeShare: 0.545, rho: -0.08, cov: 0.05 },
    'bel.1': { leagueRate: 1.46, homeShare: 0.548, rho: -0.085, cov: 0.045 },
    'usa.1': { leagueRate: 1.46, homeShare: 0.570, rho: -0.08, cov: 0.05 },
    'aus.1': { leagueRate: 1.52, homeShare: 0.550, rho: -0.08, cov: 0.05 },

    // Top europeas equilibradas / tácticas
    'eng.1': { leagueRate: 1.44, homeShare: 0.546, rho: -0.095, cov: 0.045 },
    'eng.2': { leagueRate: 1.32, homeShare: 0.552, rho: -0.105, cov: 0.04 },
    'esp.1': { leagueRate: 1.30, homeShare: 0.554, rho: -0.11, cov: 0.038 },
    'esp.2': { leagueRate: 1.18, homeShare: 0.560, rho: -0.12, cov: 0.035 },
    'ita.1': { leagueRate: 1.32, homeShare: 0.546, rho: -0.11, cov: 0.038 },
    'ita.2': { leagueRate: 1.22, homeShare: 0.554, rho: -0.12, cov: 0.035 },
    'fra.1': { leagueRate: 1.35, homeShare: 0.548, rho: -0.105, cov: 0.04 },
    'fra.2': { leagueRate: 1.20, homeShare: 0.555, rho: -0.12, cov: 0.035 },
    'por.1': { leagueRate: 1.31, homeShare: 0.552, rho: -0.11, cov: 0.038 },
    'tur.1': { leagueRate: 1.42, homeShare: 0.558, rho: -0.09, cov: 0.045 },
    'sco.1': { leagueRate: 1.38, homeShare: 0.548, rho: -0.095, cov: 0.04 },

    // Sudamérica y Liga MX (localía más fuerte, partidos más cerrados)
    'arg.1': { leagueRate: 1.13, homeShare: 0.576, rho: -0.125, cov: 0.032 },
    'bra.1': { leagueRate: 1.23, homeShare: 0.578, rho: -0.115, cov: 0.035 },
    'bra.2': { leagueRate: 1.12, homeShare: 0.580, rho: -0.125, cov: 0.032 },
    'col.1': { leagueRate: 1.15, homeShare: 0.578, rho: -0.125, cov: 0.032 },
    'chi.1': { leagueRate: 1.28, homeShare: 0.568, rho: -0.11, cov: 0.038 },
    'per.1': { leagueRate: 1.25, homeShare: 0.582, rho: -0.115, cov: 0.035 },
    'ecu.1': { leagueRate: 1.24, homeShare: 0.580, rho: -0.115, cov: 0.035 },
    'uru.1': { leagueRate: 1.20, homeShare: 0.562, rho: -0.12, cov: 0.035 },
    'par.1': { leagueRate: 1.22, homeShare: 0.562, rho: -0.115, cov: 0.035 },
    'mex.1': { leagueRate: 1.38, homeShare: 0.566, rho: -0.095, cov: 0.042 },

    // Torneos internacionales de clubes (localía fuerte en CONMEBOL, más equilibrada en UEFA)
    'uefa.champions': { leagueRate: 1.48, homeShare: 0.544, rho: -0.09, cov: 0.045 },
    'uefa.europa': { leagueRate: 1.42, homeShare: 0.548, rho: -0.095, cov: 0.042 },
    'uefa.europa.conf': { leagueRate: 1.40, homeShare: 0.552, rho: -0.095, cov: 0.042 },
    'conmebol.libertadores': { leagueRate: 1.22, homeShare: 0.585, rho: -0.12, cov: 0.035 },
    'conmebol.sudamericana': { leagueRate: 1.20, homeShare: 0.580, rho: -0.12, cov: 0.035 },
    'concacaf.champions': { leagueRate: 1.36, homeShare: 0.572, rho: -0.10, cov: 0.04 }
};

const NEUTRAL_TOURNAMENT_PATTERN = /\b(fifa\.world|uefa\.euro|conmebol\.america|concacaf\.gold|caf\.nations|afc\.asian|olympic)\b/i;
const NEUTRAL_STAGE_PATTERN = /\b(super\s?cup|community\s+shield|trofeo\s+de\s+campeones|finalissima)\b/i;

/**
 * Resuelve los priors calibrados de la liga y detecta sedes neutrales.
 * @param {string|null|undefined} leagueSlug
 * @param {{ neutralVenue?: boolean, competitionName?: string|null }} [options]
 * @returns {LeaguePrior}
 */
function getLeaguePrior(leagueSlug, options = {}) {
    const slug = String(leagueSlug || '').trim().toLowerCase();
    const compName = String(options.competitionName || '').trim();
    const isNeutral = Boolean(options.neutralVenue)
        || NEUTRAL_TOURNAMENT_PATTERN.test(slug)
        || NEUTRAL_STAGE_PATTERN.test(compName);

    const matched = LEAGUE_PROFILES[slug] || null;
    if (matched) {
        return {
            profile: slug,
            ...matched,
            homeShare: isNeutral ? 0.505 : matched.homeShare,
            neutral: isNeutral
        };
    }

    // Fallback por prefijo de país/región cuando el slug es una copa o división secundaria
    if (/^(arg|bra|col|per|ecu|bol|ven)\./.test(slug)) {
        return {
            profile: 'south_america_default',
            leagueRate: 1.20,
            homeShare: isNeutral ? 0.505 : 0.575,
            rho: -0.12,
            cov: 0.035,
            neutral: isNeutral
        };
    }
    if (/^(ger|ned|aut|sui)\./.test(slug)) {
        return {
            profile: 'central_europe_open',
            leagueRate: 1.50,
            homeShare: isNeutral ? 0.505 : 0.545,
            rho: -0.08,
            cov: 0.048,
            neutral: isNeutral
        };
    }

    if (isNeutral) {
        return {
            profile: slug || 'neutral_tournament',
            leagueRate: 1.28,
            homeShare: 0.505,
            rho: -0.115,
            cov: 0.036,
            neutral: true
        };
    }

    return { ...DEFAULT_PRIOR };
}

module.exports = { getLeaguePrior, DEFAULT_PRIOR, LEAGUE_PROFILES };
