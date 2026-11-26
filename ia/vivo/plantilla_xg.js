'use strict';

/**
 * xG HISTÓRICO PRE-PARTIDO + IMPACTO REAL DE LESIONES (ESPN ROSTER — $0)
 * ======================================================================
 * Usa un único endpoint oficial y gratuito de ESPN (`/teams/{id}/roster`, caché 12h)
 * para obtener DOS señales profesionales clave para `/hoy` sin gastar API-Football:
 *
 *  1) xG histórico del equipo (xGF por tiros totales/al arco + xGA por atajadas y
 *     goles recibidos del arquero) -> detecta equipos con "suerte" inflada o
 *     ataques reprimidos antes de que el marcador lo refleje.
 *  2) Peso real de cada jugador (titularidades, % de goles+asistencias del equipo,
 *     arquero titular vs suplente) -> al cruzarlo con `/injuries` de API-Football,
 *     distingue la baja crítica de una estrella/arquero de 3 suplentes irrelevantes.
 */

const U = require('../util');

const cachePlantilla = new Map();
const TTL_PLANTILLA_MS = 12 * 60 * 60 * 1000; // 12 horas

function normNombreJugador(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function coincideJugador(nombreLesion, nombrePlantilla) {
    const a = normNombreJugador(nombreLesion);
    const b = normNombreJugador(nombrePlantilla);
    if (!a || !b) return false;
    if (a === b || a.includes(b) || b.includes(a)) return true;

    const tokA = a.split(' ').filter(Boolean);
    const tokB = b.split(' ').filter(Boolean);
    if (!tokA.length || !tokB.length) return false;

    const apA = tokA[tokA.length - 1];
    const apB = tokB[tokB.length - 1];
    // Apellido exacto >= 4 letras + inicial o coincidencia en otro token
    if (apA.length >= 4 && apA === apB) {
        if (tokA.length === 1 || tokB.length === 1) return true;
        if (tokA[0][0] === tokB[0][0]) return true;
    }
    // Al menos un apellido/nombre largo (>=5 letras) en común si ambos tienen inicial coincidente
    const setB = new Set(tokB.filter(t => t.length >= 5));
    const hits = tokA.filter(t => setB.has(t));
    if (hits.length >= 1 && (tokA[0][0] === tokB[0][0] || hits.length >= 2)) return true;
    return false;
}

function parsearPJDesdeRecord(recordSummary) {
    const m = String(recordSummary || '').match(/(\d+)\s*-\s*(\d+)\s*-\s*(\d+)/);
    if (!m) return 0;
    return Number(m[1]) + Number(m[2]) + Number(m[3]);
}

/**
 * Parsea la respuesta oficial de ESPN `/teams/{id}/roster` y calcula:
 *  - xGF / xGA históricos basados en volumen real de tiros al arco, fuera y atajadas GK
 *  - Ranking de importancia de cada jugador (ESTRELLA, ARQUERO_TITULAR, TITULAR, ROTACION, SUPLENTE)
 */
function parsearPlantillaXGESPN(jsonRoster) {
    const athletes = Array.isArray(jsonRoster?.athletes) ? jsonRoster.athletes : [];
    if (!athletes.length) return null;

    let totalShots = 0;
    let shotsOnTarget = 0;
    let totalGoals = 0;
    let gkSaves = 0;
    let gkGoalsConceded = 0;
    let maxApp = 0;

    const crudos = [];
    for (const a of athletes) {
        const map = {};
        for (const cat of (a?.statistics?.splits?.categories || [])) {
            for (const st of (cat?.stats || [])) {
                map[st.name] = Number(st.value) || 0;
            }
        }
        const app = map.appearances || 0;
        const subIns = map.subIns || 0;
        const titularidades = Math.max(0, app - subIns);
        const goals = map.totalGoals || 0;
        const assists = map.goalAssists || 0;
        const shots = map.totalShots || 0;
        const sot = map.shotsOnTarget || 0;
        const saves = map.saves || 0;
        const gc = map.goalsConceded || 0;
        const pos = String(a?.position?.abbreviation || '').toUpperCase();

        totalShots += shots;
        shotsOnTarget += sot;
        totalGoals += goals;
        if (pos === 'G') {
            gkSaves += saves;
            gkGoalsConceded += gc;
        }
        if (app > maxApp) maxApp = app;

        crudos.push({
            id: String(a?.id || ''),
            nombre: a?.displayName || a?.fullName || '',
            pos,
            app,
            subIns,
            titularidades,
            goals,
            assists,
            shots,
            sot,
            saves,
            gc
        });
    }

    const pjRec = parsearPJDesdeRecord(jsonRoster?.team?.recordSummary);
    const pj = Math.max(maxApp, pjRec);
    if (pj < 2) return null;

    const tirosFuera = Math.max(totalShots - shotsOnTarget, 0);
    const xGF = totalShots >= pj
        ? +((0.285 * shotsOnTarget + 0.048 * tirosFuera) / pj).toFixed(3)
        : null;
    const sotRecibidos = gkSaves + gkGoalsConceded;
    const xGA = sotRecibidos >= Math.max(3, pj)
        ? +((0.31 * sotRecibidos) / pj).toFixed(3)
        : null;
    const gfReal = +(totalGoals / pj).toFixed(3);
    const gcReal = sotRecibidos >= Math.max(3, pj) ? +(gkGoalsConceded / pj).toFixed(3) : null;
    const deltaAcabado = xGF !== null ? +(gfReal - xGF).toFixed(3) : null;
    const tasaAtajadasGK = sotRecibidos >= 10 ? +(gkSaves / sotRecibidos).toFixed(3) : null;
    const suertePortero = Boolean(
        tasaAtajadasGK !== null && tasaAtajadasGK >= 0.78 &&
        xGA !== null && gcReal !== null && (xGA - gcReal) >= 0.35
    );

    const jugadores = crudos.map(j => {
        const shareTitular = +(j.titularidades / Math.max(pj, 1)).toFixed(3);
        const golesMasAsist = +(j.goals + 0.7 * j.assists).toFixed(2);
        const contribGol = totalGoals >= 3
            ? +U.clamp(golesMasAsist / totalGoals, 0, 0.85).toFixed(3)
            : 0;
        const esArqueroTitular = j.pos === 'G' && shareTitular >= 0.50;
        const esEstrella = Boolean(
            j.pos !== 'G' && (
                ((j.goals >= 3 || golesMasAsist >= 4) && contribGol >= 0.20) ||
                (pj <= 6 && golesMasAsist >= 2.5 && contribGol >= 0.28)
            )
        );
        let rol = 'SUPLENTE';
        let peso = 0.05;
        if (esEstrella) { rol = 'ESTRELLA'; peso = 1.0; }
        else if (esArqueroTitular) { rol = 'ARQUERO_TITULAR'; peso = 0.90; }
        else if (shareTitular >= 0.50) { rol = 'TITULAR'; peso = 0.55; }
        else if (shareTitular >= 0.20 || (j.app / Math.max(pj, 1)) >= 0.45) { rol = 'ROTACION'; peso = 0.25; }

        return {
            ...j,
            shareTitular,
            golesMasAsist,
            contribGol,
            esArqueroTitular,
            esEstrella,
            rol,
            peso
        };
    });

    return {
        equipo: jsonRoster?.team?.displayName || '',
        pj,
        totalShots,
        shotsOnTarget,
        totalGoals,
        sotRecibidos,
        xGF,
        xGA,
        gfReal,
        gcReal,
        deltaAcabado,
        tasaAtajadasGK,
        suertePortero,
        jugadores
    };
}

function evaluarLadoLesiones(listaBajas = [], plantilla = null) {
    const bajas = Array.isArray(listaBajas) ? listaBajas : [];
    if (!bajas.length) {
        return {
            totalBajas: 0,
            titularesFuera: 0,
            defensasTitularesFuera: 0,
            pesoBajas: 0,
            impactoOfensivo: 0,
            estrellasFuera: [],
            arqueroTitularFuera: null,
            soloSuplentes: false,
            bajaCritica: false,
            factorAtaque: 1.0,
            factorDefensaRival: 1.0,
            detalle: []
        };
    }

    const jugadores = Array.isArray(plantilla?.jugadores) ? plantilla.jugadores : [];
    const tienePlantilla = jugadores.length > 0;
    let titularesFuera = 0;
    let defensasTitularesFuera = 0;
    let pesoBajas = 0;
    let impactoOfensivo = 0;
    const estrellasFuera = [];
    let arqueroTitularFuera = null;
    const detalle = [];

    for (const b of bajas) {
        const nom = b?.nombre || '';
        const match = tienePlantilla ? jugadores.find(j => coincideJugador(nom, j.nombre)) : null;
        if (match) {
            pesoBajas += match.peso;
            if (match.peso >= 0.55) {
                titularesFuera++;
                if (match.pos === 'D') defensasTitularesFuera++;
            }
            if (match.esEstrella) {
                estrellasFuera.push(match.nombre);
                impactoOfensivo += match.contribGol;
            } else if (match.peso >= 0.55 && match.contribGol > 0) {
                impactoOfensivo += match.contribGol * 0.75;
            }
            if (match.esArqueroTitular) arqueroTitularFuera = match.nombre;
            detalle.push({ nombre: match.nombre, rol: match.rol, peso: match.peso, contribGol: match.contribGol });
        } else {
            // Si no aparece en la plantilla (juvenil/no inscrito), asigna peso conservador bajo si hay plantilla,
            // o peso estándar si no había plantilla disponible
            const pFallback = tienePlantilla ? 0.15 : 0.45;
            pesoBajas += pFallback;
            detalle.push({ nombre: nom, rol: tienePlantilla ? 'NO_TITULAR' : 'SIN_DATO', peso: pFallback, contribGol: 0 });
        }
    }

    impactoOfensivo = +U.clamp(impactoOfensivo, 0, 0.48).toFixed(3);
    pesoBajas = +pesoBajas.toFixed(2);

    const soloSuplentes = Boolean(tienePlantilla && bajas.length >= 1 && titularesFuera === 0 && !estrellasFuera.length && !arqueroTitularFuera && pesoBajas < 0.70);
    const bajaCritica = Boolean(
        estrellasFuera.length >= 1 ||
        arqueroTitularFuera !== null ||
        titularesFuera >= 2 ||
        pesoBajas >= 1.35 ||
        (!tienePlantilla && bajas.length >= 3)
    );

    const factorAtaque = +U.clamp(
        1.0 - (0.36 * impactoOfensivo) - (0.04 * Math.max(0, titularesFuera - 1)),
        0.78,
        1.0
    ).toFixed(3);
    const factorDefensaRival = +U.clamp(
        1.0 + (arqueroTitularFuera ? 0.10 : 0) + (defensasTitularesFuera >= 2 ? 0.08 : (defensasTitularesFuera === 1 ? 0.03 : 0)),
        1.0,
        1.18
    ).toFixed(3);

    return {
        totalBajas: bajas.length,
        titularesFuera,
        defensasTitularesFuera,
        pesoBajas,
        impactoOfensivo,
        estrellasFuera,
        arqueroTitularFuera,
        soloSuplentes,
        bajaCritica,
        factorAtaque,
        factorDefensaRival,
        detalle
    };
}

/**
 * Cruza bajas confirmadas de API-Football (`/injuries`) contra la importancia real
 * de los jugadores en la plantilla ESPN de local y visitante.
 */
function evaluarImpactoLesiones(lesionesAF, plantillaL = null, plantillaV = null) {
    if (!lesionesAF) return null;
    const L = evaluarLadoLesiones(lesionesAF.bajasL, plantillaL);
    const V = evaluarLadoLesiones(lesionesAF.bajasV, plantillaV);
    return {
        L,
        V,
        bajaCriticaL: L.bajaCritica,
        bajaCriticaV: V.bajaCritica,
        soloSuplentesL: L.soloSuplentes,
        soloSuplentesV: V.soloSuplentes,
        faltaArqueroL: Boolean(L.arqueroTitularFuera),
        faltaArqueroV: Boolean(V.arqueroTitularFuera)
    };
}

/**
 * Cruza el XI confirmado de ESPN (`alineaciones.nombresTitularesL/V`) contra
 * las estrellas y arquero titular de la temporada (`plantillaL`/`plantillaV`)
 * para detectar bajas clave reales a $0 sin depender de ninguna API de lesiones.
 */
function detectarAusenciasClaveEnXI(alineaciones, plantillaL = null, plantillaV = null) {
    if (!alineaciones?.disponible) return null;
    const buscarFaltantes = (titularesXI, plantilla) => {
        if (!Array.isArray(titularesXI) || titularesXI.length < 9 || !Array.isArray(plantilla?.jugadores) || !plantilla.jugadores.length) {
            return [];
        }
        const clave = plantilla.jugadores.filter(j => j.esEstrella || j.esArqueroTitular);
        const faltan = [];
        for (const j of clave) {
            const estaEnXI = titularesXI.some(t => coincideJugador(t?.nombre || t, j.nombre));
            if (!estaEnXI) {
                faltan.push({ nombre: j.nombre, razon: j.esArqueroTitular ? 'Arquero titular fuera del XI' : 'Estrella fuera del XI' });
            }
        }
        return faltan;
    };

    const bajasL = buscarFaltantes(alineaciones.nombresTitularesL, plantillaL);
    const bajasV = buscarFaltantes(alineaciones.nombresTitularesV, plantillaV);
    if (!bajasL.length && !bajasV.length) return null;

    const impacto = evaluarImpactoLesiones({ bajasL, bajasV }, plantillaL, plantillaV);
    return impacto ? { ...impacto, origen: 'XI_ESPN' } : null;
}

/**
 * Descarga y cachea (12h) la plantilla y xG histórico de un equipo desde ESPN ($0).
 */
async function obtenerPlantillaXGESPN(ligaId, teamId, opts = {}) {
    if (process.env.NODE_TEST_CONTEXT && !opts.forzarEnTest) return null;
    const lid = String(ligaId || '').trim();
    const tid = String(teamId || '').trim();
    if (!lid || !tid || lid === 'soccer' || lid === 'all') return null;

    const clave = `${lid}:${tid}`;
    const cached = cachePlantilla.get(clave);
    if (cached && (Date.now() - cached.ts) < TTL_PLANTILLA_MS) return cached.data;

    try {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(lid)}/teams/${encodeURIComponent(tid)}/roster`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(5500) });
        if (!resp.ok) {
            cachePlantilla.set(clave, { ts: Date.now(), data: null });
            return null;
        }
        const json = await resp.json();
        const parsed = parsearPlantillaXGESPN(json);
        cachePlantilla.set(clave, { ts: Date.now(), data: parsed });
        return parsed;
    } catch (_) {
        return null;
    }
}

module.exports = {
    normNombreJugador,
    coincideJugador,
    parsearPlantillaXGESPN,
    evaluarImpactoLesiones,
    detectarAusenciasClaveEnXI,
    obtenerPlantillaXGESPN
};
