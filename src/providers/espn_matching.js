// @ts-check
'use strict';

/**
 * Utilidades puras de normalización de nombres, emparejamiento de equipos,
 * clasificación de ligas, parseo de minutos y resumen de incidencias para ESPN.
 */

const PREFIJOS_GENERICOS = new Set([
    'fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'deportivo',
    'atletico', 'real', 'sporting', 'united', 'city', 'inter', 'nacional',
    'union', 'de', 'del', 'la', 'el', 'los', 'las', 'san', 'santa'
]);

/** @type {Record<string, string>} */
const ALIAS_EQUIPOS = {
    barca: 'barcelona',
    atleti: 'atletico',
    psg: 'paris saint germain',
    juve: 'juventus',
    spurs: 'tottenham',
    utd: 'united',
    man: 'manchester',
    manchester: 'manchester',
    sheff: 'sheffield',
    nott: 'nottingham',
    ein: 'eintracht',
    sg: 'saint germain',
    bayer: 'bayer leverkusen',
    bayern: 'bayern munich',
    wolves: 'wolverhampton',
    bilbao: 'athletic club'
};

/** Frases (ya normalizadas con norm()) que deben expandirse antes que por token. */
const ALIAS_FRASES_EQUIPOS = [
    ['man city', 'manchester city'],
    ['man united', 'manchester united'],
    ['man utd', 'manchester united'],
    ['m gladbach', 'borussia monchengladbach'],
    ['mgladbach', 'borussia monchengladbach'],
    ['borussia m gladbach', 'borussia monchengladbach'],
    ['monchengladbach', 'borussia monchengladbach'],
    ['nott m forest', 'nottingham forest'],
    ['nott forest', 'nottingham forest'],
    ['sheff united', 'sheffield united'],
    ['sheff utd', 'sheffield united'],
    ['ath madrid', 'atletico madrid'],
    ['ath bilbao', 'athletic club'],
    ['ein frankfurt', 'eintracht frankfurt'],
    ['paris sg', 'paris saint germain']
].sort((a, b) => b[0].length - a[0].length);

const PALABRAS_SOLO_SEGUIMIENTO = new Set([
    'por', 'que', 'porque', 'pq', 'como', 'queda', 'quedaria', 'va', 'iria', 'sera',
    'recomiendas', 'recomendarias', 'recomendaste', 'dices', 'dijiste', 'opinas', 'piensas',
    'ves', 'crees', 'explica', 'explicame', 'razon', 'razona', 'motivo', 'analiza', 'analizar',
    'detalle', 'mas', 'menos', 'esa', 'ese', 'esta', 'este', 'eso', 'jugada', 'apuesta',
    'pronostico', 'prediccion', 'partido', 'ambos', 'marcan', 'anotan', 'btts', 'gol', 'goles',
    'proximo', 'primero', 'segundo', 'otro', 'otra', 'over', 'under', 'primer', 'tiempo',
    'primera', 'mitad', '1t', '2t', 'descanso', 'final', 'ft', 'ht', 'riesgo', 'arriesgo',
    'arriesgar', 'arriesgado', 'seguro', 'segura', 'vale', 'pena', 'entrar', 'entro', 'le',
    'apuesto', 'apostar', 'meto', 'meter', 'cuota', 'cuotas', 'gana', 'ganara', 'empate',
    'local', 'visita', 'visitante', 'quien', 'cual', 'mete', 'anota', 'marca', 'habra', 'hay',
    'si', 'no', 'o', 'y', 'pero', 'entonces', 'oye', 'en', 'el', 'la', 'los', 'las', 'un', 'una',
    'de', 'del', 'al', 'a', 'para', 'con', 'sin', 'sobre', 'entre', 'mucho', 'poco', 'alta',
    'alto', 'bajo', 'medio', 'mejor', 'paso', 'espero', 'esperar', 'ahorita', 'ahora', 'hoy'
]);

function norm(t) {
    return String(t || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function tokensEquipo(nombre) {
    return norm(nombre)
        .split(' ')
        .filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));
}

function levenshtein(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 0; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const c = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + c);
        }
    }
    return dp[a.length][b.length];
}

function expandirAlias(t) {
    let expanded = norm(t);
    for (const [from, to] of ALIAS_FRASES_EQUIPOS) {
        expanded = expanded.replace(new RegExp(`(^| )${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?= |$)`, 'g'), `$1${to}`);
    }
    return expanded.split(' ')
        .flatMap(w => String(ALIAS_EQUIPOS[w] || w).split(' '))
        .filter(Boolean)
        .join(' ');
}

function coincideNombre(consulta, nombreEquipo) {
    const q = expandirAlias(consulta);
    const n = expandirAlias(nombreEquipo);
    if (!q || !n) return false;
    if (n === q || n.includes(q) || q.includes(n)) return true;

    const toksN = tokensEquipo(nombreEquipo);
    const toksQ = q.split(' ').filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));
    if (!toksN.length || !toksQ.length) return false;

    let hits = 0;
    for (const tq of toksQ) {
        if (toksN.some(tn => tn === tq || (tn.length >= 4 && tq.length >= 4 && levenshtein(tn, tq) <= 1))) {
            hits++;
        }
    }
    return hits > 0 && hits >= Math.min(toksQ.length, 1);
}

function parsearMinuto(estado) {
    if (!estado) return { minuto: 0, esTiempoAnadido: false };
    const s = String(estado).trim();
    if (/HT|Halftime|Descanso|Entretiempo/i.test(s)) return { minuto: 45, esTiempoAnadido: false };
    if (/AET|Pens|Penalt|Shootout/i.test(s)) return { minuto: 120, esTiempoAnadido: true, esPenales: true };
    if (/FT|Final/i.test(s)) return { minuto: 90, esTiempoAnadido: false };

    const anadido = s.match(/(\d+)\s*['’]?\s*\+\s*(\d+)/);
    if (anadido) {
        const base = Number(anadido[1]);
        const extra = Number(anadido[2]);
        return {
            minuto: base === 45 ? 45 : Math.min(base + extra, 99),
            esTiempoAnadido: base >= 90
        };
    }
    const m = s.match(/(\d+)/);
    return { minuto: m ? Number(m[1]) : 0, esTiempoAnadido: false };
}

function limpiarConsultaPartido(texto) {
    let s = norm(texto);
    for (let i = 0; i < 4; i++) {
        const prev = s;
        s = s.replace(/^(y|pero|entonces|oye|previa|antes del partido|hoy|ahora|analiza|analizar|dime|como va|como queda|quien gana|que opinas|que piensas|que ves|que apuesto|que apostar|apuesto|jugada|ticket|pronostico|prediccion|en vivo|partido|el partido|sobre|para|en|de|del|entre)\s+/g, '').trim();
        if (s === prev) break;
    }
    return s
        .replace(/\s+(?:ambos\s+(?:marcan|anotan)|btts|quien\s+gana|como\s+queda(?:\s+la\s+primera\s+mitad|\s+el\s+primer\s+tiempo|\s+1t)?|primera\s+mitad|primer\s+tiempo|1t|antes\s+del\s+partido|en\s+vivo|que\s+apuesto|que\s+apostar|proximo\s+gol|empate|jugada|ticket|ahora|hoy).*$/g, '')
        .trim();
}

function separarEquiposConsulta(texto) {
    const cleanSide = (s) => limpiarConsultaPartido(s)
        .replace(/\s+(?:ambos\s+(?:marcan|anotan)|btts|quien\s+gana|como\s+queda.*|primera\s+mitad|primer\s+tiempo|1t|en\s+vivo|hoy|ahora)\b.*$/g, '')
        .trim();

    const limpio = limpiarConsultaPartido(texto);
    const partes = limpio.split(/\s+(?:vs|v|contra)\s+|\s+-\s+/);
    if (partes.length === 2 && partes[0].trim() && partes[1].trim()) {
        return { equipoA: cleanSide(partes[0]), equipoB: cleanSide(partes[1]), esPar: true };
    }

    const nRaw = norm(texto);
    const mEntre = nRaw.match(/\bentre\s+([a-z0-9\s.'-]+?)\s+y\s+([a-z0-9\s.'-]+?)(?:\s+(?:hoy|ahora|en\s+vivo|antes\s+del\s+partido|quien\s+gana|ambos\s+marcan|btts|1t|primer\s+tiempo).*)?$/);
    if (mEntre) {
        const eqA = cleanSide(mEntre[1]);
        const eqB = cleanSide(mEntre[2]);
        if (eqA.length >= 2 && eqB.length >= 2 && !PALABRAS_SOLO_SEGUIMIENTO.has(eqA) && !PALABRAS_SOLO_SEGUIMIENTO.has(eqB)) {
            return { equipoA: eqA, equipoB: eqB, esPar: true };
        }
    }

    return { equipoA: limpio, equipoB: null, esPar: false };
}

function esConsultaSoloMercadoOSeguimiento(texto) {
    const { equipoA, esPar } = separarEquiposConsulta(texto);
    if (esPar) return false;
    if (!equipoA || equipoA.length < 3) return true;
    const tokens = equipoA.split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    return tokens.every(tok => PALABRAS_SOLO_SEGUIMIENTO.has(tok));
}

function etiquetaLigaVisible(ligaId, ligaNombre) {
    const raw = `${ligaId || ''} ${ligaNombre || ''}`;
    const base = ligaNombre || ligaId || 'Fútbol';
    if (/\bncaa\b/i.test(raw)) return /ncaa/i.test(base) ? base : `NCAA · ${base}`;
    if (/(?:^|\.)w(?:\.|$)|women|femenin|feminin|nwsl/i.test(raw)) {
        return /femenin/i.test(base) ? base : `Femenino · ${base}`;
    }
    if (/\bu21\b|\bu20\b|\bu19\b|sub-?2[01]/i.test(raw)) {
        return /u2[01]|sub/i.test(base) ? base : `Sub-21 · ${base}`;
    }
    return base;
}

function esLigaUniversitaria(ligaId, ligaNombre) {
    return /\bncaa\b/i.test(`${ligaId || ''} ${ligaNombre || ''}`);
}

/**
 * @param {any} ligaId
 * @param {any} ligaNombre
 * @param {any} [local]
 * @param {any} [visita]
 * @returns {boolean}
 */
function esCategoriaJuvenilOReserva(ligaId, ligaNombre, local = '', visita = '') {
    const loc = typeof local === 'object' ? (local?.nombre || '') : String(local || '');
    const vis = typeof visita === 'object' ? (visita?.nombre || '') : String(visita || '');
    const texto = `${ligaId || ''} ${ligaNombre || ''} ${loc} ${vis}`.toLowerCase();
    return /(?:^|[\s._\-\/(])(u1[5-9]|u2[0-3]|sub[-\s]?1[5-9]|sub[-\s]?2[0-3]|under[-\s]?1[5-9]|under[-\s]?2[0-3]|youth|juvenil(?:es)?|reserve[sd]?|reservas|premier league 2|pl2|jong)(?=$|[\s._\-\/)])/.test(texto);
}

/**
 * @param {any} info
 * @returns {string}
 */
function resumirIncidenciasVivas(info) {
    if (!info) return '';
    /** @type {string[]} */
    const partes = [];
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const cv = info.contextoVivo;
    if (cv && cv.disponible) {
        if (Array.isArray(cv.lesiones) && cv.lesiones.length) {
            const lista = cv.lesiones.slice(0, 2).map(l => {
                const quien = l.jugador ? `${l.jugador} (${l.equipo})` : l.equipo;
                const rol = l.esPortero ? ' [arquero]' : '';
                return `lesión ${quien}${rol}${l.min ? ` ${l.min}` : ''}`;
            });
            partes.push(...lista);
        }
        if (cv.porteroSalioL && !cv.lesionPorteroL) partes.push(`salió arquero de ${loc}`);
        if (cv.porteroSalioV && !cv.lesionPorteroV) partes.push(`salió arquero de ${vis}`);
        /** @type {string[]} */
        const palos = [];
        if (cv.palosL > 0) palos.push(`${loc} ${cv.palosL}`);
        if (cv.palosV > 0) palos.push(`${vis} ${cv.palosV}`);
        if (palos.length) partes.push(`tiros al palo (${palos.join(' · ')})`);
        /** @type {string[]} */
        const claras = [];
        if (cv.ocasionClaraL >= 2) claras.push(`${loc} ${cv.ocasionClaraL}`);
        if (cv.ocasionClaraV >= 2) claras.push(`${vis} ${cv.ocasionClaraV}`);
        if (claras.length) partes.push(`ocasiones muy claras (${claras.join(' · ')})`);
        if (cv.balanceCambiosL >= 1) partes.push(`cambios ofensivos ${loc}`);
        else if (cv.balanceCambiosL <= -1) partes.push(`cambios defensivos ${loc}`);
        if (cv.balanceCambiosV >= 1) partes.push(`cambios ofensivos ${vis}`);
        else if (cv.balanceCambiosV <= -1) partes.push(`cambios defensivos ${vis}`);
        if (cv.eventosRec10Total >= 3 && Math.abs((cv.sharePresionRec10L ?? 0.5) - 0.5) >= 0.22) {
            const empuja = cv.sharePresionRec10L > 0.5 ? loc : vis;
            partes.push(`presión reciente últimos 10 min de ${empuja}`);
        }
    }
    if (info.alineaciones?.disponible) {
        if (info.alineaciones.rotacionFuerteL) partes.push(`rotación fuerte ${loc} (${info.alineaciones.cambiosL} cambios)`);
        if (info.alineaciones.rotacionFuerteV) partes.push(`rotación fuerte ${vis} (${info.alineaciones.cambiosV} cambios)`);
    }
    if (info.eliminatoria?.esVuelta) {
        partes.push(info.eliminatoria.notaTexto ? `vuelta eliminatoria (${info.eliminatoria.notaTexto})` : 'partido de vuelta eliminatoria');
    } else if (info.eliminatoria?.esAmistoso && (info.minuto || 0) >= 45) {
        partes.push('amistoso 2T (rotación alta)');
    }
    return partes.join(' · ');
}

module.exports = {
    PREFIJOS_GENERICOS,
    ALIAS_EQUIPOS,
    PALABRAS_SOLO_SEGUIMIENTO,
    norm,
    tokensEquipo,
    levenshtein,
    expandirAlias,
    coincideNombre,
    parsearMinuto,
    limpiarConsultaPartido,
    separarEquiposConsulta,
    esConsultaSoloMercadoOSeguimiento,
    etiquetaLigaVisible,
    esLigaUniversitaria,
    esCategoriaJuvenilOReserva,
    resumirIncidenciasVivas
};
