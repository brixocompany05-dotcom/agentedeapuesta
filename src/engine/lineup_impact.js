// @ts-check
'use strict';

/**
 * lineup_impact.js — impacto acotado de alineaciones confirmadas y bajas (Fase 2).
 *
 * Cruza ausencias contra perfiles individuales (xG+xA, rating 365, importancia).
 * El ajuste total sobre cada λ está acotado a ±12%: perder a un suplente no
 * mueve el modelo y perder al goleador no lo rompe. Sin perfiles clave, el
 * módulo no inventa impacto (solo reporta el contexto).
 */

const { norm } = require('../providers/espn_matching');

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const round = (value, digits = 4) => {
    const n = finite(value);
    return n === null ? null : Number(n.toFixed(digits));
};

function positionGroup(position) {
    const text = norm(position || '');
    if (/^(gk|portero|arquero|goalkeeper|po)$/.test(text) || /portero|arquero|goalkeeper/.test(text)) return 'GK';
    if (/def|lat|zag|cb|lb|rb|lwb|rwb|centre back|full back/.test(text)) return 'DEF';
    if (/del|st|fw|striker|forward|wing|extremo|delantero/.test(text)) return 'FWD';
    return 'MID';
}

function playerName(player) {
    if (!player || typeof player !== 'object') return String(player || '');
    return String(
        player.name || player.nombre || player.playerName || player.displayName
        || player.athlete?.displayName || player.athlete?.fullName || ''
    );
}

function normalizeSquad(players) {
    return (Array.isArray(players) ? players : [])
        .map(player => {
            if (!player) return null;
            if (typeof player === 'string') return { name: player, position: '' };
            const name = playerName(player);
            if (!name) return null;
            return {
                name,
                id: player.id || player.playerId || player.athlete?.id || null,
                position: String(player.position || player.posicion || player.positionAbbreviation || ''),
                starter: Boolean(player.starter ?? player.isStarter ?? player.titular)
            };
        })
        .filter(Boolean);
}

function normalizeLineups(input = {}) {
    const home = input.home || {};
    const away = input.away || {};
    const side = raw => {
        const source = raw && typeof raw === 'object' ? raw : {};
        const starters = normalizeSquad(source.starters || source.titulares || source.startingXI || source.lineup || []);
        const bench = normalizeSquad(source.bench || source.suplentes || source.substitutes || []);
        const confirmed = Boolean(source.confirmed ?? (starters.length >= 9));
        return {
            confirmed,
            formation: String(source.formation || source.formacion || ''),
            starters,
            bench
        };
    };
    const injuriesRaw = Array.isArray(input.injuries) ? input.injuries : [];
    const injuries = injuriesRaw.map(item => {
        if (!item || typeof item !== 'object') return null;
        const sideValue = String(item.side || item.lado || '').toUpperCase();
        return {
            side: sideValue === 'AWAY' || sideValue === 'V' ? 'away' : sideValue === 'HOME' || sideValue === 'L' ? 'home' : sideValue.toLowerCase() || null,
            name: playerName(item),
            position: String(item.position || item.posicion || ''),
            status: String(item.status || item.estado || ''),
            reason: String(item.reason || item.type?.description || item.type || item.motivo || '')
        };
    }).filter(item => item && item.name);
    const unavailableNames = source => [
        ...(Array.isArray(source?.unavailable) ? source.unavailable : []),
        ...(Array.isArray(source?.ausencias) ? source.ausencias : [])
    ].map(item => (typeof item === 'string' ? item : playerName(item))).filter(Boolean);

    const homeSide = side(home);
    const awaySide = side(away);
    homeSide.unavailable = [...unavailableNames(home), ...injuries.filter(i => i.side === 'home').map(i => i.name)];
    awaySide.unavailable = [...unavailableNames(away), ...injuries.filter(i => i.side === 'away').map(i => i.name)];
    const anyConfirmed = homeSide.confirmed || awaySide.confirmed;
    const anyStarters = homeSide.starters.length || awaySide.starters.length;
    return {
        status: anyConfirmed ? 'confirmed' : anyStarters ? 'probable' : injuries.length ? 'injuries_only' : 'unavailable',
        home: homeSide,
        away: awaySide,
        injuries
    };
}

/**
 * Parser defensivo de alineaciones 365Scores (payload de partido o de alineaciones).
 * Acepta las formas conocidas sin inventar datos: si no hay once reconocible,
 * devuelve unavailable y el motor sigue con su prior normal.
 * @param {any} payload @param {{ homeCompId?: any, awayCompId?: any }} [ids]
 */
function extractLineups365(payload, ids = {}) {
    if (!payload || typeof payload !== 'object') return normalizeLineups({});
    const game = Array.isArray(payload.games) ? payload.games[0] : payload.game || payload;

    // Formato real /web/game/?gameId=: game.members llega como Array
    // [{ id, athleteId, name, shortName, competitorId }] (también se acepta el
    // diccionario plano id -> miembro). Se indexa por id y por athleteId.
    const membersDict = (() => {
        const raw = game?.members;
        if (Array.isArray(raw)) {
            const dict = {};
            for (const member of raw) {
                if (!member || typeof member !== 'object') continue;
                if (member.id !== null && member.id !== undefined) dict[String(member.id)] = member;
                if (member.athleteId !== null && member.athleteId !== undefined) dict[String(member.athleteId)] = member;
            }
            return dict;
        }
        return raw && typeof raw === 'object' ? raw : null;
    })();
    const realSide = competitor => {
        const lineups = competitor?.lineups;
        if (!lineups || !Array.isArray(lineups.members)) return null;
        const starters = [];
        const bench = [];
        const injuries = [];
        for (const member of lineups.members) {
            const memberId = member?.id ?? member?.memberId ?? member?.athleteId ?? null;
            const detail = (memberId !== null && membersDict?.[String(memberId)]) || member;
            const name = String(member?.name || detail?.name || detail?.shortName || '').trim();
            if (!name) continue;
            const position = String(
                member?.position?.name || detail?.position?.name
                || member?.positionName || detail?.positionName || ''
            );
            const status = Number(member?.status);
            if (status === 3 || /missing/i.test(String(member?.statusText || ''))) {
                injuries.push({
                    name,
                    position,
                    status: String(member?.statusText || 'Missing'),
                    reason: String(member?.injury?.reason || member?.injuryReason || member?.reason || detail?.injury?.reason || '')
                });
            } else if (status === 1) {
                starters.push({ name, position, starter: true });
            } else if (status === 2) {
                bench.push({ name, position, starter: false });
            }
        }
        return {
            confirmed: /confirm/i.test(String(lineups.status || '')),
            formation: String(lineups.formation || competitor?.formation || ''),
            starters,
            bench,
            injuries
        };
    };
    const realHome = realSide(game?.homeCompetitor);
    const realAway = realSide(game?.awayCompetitor);
    if (realHome || realAway) {
        const injuries = [
            ...(realHome?.injuries || []).map(item => ({ side: 'home', ...item })),
            ...(realAway?.injuries || []).map(item => ({ side: 'away', ...item }))
        ];
        return normalizeLineups({
            home: {
                confirmed: Boolean(realHome?.confirmed),
                formation: realHome?.formation || '',
                starters: realHome?.starters || [],
                bench: realHome?.bench || [],
                unavailable: (realHome?.injuries || []).map(item => item.name)
            },
            away: {
                confirmed: Boolean(realAway?.confirmed),
                formation: realAway?.formation || '',
                starters: realAway?.starters || [],
                bench: realAway?.bench || [],
                unavailable: (realAway?.injuries || []).map(item => item.name)
            },
            injuries
        });
    }
    const squads = game?.lineups || game?.lineup || payload?.lineups || null;
    const pickArray = (...candidates) => {
        for (const candidate of candidates) if (Array.isArray(candidate)) return candidate;
        return [];
    };
    const byCompetitor = (list, competitorId) => (Array.isArray(list) ? list : [])
        .filter(item => !competitorId || String(item.competitorId ?? item.teamId ?? competitorId) === String(competitorId));
    const mapPlayers = list => normalizeSquad(byCompetitor(list, null).map(item => ({
        name: playerName(item),
        position: item.position?.name || item.position || '',
        starter: item.starter ?? item.isStarter ?? item.inStartingXI ?? false
    })));
    let homePlayers;
    let awayPlayers;
    if (Array.isArray(squads?.home) || Array.isArray(squads?.away)) {
        homePlayers = mapPlayers(squads.home);
        awayPlayers = mapPlayers(squads.away);
    } else if (Array.isArray(squads)) {
        homePlayers = mapPlayers(byCompetitor(squads, ids.homeCompId));
        awayPlayers = mapPlayers(byCompetitor(squads, ids.awayCompId));
    } else {
        homePlayers = mapPlayers(game?.homeLineup?.players || game?.home?.lineup || []);
        awayPlayers = mapPlayers(game?.awayLineup?.players || game?.away?.lineup || []);
    }
    const injuries = pickArray(game?.injuries, game?.unavailablePlayers, payload?.injuries)
        .map(item => ({
            side: String(item.competitorId ?? '') === String(ids.awayCompId) ? 'away' : 'home',
            name: playerName(item),
            position: item.position?.name || item.position || '',
            status: item.status || item.type || ''
        }));
    return normalizeLineups({
        home: { starters: homePlayers.filter(p => p.starter), bench: homePlayers.filter(p => !p.starter) },
        away: { starters: awayPlayers.filter(p => p.starter), bench: awayPlayers.filter(p => !p.starter) },
        injuries
    });
}

function profileContribution(profile) {
    const xg = finite(profile.xg);
    const xa = finite(profile.xa);
    if (xg !== null || xa !== null) return Math.max(0, (xg || 0) + (xa || 0));
    return null;
}

function profilesForSide(profiles, side, team = {}) {
    const list = Array.isArray(profiles)
        ? profiles
        : side === 'home'
            ? (profiles?.home || profiles?.local || [])
            : (profiles?.away || profiles?.visita || profiles?.visitante || []);
    const teamName = norm(team.name || team.nombre || team.teamName || '');
    return (Array.isArray(list) ? list : [])
        .map(profile => {
            if (!profile || typeof profile !== 'object') return null;
            const name = playerName(profile);
            if (!name) return null;
            const profileTeam = norm(profile.teamName || profile.team || '');
            // Si el perfil trae equipo y no coincide (ni por id), no se mezcla.
            if (teamName && profileTeam && profileTeam !== teamName
                && !(profile.teamId && team.id && String(profile.teamId) === String(team.id))) {
                // Aun así se conserva si la lista ya viene separada por lado.
                if (Array.isArray(profiles)) return null;
            }
            return {
                name,
                position: String(profile.position || profile.posicion || ''),
                group: profile.group || positionGroup(profile.position || profile.posicion || ''),
                xg: finite(profile.xg),
                xa: finite(profile.xa),
                rating: finite(profile.rating),
                contributionShare: finite(profile.contributionShare ?? profile.contribution_share),
                importance: finite(profile.importance ?? profile.importancia),
                expectedStarter: Boolean(profile.expectedStarter ?? profile.expected_starter ?? profile.keyPlayer ?? profile.key_player),
                teamId: profile.teamId || profile.team_id || null
            };
        })
        .filter(Boolean);
}

function shareOf(profile, teamTotal) {
    if (profile.contributionShare !== null) return clamp(profile.contributionShare, 0, 1);
    const contrib = profileContribution(profile);
    if (contrib !== null && teamTotal > 0) return clamp(contrib / teamTotal, 0, 1);
    if (profile.importance !== null) return clamp(profile.importance, 0, 1);
    if (profile.group === 'GK') return 0.5;
    if (profile.group === 'FWD') return 0.2;
    if (profile.group === 'DEF') return 0.12;
    return 0.15;
}

/**
 * Evalúa el impacto de bajas confirmadas/probables sobre los multiplicadores λ.
 * @param {any} lineupInput @param {any} profiles @param {{ homeTeam?: any, awayTeam?: any, maxAdjustment?: number }} [options]
 */
function assessLineupImpact(lineupInput, profiles, options = {}) {
    const lineups = normalizeLineups(lineupInput || {});
    const sides = {
        home: profilesForSide(profiles, 'home', options.homeTeam || {}),
        away: profilesForSide(profiles, 'away', options.awayTeam || {})
    };
    const squadNames = side => new Set([
        ...lineups[side].starters.map(p => norm(p.name)),
        ...lineups[side].bench.map(p => norm(p.name))
    ]);
    const unavailableNames = side => new Set([
        ...lineups[side].unavailable.map(norm),
        ...lineups.injuries.filter(i => i.side === side).map(i => norm(i.name))
    ]);

    let ownHomeLoss = 0;
    let ownAwayLoss = 0;
    let oppHomeGain = 0;
    let oppAwayGain = 0;
    const keyAbsences = [];

    for (const side of ['home', 'away']) {
        const teamProfiles = sides[side];
        if (!teamProfiles.length) continue;
        const teamTotal = teamProfiles.reduce((sum, p) => sum + (profileContribution(p) || 0), 0);
        const inSquad = squadNames(side);
        const explicitlyOut = unavailableNames(side);
        const confirmed = lineups[side].confirmed;
        for (const profile of teamProfiles) {
            const key = norm(profile.name);
            const explicit = explicitlyOut.has(key);
            const missingFromConfirmed = confirmed && profile.expectedStarter && !inSquad.has(key);
            if (!explicit && !missingFromConfirmed) continue;
            const share = shareOf(profile, teamTotal);
            if (share < 0.03 && profile.group !== 'GK') continue;
            const confidence = explicit && !confirmed ? 0.8 : confirmed ? 1 : 0.5;
            let ownLoss = 0;
            let oppGain = 0;
            if (profile.group === 'FWD') ownLoss = share * 0.35;
            else if (profile.group === 'MID') { ownLoss = share * 0.18; oppGain = share * 0.08; }
            else if (profile.group === 'DEF') oppGain = share * 0.15;
            else if (profile.group === 'GK') oppGain = 0.03 + share * 0.12;
            ownLoss *= confidence;
            oppGain *= confidence;
            if (side === 'home') { ownHomeLoss += ownLoss; oppAwayGain += oppGain; }
            else { ownAwayLoss += ownLoss; oppHomeGain += oppGain; }
            keyAbsences.push({
                side,
                name: profile.name,
                position: profile.position || profile.group,
                group: profile.group,
                share: round(share, 4)
            });
        }
    }

    const cap = clamp(finite(options.maxAdjustment) ?? 0.12, 0, 0.25);
    const multiplierHome = clamp((1 - ownHomeLoss) * (1 + oppHomeGain), 1 - cap, 1 + cap);
    const multiplierAway = clamp((1 - ownAwayLoss) * (1 + oppAwayGain), 1 - cap, 1 + cap);
    const applied = keyAbsences.length > 0
        && (Math.abs(multiplierHome - 1) > 0.001 || Math.abs(multiplierAway - 1) > 0.001);
    const absenceText = keyAbsences.slice(0, 3).map(item => {
        const who = item.side === 'home' ? 'local' : 'visita';
        return `Baja clave ${who}: ${item.name}`;
    });
    const summaryParts = [];
    if (lineups.home.confirmed || lineups.away.confirmed) summaryParts.push('Once confirmado');
    else if (lineups.status === 'probable') summaryParts.push('Once probable');
    summaryParts.push(...absenceText);
    return {
        status: lineups.status,
        confirmed: Boolean(lineups.home.confirmed || lineups.away.confirmed),
        applied,
        multiplierHome: round(multiplierHome, 4),
        multiplierAway: round(multiplierAway, 4),
        keyAbsences,
        summary: summaryParts.length ? summaryParts.join(' · ') : null,
        lineups
    };
}

module.exports = {
    assessLineupImpact,
    extractLineups365,
    normalizeLineups,
    positionGroup
};
