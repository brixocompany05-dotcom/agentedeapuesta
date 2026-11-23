'use strict';

/**
 * MOTOR EN VIVO GLOBAL (CUALQUIER LIGA / CUALQUIER EQUIPO)
 * ========================================================
 * 1) Descubre partidos EN VIVO vía ESPN (`soccer/all/scoreboard` + Search API).
 * 2) Estima fuerza real de cada equipo combinando parámetros MLE (cuando la liga
 *    está entrenada) + forma reciente real del equipo en ESPN (últimos 10 PJ).
 * 3) Ajusta tasas esperadas con telemetría real en cancha (tiros al arco, tiros
 *    totales, córners, posesión, tarjetas rojas, atajadas, minuto y marcador) y
 *    calcula una matriz Dixon-Coles exacta de goles restantes.
 * 4) Elige la jugada táctica más sólida (Ganador, Empate, Próximo Gol / Más Goles,
 *    Menos Goles, Doble Oportunidad o Sin Empate) o se abstiene ("NO APOSTAR /
 *    ESPERAR") si el partido es trampa, está cerrado o falta telemetría.
 * 5) La salida al usuario omite porcentajes y cuotas inventadas: solo entrega la
 *    jugada recomendada y el argumento táctico real.
 */

const U = require('./util');
const PARAM = require('./parametros');
const ODDS = require('./odds_feed');
const { fetchConTimeout } = require('../utilidades_red');

let AA = null;
try { AA = require('./auto_alimentacion'); } catch (e) { /* opcional para registro */ }
let CONOCIMIENTO = null;
try { CONOCIMIENTO = require('./conocimiento_vivo'); } catch (e) { /* opcional */ }
let MEMORIA_CASOS = null;
try { MEMORIA_CASOS = require('./memoria_casos'); } catch (e) { /* opcional */ }
let CALIBRADOR_VIVO = null;
try { CALIBRADOR_VIVO = require('./calibrador_vivo'); } catch (e) { /* opcional */ }

const ESPN_ALL_SCOREBOARD = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard';
const ESPN_ALL_SUMMARY = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/summary';
const ESPN_SEARCH = 'https://site.web.api.espn.com/apis/search/v2';

const DIV_POR_LIGA = {
    'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1'
};

const PREFIJOS_GENERICOS = new Set([
    'fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'deportivo',
    'atletico', 'real', 'sporting', 'united', 'city', 'inter', 'nacional',
    'union', 'de', 'del', 'la', 'el', 'los', 'las', 'san', 'santa'
]);

const cacheForma = new Map();
const TTL_FORMA_MS = 10 * 60 * 1000;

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

const ALIAS_EQUIPOS = {
    barca: 'barcelona',
    atleti: 'atletico',
    psg: 'paris saint germain',
    juve: 'juventus',
    spurs: 'tottenham',
    utd: 'united',
    manchester: 'manchester',
    bayer: 'bayer leverkusen',
    bayern: 'bayern munich',
    wolves: 'wolverhampton',
    bilbao: 'athletic club'
};

function expandirAlias(t) {
    return norm(t).split(' ').map(w => ALIAS_EQUIPOS[w] || w).join(' ');
}

function coincideNombre(consulta, nombreEquipo) {
    const q = expandirAlias(consulta);
    const n = norm(nombreEquipo);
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

function mapearEventoScoreboard(ev) {
    const comp = ev?.competitions?.[0];
    if (!comp) return null;
    const loc = comp.competitors?.find(c => c.homeAway === 'home');
    const vis = comp.competitors?.find(c => c.homeAway === 'away');
    if (!loc || !vis) return null;

    const state = ev.status?.type?.state || comp.status?.type?.state || '';
    const estadoDetalle = ev.status?.type?.detail || comp.status?.type?.detail || '';
    const esPenalesOFinal = /\b(AET-pens|FT-Pens|Pens|Penalties|Shootout|Final)\b/i.test(estadoDetalle);
    const esFinal = !!(ev.status?.type?.completed || comp.status?.type?.completed || state === 'post' || esPenalesOFinal);
    const esEnVivo = state === 'in' && !esFinal;
    const ligaId = ev.league?.slug || comp.league?.slug || ev.season?.slug || 'soccer';
    const ligaNombre = ev.league?.name || comp.league?.name || ev.season?.slug || 'Fútbol';

    const lsL = loc.linescores?.[0]?.value ?? loc.linescores?.[0]?.displayValue;
    const lsV = vis.linescores?.[0]?.value ?? vis.linescores?.[0]?.displayValue;
    const tieneHT = esFinal && lsL !== undefined && lsV !== undefined && Number.isFinite(Number(lsL)) && Number.isFinite(Number(lsV));

    return {
        id: String(ev.id),
        ligaId,
        ligaNombre,
        nombreEvento: ev.name || `${loc.team?.displayName} vs ${vis.team?.displayName}`,
        fecha: new Date(ev.date),
        estado: estadoDetalle,
        esEnVivo,
        esFinal,
        local: {
            id: loc.team?.id ? String(loc.team.id) : null,
            nombre: loc.team?.displayName || 'Local',
            goles: Number(loc.score?.value ?? loc.score ?? 0) || 0,
            golesHT: tieneHT ? Number(lsL) : null,
            rojas: Number(loc.redCards || 0) || 0
        },
        visitante: {
            id: vis.team?.id ? String(vis.team.id) : null,
            nombre: vis.team?.displayName || 'Visitante',
            goles: Number(vis.score?.value ?? vis.score ?? 0) || 0,
            golesHT: tieneHT ? Number(lsV) : null,
            rojas: Number(vis.redCards || 0) || 0
        }
    };
}

/**
 * Obtiene los partidos del día en TODAS las ligas disponibles en ESPN.
 * Por defecto devuelve solo los EN VIVO si `soloEnVivo=true`.
 */
async function obtenerPartidosGlobal({ soloEnVivo = false } = {}) {
    const res = await fetchConTimeout(ESPN_ALL_SCOREBOARD, {}, 12000);
    if (!res.ok) throw new Error(`ESPN scoreboard respondió HTTP ${res.status}`);
    const data = await res.json();
    const lista = [];
    const vistos = new Set();

    for (const ev of data.events || []) {
        const mapped = mapearEventoScoreboard(ev);
        if (!mapped || vistos.has(mapped.id)) continue;
        vistos.add(mapped.id);
        if (soloEnVivo && !mapped.esEnVivo) continue;
        lista.push(mapped);
    }
    return lista;
}

/**
 * Busca un partido en vivo vía ESPN Search API cuando no aparece en el scoreboard global
 * o cuando el usuario escribe un club específico de cualquier liga del mundo.
 */
const MAPA_BUSQUEDA_ESPN = {
    inter: 'internazionale',
    'inter milan': 'internazionale',
    milan: 'ac milan',
    barca: 'barcelona',
    madrid: 'real madrid',
    atleti: 'atletico madrid',
    psg: 'paris saint-germain',
    juve: 'juventus',
    spurs: 'tottenham hotspur',
    bayern: 'bayern munich',
    bayer: 'bayer leverkusen',
    city: 'manchester city',
    united: 'manchester united',
    wolves: 'wolverhampton',
    bilbao: 'athletic club'
};

async function buscarEquipoEnESPNSearch(nombreEquipo) {
    const qRaw = norm(nombreEquipo);
    if (!qRaw || qRaw.length < 2) return [];
    const q = MAPA_BUSQUEDA_ESPN[qRaw] || expandirAlias(qRaw);
    const pideFemOJuv = /\b(w|women|femen|fem|u17|u19|u20|u21|u23|sub)\b/i.test(qRaw);
    try {
        const url = `${ESPN_SEARCH}?query=${encodeURIComponent(q)}&type=team`;
        const res = await fetchConTimeout(url, {}, 9000);
        if (!res.ok) return [];
        const data = await res.json();
        const items = data.results?.[0]?.contents || [];
        return items
            .filter(c => c.sport === 'soccer')
            .map(c => ({
                id: String(c.uid?.split('~t:')[1] || c.id || ''),
                nombre: c.displayName || '',
                ligaSlug: c.defaultLeagueSlug || 'all',
                ligaNombre: c.subtitle || ''
            }))
            .filter(t => t.id)
            .sort((a, b) => {
                if (pideFemOJuv) return 0;
                const esSecA = /\b(women|wchampions|\.w\.|femen|u17|u19|u20|u21|u23|ii|b)\b/i.test(`${a.nombre} ${a.ligaSlug} ${a.ligaNombre}`) ? 1 : 0;
                const esSecB = /\b(women|wchampions|\.w\.|femen|u17|u19|u20|u21|u23|ii|b)\b/i.test(`${b.nombre} ${b.ligaSlug} ${b.ligaNombre}`) ? 1 : 0;
                return esSecA - esSecB;
            })
            .slice(0, 6);
    } catch (e) {
        return [];
    }
}

async function obtenerAgendaEquipoESPN(teamId) {
    if (!teamId) return [];
    try {
        const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/teams/${teamId}/schedule`;
        const res = await fetchConTimeout(url, {}, 9000);
        if (!res.ok) return [];
        const data = await res.json();
        return (data.events || []).map(mapearEventoScoreboard).filter(Boolean);
    } catch (e) {
        return [];
    }
}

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

/**
 * Busca el partido EN VIVO o programado pedido por el usuario en cualquier liga del mundo.
 * Devuelve:
 *   { encontrado, esEnVivo, esProgramado, partido, motivo }
 */
async function buscarPartidoEnVivoGlobal(texto) {
    if (esConsultaSoloMercadoOSeguimiento(texto)) {
        return { encontrado: false, esEnVivo: false, esProgramado: false, partido: null, motivo: 'Consulta de seguimiento sin nombre de equipo.' };
    }
    const { equipoA, equipoB, esPar } = separarEquiposConsulta(texto);
    if (!equipoA || equipoA.length < 3) return { encontrado: false, esEnVivo: false, esProgramado: false, partido: null, motivo: 'Consulta sin nombre de equipo.' };

    let todos = [];
    try {
        todos = await obtenerPartidosGlobal({ soloEnVivo: false });
    } catch (e) {
        todos = [];
    }

    const buscarEnLista = (lista, modo = 'vivos') => {
        let cand = lista;
        if (modo === 'vivos') cand = lista.filter(p => p.esEnVivo);
        else if (modo === 'programados') {
            cand = lista
                .filter(p => !p.esEnVivo && !p.esFinal)
                .sort((a, b) => (a.fecha instanceof Date ? a.fecha.getTime() : 0) - (b.fecha instanceof Date ? b.fecha.getTime() : 0));
        }
        if (esPar) {
            return cand.find(p =>
                (coincideNombre(equipoA, p.local.nombre) && coincideNombre(equipoB, p.visitante.nombre)) ||
                (coincideNombre(equipoB, p.local.nombre) && coincideNombre(equipoA, p.visitante.nombre))
            ) || null;
        }
        return cand.find(p => coincideNombre(equipoA, p.local.nombre) || coincideNombre(equipoA, p.visitante.nombre)) || null;
    };

    // 1. Primero buscar EN VIVO en scoreboard global
    const vivoGlobal = buscarEnLista(todos, 'vivos');
    if (vivoGlobal) return { encontrado: true, esEnVivo: true, esProgramado: false, partido: vivoGlobal };

    // 2. Fallback vía ESPN Search API (cualquier equipo/liga del mundo)
    const [equiposA, equiposB] = await Promise.all([
        buscarEquipoEnESPNSearch(equipoA),
        esPar && equipoB ? buscarEquipoEnESPNSearch(equipoB) : Promise.resolve([])
    ]);
    const candidatosAgenda = [];
    for (const eq of equiposA.slice(0, 2)) {
        const evs = await obtenerAgendaEquipoESPN(eq.id);
        for (const ev of evs) candidatosAgenda.push(ev);
    }
    if (esPar && !candidatosAgenda.some(e => e.esEnVivo)) {
        for (const eq of equiposB.slice(0, 2)) {
            const evs = await obtenerAgendaEquipoESPN(eq.id);
            for (const ev of evs) candidatosAgenda.push(ev);
        }
    }

    const vivoSearch = buscarEnLista(candidatosAgenda, 'vivos');
    if (vivoSearch) return { encontrado: true, esEnVivo: true, esProgramado: false, partido: vivoSearch };

    // 3. Buscar partido programado antes del pitazo inicial (scoreboard hoy o calendario cercano)
    const programado = buscarEnLista(todos, 'programados') || buscarEnLista(candidatosAgenda, 'programados');
    if (programado) {
        return {
            encontrado: true,
            esEnVivo: false,
            esProgramado: true,
            partido: programado,
            motivo: 'Partido programado antes del pitazo.'
        };
    }

    // 4. Si preguntó por un cruce explícito de 2 clubes encontrados en ESPN (ej. "Barcelona vs Madrid" o "entre Inter y Milan"),
    //    preferir el par que comparte la misma liga/país (ej. Internazionale ita.1 vs AC Milan ita.1 en vez de Inter Miami usa.1).
    if (esPar && equiposA.length && equiposB.length) {
        let parElegido = null;
        for (const a of equiposA) {
            for (const b of equiposB) {
                if (String(a.id) === String(b.id)) continue;
                if (a.ligaSlug && b.ligaSlug && a.ligaSlug !== 'all' && a.ligaSlug === b.ligaSlug) {
                    parElegido = [a, b];
                    break;
                }
            }
            if (parElegido) break;
        }
        if (!parElegido) {
            for (const a of equiposA) {
                for (const b of equiposB) {
                    if (String(a.id) !== String(b.id)) {
                        parElegido = [a, b];
                        break;
                    }
                }
                if (parElegido) break;
            }
        }
        if (parElegido) {
            const [eqA, eqB] = parElegido;
            return {
                encontrado: true,
                esEnVivo: false,
                esProgramado: true,
                partido: {
                    id: `PREVIA_${eqA.id}_${eqB.id}`,
                    ligaId: eqA.ligaSlug || eqB.ligaSlug || 'soccer',
                    ligaNombre: eqA.ligaNombre || eqB.ligaNombre || 'Previa Directa ESPN',
                    nombreEvento: `${eqA.nombre} vs ${eqB.nombre}`,
                    fecha: new Date(),
                    estado: 'Previa antes del partido',
                    esEnVivo: false,
                    esFinal: false,
                    esPreviaDirecta: true,
                    local: { id: eqA.id, nombre: eqA.nombre, goles: 0, rojas: 0 },
                    visitante: { id: eqB.id, nombre: eqB.nombre, goles: 0, rojas: 0 }
                },
                motivo: 'Previa directa antes del partido.'
            };
        }
    }

    // 5. Si no está programado ni vivo, verificar si finalizó recientemente
    const noVivo = buscarEnLista(todos, 'todos') || buscarEnLista(candidatosAgenda, 'todos');
    if (noVivo) {
        return {
            encontrado: true,
            esEnVivo: false,
            esProgramado: false,
            partido: noVivo,
            motivo: noVivo.esFinal
                ? 'El partido ya finalizó.'
                : 'El partido aún no ha comenzado.'
        };
    }

    return {
        encontrado: false,
        esEnVivo: false,
        esProgramado: false,
        partido: null,
        motivo: 'No encontré ningún partido para esos equipos en ESPN.'
    };
}

/**
 * Forma real reciente de un equipo desde su calendario oficial de ESPN (últimos 10 finalizados).
 * Incluye decaimiento temporal (semivida 60 días) y conteo de partidos reales.
 */
async function obtenerFormaEquipoESPN(teamId, limite = 10) {
    if (!teamId) return { pj: 0, gfMedio: null, gcMedio: null, victorias: 0, empates: 0, derrotas: 0 };
    const cached = cacheForma.get(teamId);
    if (cached && Date.now() - cached.ts < TTL_FORMA_MS) return cached.data;

    const eventos = await obtenerAgendaEquipoESPN(teamId);
    const ahora = Date.now();
    const todosFinalizados = eventos
        .filter(e => e.esFinal && e.fecha instanceof Date && !Number.isNaN(e.fecha.getTime()) && e.fecha.getTime() <= ahora)
        .sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
    const finalizados = todosFinalizados.slice(-limite);

    if (!finalizados.length) {
        const vacio = { pj: 0, gfMedio: null, gcMedio: null, victorias: 0, empates: 0, derrotas: 0 };
        cacheForma.set(teamId, { ts: Date.now(), data: vacio });
        return vacio;
    }

    let sumaW = 0, sumaGf = 0, sumaGc = 0;
    let victorias = 0, empates = 0, derrotas = 0;
    let cntBtts = 0, cntOver15 = 0, cntOver25 = 0, cntAnote = 0, cntArcoCero = 0;
    const halflifeMs = 60 * 86400000;

    for (const ev of finalizados) {
        const esLocal = String(ev.local.id) === String(teamId);
        const gf = esLocal ? ev.local.goles : ev.visitante.goles;
        const gc = esLocal ? ev.visitante.goles : ev.local.goles;
        const gfWins = gf > 4 ? 4 + (gf - 4) * 0.35 : gf;
        const gcWins = gc > 4 ? 4 + (gc - 4) * 0.35 : gc;
        const edad = Math.max(0, ahora - ev.fecha.getTime());
        const w = Math.pow(2, -edad / halflifeMs);
        sumaW += w;
        sumaGf += w * gfWins;
        sumaGc += w * gcWins;
        if (gf > gc) victorias++;
        else if (gf === gc) empates++;
        else derrotas++;
        if (gf > 0 && gc > 0) cntBtts++;
        if ((gf + gc) >= 2) cntOver15++;
        if ((gf + gc) >= 3) cntOver25++;
        if (gf > 0) cntAnote++;
        if (gc === 0) cntArcoCero++;
    }

    let ptsTemp = 0, gfTemp = 0, gcTemp = 0;
    const juegosCasa = [];
    const juegosFuera = [];
    const partidosTemporada = [];
    for (const ev of todosFinalizados) {
        const esLocal = String(ev.local.id) === String(teamId);
        const gf = esLocal ? ev.local.goles : ev.visitante.goles;
        const gc = esLocal ? ev.visitante.goles : ev.local.goles;
        ptsTemp += gf > gc ? 3 : (gf === gc ? 1 : 0);
        gfTemp += gf;
        gcTemp += gc;
        if (esLocal) juegosCasa.push({ gf, gc });
        else juegosFuera.push({ gf, gc });
        partidosTemporada.push({
            id: String(ev.id),
            fechaMs: ev.fecha.getTime(),
            localId: String(ev.local.id || ''),
            visitaId: String(ev.visitante.id || ''),
            localNombre: ev.local.nombre || '',
            visitaNombre: ev.visitante.nombre || '',
            gL: ev.local.goles,
            gV: ev.visitante.goles
        });
    }

    const calcSplit = (arr) => {
        const rec = arr.slice(-8);
        if (!rec.length) return { pj: 0, gf: null, gc: null };
        let sGf = 0, sGc = 0;
        for (const m of rec) {
            sGf += m.gf > 4 ? 4 + (m.gf - 4) * 0.35 : m.gf;
            sGc += m.gc > 4 ? 4 + (m.gc - 4) * 0.35 : m.gc;
        }
        return {
            pj: rec.length,
            gf: +(sGf / rec.length).toFixed(2),
            gc: +(sGc / rec.length).toFixed(2)
        };
    };
    const splitCasa = calcSplit(juegosCasa);
    const splitFuera = calcSplit(juegosFuera);
    const nFin = finalizados.length;
    const nTemp = Math.max(1, todosFinalizados.length);

    const res = {
        pj: nFin,
        gfMedio: +(sumaGf / Math.max(sumaW, 1e-6)).toFixed(2),
        gcMedio: +(sumaGc / Math.max(sumaW, 1e-6)).toFixed(2),
        victorias,
        empates,
        derrotas,
        pjCasa: splitCasa.pj,
        gfCasa: splitCasa.gf,
        gcCasa: splitCasa.gc,
        pjFuera: splitFuera.pj,
        gfFuera: splitFuera.gf,
        gcFuera: splitFuera.gc,
        tasaBtts: +(cntBtts / nFin).toFixed(2),
        tasaOver15: +(cntOver15 / nFin).toFixed(2),
        tasaOver25: +(cntOver25 / nFin).toFixed(2),
        tasaAnote: +(cntAnote / nFin).toFixed(2),
        tasaArcoCero: +(cntArcoCero / nFin).toFixed(2),
        pjTemporada: todosFinalizados.length,
        ppgTemporada: +(ptsTemp / nTemp).toFixed(2),
        dgMedioTemporada: +((gfTemp - gcTemp) / nTemp).toFixed(2),
        partidosTemporada: partidosTemporada.slice(-30),
        diasDescanso: (() => {
            const ult = finalizados[finalizados.length - 1];
            if (!ult?.fecha) return null;
            return +Math.max(0, (ahora - ult.fecha.getTime()) / 86400000).toFixed(1);
        })(),
        partidos14d: finalizados.filter(ev => (ahora - ev.fecha.getTime()) <= 14 * 86400000).length
    };
    res.fatigado = Boolean((res.diasDescanso !== null && res.diasDescanso <= 3.3) || res.partidos14d >= 4);
    cacheForma.set(teamId, { ts: Date.now(), data: res });
    return res;
}

function calcularH2HDesdeFormas(formaL, formaV, idL = null, idV = null, nombreL = '', nombreV = '') {
    const listaA = Array.isArray(formaL?.partidosTemporada) ? formaL.partidosTemporada : [];
    const listaB = Array.isArray(formaV?.partidosTemporada) ? formaV.partidosTemporada : [];
    const mapa = new Map();
    for (const p of [...listaA, ...listaB]) {
        if (p && p.id) mapa.set(String(p.id), p);
    }
    if (!mapa.size) return { total: 0, victoriasL: 0, empates: 0, victoriasV: 0, gfL: 0, gfV: 0, resumen: null };

    const esL = (id, nom) => (idL && id && String(id) === String(idL)) || (nombreL && nom && coincideNombre(nombreL, nom));
    const esV = (id, nom) => (idV && id && String(id) === String(idV)) || (nombreV && nom && coincideNombre(nombreV, nom));

    const cruces = [];
    for (const p of mapa.values()) {
        const lEsL = esL(p.localId, p.localNombre);
        const vEsV = esV(p.visitaId, p.visitaNombre);
        const lEsV = esV(p.localId, p.localNombre);
        const vEsL = esL(p.visitaId, p.visitaNombre);
        if ((lEsL && vEsV) || (lEsV && vEsL)) {
            const golesL = lEsL ? p.gL : p.gV;
            const golesV = lEsL ? p.gV : p.gL;
            cruces.push({ fechaMs: p.fechaMs || 0, golesL, golesV, marcadorTexto: `${p.localNombre} ${p.gL}-${p.gV} ${p.visitaNombre}` });
        }
    }
    if (!cruces.length) return { total: 0, victoriasL: 0, empates: 0, victoriasV: 0, gfL: 0, gfV: 0, resumen: null };

    cruces.sort((a, b) => a.fechaMs - b.fechaMs);
    let victoriasL = 0, empates = 0, victoriasV = 0, gfL = 0, gfV = 0;
    for (const c of cruces) {
        gfL += c.golesL;
        gfV += c.golesV;
        if (c.golesL > c.golesV) victoriasL++;
        else if (c.golesL === c.golesV) empates++;
        else victoriasV++;
    }
    const ult = cruces[cruces.length - 1];
    return {
        total: cruces.length,
        victoriasL,
        empates,
        victoriasV,
        gfL,
        gfV,
        ultimoMarcador: ult.marcadorTexto,
        resumen: `H2H temporada (${cruces.length}): ${victoriasL}G-${empates}E-${victoriasV}P (último: ${ult.marcadorTexto})`
    };
}

/**
 * Extrae contexto real en vivo desde el mismo payload ESPN `summary`:
 * - Lesiones en cancha (`Delay in match because of an injury ...`, sustituciones por lesión)
 * - Sustituciones y salida de portero (`rosters` `subbedOut` + `keyEvents` `Substitution`)
 * - Calidad real de remates desde `commentary` (ocasiones muy claras / área chica / palos vs tiros lejanos)
 */
function extraerContextoVivoESPN(data, nombreLocal = 'Local', nombreVisita = 'Visitante', minutoActual = 0) {
    const out = {
        disponible: false,
        tieneComentario: false,
        lesiones: [],
        lesionesL: 0,
        lesionesV: 0,
        lesionPorteroL: false,
        lesionPorteroV: false,
        lesionAtacanteL: false,
        lesionAtacanteV: false,
        porteroSalioL: false,
        porteroSalioV: false,
        lesionTempranaL: false,
        lesionTempranaV: false,
        cambiosL: 0,
        cambiosV: 0,
        cambiosOfensivosL: 0,
        cambiosOfensivosV: 0,
        cambiosDefensivosL: 0,
        cambiosDefensivosV: 0,
        balanceCambiosL: 0,
        balanceCambiosV: 0,
        ocasionClaraL: 0,
        ocasionClaraV: 0,
        tirosAreaL: 0,
        tirosAreaV: 0,
        tirosFueraAreaL: 0,
        tirosFueraAreaV: 0,
        palosL: 0,
        palosV: 0,
        penalErradoL: 0,
        penalErradoV: 0,
        presionRec10L: 0,
        presionRec10V: 0,
        eventosRec10Total: 0,
        sharePresionRec10L: 0.5
    };
    if (!data || typeof data !== 'object') return out;

    const esPosPortero = pos => /^(G|GK|POR)$/i.test(String(pos || '').trim());
    const esPosAtacante = pos => /^(F|FW|CF|ST|LW|RW|AM|AM-L|AM-R|AM-C|SS|LF|RF)$/i.test(String(pos || '').trim());
    const rolTacticoPos = (pos) => {
        const p = String(pos || '').trim().toUpperCase();
        if (!p) return null;
        if (/^(G|GK|POR)$/.test(p)) return 0;
        if (/^(D|DF|CB|LB|RB|WB|LWB|RWB|SW|CD|CD-L|CD-R|DL|DR|DC)$/.test(p)) return 1;
        if (/^(M|MF|CM|CDM|DM|LM|RM|MC|CM-L|CM-R|DM-L|DM-R)$/.test(p)) return 2;
        if (/^(AM|AM-L|AM-R|AM-C|LW|RW|F|FW|CF|ST|SS|LF|RF|CF-L|CF-R)$/.test(p)) return 3;
        return null;
    };

    const ladoDeEquipo = (equipoTxt) => {
        const s = String(equipoTxt || '').trim();
        if (!s) return null;
        if (coincideNombre(s, nombreLocal)) return 'L';
        if (coincideNombre(s, nombreVisita)) return 'V';
        return null;
    };

    // 1. Mapa de posiciones de jugadores y salidas desde rosters
    const posPorJugador = new Map();
    const rosters = Array.isArray(data.rosters) ? data.rosters : [];
    for (const r of rosters) {
        const lado = r?.homeAway === 'home' ? 'L' : (r?.homeAway === 'away' ? 'V' : null);
        if (!lado || !Array.isArray(r.roster)) continue;
        for (const p of r.roster) {
            const nom = p?.athlete?.displayName || '';
            const pos = p?.position?.abbreviation || '';
            if (nom) posPorJugador.set(norm(nom), { pos, lado, starter: Boolean(p.starter) });
            if (p.subbedOut && p.starter && esPosPortero(pos)) {
                if (lado === 'L') out.porteroSalioL = true;
                else out.porteroSalioV = true;
            }
        }
    }

    const registrarLesion = ({ min, lado, jugador, texto }) => {
        if (!lado) return;
        const jNorm = norm(jugador || '');
        const infoJ = jNorm ? posPorJugador.get(jNorm) : null;
        const pos = infoJ?.pos || '';
        const esPortero = esPosPortero(pos);
        const esAtacante = esPosAtacante(pos);
        const minNum = parsearMinuto(min).minuto;
        const dup = out.lesiones.some(x => x.lado === lado && (
            (jugador && x.jugador && norm(x.jugador) === jNorm) ||
            (Math.abs((x.minNum || 0) - minNum) <= 2 && !jugador)
        ));
        if (dup) return;
        out.lesiones.push({
            min: String(min || ''),
            minNum,
            lado,
            equipo: lado === 'L' ? nombreLocal : nombreVisita,
            jugador: jugador || null,
            posicion: pos || null,
            esPortero,
            esAtacante,
            texto: String(texto || '').slice(0, 140)
        });
        if (lado === 'L') {
            out.lesionesL++;
            if (esPortero) out.lesionPorteroL = true;
            if (esAtacante) out.lesionAtacanteL = true;
            if (minNum > 0 && minNum <= 42) out.lesionTempranaL = true;
        } else {
            out.lesionesV++;
            if (esPortero) out.lesionPorteroV = true;
            if (esAtacante) out.lesionAtacanteV = true;
            if (minNum > 0 && minNum <= 42) out.lesionTempranaV = true;
        }
    };

    // 2. Eventos clave: lesiones, sustituciones y cambios forzados tempranos
    const keyEvents = Array.isArray(data.keyEvents) ? data.keyEvents : [];
    for (const ev of keyEvents) {
        const tipo = String(ev?.type?.text || '');
        const txt = String(ev?.text || '');
        const min = ev?.clock?.displayValue || '';
        const minNum = parsearMinuto(min).minuto;
        const lado = ladoDeEquipo(ev?.team?.displayName) ||
            (txt.includes(`(${nombreLocal})`) ? 'L' : (txt.includes(`(${nombreVisita})`) ? 'V' : null));

        if (/substitution/i.test(tipo)) {
            if (lado === 'L') out.cambiosL++;
            else if (lado === 'V') out.cambiosV++;

            // Dirección táctica de la sustitución ("PlayerIn replaces PlayerOut")
            const mSubFull = txt.match(/\.\s*([^.]+?)\s+replaces\s+([^.(]+?)(?:\s+because of an injury|\.)/i) ||
                txt.match(/([^.,]+?)\s+replaces\s+([^.(]+?)(?:\s+because of an injury|\.)/i);
            const entro = mSubFull ? mSubFull[1].trim() : null;
            const salio = mSubFull ? mSubFull[2].trim() : null;
            if (entro && salio && lado) {
                const rIn = rolTacticoPos(posPorJugador.get(norm(entro))?.pos);
                const rOut = rolTacticoPos(posPorJugador.get(norm(salio))?.pos);
                if (rIn !== null && rOut !== null && rIn > 0 && rOut > 0) {
                    if (rIn > rOut) {
                        if (lado === 'L') out.cambiosOfensivosL++;
                        else out.cambiosOfensivosV++;
                    } else if (rIn < rOut) {
                        if (lado === 'L') out.cambiosDefensivosL++;
                        else out.cambiosDefensivosV++;
                    }
                }
            }
            if (/injur|lesion/i.test(txt)) {
                registrarLesion({ min, lado, jugador: salio, texto: txt });
            } else if (minNum > 0 && minNum <= 38 && salio && lado) {
                const infoSal = posPorJugador.get(norm(salio));
                if (infoSal?.starter) {
                    if (lado === 'L') out.lesionTempranaL = true;
                    else out.lesionTempranaV = true;
                    if (esPosPortero(infoSal.pos)) {
                        if (lado === 'L') out.porteroSalioL = true;
                        else out.porteroSalioV = true;
                    }
                }
            }
        } else if (/injur|lesion/i.test(txt)) {
            const mInj = txt.match(/because of an injury\s+([^.(]+?)\s*\(/i) ||
                txt.match(/injury\s+to\s+([^.(]+?)\s*\(/i);
            const jug = mInj ? mInj[1].trim() : null;
            registrarLesion({ min, lado, jugador: jug, texto: txt });
        }
    }
    out.balanceCambiosL = out.cambiosOfensivosL - out.cambiosDefensivosL;
    out.balanceCambiosV = out.cambiosOfensivosV - out.cambiosDefensivosV;

    // 3. Comentario jugada a jugada: calidad real de remates + presión relativa de los últimos 10 minutos
    const commentary = Array.isArray(data.commentary) ? data.commentary : [];
    if (commentary.length > 0) {
        out.tieneComentario = true;
        let maxMinCom = Number(minutoActual) || 0;
        for (const c of commentary) {
            const mC = parsearMinuto(c?.time?.displayValue || '').minuto;
            if (mC > maxMinCom) maxMinCom = mC;
        }
        const ventanaDesde = Math.max(1, maxMinCom - 10);

        for (const c of commentary) {
            const txt = String(c?.text || '');
            if (!txt) continue;
            const min = c?.time?.displayValue || '';
            const mEv = parsearMinuto(min).minuto;
            const esReciente10 = maxMinCom >= 10 && mEv >= ventanaDesde && mEv <= maxMinCom + 2;

            // Identificar equipo ejecutor desde "(Team Name)"
            let lado = null;
            const mPar = txt.match(/\(([^()]{2,50})\)/);
            if (mPar) lado = ladoDeEquipo(mPar[1]);
            if (!lado) {
                if (txt.includes(nombreLocal) && !txt.includes(nombreVisita)) lado = 'L';
                else if (txt.includes(nombreVisita) && !txt.includes(nombreLocal)) lado = 'V';
            }

            if (/because of an injury/i.test(txt) && lado) {
                const mInj = txt.match(/because of an injury\s+([^.(]+?)\s*\(/i);
                registrarLesion({ min, lado, jugador: mInj ? mInj[1].trim() : null, texto: txt });
                continue;
            }

            if (!lado) continue;

            // Presión reciente en últimos 10 min (córners, tiros libres en campo rival y remates)
            if (esReciente10) {
                if (/\bcorner\b/i.test(txt)) {
                    // En ESPN: "Corner, <Equipo>. Conceded by <Jugador>." -> <Equipo> es quien gana el córner
                    if (lado === 'L') out.presionRec10L += 1.2;
                    else out.presionRec10V += 1.2;
                    out.eventosRec10Total++;
                } else if (/wins a free kick in the attacking half|wins a free kick on the (left|right) wing/i.test(txt)) {
                    if (lado === 'L') out.presionRec10L += 0.9;
                    else out.presionRec10V += 0.9;
                    out.eventosRec10Total++;
                }
            }

            const esRemate = /\b(attempt|goal!|hits the|woodwork|penalty saved|penalty missed|shot\b|header\b)\b/i.test(txt);
            if (!esRemate) continue;

            const esPalo = /\b(hits the (bar|left post|right post|crossbar)|woodwork|al palo|travesa[ñn]o)\b/i.test(txt);
            const esPenalErr = /\b(penalty saved|penalty missed|penal fallado|penal atajado)\b/i.test(txt);
            const esMuyClara = /\b(very close range|six yard box|six-yard box|close range)\b/i.test(txt);
            const esArea = /\b(centre of the box|left side of the box|right side of the box|penalty spot|inside the box)\b/i.test(txt);
            const esFuera = /\b(outside the box|more than 35 yards|more than 40 yards|long range)\b/i.test(txt);

            if (esReciente10) {
                const pesoRec = (esPalo || esPenalErr || esMuyClara) ? 3.2 : (esArea ? 2.4 : 1.4);
                if (lado === 'L') out.presionRec10L += pesoRec;
                else out.presionRec10V += pesoRec;
                out.eventosRec10Total++;
            }

            if (esPalo) {
                if (lado === 'L') { out.palosL++; out.ocasionClaraL++; }
                else { out.palosV++; out.ocasionClaraV++; }
                continue;
            }
            if (esPenalErr) {
                if (lado === 'L') { out.penalErradoL++; out.ocasionClaraL++; }
                else { out.penalErradoV++; out.ocasionClaraV++; }
                continue;
            }
            if (esMuyClara) {
                if (lado === 'L') out.ocasionClaraL++;
                else out.ocasionClaraV++;
            } else if (esArea) {
                if (lado === 'L') out.tirosAreaL++;
                else out.tirosAreaV++;
            } else if (esFuera) {
                if (lado === 'L') out.tirosFueraAreaL++;
                else out.tirosFueraAreaV++;
            }
        }
        out.presionRec10L = +out.presionRec10L.toFixed(2);
        out.presionRec10V = +out.presionRec10V.toFixed(2);
        out.sharePresionRec10L = +((out.presionRec10L + 1.5) / (out.presionRec10L + out.presionRec10V + 3.0)).toFixed(4);
    }

    out.disponible = out.tieneComentario || out.lesiones.length > 0 || out.cambiosL > 0 || out.cambiosV > 0 || out.porteroSalioL || out.porteroSalioV;
    return out;
}

/**
 * Extrae contexto de eliminatoria ida/vuelta y marcador global (o amistoso)
 * desde `header.competitions[0].notes`, `leg`, `series` y nombre de liga.
 */
function extraerContextoEliminatoriaESPN(data, nombreLocal = 'Local', nombreVisita = 'Visitante', minuto = 0) {
    const out = {
        esVuelta: false,
        globalLocal: null,
        globalVisita: null,
        ventajaGlobalDecidida: false,
        esAmistoso: false,
        notaTexto: null
    };
    if (!data || typeof data !== 'object') return out;

    const comp = data.header?.competitions?.[0] || {};
    const ligaNombre = String(data.header?.league?.name || '');
    const ligaSlug = String(data.header?.league?.slug || '');
    const seasonNombre = String(data.header?.season?.name || '');
    const notas = Array.isArray(comp.notes) ? comp.notes.map(n => String(n?.headline || n?.text || '')).filter(Boolean) : [];
    const textoNotas = notas.join(' | ');
    const textoTodo = `${ligaNombre} ${ligaSlug} ${seasonNombre} ${textoNotas}`;

    out.esAmistoso = /\b(friendly|friendlies|amistoso|amistosos|club friendl)\b/i.test(textoTodo);
    out.esVuelta = Number(comp.leg) === 2 || /\b(2nd leg|second leg|leg 2|vuelta)\b/i.test(textoNotas);

    // 1. Intentar leer marcador global desde `comp.series`
    const seriesComps = Array.isArray(comp.series?.competitors) ? comp.series.competitors : [];
    if (seriesComps.length >= 2) {
        for (const sc of seriesComps) {
            const scNom = sc?.team?.displayName || sc?.displayName || '';
            const scoreNum = Number(sc?.aggregateScore ?? sc?.score);
            if (!Number.isFinite(scoreNum)) continue;
            if (coincideNombre(scNom, nombreLocal)) out.globalLocal = scoreNum;
            else if (coincideNombre(scNom, nombreVisita)) out.globalVisita = scoreNum;
        }
    }

    // 2. Fallback: parsear texto tipo "Team A leads 3-1 on aggregate" / "wins 4-1 on aggregate" / "tied 1-1 on aggregate"
    if ((out.globalLocal === null || out.globalVisita === null) && /aggregate|global/i.test(textoNotas)) {
        const mAgg = textoNotas.match(/([^|]+?)\s+(leads|wins|won|trails|tied|level)\s+(\d+)\s*[-–]\s*(\d+)\s+on\s+aggregate/i) ||
            textoNotas.match(/(\d+)\s*[-–]\s*(\d+)\s+(?:on\s+aggregate|en\s+el\s+global)/i);
        if (mAgg) {
            if (mAgg.length >= 5) {
                const eqMencionado = mAgg[1].trim();
                const verbo = mAgg[2].toLowerCase();
                const a = Number(mAgg[3]);
                const b = Number(mAgg[4]);
                const high = Math.max(a, b);
                const low = Math.min(a, b);
                if (verbo === 'tied' || verbo === 'level') {
                    out.globalLocal = a;
                    out.globalVisita = b;
                } else if (coincideNombre(eqMencionado, nombreLocal)) {
                    out.globalLocal = verbo === 'trails' ? low : high;
                    out.globalVisita = verbo === 'trails' ? high : low;
                } else if (coincideNombre(eqMencionado, nombreVisita)) {
                    out.globalVisita = verbo === 'trails' ? low : high;
                    out.globalLocal = verbo === 'trails' ? high : low;
                }
            } else if (mAgg.length >= 3) {
                out.globalLocal = Number(mAgg[1]);
                out.globalVisita = Number(mAgg[2]);
            }
        }
    }

    if (out.globalLocal !== null && out.globalVisita !== null) {
        out.esVuelta = true;
        const diffGlob = Math.abs(out.globalLocal - out.globalVisita);
        out.ventajaGlobalDecidida = diffGlob >= 3 || (diffGlob >= 2 && Number(minuto) >= 55);
        out.notaTexto = `global ${out.globalLocal}-${out.globalVisita}`;
    } else if (out.esVuelta && textoNotas) {
        out.notaTexto = textoNotas.slice(0, 80);
    }

    return out;
}

/**
 * Extrae estadísticas en vivo, marcador real, liga real y cuotas reales (si existen)
 * desde `soccer/all/summary?event=...`.
 */
async function obtenerResumenEnVivoESPN(eventId, opts = {}) {
    const url = `${ESPN_ALL_SUMMARY}?event=${encodeURIComponent(eventId)}`;
    const res = await fetchConTimeout(url, {}, 10000);
    if (!res.ok) throw new Error(`ESPN summary HTTP ${res.status}`);
    const data = await res.json();

    const comp = data.header?.competitions?.[0];
    const comps = comp?.competitors || [];
    const homeComp = comps.find(c => c.homeAway === 'home') || comps[0];
    const awayComp = comps.find(c => c.homeAway === 'away') || comps[1];

    const box = data.boxscore?.teams || [];
    const mapStats = (teamComp, fallbackIdx) => {
        const entry = box.find(b => String(b.team?.id) === String(teamComp?.id)) || box[fallbackIdx];
        const s = {};
        if (entry && Array.isArray(entry.statistics)) {
            for (const item of entry.statistics) {
                s[item.name] = item.displayValue;
            }
        }
        return s;
    };

    const rawL = mapStats(homeComp, 0);
    const rawV = mapStats(awayComp, 1);

    const numStat = (obj, ...keys) => {
        for (const k of keys) {
            const v = U.num(obj?.[k]);
            if (v !== null) return v;
        }
        return null;
    };

    const extraerStatsEquipo = (raw, compTeam) => ({
        totalShots: numStat(raw, 'totalShots', 'shotsSummary') ?? 0,
        shotsOnTarget: numStat(raw, 'shotsOnTarget', 'sOnTarget') ?? 0,
        wonCorners: numStat(raw, 'wonCorners', 'cornerKicks') ?? 0,
        possessionPct: numStat(raw, 'possessionPct', 'possession'),
        saves: numStat(raw, 'saves') ?? 0,
        foulsCommitted: numStat(raw, 'foulsCommitted', 'fouls') ?? 0,
        yellowCards: numStat(raw, 'yellowCards') ?? 0,
        redCards: numStat(raw, 'redCards') ?? (Number(compTeam?.redCards || 0) || 0),
        blockedShots: numStat(raw, 'blockedShots') ?? 0,
        effectiveClearance: numStat(raw, 'effectiveClearance') ?? 0,
        interceptions: numStat(raw, 'interceptions') ?? 0,
        accurateCrosses: numStat(raw, 'accurateCrosses') ?? 0,
        totalCrosses: numStat(raw, 'totalCrosses') ?? 0,
        accuratePasses: numStat(raw, 'accuratePasses') ?? 0,
        totalPasses: numStat(raw, 'totalPasses') ?? 0
    });

    const statsL = extraerStatsEquipo(rawL, homeComp);
    const statsV = extraerStatsEquipo(rawV, awayComp);

    const statusObj = comp?.status || data.header?.status || {};
    const state = statusObj?.type?.state || '';
    const esFinal = !!(statusObj?.type?.completed || state === 'post');
    const esEnVivo = state === 'in' && !esFinal;
    const estadoDetalle = statusObj?.type?.detail || '';
    const { minuto, esTiempoAnadido } = parsearMinuto(estadoDetalle);

    // Detección honesta de telemetría: ESPN en ligas muy chicas o amistosos devuelve
    // boxscore vacío o todo en cero incluso avanzado el partido.
    const tieneCamposPos = statsL.possessionPct !== null && statsV.possessionPct !== null;
    if (statsL.possessionPct === null) statsL.possessionPct = 50;
    if (statsV.possessionPct === null) statsV.possessionPct = 50;

    const actividad = statsL.totalShots + statsV.totalShots +
        statsL.shotsOnTarget + statsV.shotsOnTarget +
        statsL.wonCorners + statsV.wonCorners +
        statsL.foulsCommitted + statsV.foulsCommitted;

    const telemetriaDisponible = box.length >= 2 && (actividad > 0 || (tieneCamposPos && minuto < 12));

    let cuotas = null;
    try { cuotas = ODDS.extraerCuotas(data, { eventId }); } catch (e) { cuotas = null; }

    const idLocal = homeComp?.id ? String(homeComp.id) : (homeComp?.team?.id ? String(homeComp.team.id) : null);
    const idVisita = awayComp?.id ? String(awayComp.id) : (awayComp?.team?.id ? String(awayComp.team.id) : null);
    const nombreLocal = homeComp?.team?.displayName || 'Local';
    const nombreVisita = awayComp?.team?.displayName || 'Visitante';
    const ligaSlug = data.header?.league?.slug || 'soccer';

    if ((!cuotas || !cuotas.H) && typeof ODDS.obtenerCuotasTheOddsAPI === 'function') {
        try {
            // Modo ahorro: en consultas automáticas/vivo solo lee caché gratis; solo gasta créditos en previa bajo demanda
            const soloCache = !opts?.usarTheOdds;
            const cAlt = await ODDS.obtenerCuotasTheOddsAPI(ligaSlug, nombreLocal, nombreVisita, { soloCache });
            if (cAlt) cuotas = cuotas ? { ...cAlt, ...cuotas, H: cuotas.H || cAlt.H, D: cuotas.D || cAlt.D, A: cuotas.A || cAlt.A, Over: cuotas.Over || cAlt.Over, Under: cuotas.Under || cAlt.Under, lineaTotales: cuotas.lineaTotales || cAlt.lineaTotales } : cAlt;
        } catch (e) {}
    }

    // Alineaciones confirmadas y detección de rotación fuerte (>= 5 cambios vs último XI)
    let alineaciones = null;
    try {
        const rosters = Array.isArray(data.rosters) ? data.rosters : [];
        const rHome = rosters.find(r => r.homeAway === 'home');
        const rAway = rosters.find(r => r.homeAway === 'away');
        const extTit = r => Array.isArray(r?.roster)
            ? r.roster.filter(p => p.starter).map(p => ({ nombre: p.athlete?.displayName || '', posicion: p.position?.abbreviation || '' })).filter(p => p.nombre)
            : [];
        const titL = extTit(rHome);
        const titV = extTit(rAway);
        if (titL.length >= 9 || titV.length >= 9) {
            const LE = require('../lineups_engine');
            const cL = titL.length >= 9 ? LE.calcularCambios(nombreLocal, titL) : { cambios: 0 };
            const cV = titV.length >= 9 ? LE.calcularCambios(nombreVisita, titV) : { cambios: 0 };
            if (!process.env.NODE_TEST_CONTEXT) {
                if (titL.length >= 9) LE.guardarAlineacion(nombreLocal, titL);
                if (titV.length >= 9) LE.guardarAlineacion(nombreVisita, titV);
            }
            alineaciones = {
                disponible: true,
                titularesL: titL.length,
                titularesV: titV.length,
                cambiosL: cL.cambios || 0,
                cambiosV: cV.cambios || 0,
                rotacionFuerteL: (cL.cambios || 0) >= 5,
                rotacionFuerteV: (cV.cambios || 0) >= 5,
                formacionL: rHome?.formation || '',
                formacionV: rAway?.formation || ''
            };
        }
    } catch (e) {}

    const buscarEnTabla = (teamId, teamName) => {
        const grupos = Array.isArray(data.standings?.groups) ? data.standings.groups : [];
        for (const g of grupos) {
            const entries = Array.isArray(g?.standings?.entries) ? g.standings.entries : [];
            const e = entries.find(x =>
                (teamId && String(x.team?.id) === String(teamId)) ||
                coincideNombre(x.team?.displayName || '', teamName)
            );
            if (e && Array.isArray(e.stats)) {
                const statVal = k => e.stats.find(s => s.name === k || s.abbreviation === k)?.displayValue ?? null;
                return {
                    rank: U.num(statVal('rank')),
                    points: U.num(statVal('points')),
                    gamesPlayed: U.num(statVal('gamesPlayed')),
                    wins: U.num(statVal('wins')),
                    ties: U.num(statVal('ties')),
                    losses: U.num(statVal('losses')),
                    diff: statVal('pointDifferential') || null
                };
            }
        }
        return null;
    };

    const extraerUltimos5 = (teamId, teamName) => {
        const arr = Array.isArray(data.lastFiveGames) ? data.lastFiveGames : [];
        const bloque = arr.find(b =>
            (teamId && String(b.team?.id) === String(teamId)) ||
            coincideNombre(b.team?.displayName || '', teamName)
        );
        const evs = Array.isArray(bloque?.events) ? bloque.events.slice(0, 5) : [];
        if (!evs.length) return null;
        const mapaRes = { W: 'G', D: 'E', L: 'P' };
        const lista = evs.map(ev => ({
            rival: ev.opponent?.shortDisplayName || ev.opponent?.displayName || 'Rival',
            score: ev.score || `${ev.homeTeamScore ?? ''}-${ev.awayTeamScore ?? ''}`,
            res: mapaRes[String(ev.gameResult || '').toUpperCase()] || ev.gameResult || ''
        }));
        return { racha: lista.map(x => x.res).filter(Boolean).join('-'), lista };
    };

    const contextoVivo = extraerContextoVivoESPN(data, nombreLocal, nombreVisita, minuto);
    const eliminatoria = extraerContextoEliminatoriaESPN(data, nombreLocal, nombreVisita, minuto);
    const calidadDatos = !telemetriaDisponible
        ? 'BAJA'
        : ((contextoVivo?.tieneComentario || alineaciones?.disponible) ? 'ALTA' : 'MEDIA');

    const eventosClave = Array.isArray(data.keyEvents)
        ? data.keyEvents
            .filter(ev => ev?.scoringPlay || /goal|red card|yellow card|penalty|var|substitution|delay/i.test(ev?.type?.text || '') || /injur|lesion/i.test(ev?.text || ''))
            .slice(-8)
            .map(ev => ({
                min: ev.clock?.displayValue || '',
                tipo: ev.type?.text || '',
                equipo: ev.team?.displayName || '',
                texto: String(ev.text || '').slice(0, 120),
                gol: !!ev.scoringPlay
            }))
        : [];

    return {
        partidoId: String(eventId),
        ligaId: data.header?.league?.slug || 'soccer',
        ligaNombre: data.header?.league?.name || 'Fútbol',
        estado: estadoDetalle,
        esEnVivo,
        esFinal,
        minuto,
        esTiempoAnadido,
        local: {
            id: idLocal,
            nombre: nombreLocal,
            goles: Number(homeComp?.score?.value ?? homeComp?.score ?? 0) || 0,
            rojas: statsL.redCards
        },
        visitante: {
            id: idVisita,
            nombre: nombreVisita,
            goles: Number(awayComp?.score?.value ?? awayComp?.score ?? 0) || 0,
            rojas: statsV.redCards
        },
        statsL,
        statsV,
        telemetriaDisponible,
        calidadDatos,
        cuotas,
        alineaciones,
        contextoVivo,
        eliminatoria,
        tabla: {
            local: buscarEnTabla(idLocal, nombreLocal),
            visita: buscarEnTabla(idVisita, nombreVisita)
        },
        ultimos5: {
            local: extraerUltimos5(idLocal, nombreLocal),
            visita: extraerUltimos5(idVisita, nombreVisita)
        },
        eventosClave
    };
}

function emparejarMLE(nombre, att, def) {
    const objetivo = norm(nombre);
    const nombres = new Set([...Object.keys(att || {}), ...Object.keys(def || {})]);
    for (const n of nombres) if (norm(n) === objetivo) return n;
    const tokO = new Set(tokensEquipo(nombre));
    let mejor = null, mejorScore = 0;
    for (const n of nombres) {
        const tokN = new Set(tokensEquipo(n));
        let inter = 0;
        for (const t of tokO) if (tokN.has(t)) inter++;
        const s = inter / Math.max(1, Math.min(tokO.size, tokN.size));
        if (s > mejorScore) { mejorScore = s; mejor = n; }
    }
    return mejorScore >= 0.5 ? mejor : null;
}

/**
 * Resuelve la fracción de reparto de ataque (share in [0.15, 0.85]) para que la
 * matriz Dixon-Coles reproduzca la relación P(L)/P(V) implícita del mercado real.
 */
function shareDesdeCuotasMercado(cuotas, lambdaTotal, rho) {
    if (!cuotas || !(cuotas.H > 1.01 && cuotas.D > 1.01 && cuotas.A > 1.01)) return null;
    const invH = 1 / cuotas.H, invD = 1 / cuotas.D, invA = 1 / cuotas.A;
    const sum = invH + invD + invA;
    if (!(sum > 0)) return null;
    const pHmkt = invH / sum;
    const pAmkt = invA / sum;
    const targetRatio = pHmkt / Math.max(pHmkt + pAmkt, 1e-6);

    let lo = 0.15, hi = 0.85;
    for (let it = 0; it < 14; it++) {
        const mid = (lo + hi) / 2;
        const dc = U.matrizDixonColes(lambdaTotal * mid, lambdaTotal * (1 - mid), rho, 6);
        const pL = dc.p?.[0] ?? 0;
        const pV = dc.p?.[2] ?? 0;
        const r = pL / Math.max(pL + pV, 1e-6);
        if (r < targetRatio) lo = mid;
        else hi = mid;
    }
    const share = (lo + hi) / 2;
    return {
        lambdaMktL: U.clamp(lambdaTotal * share, 0.35, 3.2),
        lambdaMktV: U.clamp(lambdaTotal * (1 - share), 0.35, 3.2)
    };
}

/**
 * Estima lambdas base pre-partido combinando:
 *  - MLE histórico (cuando la liga está entre las 5 entrenadas)
 *  - Forma real reciente en ESPN con shrinkage fuerte
 *  - Ancla de mercado real (cuotas pre-partido ESPN) cuando exista, para no inflar
 *    equipos chicos que golean rivales débiles (ej: St. Martin vs El Salvador).
 */
function estimarFuerzaBase({ ligaId, local, visita, formaL, formaV, cuotas = null, tabla = null }) {
    const entrenado = PARAM.leerEntrenado();
    const div = DIV_POR_LIGA[ligaId] || ligaId;
    const ligaMLE = entrenado?.ligas?.[div] || null;
    const ligasTodas = Object.values(entrenado?.ligas || {}).filter(Boolean);

    const muGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.mu, Math.log(1.28)))) : Math.log(1.28);
    const homeGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.home, 0.14))) : 0.14;
    const rhoGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.rho, -0.04))) : -0.04;

    const mu = ligaMLE ? U.finito(ligaMLE.mu, muGlobal) : muGlobal;
    const home = ligaMLE ? U.finito(ligaMLE.home, homeGlobal) : homeGlobal;
    const rho = ligaMLE ? U.finito(ligaMLE.rho, rhoGlobal) : rhoGlobal;
    const mediaBaseGol = Math.exp(mu);

    let attL = 0, defL = 0, attV = 0, defV = 0;
    let usaMLE = false;

    if (ligaMLE) {
        const lc = emparejarMLE(local, ligaMLE.att, ligaMLE.def);
        const vc = emparejarMLE(visita, ligaMLE.att, ligaMLE.def);
        if (lc && vc) {
            attL = U.finito(ligaMLE.att[lc], 0);
            defL = U.finito(ligaMLE.def[lc], 0);
            attV = U.finito(ligaMLE.att[vc], 0);
            defV = U.finito(ligaMLE.def[vc], 0);
            usaMLE = true;
        }
    }

    // Shrinkage + Winsorizing sobre forma reciente + Split específico Local (Casa) vs Visitante (Fuera)
    const ajusteForma = (f, esLocal = true) => {
        if (!f || !f.pj) return { att: 0, def: 0, peso: 0 };
        const w = f.pj / (f.pj + 8);
        let gfRaw = Number(f.gfMedio) || mediaBaseGol;
        let gcRaw = Number(f.gcMedio) || mediaBaseGol;
        if (esLocal && (f.pjCasa || 0) >= 3 && Number.isFinite(f.gfCasa) && Number.isFinite(f.gcCasa)) {
            gfRaw = 0.65 * gfRaw + 0.35 * Number(f.gfCasa);
            gcRaw = 0.65 * gcRaw + 0.35 * Number(f.gcCasa);
        } else if (!esLocal && (f.pjFuera || 0) >= 3 && Number.isFinite(f.gfFuera) && Number.isFinite(f.gcFuera)) {
            gfRaw = 0.65 * gfRaw + 0.35 * Number(f.gfFuera);
            gcRaw = 0.65 * gcRaw + 0.35 * Number(f.gcFuera);
        }
        const gfEf = (f.pj >= 4 && gfRaw > 2.6) ? 2.6 + (gfRaw - 2.6) * 0.45 : gfRaw;
        const gcEf = (f.pj >= 4 && gcRaw > 2.6) ? 2.6 + (gcRaw - 2.6) * 0.45 : gcRaw;
        const att = w * Math.log(Math.max(gfEf, 0.35) / mediaBaseGol);
        const def = w * Math.log(mediaBaseGol / Math.max(gcEf, 0.35));
        return { att: U.clamp(att, -0.45, 0.45), def: U.clamp(def, -0.45, 0.45), peso: w };
    };

    const fL = ajusteForma(formaL, true);
    const fV = ajusteForma(formaV, false);

    if (usaMLE) {
        attL = 0.70 * attL + 0.30 * fL.att;
        defL = 0.70 * defL + 0.30 * fL.def;
        attV = 0.70 * attV + 0.30 * fV.att;
        defV = 0.70 * defV + 0.30 * fV.def;
    } else {
        attL = fL.att;
        defL = fL.def;
        attV = fV.att;
        defV = fV.def;
    }

    // Ajuste por Fuerza de Tabla / Rival (Strength of Schedule cuando hay clasificación o PPG de temporada completa)
    const rankL = Number(tabla?.local?.rank);
    const rankV = Number(tabla?.visita?.rank);
    if (Number.isFinite(rankL) && Number.isFinite(rankV) && rankL > 0 && rankV > 0) {
        const deltaTabla = U.clamp((rankV - rankL) / 30, -0.14, 0.14);
        attL += 0.55 * deltaTabla;
        defL += 0.45 * deltaTabla;
        attV -= 0.55 * deltaTabla;
        defV -= 0.45 * deltaTabla;
    } else if ((formaL?.pjTemporada || 0) >= 5 && (formaV?.pjTemporada || 0) >= 5 && Number.isFinite(formaL?.ppgTemporada) && Number.isFinite(formaV?.ppgTemporada)) {
        const deltaTemp = U.clamp(
            (formaL.ppgTemporada - formaV.ppgTemporada) / 14 +
            ((formaL.dgMedioTemporada || 0) - (formaV.dgMedioTemporada || 0)) / 24,
            -0.12, 0.12
        );
        attL += 0.55 * deltaTemp;
        defL += 0.45 * deltaTemp;
        attV -= 0.55 * deltaTemp;
        defV -= 0.45 * deltaTemp;
    }

    const h2h = calcularH2HDesdeFormas(formaL, formaV, null, null, local, visita);
    if (h2h.total >= 1 && h2h.victoriasL !== h2h.victoriasV) {
        const deltaH2H = U.clamp(((h2h.victoriasL - h2h.victoriasV) / (h2h.total + 2)) * 0.08, -0.05, 0.05);
        attL += 0.5 * deltaH2H;
        defL += 0.5 * deltaH2H;
        attV -= 0.5 * deltaH2H;
        defV -= 0.5 * deltaH2H;
    }

    let lambdaBaseL = U.clamp(Math.exp(mu + home + attL - defV), usaMLE ? 0.38 : 0.55, usaMLE ? 3.4 : 2.55);
    let lambdaBaseV = U.clamp(Math.exp(mu + attV - defL), usaMLE ? 0.38 : 0.55, usaMLE ? 3.4 : 2.55);

    const lambdaTotal = U.clamp(lambdaBaseL + lambdaBaseV, 1.85, 3.45);
    const mkt = shareDesdeCuotasMercado(cuotas, lambdaTotal, rho);
    if (mkt) {
        const wMkt = usaMLE ? 0.55 : 0.72;
        lambdaBaseL = U.clamp((1 - wMkt) * lambdaBaseL + wMkt * mkt.lambdaMktL, 0.38, 3.3);
        lambdaBaseV = U.clamp((1 - wMkt) * lambdaBaseV + wMkt * mkt.lambdaMktV, 0.38, 3.3);
    }

    const partes = [];
    if (usaMLE) partes.push('MLE histórico');
    if (mkt) partes.push('cuotas reales ESPN');
    if (formaL?.pj || formaV?.pj) partes.push(`forma ESPN (${formaL?.pj || 0} PJ vs ${formaV?.pj || 0} PJ)`);
    if (!partes.length) partes.push('prior neutral (sin histórico reciente)');

    return {
        lambdaBaseL: +lambdaBaseL.toFixed(3),
        lambdaBaseV: +lambdaBaseV.toFixed(3),
        rho: +rho.toFixed(4),
        origenFuerza: partes.join(' + ')
    };
}

/**
 * Núcleo matemático determinista EN VIVO:
 * Actualiza lambdas con telemetría real y calcula la distribución exacta
 * de goles restantes mediante matriz Dixon-Coles.
 */
function calcularEstadoEnVivo(ctx) {
    const min = U.clamp(Number(ctx.minuto) || 0, 0, 99);
    const g0L = Number(ctx.golesLocal) || 0;
    const g0V = Number(ctx.golesVisita) || 0;
    const sL = ctx.statsL || {};
    const sV = ctx.statsV || {};

    const sotL = Number(sL.shotsOnTarget) || 0;
    const sotV = Number(sV.shotsOnTarget) || 0;
    const shotsL = Number(sL.totalShots) || 0;
    const shotsV = Number(sV.totalShots) || 0;
    const corL = Number(sL.wonCorners) || 0;
    const corV = Number(sV.wonCorners) || 0;
    const posL = U.finito(sL.possessionPct, 50);
    const posV = U.finito(sV.possessionPct, 50);
    const savesL = Number(sL.saves) || 0;
    const savesV = Number(sV.saves) || 0;
    const rojasL = Number(ctx.rojasLocal ?? sL.redCards) || 0;
    const rojasV = Number(ctx.rojasVisita ?? sV.redCards) || 0;
    const ycL = Number(sL.yellowCards) || 0;
    const ycV = Number(sV.yellowCards) || 0;
    const blkL = Number(sL.blockedShots) || 0;
    const blkV = Number(sV.blockedShots) || 0;
    const clrL = Number(sL.effectiveClearance) || 0;
    const clrV = Number(sV.effectiveClearance) || 0;
    const acrL = Number(sL.accurateCrosses) || 0;
    const crsL = Number(sL.totalCrosses) || 0;
    const acrV = Number(sV.accurateCrosses) || 0;
    const crsV = Number(sV.totalCrosses) || 0;
    const pasAccL = Number(sL.accuratePasses) || 0;
    const pasTotL = Number(sL.totalPasses) || 0;
    const pasAccV = Number(sV.accuratePasses) || 0;
    const pasTotV = Number(sV.totalPasses) || 0;

    // Pesos calibrados walk-forward (si validadoWalkForward === true; si no, defaults base seguros)
    const pesosCal = (!process.env.NODE_TEST_CONTEXT && CALIBRADOR_VIVO && typeof CALIBRADOR_VIVO.obtenerPesosActivos === 'function')
        ? CALIBRADOR_VIVO.obtenerPesosActivos()
        : { pesoSot: 0.19, pesoNoArco: 0.05, pesoCorner: 0.035, kPrior: 0.45, factorRitmoGlobal: 1.0, factoresLiga: {} };
    const wSot = Number(pesosCal.pesoSot) || 0.19;
    const wNoArco = Number(pesosCal.pesoNoArco) || 0.05;
    const wCor = Number(pesosCal.pesoCorner) || 0.035;
    const kPriorCal = Number(pesosCal.kPrior) || 0.45;
    const fGlobalCal = Number(pesosCal.factorRitmoGlobal) || 1.0;
    const fLigaCal = (ctx.ligaId && pesosCal.factoresLiga?.[ctx.ligaId]) ? Number(pesosCal.factoresLiga[ctx.ligaId]) : 1.0;

    // Proxy de peligro real en cancha: descuenta parcialmente tiros bloqueados por la defensa rival
    // y, cuando hay comentario ESPN disponible, integra calidad real (ocasiones claras / área / palos vs tiros lejanos).
    const noArcoL = Math.max(shotsL - sotL, 0);
    const noArcoV = Math.max(shotsV - sotV, 0);
    const blkContraL = Math.min(blkV, noArcoL);
    const blkContraV = Math.min(blkL, noArcoV);
    const xgBoxL = wSot * sotL + wNoArco * Math.max(noArcoL - blkContraL, 0) + 0.02 * blkContraL + wCor * corL;
    const xgBoxV = wSot * sotV + wNoArco * Math.max(noArcoV - blkContraV, 0) + 0.02 * blkContraV + wCor * corV;

    const cv = ctx.contextoVivo || null;
    let xgVivoL = +xgBoxL.toFixed(2);
    let xgVivoV = +xgBoxV.toFixed(2);
    if (cv && cv.tieneComentario) {
        const remParsedL = (cv.ocasionClaraL || 0) + (cv.tirosAreaL || 0) + (cv.tirosFueraAreaL || 0);
        const remParsedV = (cv.ocasionClaraV || 0) + (cv.tirosAreaV || 0) + (cv.tirosFueraAreaV || 0);
        if (remParsedL >= 2) {
            const xgComL = 0.34 * (cv.ocasionClaraL || 0) + 0.14 * (cv.tirosAreaL || 0) + 0.03 * (cv.tirosFueraAreaL || 0) + wCor * corL;
            xgVivoL = +(0.50 * xgBoxL + 0.50 * xgComL).toFixed(2);
        }
        if (remParsedV >= 2) {
            const xgComV = 0.34 * (cv.ocasionClaraV || 0) + 0.14 * (cv.tirosAreaV || 0) + 0.03 * (cv.tirosFueraAreaV || 0) + wCor * corV;
            xgVivoV = +(0.50 * xgBoxV + 0.50 * xgComV).toFixed(2);
        }
    }

    const fracJugada = U.clamp(min / 90, 0.12, 1.0);
    const xgEspL = Math.max(ctx.lambdaBaseL * fracJugada, 0.18);
    const xgEspV = Math.max(ctx.lambdaBaseV * fracJugada, 0.18);

    // Prior bayesiano (kPrior calibrado o 0.45 xG) y rampa gradual: evita castigar a la mitad
    // a un equipo por tener 0 tiros en los primeros 14-20 minutos de partido.
    let multL = 1.0;
    let multV = 1.0;
    if (ctx.telemetriaDisponible && min >= 10) {
        const kPrior = kPriorCal;
        const pesoCancha = min < 20 ? 0.10 : U.clamp((min - 10) / 65, 0.10, 0.65);
        const ratioL = U.clamp((xgVivoL + kPrior) / (xgEspL + kPrior), 0.58, 1.65);
        const ratioV = U.clamp((xgVivoV + kPrior) / (xgEspV + kPrior), 0.58, 1.65);
        multL = (1 - pesoCancha) + pesoCancha * ratioL;
        multV = (1 - pesoCancha) + pesoCancha * ratioV;
    }

    const posesionEsterilL = ctx.telemetriaDisponible && min >= 28 && posL >= 62 && sotL <= 1;
    const posesionEsterilV = ctx.telemetriaDisponible && min >= 28 && posV >= 62 && sotV <= 1;
    if (posesionEsterilL) multL *= 0.80;
    if (posesionEsterilV) multV *= 0.80;

    // Muro defensivo rival: muchos despejes / bloqueos concediendo casi nada al arco o cero ocasiones claras
    const sinOcasionClaraL = !cv || !cv.tieneComentario || (Number(cv.ocasionClaraL) || 0) === 0;
    const sinOcasionClaraV = !cv || !cv.tieneComentario || (Number(cv.ocasionClaraV) || 0) === 0;
    const muroDefensivoContraL = ctx.telemetriaDisponible && min >= 30 && (
        (clrV >= 14 && sotL <= 2) ||
        (clrV >= 18 && sotL <= 3 && sinOcasionClaraL) ||
        (blkV >= 5 && clrV >= 6 && sotL <= 2 && shotsL >= 7)
    );
    const muroDefensivoContraV = ctx.telemetriaDisponible && min >= 30 && (
        (clrL >= 14 && sotV <= 2) ||
        (clrL >= 18 && sotV <= 3 && sinOcasionClaraV) ||
        (blkL >= 5 && clrL >= 6 && sotV <= 2 && shotsV >= 7)
    );
    if (muroDefensivoContraL) multL *= 0.85;
    if (muroDefensivoContraV) multV *= 0.85;

    // Volumen falso de tiros lejanos/bloqueados sin puntería real al arco
    const tirosSinPunteriaL = Boolean(ctx.telemetriaDisponible && shotsL >= 6 && sotL <= 2 && (sotL / Math.max(shotsL, 1)) < 0.28 && (blkV + (shotsL - sotL)) >= 5);
    const tirosSinPunteriaV = Boolean(ctx.telemetriaDisponible && shotsV >= 6 && sotV <= 2 && (sotV / Math.max(shotsV, 1)) < 0.28 && (blkL + (shotsV - sotV)) >= 5);
    if (tirosSinPunteriaL && g0L <= g0V) multL *= 0.88;
    if (tirosSinPunteriaV && g0V <= g0L) multV *= 0.88;

    if (rojasL > rojasV) {
        const d = rojasL - rojasV;
        multL *= Math.pow(0.62, d);
        multV *= Math.pow(1.35, d);
    } else if (rojasV > rojasL) {
        const d = rojasV - rojasL;
        multV *= Math.pow(0.62, d);
        multL *= Math.pow(1.35, d);
    }

    // Rotación fuerte confirmada en alineaciones (>= 5 cambios vs último XI), ahora aplicada también EN VIVO
    const al = ctx.alineaciones || null;
    if (al && al.disponible) {
        const wRot = min <= 45 ? 1.0 : U.clamp((85 - min) / 40, 0.25, 1.0);
        if (al.rotacionFuerteL && !al.rotacionFuerteV) multL *= (1 - 0.10 * wRot);
        else if (al.rotacionFuerteV && !al.rotacionFuerteL) multV *= (1 - 0.10 * wRot);
    }

    // Incidencias reales en cancha: lesión/salida de portero, lesión de atacante, dirección táctica de cambios y presión reciente 10'
    const balanceCambiosL = Number(cv?.balanceCambiosL) || 0;
    const balanceCambiosV = Number(cv?.balanceCambiosV) || 0;
    const presionRec10L = Number(cv?.presionRec10L) || 0;
    const presionRec10V = Number(cv?.presionRec10V) || 0;
    const sharePresionRec10L = Number.isFinite(Number(cv?.sharePresionRec10L)) ? Number(cv.sharePresionRec10L) : 0.5;
    const eventosRec10Total = Number(cv?.eventosRec10Total) || 0;

    if (cv && cv.disponible) {
        if (cv.porteroSalioL || cv.lesionPorteroL) multV *= 1.12;
        if (cv.porteroSalioV || cv.lesionPorteroV) multL *= 1.12;
        if (cv.lesionAtacanteL || cv.lesionTempranaL) multL *= 0.94;
        if (cv.lesionAtacanteV || cv.lesionTempranaV) multV *= 0.94;

        // Dirección táctica de cambios: meter delanteros por defensas sube ataque y abre atrás; meter defensas cierra
        if (balanceCambiosL !== 0) {
            multL *= U.clamp(1 + 0.035 * balanceCambiosL, 0.91, 1.10);
            multV *= U.clamp(1 + 0.015 * balanceCambiosL, 0.95, 1.05);
        }
        if (balanceCambiosV !== 0) {
            multV *= U.clamp(1 + 0.035 * balanceCambiosV, 0.91, 1.10);
            multL *= U.clamp(1 + 0.015 * balanceCambiosV, 0.95, 1.05);
        }

        // Presión relativa de los últimos 10 min (proporción real vs rival, nunca conteo aislado)
        if (eventosRec10Total >= 3) {
            const factorRecL = U.clamp(0.84 + 0.32 * sharePresionRec10L, 0.86, 1.14);
            const factorRecV = U.clamp(0.84 + 0.32 * (1 - sharePresionRec10L), 0.86, 1.14);
            multL *= factorRecL;
            multV *= factorRecV;
        }
    }

    // Desgaste defensivo continuo (amarillas + despejes altos + centros rivales en tramo final)
    const desgasteDefL = ctx.telemetriaDisponible && min >= 55
        ? U.clamp((ycL / 4) * 0.45 + (clrL / 22) * 0.35 + (crsV / 18) * 0.20, 0, 1)
        : 0;
    const desgasteDefV = ctx.telemetriaDisponible && min >= 55
        ? U.clamp((ycV / 4) * 0.45 + (clrV / 22) * 0.35 + (crsL / 18) * 0.20, 0, 1)
        : 0;
    if (desgasteDefL >= 0.65) multV *= (1 + 0.08 * (desgasteDefL - 0.50));
    if (desgasteDefV >= 0.65) multL *= (1 + 0.08 * (desgasteDefV - 0.50));

    // Fatiga real por calendario (días de descanso y congestión en 14 días, con mayor efecto en 2do tiempo)
    const fatL = Boolean(ctx.formaL?.fatigado || (Number.isFinite(Number(ctx.formaL?.diasDescanso)) && Number(ctx.formaL.diasDescanso) <= 3.3) || (Number(ctx.formaL?.partidos14d) >= 4));
    const fatV = Boolean(ctx.formaV?.fatigado || (Number.isFinite(Number(ctx.formaV?.diasDescanso)) && Number(ctx.formaV.diasDescanso) <= 3.3) || (Number(ctx.formaV?.partidos14d) >= 4));
    const descL = Boolean(Number.isFinite(Number(ctx.formaL?.diasDescanso)) && Number(ctx.formaL.diasDescanso) >= 5.5 && (Number(ctx.formaL?.partidos14d) || 0) <= 2);
    const descV = Boolean(Number.isFinite(Number(ctx.formaV?.diasDescanso)) && Number(ctx.formaV.diasDescanso) >= 5.5 && (Number(ctx.formaV?.partidos14d) || 0) <= 2);
    if (min >= 50) {
        const wFat = U.clamp((min - 45) / 45, 0.15, 1.0);
        if (fatL && descV) {
            multL *= (1 - 0.06 * wFat);
            multV *= (1 + 0.04 * wFat);
        } else if (fatV && descL) {
            multV *= (1 - 0.06 * wFat);
            multL *= (1 + 0.04 * wFat);
        }
    }

    // Contexto de eliminatoria ida/vuelta: si la serie global ya está decidida, baja la urgencia ofensiva
    const elim = ctx.eliminatoria || null;
    if (elim && elim.ventajaGlobalDecidida) {
        multL *= 0.88;
        multV *= 0.88;
    }

    // Momentum reciente (deltas de últimos ~8-20 min, no estadísticas viejas del 1er tiempo)
    const delta = ctx.delta;
    if (delta && delta.disponible && delta.deltaMin >= 6) {
        const dSotL = delta.deltaSotL || 0;
        const dSotV = delta.deltaSotV || 0;
        if (dSotL >= 2 && dSotV === 0) multL *= 1.09;
        if (dSotV >= 2 && dSotL === 0) multV *= 1.09;
        if (dSotL === 0 && delta.deltaMin >= 14 && dSotV >= 2) multL *= 0.90;
        if (dSotV === 0 && delta.deltaMin >= 14 && dSotL >= 2) multV *= 0.90;
    }

    // CAPA 1: Matriz de Estado del Partido (Game-State Markov / Efecto Guion)
    // Distingue el 1-0 donde el favorito va abajo y empuja (partido roto) vs el 1-0 donde el perdedor no reacciona (ventaja congelada).
    const diffGoles = g0L - g0V;
    const lamBaseRefL = Number(ctx.lambdaBaseL) || 1.35;
    const lamBaseRefV = Number(ctx.lambdaBaseV) || 1.15;
    let guionMarkov = 'NEUTRO';
    if (ctx.telemetriaDisponible && min >= 24 && Math.abs(diffGoles) === 1 && rojasL === rojasV) {
        const maxShotsPasivo = Math.max(4, Math.floor(min / 11));
        if (diffGoles === -1 && lamBaseRefL >= lamBaseRefV * 1.22 && (sotL >= sotV + 1 || shotsL >= shotsV + 3 || presionRec10L > presionRec10V)) {
            multL *= 1.10;
            multV *= 1.04;
            guionMarkov = 'FAVORITO_REMONTANDO';
        } else if (diffGoles === 1 && lamBaseRefV >= lamBaseRefL * 1.22 && (sotV >= sotL + 1 || shotsV >= shotsL + 3 || presionRec10V > presionRec10L)) {
            multV *= 1.10;
            multL *= 1.04;
            guionMarkov = 'FAVORITO_REMONTANDO';
        } else if (min >= 30 && diffGoles === 1 && sotV <= 1 && shotsV <= 3 && (sotL + sotV) <= 4 && shotsL <= 6 && (delta?.deltaSotV || 0) === 0 && presionRec10V <= 2) {
            multL *= 0.88;
            multV *= 0.84;
            guionMarkov = 'VENTAJA_CONGELADA';
        } else if (min >= 30 && diffGoles === -1 && sotL <= 1 && shotsL <= 3 && (sotL + sotV) <= 4 && shotsV <= 6 && (delta?.deltaSotL || 0) === 0 && presionRec10L <= 2) {
            multV *= 0.88;
            multL *= 0.84;
            guionMarkov = 'VENTAJA_CONGELADA';
        }
    }

    // CAPA 2: Proceso de Hawkes (Intensidad Auto-Excitada por Ráfagas de Peligro)
    const dSotHawkesL = Number(delta?.deltaSotL) || 0;
    const dSotHawkesV = Number(delta?.deltaSotV) || 0;
    const dCorHawkesL = Number(delta?.deltaCornersL) || 0;
    const dCorHawkesV = Number(delta?.deltaCornersV) || 0;
    const palosOcL = (Number(cv?.palosL) || 0) + (Number(cv?.ocasionClaraL) || 0);
    const palosOcV = (Number(cv?.palosV) || 0) + (Number(cv?.ocasionClaraV) || 0);
    const velSotL = min >= 10 ? (sotL / min) * 18 : 0;
    const velSotV = min >= 10 ? (sotV / min) * 18 : 0;
    const hawkesL = ctx.telemetriaDisponible
        ? +U.clamp(0.30 * dSotHawkesL + 0.12 * dCorHawkesL + 0.08 * presionRec10L + 0.24 * palosOcL + 0.18 * Math.max(0, velSotL - 1.0), 0, 1.5).toFixed(3)
        : 0;
    const hawkesV = ctx.telemetriaDisponible
        ? +U.clamp(0.30 * dSotHawkesV + 0.12 * dCorHawkesV + 0.08 * presionRec10V + 0.24 * palosOcV + 0.18 * Math.max(0, velSotV - 1.0), 0, 1.5).toFixed(3)
        : 0;
    const hawkesTotal = +(hawkesL + hawkesV).toFixed(3);
    if (hawkesL >= 0.60 && hawkesL >= hawkesV + 0.25) {
        multL *= U.clamp(1 + 0.08 * (hawkesL - 0.45), 1.0, 1.09);
    } else if (hawkesV >= 0.60 && hawkesV >= hawkesL + 0.25) {
        multV *= U.clamp(1 + 0.08 * (hawkesV - 0.45), 1.0, 1.09);
    }

    const aplicarCalVivo = Boolean(ctx.telemetriaDisponible && min >= 10);
    const fRitmoVivo = aplicarCalVivo ? (fGlobalCal * fLigaCal) : 1.0;
    const lambdaVivoL = U.clamp(ctx.lambdaBaseL * multL * fRitmoVivo, 0.20, 4.2);
    const lambdaVivoV = U.clamp(ctx.lambdaBaseV * multV * fRitmoVivo, 0.20, 4.2);

    // CAPA 3: Curva de Supervivencia de Weibull para el Tramo Final (65'-90'+)
    // En partidos cerrados (|gL-gV| <= 1) con volumen ofensivo vivo, la tasa de gol tardío + descuento no cae linealmente a cero.
    const remLineal = ctx.esTiempoAnadido
        ? 0.04
        : U.clamp((90 - min) / 90, 0.03, 1.0);
    const partidoAbiertoTardio = !ctx.esTiempoAnadido && min >= 65 && Math.abs(diffGoles) <= 1 && (
        (sotL + sotV) >= 4 || (g0L + g0V) >= 2 || hawkesTotal >= 0.45 || eventosRec10Total >= 3
    );
    const factorWeibullTardio = partidoAbiertoTardio
        ? +(1 + U.clamp(Math.pow((min - 65) / 25, 1.35) * 0.18, 0, 0.18)).toFixed(4)
        : 1.0;
    const rem = partidoAbiertoTardio
        ? U.clamp(remLineal * factorWeibullTardio, 0.03, 0.28)
        : remLineal;

    const lambdaRemL = U.clamp(lambdaVivoL * rem, 0.02, 4.0);
    const lambdaRemV = U.clamp(lambdaVivoV * rem, 0.02, 4.0);

    const MAX_G = 10;
    const pmfL = [Math.exp(-lambdaRemL)];
    const pmfV = [Math.exp(-lambdaRemV)];
    for (let k = 1; k <= MAX_G; k++) {
        pmfL.push(pmfL[k - 1] * lambdaRemL / k);
        pmfV.push(pmfV[k - 1] * lambdaRemV / k);
    }

    let pL = 0, pE = 0, pV = 0, pSinMasGoles = 0, masa = 0;
    let pOver15 = 0, pOver25 = 0, pOver35 = 0, pBtts = 0;
    let topI = 0, topJ = 0, topP = -1;

    for (let i = 0; i <= MAX_G; i++) {
        for (let j = 0; j <= MAX_G; j++) {
            const fL = g0L + i;
            const fV = g0V + j;
            const tau = Math.max(U.tauDC(fL, fV, lambdaVivoL, lambdaVivoV, ctx.rho), 0.05);
            const p = Math.max(pmfL[i] * pmfV[j] * tau, 0);
            masa += p;
            if (fL > fV) pL += p;
            else if (fL === fV) pE += p;
            else pV += p;
            if (i === 0 && j === 0) pSinMasGoles += p;
            if (fL + fV > 1.5) pOver15 += p;
            if (fL + fV > 2.5) pOver25 += p;
            if (fL + fV > 3.5) pOver35 += p;
            if (fL >= 1 && fV >= 1) pBtts += p;
            if (p > topP) { topP = p; topI = i; topJ = j; }
        }
    }

    const d = Math.max(masa, 1e-9);
    let nL = pL / d, nE = pE / d, nV = pV / d;
    let nSinGol = pSinMasGoles / d;
    let nAlMenosUnGol = 1 - nSinGol;

    // Anclaje ligero a Live Odds reales cuando ESPN entrega mercado en vivo
    const impLive = ctx.cuotasLive ? ODDS.probImplicitaMercado(ctx.cuotasLive) : null;
    if (impLive && impLive.pH && impLive.pD && impLive.pA) {
        nL = 0.72 * nL + 0.28 * impLive.pH;
        nE = 0.72 * nE + 0.28 * impLive.pD;
        nV = 0.72 * nV + 0.28 * impLive.pA;
    }
    if (impLive && Number.isFinite(impLive.pOver) && Number.isFinite(ctx.cuotasLive?.lineaTotales) && Math.abs(ctx.cuotasLive.lineaTotales - (g0L + g0V + 0.5)) < 0.05) {
        nAlMenosUnGol = U.clamp(0.70 * nAlMenosUnGol + 0.30 * impLive.pOver, 0.02, 0.98);
        nSinGol = 1 - nAlMenosUnGol;
    }

    // Si el modelo walk-forward ya acumuló muestra real y pasó validación out-of-sample, mezclar
    if (!process.env.NODE_TEST_CONTEXT && MEMORIA_CASOS && ctx.telemetriaDisponible && min >= 10) {
        const rL = Number(ctx.tabla?.local?.rank), rV = Number(ctx.tabla?.visita?.rank);
        const rankDiff = (Number.isFinite(rL) && Number.isFinite(rV) && rL > 0 && rV > 0) ? (rV - rL) : 0;
        const gfL = Number(ctx.formaL?.gfMedio), gfV = Number(ctx.formaV?.gfMedio);
        const formGfDiff = (Number.isFinite(gfL) && Number.isFinite(gfV)) ? (gfL - gfV) : 0;
        const mlInput = {
            minuto: min,
            goles_l: g0L, goles_v: g0V,
            sot_l: sotL, sot_v: sotV,
            shots_l: shotsL, shots_v: shotsV,
            pos_l: posL, pos_v: posV,
            cor_l: corL, cor_v: corV,
            clr_l: clrL, clr_v: clrV,
            blk_l: blkL, blk_v: blkV,
            delta_sot_l: delta?.deltaSotL || 0,
            delta_sot_v: delta?.deltaSotV || 0,
            rojas_l: rojasL, rojas_v: rojasV,
            lambda_vivo_l: lambdaVivoL, lambda_vivo_v: lambdaVivoV,
            pre_h: ctx.cuotasPre?.H || null,
            pre_d: ctx.cuotasPre?.D || null,
            pre_a: ctx.cuotasPre?.A || null,
            live_h: ctx.cuotasLive?.H || null,
            live_d: ctx.cuotasLive?.D || null,
            live_a: ctx.cuotasLive?.A || null,
            rank_diff: rankDiff,
            form_gf_diff: formGfDiff,
            cambios_of_l: balanceCambiosL,
            cambios_of_v: balanceCambiosV,
            presion_rec10_l: presionRec10L,
            presion_rec10_v: presionRec10V
        };
        const pML = MEMORIA_CASOS.predecirProbGolAdicionalML(mlInput);
        if (Number.isFinite(pML)) {
            nAlMenosUnGol = U.clamp(0.65 * nAlMenosUnGol + 0.35 * pML, 0.02, 0.98);
            nSinGol = 1 - nAlMenosUnGol;
        }
        const pML1X2 = MEMORIA_CASOS.predecir1X2ML ? MEMORIA_CASOS.predecir1X2ML(mlInput) : null;
        if (Array.isArray(pML1X2) && pML1X2.length === 3) {
            nL = 0.78 * nL + 0.22 * pML1X2[0];
            nE = 0.78 * nE + 0.22 * pML1X2[1];
            nV = 0.78 * nV + 0.22 * pML1X2[2];
            const suma1X2 = nL + nE + nV;
            if (suma1X2 > 0) { nL /= suma1X2; nE /= suma1X2; nV /= suma1X2; }
        }
    }
    const shareL = lambdaVivoL / Math.max(lambdaVivoL + lambdaVivoV, 1e-6);

    const pesos = CONOCIMIENTO ? CONOCIMIENTO.cargarConocimiento().pesosAprendidos : { pesoSot: 4.0, pesoShots: 1.6, pesoCorners: 2.2 };
    const pesoPeligroL = sotL * (pesos.pesoSot || 4.0) + shotsL * (pesos.pesoShots || 1.6) + corL * (pesos.pesoCorners || 2.2) + savesV * 1.5;
    const pesoPeligroV = sotV * (pesos.pesoSot || 4.0) + shotsV * (pesos.pesoShots || 1.6) + corV * (pesos.pesoCorners || 2.2) + savesL * 1.5;
    const totPeligro = Math.max(pesoPeligroL + pesoPeligroV, 1);

    const mercadoLive = impLive ? {
        ...impLive,
        proveedor: ctx.cuotasLive.proveedor,
        cuotaH: ctx.cuotasLive.H,
        cuotaD: ctx.cuotasLive.D,
        cuotaA: ctx.cuotasLive.A,
        cuotaOver: ctx.cuotasLive.Over,
        cuotaUnder: ctx.cuotasLive.Under
    } : null;

    return {
        minuto: min,
        esTiempoAnadido: !!ctx.esTiempoAnadido,
        golesActuales: g0L + g0V,
        lambdaVivoL: +lambdaVivoL.toFixed(3),
        lambdaVivoV: +lambdaVivoV.toFixed(3),
        lambdaRemL: +lambdaRemL.toFixed(3),
        lambdaRemV: +lambdaRemV.toFixed(3),
        xgVivoL,
        xgVivoV,
        balanceCambiosL,
        balanceCambiosV,
        presionRec10L,
        presionRec10V,
        eventosRec10Total,
        sharePresionRec10L,
        desgasteDefL: +desgasteDefL.toFixed(3),
        desgasteDefV: +desgasteDefV.toFixed(3),
        guionMarkov,
        hawkesL,
        hawkesV,
        hawkesTotal,
        factorWeibullTardio,
        sotL, sotV, shotsL, shotsV, corL, corV, posL, posV, savesL, savesV,
        rojasL, rojasV, ycL, ycV, blkL, blkV, clrL, clrV,
        acrL, crsL, acrV, crsV, pasAccL, pasTotL, pasAccV, pasTotV,
        posesionEsterilL,
        posesionEsterilV,
        muroDefensivoContraL,
        muroDefensivoContraV,
        tirosSinPunteriaL,
        tirosSinPunteriaV,
        mercadoLive,
        tiltLocal: +((pesoPeligroL / totPeligro) * 100).toFixed(1),
        tiltVisita: +((pesoPeligroV / totPeligro) * 100).toFixed(1),
        probs: {
            L: nL, E: nE, V: nV,
            '1X': nL + nE,
            X2: nV + nE,
            dnbL: nL / Math.max(nL + nV, 1e-6),
            dnbV: nV / Math.max(nL + nV, 1e-6),
            alMenosUnGolMas: nAlMenosUnGol,
            sinMasGoles: nSinGol,
            proxGolL: nAlMenosUnGol * shareL,
            proxGolV: nAlMenosUnGol * (1 - shareL),
            over15: pOver15 / d,
            under15: 1 - pOver15 / d,
            over25: pOver25 / d,
            under25: 1 - pOver25 / d,
            over35: pOver35 / d,
            under35: 1 - pOver35 / d,
            btts: pBtts / d
        },
        ht: (() => {
            if (min >= 45 || ctx.esTiempoAnadido) return null;
            const remHT = (min === 0 && !ctx.telemetriaDisponible)
                ? 0.41
                : Math.max((45 - min) / 90, 0.02);
            const lamHL = U.clamp(lambdaVivoL * remHT, 0.01, 2.2);
            const lamHV = U.clamp(lambdaVivoV * remHT, 0.01, 2.2);
            const pmHL = [Math.exp(-lamHL)], pmHV = [Math.exp(-lamHV)];
            for (let k = 1; k <= 5; k++) {
                pmHL.push(pmHL[k - 1] * lamHL / k);
                pmHV.push(pmHV[k - 1] * lamHV / k);
            }
            let hL = 0, hE = 0, hV = 0, h00 = 0, hMasa = 0, bI = 0, bJ = 0, bP = -1;
            for (let i = 0; i <= 5; i++) {
                for (let j = 0; j <= 5; j++) {
                    const pHT = pmHL[i] * pmHV[j];
                    hMasa += pHT;
                    const sL = g0L + i, sV = g0V + j;
                    if (sL > sV) hL += pHT;
                    else if (sL === sV) hE += pHT;
                    else hV += pHT;
                    if (i === 0 && j === 0) h00 += pHT;
                    if (pHT > bP) { bP = pHT; bI = i; bJ = j; }
                }
            }
            const hd = Math.max(hMasa, 1e-9);
            const pGolAntesDescanso = +(1 - h00 / hd).toFixed(4);
            let marHT = `${g0L + bI}-${g0V + bJ}`;
            if (pGolAntesDescanso >= 0.56 && marHT === `${g0L}-${g0V}`) {
                marHT = lamHL >= lamHV ? `${g0L + 1}-${g0V}` : `${g0L}-${g0V + 1}`;
            }
            return {
                pL: +(hL / hd).toFixed(4),
                pE: +(hE / hd).toFixed(4),
                pV: +(hV / hd).toFixed(4),
                pGolAntesDescanso,
                marcadorHT: marHT
            };
        })(),
        marcadorMasProbable: `${g0L + topI}-${g0V + topJ}`
    };
}

/**
 * Motor de decisión selectivo (A2 + A3):
 * Elige UNA jugada principal (y una conservadora si aplica) basada en
 * dominio real en cancha + modelo Dixon-Coles, o decide NO APOSTAR / ESPERAR.
 */
function seleccionarJugadaEnVivo({ info, estado, formaL, formaV, delta = null, casosSimilares = null }) {
    const local = info.local.nombre;
    const visita = info.visitante.nombre;
    const gL = info.local.goles;
    const gV = info.visitante.goles;
    const min = estado.minuto;
    const p = estado.probs;

    const bloqueos = [];
    if (!info.esEnVivo) {
        return {
            operar: false,
            decision: 'NO APOSTAR · PARTIDO NO ESTÁ EN VIVO',
            jugada: null,
            alternativa: null,
            motivos: [info.esFinal ? 'El encuentro ya finalizó.' : 'El partido todavía no ha iniciado; solo analizo encuentros en vivo.'],
            scoreInterno: 0
        };
    }

    if (!info.telemetriaDisponible && min >= 10) {
        // Sin telemetría en vivo (calidad BAJA): solo permite respaldo previo en desequilibrios
        // claros (min >= 15, >= 8 PJ combinados y brecha fuerte de nivel 1X2 >= 0.25), jamás partidos parejos al min 10.
        const hayEstudioPrevioFuerte = min >= 15 &&
            ((formaL?.pj || 0) + (formaV?.pj || 0)) >= 8 &&
            min <= 70 && gL === gV &&
            Math.abs(p.L - p.V) >= 0.25;

        if (!hayEstudioPrevioFuerte) {
            return {
                operar: false,
                decision: 'NO APOSTAR · SIN ESTADÍSTICAS EN VIVO',
                jugada: null,
                alternativa: null,
                motivos: [
                    'ESPN no está entregando estadísticas en vivo (remates al arco, tiros ni córners) para este encuentro.',
                    'Sin lectura real de cancha ni muestra previa sólida no fuerzo una jugada a ciegas.'
                ],
                scoreInterno: 0
            };
        }

        const candsPrevio = [];
        const lineaST = estado.golesActuales + 0.5;
        if (gL === gV && p.L >= 0.56) {
            candsPrevio.push({
                clave: 'L', tipo: '1X2',
                mercado: `${local} (Ganador Directo 1X2)`,
                jugadaLimpia: `Gana ${local}`,
                score: +(p.L + 0.04).toFixed(4),
                explicacion: `Ganas si ${local} termina ganando el partido.`
            });
            candsPrevio.push({
                clave: 'DNB_L', tipo: 'DNB',
                mercado: `${local} (Apuesta Sin Empate - DNB)`,
                jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
                score: +(p.dnbL - 0.04).toFixed(4),
                explicacion: `Ganas si gana ${local}. Si termina empatado te reembolsan la apuesta.`
            });
        }
        if (gL === gV && p.V >= 0.56) {
            candsPrevio.push({
                clave: 'V', tipo: '1X2',
                mercado: `${visita} (Ganador Directo 1X2)`,
                jugadaLimpia: `Gana ${visita}`,
                score: +(p.V + 0.04).toFixed(4),
                explicacion: `Ganas si ${visita} termina ganando el partido.`
            });
            candsPrevio.push({
                clave: 'DNB_V', tipo: 'DNB',
                mercado: `${visita} (Apuesta Sin Empate - DNB)`,
                jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
                score: +(p.dnbV - 0.04).toFixed(4),
                explicacion: `Ganas si gana ${visita}. Si termina empatado te reembolsan la apuesta.`
            });
        }
        if (min >= 20 && p.alMenosUnGolMas >= 0.82 && ((formaL?.gfMedio || 0) + (formaV?.gfMedio || 0)) >= 3.2) {
            if (lineaST === 0.5 && min < 50) {
                if (p.over15 >= 0.72) {
                    candsPrevio.push({
                        clave: 'OVER_1.5', tipo: 'TOTALES',
                        mercado: 'Más de 1.5 Goles',
                        jugadaLimpia: 'Más de 1.5 Goles',
                        score: +(p.over15 - 0.04).toFixed(4),
                        explicacion: 'Aciertas si en el partido se anotan 2 o más goles en total (total > 1.5).'
                    });
                }
            } else {
                candsPrevio.push({
                    clave: `OVER_${lineaST}`, tipo: 'TOTALES',
                    mercado: `Más de ${lineaST} Goles`,
                    jugadaLimpia: `Más de ${lineaST} Goles (al menos 1 gol más)`,
                    score: +(p.alMenosUnGolMas - 0.06).toFixed(4),
                    explicacion: `Aciertas si cae al menos un gol más en el partido (total > ${lineaST}).`
                });
            }
        }
        if (candsPrevio.length > 0) {
            candsPrevio.sort((a, b) => b.score - a.score);
            const principalST = candsPrevio[0];
            const alternativaST = candsPrevio.find(c => c.clave !== principalST.clave && c.tipo !== principalST.tipo)
                || candsPrevio.find(c => c.clave !== principalST.clave)
                || null;
            return {
                operar: true,
                decision: 'JUGADA DETECTADA',
                jugada: principalST,
                alternativa: alternativaST,
                motivos: [
                    `Respaldo previo sólido (${local} ${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC vs ${visita} ${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`,
                    `ESPN no publica conteo de remates en este torneo; la ventaja surge de la diferencia real de ataque/defensa y el reloj en vivo (${min}').`
                ],
                scoreInterno: +principalST.score.toFixed(3)
            };
        }

        return {
            operar: false,
            decision: 'NO APOSTAR · SIN ESTADÍSTICAS EN VIVO',
            jugada: null,
            alternativa: null,
            motivos: [
                'ESPN no está entregando estadísticas en vivo (remates al arco, tiros ni córners) para este encuentro.',
                'Sin lectura real de cancha no fuerzo una jugada a ciegas.'
            ],
            scoreInterno: 0
        };
    }

    if (min >= 92 || (estado.esTiempoAnadido && min >= 93)) {
        return {
            operar: false,
            decision: 'NO ENTRAR · TRAMO FINAL / DESCUENTO',
            jugada: null,
            alternativa: null,
            motivos: [
                `El partido está en el minuto ${info.estado || min + "'"} (cierre definitivo).`,
                'Ya no queda margen operativo para que el mercado pague valor real antes del pitazo final.'
            ],
            scoreInterno: 0
        };
    }

    const sotTotalTemprano = estado.sotL + estado.sotV;
    const shotsTotalTemprano = estado.shotsL + estado.shotsV;
    const lineaTemprana = estado.golesActuales + 0.5;
    const actividadTemprana = min >= 15 && ((sotTotalTemprano >= 4 && Math.abs(estado.sotL - estado.sotV) >= 2) || estado.rojasL !== estado.rojasV);

    // Antes del min 15: nunca disparar pronósticos en vivo a ciegas (para pre-partido existe /hoy)
    if (min < 15) {
        return {
            operar: false,
            decision: 'ARRANQUE TEMPRANO · ESPERANDO LECTURA REAL (MIN < 15)',
            jugada: null,
            inclinacion: calcularMejorInclinacion(info, estado),
            alternativa: null,
            motivos: [
                `Minuto ${min}' (${gL}-${gV}): demasiado temprano para validar el ritmo real en cancha.`,
                'A partir del minuto 15 con llegadas confirmadas el motor emite pronóstico en vivo.'
            ],
            scoreInterno: 0
        };
    }

    if (min < 22 && Math.abs(gL - gV) === 1 && !actividadTemprana) {
        if (p.alMenosUnGolMas >= 0.78 && sotTotalTemprano >= 4) {
            const jugadaGol = {
                clave: `OVER_${lineaTemprana}`,
                tipo: 'TOTALES',
                mercado: `Más de ${lineaTemprana} Goles`,
                jugadaLimpia: `Más de ${lineaTemprana} Goles (al menos 1 gol más)`,
                score: +p.alMenosUnGolMas.toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más en el partido (total > ${lineaTemprana}).`
            };
            const motivos = construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos, principal: jugadaGol });
            return {
                operar: true,
                decision: 'JUGADA DETECTADA',
                jugada: jugadaGol,
                alternativa: null,
                motivos,
                scoreInterno: +jugadaGol.score.toFixed(3)
            };
        }
        return {
            operar: false,
            decision: 'GOL TEMPRANO · RIESGO ALTO',
            jugada: null,
            inclinacion: calcularMejorInclinacion(info, estado),
            alternativa: null,
            motivos: [
                `Van ${min}' (${gL}-${gV}) por un gol temprano sin dominio sostenido en remates.`,
                'Sin ventaja táctica consolidada todavía; partido de riesgo alto.'
            ],
            scoreInterno: 0
        };
    }

    // Arranque (min 15'–21' en 0-0): exige llegadas reales en cancha (>=2 al arco y >=4 tiros totales) y evita 1X/DNB triviales en súper-favoritos
    if (min < 22 && gL === 0 && gV === 0 && !actividadTemprana) {
        const candsTempranos = [];
        const agregarTemprano = (cand, prob) => {
            if (!Number.isFinite(prob)) return;
            candsTempranos.push({
                ...cand,
                probRef: +prob.toFixed(4),
                score: +prob.toFixed(4)
            });
        };

        const gfSumPrev = (formaL?.gfMedio || 0) + (formaV?.gfMedio || 0);

        if (sotTotalTemprano >= 2 && shotsTotalTemprano >= 4) {
            if (p.L >= 0.68) agregarTemprano({ clave: 'L', tipo: '1X2', mercado: `${local} (Ganador Directo 1X2)`, jugadaLimpia: `Gana ${local}`, explicacion: `Ganas si ${local} termina ganando el partido.` }, p.L);
            if (p.V >= 0.68) agregarTemprano({ clave: 'V', tipo: '1X2', mercado: `${visita} (Ganador Directo 1X2)`, jugadaLimpia: `Gana ${visita}`, explicacion: `Ganas si ${visita} termina ganando el partido.` }, p.V);
            if (p.dnbL >= 0.72 && p.L < 0.65) agregarTemprano({ clave: 'DNB_L', tipo: 'DNB', mercado: `${local} (Apuesta Sin Empate - DNB)`, jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`, explicacion: `Ganas si gana ${local}. Si termina empatado te reembolsan la apuesta.` }, p.dnbL);
            if (p.dnbV >= 0.72 && p.V < 0.65) agregarTemprano({ clave: 'DNB_V', tipo: 'DNB', mercado: `${visita} (Apuesta Sin Empate - DNB)`, jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`, explicacion: `Ganas si gana ${visita}. Si termina empatado te reembolsan la apuesta.` }, p.dnbV);
            if (p['1X'] >= 0.80 && p.L < 0.65) agregarTemprano({ clave: '1X', tipo: 'DOBLE_OPORTUNIDAD', mercado: `${local} o Empate (Doble Oportunidad 1X)`, jugadaLimpia: `${local} o Empate (1X)`, explicacion: `Ganas si ${local} gana o si el partido termina empatado.` }, p['1X']);
            if (p.X2 >= 0.80 && p.V < 0.65) agregarTemprano({ clave: 'X2', tipo: 'DOBLE_OPORTUNIDAD', mercado: `${visita} o Empate (Doble Oportunidad X2)`, jugadaLimpia: `${visita} o Empate (X2)`, explicacion: `Ganas si ${visita} gana o si el partido termina empatado.` }, p.X2);
            const rafagaHawkesTemprana = sotTotalTemprano >= 3 ||
                (sotTotalTemprano >= 2 && (shotsTotalTemprano >= 5 || (estado.corL + estado.corV) >= 3 || (estado.hawkesTotal || 0) >= 0.40));
            if (rafagaHawkesTemprana && p.over15 >= 0.74 && gfSumPrev >= 2.4) {
                agregarTemprano({ clave: 'OVER_1.5', tipo: 'TOTALES', mercado: 'Más de 1.5 Goles', jugadaLimpia: 'Más de 1.5 Goles', explicacion: 'Aciertas si en el partido se anotan 2 o más goles en total (total > 1.5).' }, p.over15);
            }
            if (sotTotalTemprano >= 3 && rafagaHawkesTemprana && p.over25 >= 0.66) {
                agregarTemprano({ clave: 'OVER_2.5', tipo: 'TOTALES', mercado: 'Más de 2.5 Goles', jugadaLimpia: 'Más de 2.5 Goles', explicacion: 'Aciertas si el partido termina con 3 o más goles totales.' }, p.over25);
            }
            if (rafagaHawkesTemprana && estado.ht?.pGolAntesDescanso >= 0.68) {
                agregarTemprano({ clave: `HT_OVER_${lineaTemprana}`, tipo: 'PRIMER_TIEMPO', mercado: `Más de ${lineaTemprana} Goles (1er Tiempo)`, jugadaLimpia: `Más de ${lineaTemprana} Goles en 1er Tiempo (1T)`, explicacion: `Aciertas si cae al menos un gol antes del descanso (1T > ${lineaTemprana}).` }, estado.ht.pGolAntesDescanso);
            }
        }

        candsTempranos.sort((a, b) => b.score - a.score);
        if (candsTempranos.length > 0) {
            const principal = candsTempranos[0];
            const alternativa = candsTempranos.find(c => c.clave !== principal.clave && c.tipo !== principal.tipo)
                || candsTempranos.find(c => c.clave !== principal.clave)
                || null;
            const motivos = construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos, principal });
            return {
                operar: true,
                decision: 'JUGADA DETECTADA',
                jugada: principal,
                alternativa,
                motivos,
                scoreInterno: +principal.score.toFixed(3)
            };
        }

        return {
            operar: false,
            decision: 'ARRANQUE CERRADO · RIESGO ALTO',
            jugada: null,
            inclinacion: calcularMejorInclinacion(info, estado),
            alternativa: null,
            motivos: [
                `Minuto ${min}' (${gL}-${gV}): sin desequilibrio claro todavía en tiros ni en el estudio previo.`,
                'Lectura de riesgo alto mientras se define el ritmo del partido.'
            ],
            scoreInterno: 0
        };
    }

    // Vetar también equipos bajo asedio claro aunque vayan arriba en el marcador (ej: Mali 8 vs Rwanda 1 / 71 pct pos)
    const asediadoL = min >= 25 && (
        (estado.shotsV >= Math.max(estado.shotsL * 2, estado.shotsL + 5) && estado.sotV > estado.sotL) ||
        (estado.shotsV >= Math.max(estado.shotsL * 3, estado.shotsL + 6) && estado.posV >= 62 && estado.sotL <= 1)
    );
    const asediadoV = min >= 25 && (
        (estado.shotsL >= Math.max(estado.shotsV * 2, estado.shotsV + 5) && estado.sotL > estado.sotV) ||
        (estado.shotsL >= Math.max(estado.shotsV * 3, estado.shotsV + 6) && estado.posL >= 62 && estado.sotV <= 1)
    );

    const vetadoL = estado.rojasL > estado.rojasV || estado.posesionEsterilL || asediadoL;
    const vetadoV = estado.rojasV > estado.rojasL || estado.posesionEsterilV || asediadoV;

    if (estado.rojasL > estado.rojasV) bloqueos.push(`${local} juega con expulsado (${estado.rojasL} roja/s): queda vetado ir a su favor.`);
    if (estado.rojasV > estado.rojasL) bloqueos.push(`${visita} juega con expulsado (${estado.rojasV} roja/s): queda vetado ir a su favor.`);
    if (estado.posesionEsterilL) bloqueos.push(`${local} tiene posesión alta (${estado.posL} de posesión) pero casi nula profundidad (${estado.sotL} tiro al arco): trampa de posesión estéril.`);
    if (estado.posesionEsterilV) bloqueos.push(`${visita} tiene posesión alta (${estado.posV} de posesión) pero casi nula profundidad (${estado.sotV} tiro al arco): trampa de posesión estéril.`);
    if (asediadoL) bloqueos.push(`${local} sufre asedio rival (${estado.shotsV} tiros vs ${estado.shotsL}): evitar ir a su favor.`);
    if (asediadoV) bloqueos.push(`${visita} sufre asedio rival (${estado.shotsL} tiros vs ${estado.shotsV}): evitar ir a su favor.`);
    const cLive = info.cuotas?.live || null;
    const liveMkt = estado.mercadoLive || (cLive ? ODDS.probImplicitaMercado(cLive) : null);

    const inferiorL = gL <= gV && estado.sotL < estado.sotV + 3 && (
        (cLive?.H && Number(cLive.H) >= 3.40) ||
        (info.tabla?.local?.rank && info.tabla?.visita?.rank && info.tabla.local.rank >= info.tabla.visita.rank + 6)
    );
    const inferiorV = gV <= gL && estado.sotV < estado.sotL + 3 && (
        (cLive?.A && Number(cLive.A) >= 3.40) ||
        (info.tabla?.visita?.rank && info.tabla?.local?.rank && info.tabla.visita.rank >= info.tabla.local.rank + 6)
    );
    const falsoDominioL = (estado.tirosSinPunteriaL && gL <= gV) || inferiorL;
    const falsoDominioV = (estado.tirosSinPunteriaV && gV <= gL) || inferiorV;

    if (estado.muroDefensivoContraL) bloqueos.push(`${visita} sostiene muro defensivo (${estado.clrV} despejes, ${estado.blkV} tiros bloqueados y solo ${estado.sotL} al arco recibidos).`);
    if (estado.muroDefensivoContraV) bloqueos.push(`${local} sostiene muro defensivo (${estado.clrL} despejes, ${estado.blkL} tiros bloqueados y solo ${estado.sotV} al arco recibidos).`);
    if (estado.tirosSinPunteriaL && estado.shotsL >= estado.shotsV) bloqueos.push(`${local} acumula ${estado.shotsL} tiros pero solo ${estado.sotL} al arco (${estado.blkV} bloqueados): volumen de tiros sin puntería, no garantiza victoria.`);
    if (estado.tirosSinPunteriaV && estado.shotsV >= estado.shotsL) bloqueos.push(`${visita} acumula ${estado.shotsV} tiros pero solo ${estado.sotV} al arco (${estado.blkL} bloqueados): volumen de tiros sin puntería, no garantiza victoria.`);

    const candidatos = [];

    // 1. GANADOR DIRECTO (L o V): predicción por probabilidad y dominio real (sin vetar ni forzar por cuota)
    const dominaL = !falsoDominioL && ((estado.sotL >= estado.sotV + 2 && estado.sotL >= 2) ||
        (gL > gV && min >= 58 && estado.sotL > estado.sotV && estado.shotsL >= estado.shotsV) ||
        estado.rojasV > estado.rojasL);
    const dominaV = !falsoDominioV && ((estado.sotV >= estado.sotL + 2 && estado.sotV >= 2) ||
        (gV > gL && min >= 58 && estado.sotV > estado.sotL && estado.shotsV >= estado.shotsL) ||
        estado.rojasL > estado.rojasV);

    // Sin ventaja previa: jamás emitimos Ganador 1X2 sobre un equipo que YA va ganando en el marcador (evita inflar aciertos con 1-0 tardíos)
    const ventajaObviaL = (gL > gV);
    const ventajaObviaV = (gV > gL);
    if (gL !== gV) {
        bloqueos.push(`Ventaja previa en marcador (${gL}-${gV}): no se emiten ganadores 1X2 sobre quien ya va ganando; solo mercados que aún deben ocurrir.`);
    }

    // Rigor proporcional a la calidad de datos y contexto competitivo:
    // en ligas chicas sin comentario/alineaciones (calidad MEDIA) o amistosos en 2T exige mayor margen de probabilidad.
    const calidadDatos = info.calidadDatos || null;
    const esAmistoso2T = Boolean(info.eliminatoria?.esAmistoso && min >= 45);
    const deltaCalidad = (calidadDatos === 'MEDIA' ? 0.03 : 0) + (esAmistoso2T ? 0.04 : 0);

    const dominaFuerte00L = gL === gV && min >= 20 && min <= 68 &&
        estado.sotL >= 4 && estado.sotL >= estado.sotV + 3 &&
        estado.shotsL >= estado.shotsV + 4 &&
        (estado.corL >= estado.corV + 2 || (estado.xgVivoL || 0) >= (estado.xgVivoV || 0) + 0.55) &&
        Boolean(cLive?.H >= 1.35 || info.cuotas?.H >= 1.35);
    const dominaFuerte00V = gL === gV && min >= 20 && min <= 68 &&
        estado.sotV >= 4 && estado.sotV >= estado.sotL + 3 &&
        estado.shotsV >= estado.shotsL + 4 &&
        (estado.corV >= estado.corL + 2 || (estado.xgVivoV || 0) >= (estado.xgVivoL || 0) + 0.55) &&
        Boolean(cLive?.A >= 1.35 || info.cuotas?.A >= 1.35);

    const umbralGanadorL = (dominaFuerte00L ? 0.55 : ((gL <= gV || min < 55) ? 0.74 : 0.76)) + deltaCalidad;
    const umbralGanadorV = (dominaFuerte00V ? 0.55 : ((gV <= gL || min < 55) ? 0.74 : 0.76)) + deltaCalidad;
    const acorraladoDefendiendoL = min >= 45 && estado.clrL >= 16 && (
        (gL - gV === 1 && (estado.shotsL <= estado.shotsV + 2 || estado.clrL >= estado.clrV * 2)) ||
        (gL === gV && estado.clrL >= 20 && estado.clrL >= estado.clrV * 1.8 && estado.posV >= 51)
    );
    const acorraladoDefendiendoV = min >= 45 && estado.clrV >= 16 && (
        (gV - gL === 1 && (estado.shotsV <= estado.shotsL + 2 || estado.clrV >= estado.clrL * 2)) ||
        (gL === gV && estado.clrV >= 20 && estado.clrV >= estado.clrL * 1.8 && estado.posL >= 51)
    );

    if (!vetadoL && !ventajaObviaL && !acorraladoDefendiendoL && !(estado.muroDefensivoContraL && gL <= gV) && dominaL && p.L >= umbralGanadorL) {
        candidatos.push({
            clave: 'L',
            tipo: '1X2',
            mercado: `${local} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${local}`,
            score: +p.L.toFixed(4),
            explicacion: `Ganas si ${local} termina ganando el partido.`
        });
    }
    if (!vetadoV && !ventajaObviaV && !acorraladoDefendiendoV && !(estado.muroDefensivoContraV && gV <= gL) && dominaV && p.V >= umbralGanadorV) {
        candidatos.push({
            clave: 'V',
            tipo: '1X2',
            mercado: `${visita} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${visita}`,
            score: +p.V.toFixed(4),
            explicacion: `Ganas si ${visita} termina ganando el partido.`
        });
    }

    // 2. EMPATE DIRECTO (solo por alta probabilidad real >= 70% en tramo final con ritmo apagado y sin peligro Weibull/Hawkes activo)
    const ritmoBajo = (estado.sotL + estado.sotV) <= 5 && (estado.xgVivoL + estado.xgVivoV) <= Math.max((min / 90) * 1.9, 0.85);
    const diferenciaGoles = Math.abs(gL - gV);
    const sotTotal = estado.sotL + estado.sotV;
    const deltaSotPreEmp = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const umbralEmpateTardio = (gL > 0 || sotTotal >= 3) ? 0.74 : 0.70;
    if (gL === gV && min >= 75 && min <= 88 && p.E >= umbralEmpateTardio && sotTotal <= 4 && deltaSotPreEmp === 0 && (estado.hawkesTotal || 0) < 0.35 && Math.abs(estado.sotL - estado.sotV) <= 1) {
        candidatos.push({
            clave: 'E',
            tipo: '1X2',
            mercado: 'Empate (1X2)',
            jugadaLimpia: 'Empate',
            score: +p.E.toFixed(4),
            explicacion: 'Ganas si el partido termina empatado al pitazo final.'
        });
    }

    // 3. TOTALES OVER / PRÓXIMO GOL (puramente por probabilidad calibrada >= 72%, respetando estado Markov de ventaja congelada)
    const lineaInmediata = estado.golesActuales + 0.5;
    const deltaSotReciente = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const presionAlta = sotTotal >= 3 && (
        sotTotal >= Math.max(min <= 35 ? 3 : 5, Math.round(min / 9)) ||
        (sotTotal >= 4 && (estado.xgVivoL + estado.xgVivoV) >= Math.max((min / 90) * 2.55, 1.15)) ||
        (min <= 55 && Math.abs(estado.sotL - estado.sotV) >= 3 && Math.max(estado.sotL, estado.sotV) >= 5) ||
        (estado.guionMarkov === 'FAVORITO_REMONTANDO' && sotTotal >= 4)
    );
    const partidoTrabado = min >= 58 && gL === gV && sotTotal <= 4 && deltaSotReciente < 2;
    const ambosMuros = estado.muroDefensivoContraL && estado.muroDefensivoContraV;
    const sequiaReciente = Boolean(delta?.disponible && delta.deltaMin >= 8 && deltaSotReciente === 0);
    const perdedorSinAtaque = min >= 28 && (
        estado.guionMarkov === 'VENTAJA_CONGELADA' ||
        (gL > gV && ((estado.sotV === 0 && (estado.shotsV <= 2 || estado.clrV >= 10)) || (min >= 45 && estado.sotV <= 1 && estado.shotsV <= 3 && estado.corV <= 1))) ||
        (gV > gL && ((estado.sotL === 0 && (estado.shotsL <= 2 || estado.clrL >= 10)) || (min >= 45 && estado.sotL <= 1 && estado.shotsL <= 3 && estado.corL <= 1)))
    );
    const despejesAltos = ((estado.clrL || 0) + (estado.clrV || 0)) >= 18 && min >= 35;
    const umbralGol = 0.72 + deltaCalidad;
    const sinMuroBloqueante = !(estado.muroDefensivoContraL || estado.muroDefensivoContraV) || sotTotal >= 5;
    const ventajaComodaSinRespuesta = lineaInmediata >= 2.5 && diferenciaGoles >= 2 &&
        Math.min(estado.sotL, estado.sotV) < 2 && sotTotal < 7;
    // Regresión a la media tras sobre-eficiencia temprana: ya cayeron >=2 goles con muy poco xG, pocos tiros (<=8) y casi sin córners (<=2)
    const sobreEficienciaSinVolumen = estado.golesActuales >= 2 &&
        (estado.golesActuales - (estado.xgVivoL + estado.xgVivoV)) >= 0.90 &&
        (estado.shotsL + estado.shotsV) <= 8 &&
        (estado.corL + estado.corV) <= 2 &&
        (sotTotal - estado.golesActuales) <= 2;

    if (!ventajaComodaSinRespuesta && !sobreEficienciaSinVolumen && !sequiaReciente && !perdedorSinAtaque && !despejesAltos && !partidoTrabado && !ambosMuros && sinMuroBloqueante && min <= 82 && presionAlta && p.alMenosUnGolMas >= umbralGol) {
        const dominadorClaroL = min >= 25 && gL <= gV && !vetadoL && !estado.muroDefensivoContraL && estado.sotL >= estado.sotV + 4 && estado.xgVivoL >= estado.xgVivoV * 2.0 && p.proxGolL >= 0.62;
        const dominadorClaroV = min >= 25 && gV <= gL && !vetadoV && !estado.muroDefensivoContraV && estado.sotV >= estado.sotL + 4 && estado.xgVivoV >= estado.xgVivoL * 2.0 && p.proxGolV >= 0.62;

        if (lineaInmediata === 0.5 && min < 50) {
            if (Number.isFinite(p.over15) && p.over15 >= 0.72) {
                candidatos.push({
                    clave: 'OVER_1.5',
                    tipo: 'TOTALES',
                    mercado: 'Más de 1.5 Goles',
                    jugadaLimpia: 'Más de 1.5 Goles',
                    score: +p.over15.toFixed(4),
                    explicacion: 'Aciertas si en el partido se anotan 2 o más goles en total (total > 1.5).'
                });
            }
            if (Number.isFinite(p.over25) && p.over25 >= 0.72) {
                candidatos.push({
                    clave: 'OVER_2.5',
                    tipo: 'TOTALES',
                    mercado: 'Más de 2.5 Goles',
                    jugadaLimpia: 'Más de 2.5 Goles',
                    score: +p.over25.toFixed(4),
                    explicacion: 'Aciertas si en el partido se anotan 3 o más goles en total (total > 2.5).'
                });
            }
            if (min <= 38 && estado.ht?.pGolAntesDescanso >= 0.70) {
                candidatos.push({
                    clave: 'HT_OVER_0.5',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: 'Más de 0.5 Goles (1er Tiempo)',
                    jugadaLimpia: 'Más de 0.5 Goles en 1er Tiempo (1T)',
                    score: +estado.ht.pGolAntesDescanso.toFixed(4),
                    explicacion: 'Aciertas si cae al menos un gol antes del descanso (1T > 0.5).'
                });
            }
        } else {
            candidatos.push({
                clave: `OVER_${lineaInmediata}`,
                tipo: 'TOTALES',
                mercado: `Más de ${lineaInmediata} Goles`,
                jugadaLimpia: `Más de ${lineaInmediata} Goles (al menos 1 gol más)`,
                score: +p.alMenosUnGolMas.toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más en lo que queda de partido (total > ${lineaInmediata}).`
            });
        }
        if (dominadorClaroL && min <= 82) {
            candidatos.push({
                clave: 'PROX_GOL_L',
                tipo: 'PROXIMO_GOL',
                mercado: `Próximo Gol: ${local}`,
                jugadaLimpia: `Próximo Gol: ${local}`,
                score: +p.proxGolL.toFixed(4),
                explicacion: `Aciertas si el siguiente gol del partido lo anota ${local}.`
            });
        } else if (dominadorClaroV && min <= 82) {
            candidatos.push({
                clave: 'PROX_GOL_V',
                tipo: 'PROXIMO_GOL',
                mercado: `Próximo Gol: ${visita}`,
                jugadaLimpia: `Próximo Gol: ${visita}`,
                score: +p.proxGolV.toFixed(4),
                explicacion: `Aciertas si el siguiente gol del partido lo anota ${visita}.`
            });
        }
    }

    // 4. MENOS DE (G + 0.5) o (G + 1.5) GOLES (Under con filtro Weibull: bloqueado en festivales de goles >= 3 o ráfaga Hawkes activa)
    const peligrososRealesUnder = (sotTotal >= 2 && (estado.shotsL + estado.shotsV) >= 8 && !(estado.muroDefensivoContraL || estado.muroDefensivoContraV)) ||
        (estado.shotsL + estado.shotsV) >= 14 || (estado.corL + estado.corV) >= 7 || (estado.hawkesTotal || 0) >= 0.40;
    const hayExpulsado = estado.rojasL !== estado.rojasV;
    if (!hayExpulsado && !peligrososRealesUnder && estado.golesActuales <= 3 && min >= 64 && ritmoBajo && p.sinMasGoles >= 0.70) {
        candidatos.push({
            clave: `UNDER_${lineaInmediata}`,
            tipo: 'TOTALES',
            mercado: `Menos de ${lineaInmediata} Goles`,
            jugadaLimpia: `Menos de ${lineaInmediata} Goles (no hay más goles)`,
            score: +p.sinMasGoles.toFixed(4),
            explicacion: `Aciertas si el marcador no se mueve más (${gL}-${gV} o menos de ${lineaInmediata} goles).`
        });
    } else if (!hayExpulsado && !peligrososRealesUnder && estado.golesActuales <= 2 && min >= 62 && ritmoBajo && sotTotal <= 3 && p.sinMasGoles < 0.70) {
        const lineaColchon = estado.golesActuales + 1.5;
        const lamTot = (estado.lambdaVivoL + estado.lambdaVivoV) * (estado.esTiempoAnadido ? 0.04 : Math.max((90 - min) / 90, 0.03));
        const pMax1Gol = Math.exp(-lamTot) * (1 + lamTot);
        if (pMax1Gol >= 0.86) {
            candidatos.push({
                clave: `UNDER_${lineaColchon}`,
                tipo: 'TOTALES',
                mercado: `Menos de ${lineaColchon} Goles`,
                jugadaLimpia: `Menos de ${lineaColchon} Goles`,
                score: +pMax1Gol.toFixed(4),
                explicacion: `Aciertas si caen como máximo 1 gol adicional hasta el final (total < ${lineaColchon}).`
            });
        }
    }

    // 5. DOBLE OPORTUNIDAD / APUESTA SIN EMPATE (con protección Weibull tardía: nunca 1X/X2 inflado solo por p.E cuando el rival tiene >= prob de ganar)
    const freezeL = delta?.disponible && delta.deltaMin >= 8 && delta.deltaSotL === 0 && delta.deltaSotV >= 2 && (estado.sotV >= estado.sotL);
    const freezeV = delta?.disponible && delta.deltaMin >= 8 && delta.deltaSotV === 0 && delta.deltaSotL >= 2 && (estado.sotL >= estado.sotV);

    const umbralDoble = 0.80 + deltaCalidad;
    const umbralDnb = 0.72 + deltaCalidad;
    const minDnbParaDoble = (min >= 58 && gL === gV) ? 0.52 : 0.50;
    const dominioTardioSuficienteL = min < 58 || gL !== gV || estado.shotsL >= estado.shotsV - 1 || estado.sotL >= estado.sotV + 3;
    const dominioTardioSuficienteV = min < 58 || gL !== gV || estado.shotsV >= estado.shotsL - 1 || estado.sotV >= estado.sotL + 3;

    // Evitar doble oportunidad / DNB triviales sobre favoritos (p.L >= 0.55 o 1T >= 0.50 nunca deben refugiarse en 1X de cuota ~1.04-1.18)
    if (min <= 82 && !falsoDominioL && !vetadoL && !freezeL && !acorraladoDefendiendoL && !estado.muroDefensivoContraL && gL <= gV && min >= 25 && dominaL && dominioTardioSuficienteL && estado.sotL >= 3 && p['1X'] >= umbralDoble && p.dnbL >= minDnbParaDoble && p.L < 0.56 && (min >= 45 || p.L < 0.50) && diferenciaGoles <= 1) {
        candidatos.push({
            clave: '1X',
            tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${local} o Empate (Doble Oportunidad 1X)`,
            jugadaLimpia: `${local} o Empate (1X)`,
            score: +p['1X'].toFixed(4),
            explicacion: `Ganas si ${local} gana o si el partido termina empatado.`
        });
    }
    if (min <= 82 && !falsoDominioV && !vetadoV && !freezeV && !acorraladoDefendiendoV && !estado.muroDefensivoContraV && gV <= gL && min >= 25 && dominaV && dominioTardioSuficienteV && estado.sotV >= 3 && p.X2 >= umbralDoble && p.dnbV >= minDnbParaDoble && p.V < 0.56 && (min >= 45 || p.V < 0.50) && diferenciaGoles <= 1) {
        candidatos.push({
            clave: 'X2',
            tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${visita} o Empate (Doble Oportunidad X2)`,
            jugadaLimpia: `${visita} o Empate (X2)`,
            score: +p.X2.toFixed(4),
            explicacion: `Ganas si ${visita} gana o si el partido termina empatado.`
        });
    }
    if (min <= 82 && !falsoDominioL && !vetadoL && !freezeL && !acorraladoDefendiendoL && !estado.muroDefensivoContraL && dominaL && dominioTardioSuficienteL && p.dnbL >= umbralDnb && p.L < 0.65 && gL <= gV) {
        candidatos.push({
            clave: 'DNB_L',
            tipo: 'DNB',
            mercado: `${local} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
            score: +p.dnbL.toFixed(4),
            explicacion: `Ganas si gana ${local}. Si termina empatado te reembolsan la apuesta.`
        });
    }
    if (min <= 82 && !falsoDominioV && !vetadoV && !freezeV && !acorraladoDefendiendoV && !estado.muroDefensivoContraV && dominaV && dominioTardioSuficienteV && p.dnbV >= umbralDnb && p.V < 0.65 && gV <= gL) {
        candidatos.push({
            clave: 'DNB_V',
            tipo: 'DNB',
            mercado: `${visita} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
            score: +p.dnbV.toFixed(4),
            explicacion: `Ganas si gana ${visita}. Si termina empatado te reembolsan la apuesta.`
        });
    }

    // 5B. AMBOS EQUIPOS ANOTAN (BTTS_SI): partido abierto con llegada real de ambos y al menos un cero
    if ((gL === 0 || gV === 0) && min >= 18 && min <= 75 &&
        estado.sotL >= 2 && estado.sotV >= 2 && estado.shotsL >= 4 && estado.shotsV >= 4 &&
        !vetadoL && !vetadoV && !(estado.muroDefensivoContraL || estado.muroDefensivoContraV) &&
        !sequiaReciente && Number.isFinite(p.btts) && p.btts >= 0.64) {
        candidatos.push({
            clave: 'BTTS_SI',
            tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (Sí)',
            jugadaLimpia: 'Ambos Equipos Anotan (Sí)',
            score: +(p.btts - 0.02).toFixed(4),
            explicacion: 'Aciertas si tanto el local como el visitante terminan el partido con al menos 1 gol.'
        });
    }

    // 6. MERCADOS DE 1.ER TIEMPO (1T): otro gol antes del descanso, empate 1T o ganador 1T
    if (estado.ht && min >= 14 && min <= 41) {
        const h = estado.ht;
        if (!ambosMuros && sinMuroBloqueante && presionAlta && min <= 38 && h.pGolAntesDescanso >= 0.62) {
            candidatos.push({
                clave: `HT_OVER_${lineaInmediata}`,
                tipo: 'PRIMER_TIEMPO',
                mercado: `Más de ${lineaInmediata} Goles (1er Tiempo)`,
                jugadaLimpia: `Más de ${lineaInmediata} Goles en 1er Tiempo (otro gol antes del descanso)`,
                score: +(h.pGolAntesDescanso - 0.05).toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más antes del pitazo del descanso (1T > ${lineaInmediata}).`
            });
        }
        const tirosRealesConfirmadosHT = (estado.shotsL + estado.shotsV) >= 2 && (estado.clrL + estado.clrV + estado.sotL + estado.sotV) >= 2;
        const minMinimoHTCerrado = (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.60 ? 32 : 36;
        if (gL === gV && tirosRealesConfirmadosHT && min >= minMinimoHTCerrado && min <= 40 && (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.65 && estado.sotL === estado.sotV && (estado.corL + estado.corV) <= 2 && h.pE >= 0.66 && sotTotal <= 3 && (estado.shotsL + estado.shotsV) <= 6) {
            candidatos.push({
                clave: 'HT_E',
                tipo: 'PRIMER_TIEMPO',
                mercado: 'Empate en el 1er Tiempo (1T)',
                jugadaLimpia: 'Empate 1er Tiempo (1T)',
                score: +(h.pE - 0.06).toFixed(4),
                explicacion: 'Aciertas si el primer tiempo termina empatado al descanso.'
            });
        } else if (gL === gV && min <= 38) {
            if (!vetadoL && !estado.muroDefensivoContraL && dominaL && h.pL >= 0.66) {
                candidatos.push({
                    clave: 'HT_L',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: `${local} — Ganador 1er Tiempo (1T)`,
                    jugadaLimpia: `Gana ${local} el 1er Tiempo (1T)`,
                    score: +(h.pL - 0.06).toFixed(4),
                    explicacion: `Aciertas si ${local} se va ganando al descanso.`
                });
            }
            if (!vetadoV && !estado.muroDefensivoContraV && dominaV && h.pV >= 0.66) {
                candidatos.push({
                    clave: 'HT_V',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: `${visita} — Ganador 1er Tiempo (1T)`,
                    jugadaLimpia: `Gana ${visita} el 1er Tiempo (1T)`,
                    score: +(h.pV - 0.06).toFixed(4),
                    explicacion: `Aciertas si ${visita} se va ganando al descanso.`
                });
            }
        }
        if (tirosRealesConfirmadosHT && min >= minMinimoHTCerrado && min <= 41 && (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.65 && estado.sotL === estado.sotV && (estado.corL + estado.corV) <= 2 && ritmoBajo && !peligrososRealesUnder && (estado.shotsL + estado.shotsV) <= 6 && (1 - h.pGolAntesDescanso) >= 0.72) {
            candidatos.push({
                clave: `HT_UNDER_${lineaInmediata}`,
                tipo: 'PRIMER_TIEMPO',
                mercado: `Menos de ${lineaInmediata} Goles (1er Tiempo)`,
                jugadaLimpia: `Menos de ${lineaInmediata} Goles en 1er Tiempo (sin más goles antes del descanso)`,
                score: +((1 - h.pGolAntesDescanso) - 0.07).toFixed(4),
                explicacion: `Aciertas si no caen más goles antes del descanso (1T < ${lineaInmediata}).`
            });
        }
    }

    // Auto-Gating Beta-Binomial por [Mercado × Franja de Minuto] + Ranking por Lift Táctico sobre línea base de reloj/marcador
    const autoGating = ((!process.env.NODE_TEST_CONTEXT || info.dbOverride) && CALIBRADOR_VIVO && typeof CALIBRADOR_VIVO.obtenerAutoGatingMercadoMinuto === 'function')
        ? CALIBRADOR_VIVO.obtenerAutoGatingMercadoMinuto(info.dbOverride || null)
        : null;
    const remReloj = U.clamp((90 - min) / 90, 0.04, 1.0);
    const lamReloj = 2.60 * remReloj;
    const p1GolReloj = 1 - Math.exp(-lamReloj);
    const p2GolReloj = 1 - Math.exp(-lamReloj) * (1 + lamReloj);
    const calcularProbBaseReloj = (clave) => {
        const c = String(clave || '');
        if (c.startsWith('OVER_')) {
            const lin = Number(c.slice(5));
            const faltan = Math.max(1, Math.ceil(lin - (gL + gV)));
            return faltan === 1 ? p1GolReloj : p2GolReloj;
        }
        if (c.startsWith('UNDER_')) {
            const lin = Number(c.slice(6));
            const maxAdic = Math.floor(lin - (gL + gV));
            return maxAdic <= 0 ? (1 - p1GolReloj) : (1 - p2GolReloj);
        }
        if (c === '1X' || c === 'X2') return 0.66 + 0.16 * (1 - remReloj);
        if (c.startsWith('DNB_')) return 0.54;
        if (c === 'L' || c === 'V') return 0.38 * remReloj + 0.16;
        if (c === 'E') return 0.26 + 0.50 * (1 - remReloj);
        return 0.62;
    };

    const candidatosFiltrados = [];
    for (const cand of candidatos) {
        const detLive = resolverCuotaDetalleParaMercado(cand, info.cuotas, {
            minuto: estado.minuto,
            golesActuales: estado.golesActuales
        });
        if (detLive && detLive.esLive && detLive.cuota > 1.01) {
            cand.cuotaMercado = detLive.cuota;
            cand.cuotaEsLive = true;
        }
        const ag = autoGating ? autoGating.evaluar(cand.clave, min, cand.mercado) : null;
        if (ag?.vetado) {
            bloqueos.push(`Auto-Gating Bayesiano: mercado ${ag.bucket} en franja ${ag.franja} vetado por bajo acierto histórico (${ag.g}/${ag.n}).`);
            continue;
        }
        const probBruta = Number(cand.score) || 0;
        if (ag?.deltaUmbral > 0 && probBruta < 0.70 + ag.deltaUmbral) {
            continue;
        }
        const pBaseReloj = calcularProbBaseReloj(cand.clave);
        const lift = +(probBruta - pBaseReloj).toFixed(4);
        cand.probBruta = probBruta;
        cand.liftTactico = lift;
        if (ag && ag.n > 0) {
            cand.autoGating = { tasaBayes: ag.tasaBayes, n: ag.n, bonoScore: ag.bonoScore };
        }
        let ajusteValorLive = 0;
        if (cand.cuotaEsLive && Number.isFinite(cand.cuotaMercado) && cand.cuotaMercado > 1.01) {
            cand.ev = +(probBruta * cand.cuotaMercado - 1).toFixed(4);
            if (cand.cuotaMercado < 1.33) {
                cand.cuotaBasura = true;
                ajusteValorLive = -0.22;
            } else {
                ajusteValorLive = U.clamp(0.22 * cand.ev, -0.04, 0.09);
            }
        }
        cand.score = +(probBruta + U.clamp(0.16 * lift, -0.03, 0.04) + (ag?.bonoScore || 0) + ajusteValorLive).toFixed(4);
        candidatosFiltrados.push(cand);
    }

    const sinCuotaBasura = candidatosFiltrados.filter(c => !c.cuotaBasura);
    candidatos.length = 0;
    candidatos.push(...(sinCuotaBasura.length ? sinCuotaBasura : candidatosFiltrados));
    candidatos.sort((a, b) => b.score - a.score);

    if (!candidatos.length) {
        const razones = [];
        if (info.telemetriaDisponible) {
            razones.push(`En cancha (${info.estado || min + "'"}): ${local} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${visita} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes).`);
        }
        razones.push(...bloqueos);
        if (!bloqueos.length) {
            if (!info.telemetriaDisponible) {
                razones.push(`Trámite muy equilibrado en el minuto ${min}' (al arco: ${local} ${estado.sotL} vs ${visita} ${estado.sotV}; despejes: ${estado.clrL} vs ${estado.clrV}).`);
            }
            razones.push('Sin ventaja estadística clara todavía; partido de riesgo alto.');
        }
        const inclinacion = calcularMejorInclinacion(info, estado);
        return {
            operar: false,
            decision: min >= 84
                ? 'TRAMO FINAL · RIESGO ALTO'
                : (!info.telemetriaDisponible ? 'SIN TELEMETRÍA EN VIVO' : 'PARTIDO CERRADO · RIESGO ALTO'),
            jugada: null,
            inclinacion,
            alternativa: null,
            motivos: razones,
            scoreInterno: 0
        };
    }

    const principal = candidatos[0];
    const probRef = obtenerProbTesis(principal.clave, estado) || principal.score || 0.70;
    principal.probModelo = +Number(probRef).toFixed(4);
    const alternativa = candidatos.find(c =>
        c.clave !== principal.clave &&
        (c.tipo === 'DOBLE_OPORTUNIDAD' || c.tipo === 'DNB' || c.tipo !== principal.tipo)
    ) || null;

    const motivos = construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos, principal });

    return {
        operar: true,
        decision: 'JUGADA DETECTADA',
        jugada: principal,
        alternativa,
        motivos,
        scoreInterno: +principal.score.toFixed(3)
    };
}

/**
 * Calcula la lectura más probable cuando un partido está cerrado (operar === false),
 * ordenada estrictamente por probabilidad sin forzar cuotas altas.
 */
function calcularMejorInclinacion(info, estado) {
    if (!info || !estado?.probs) return null;
    const p = estado.probs;
    const local = info.local?.nombre || 'Local';
    const visita = info.visitante?.nombre || 'Visita';
    const min = Number(estado.minuto) || 0;
    const gL = Number(info.local?.goles) || 0;
    const gV = Number(info.visitante?.goles) || 0;
    const gAct = gL + gV;
    const lineaInm = gAct + 0.5;
    const opciones = [];

    const pushOpt = (clave, jugadaLimpia, prob, explicacion) => {
        if (!Number.isFinite(prob) || prob < 0.45) return;
        opciones.push({ clave, jugadaLimpia, prob: +prob.toFixed(4), explicacion });
    };

    if (lineaInm === 0.5 && min < 50) {
        if (Number.isFinite(p.over15) && p.over15 >= 0.55) {
            pushOpt('OVER_1.5', 'Más de 1.5 Goles', p.over15, 'Aciertas si en el partido se anotan 2 o más goles en total.');
        }
        if (min <= 35 && estado.ht && estado.ht.pGolAntesDescanso >= 0.55) {
            pushOpt('HT_OVER_0.5', 'Más de 0.5 Goles en 1er Tiempo (1T)', estado.ht.pGolAntesDescanso, 'Aciertas si cae al menos 1 gol antes del descanso.');
        }
    } else if (min >= 50 || gAct >= 1) {
        if (p.alMenosUnGolMas >= 0.55) {
            pushOpt(`OVER_${lineaInm}`, `Más de ${lineaInm} Goles`, p.alMenosUnGolMas, `Aciertas si cae al menos 1 gol más (total > ${lineaInm}).`);
        }
        if (p.sinMasGoles >= 0.55) {
            pushOpt(`UNDER_${lineaInm}`, `Menos de ${lineaInm} Goles`, p.sinMasGoles, `Aciertas si no caen más goles (total < ${lineaInm}).`);
        }
    }
    if (gAct === 0 && min === 0) {
        if (p.over25 >= 0.54) pushOpt('OVER_2.5', 'Más de 2.5 Goles', p.over25, 'Aciertas si se anotan 3 o más goles en el partido.');
        if (p.under25 >= 0.56) pushOpt('UNDER_2.5', 'Menos de 2.5 Goles', p.under25, 'Aciertas si hay 2 goles o menos en total.');
    }

    if (gL <= gV && p['1X'] >= 0.65) pushOpt('1X', `${local} o Empate (1X)`, p['1X'], `Ganas si ${local} gana o empata.`);
    if (gV <= gL && p.X2 >= 0.65) pushOpt('X2', `${visita} o Empate (X2)`, p.X2, `Ganas si ${visita} gana o empata.`);
    if (gL <= gV && p.dnbL >= 0.58) pushOpt('DNB_L', `${local} — Apuesta Sin Empate (DNB)`, p.dnbL, `Ganas si gana ${local}; si empatan te reembolsan.`);
    if (gV <= gL && p.dnbV >= 0.58) pushOpt('DNB_V', `${visita} — Apuesta Sin Empate (DNB)`, p.dnbV, `Ganas si gana ${visita}; si empatan te reembolsan.`);
    if (gL <= gV && p.L >= 0.52) pushOpt('L', `Gana ${local}`, p.L, `Ganas si ${local} gana el partido.`);
    if (gV <= gL && p.V >= 0.52) pushOpt('V', `Gana ${visita}`, p.V, `Ganas si ${visita} gana el partido.`);

    opciones.sort((a, b) => b.prob - a.prob);
    return opciones[0] || null;
}

function construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos }) {
    const local = info.local.nombre;
    const visita = info.visitante.nombre;
    const motivos = [];

    if (info.telemetriaDisponible) {
        const blkTextL = estado.blkV > 0 ? `, ${estado.blkV} bloqueados` : '';
        const blkTextV = estado.blkL > 0 ? `, ${estado.blkL} bloqueados` : '';
        motivos.push(
            `En cancha (${info.estado || estado.minuto + "'"}): ` +
            `${local} ${estado.sotL} al arco (${estado.shotsL} tiros${blkTextL}, ${estado.corL} córners) ` +
            `vs ${visita} ${estado.sotV} al arco (${estado.shotsV} tiros${blkTextV}, ${estado.corV} córners).`
        );

        const hayDefensa = (estado.clrL + estado.clrV) >= 10 || (estado.ycL + estado.ycV) >= 2 || (estado.crsL + estado.crsV) >= 12;
        if (hayDefensa) {
            const cenL = estado.crsL > 0 ? `, ${estado.acrL}/${estado.crsL} centros` : '';
            const cenV = estado.crsV > 0 ? `, ${estado.acrV}/${estado.crsV} centros` : '';
            motivos.push(
                `Desgaste y área: ${local} (${estado.clrL} despejes, ${estado.ycL} amarillas${cenL}) · ` +
                `${visita} (${estado.clrV} despejes, ${estado.ycV} amarillas${cenV}).`
            );
        }

        if (delta?.disponible && (delta.deltaSotL + delta.deltaSotV + delta.deltaCorL + delta.deltaCorV) > 0) {
            motivos.push(
                `Ritmo reciente (últimos ${delta.deltaMin} min): ` +
                `${local} ${delta.deltaSotL} al arco (${delta.deltaCorL} córners) · ` +
                `${visita} ${delta.deltaSotV} al arco (${delta.deltaCorV} córners).`
            );
        }
    }

    if (estado.rojasL > 0 || estado.rojasV > 0) {
        motivos.push(`Expulsiones: ${local} ${estado.rojasL} roja(s) | ${visita} ${estado.rojasV} roja(s).`);
    }

    const c = info.cuotas;
    if (c?.live && (c.live.completo1X2 || c.live.completosTotales)) {
        const partesLive = [];
        if (c.live.completo1X2) {
            partesLive.push(`1X2 vivo ${c.live.H} / ${c.live.D} / ${c.live.A}${c.completo1X2 ? ` (cierre ${c.H} / ${c.D} / ${c.A})` : ''}`);
        }
        if (c.live.completosTotales) {
            partesLive.push(`línea ${c.live.lineaTotales} goles (Over ${c.live.Over} / Under ${c.live.Under})`);
        }
        if (partesLive.length) {
            motivos.push(`Mercado en vivo (${c.live.proveedor}): ${partesLive.join(' · ')}.`);
        }
    } else if (c?.completo1X2) {
        motivos.push(`Referencia pre-partido (${c.proveedor}): 1X2 ${c.H} / ${c.D} / ${c.A}.`);
    }

    const tL = info.tabla?.local;
    const tV = info.tabla?.visita;
    if (tL?.rank || tV?.rank) {
        const txtL = tL?.rank ? `${local} puesto ${tL.rank} (${tL.points ?? '-'} pts)` : `${local} s/d`;
        const txtV = tV?.rank ? `${visita} puesto ${tV.rank} (${tV.points ?? '-'} pts)` : `${visita} s/d`;
        motivos.push(`Tabla: ${txtL} vs ${txtV}.`);
    }

    const uL = info.ultimos5?.local;
    const uV = info.ultimos5?.visita;
    if (uL?.lista?.length || uV?.lista?.length) {
        const fmtU = (u, nom) => u?.lista?.length
            ? `${nom} [${u.racha}: ${u.lista.slice(0, 3).map(x => `${x.res} ${x.score} vs ${x.rival}`).join(', ')}]`
            : `${nom} s/d`;
        motivos.push(`Últimos juegos: ${fmtU(uL, local)} · ${fmtU(uV, visita)}.`);
    } else if (formaL?.pj || formaV?.pj) {
        const fL = formaL?.pj ? `${local} (${formaL.pj} PJ: ${formaL.gfMedio} GF / ${formaL.gcMedio} GC)` : `${local} sin historial reciente`;
        const fV = formaV?.pj ? `${visita} (${formaV.pj} PJ: ${formaV.gfMedio} GF / ${formaV.gcMedio} GC)` : `${visita} sin historial reciente`;
        motivos.push(`Forma real: ${fL} · ${fV}.`);
    }

    if (Array.isArray(info.eventosClave) && info.eventosClave.length) {
        const resumenEv = info.eventosClave.slice(-3)
            .map(e => `${e.min} ${e.tipo}${e.equipo ? ` (${e.equipo})` : ''}`)
            .join(' · ');
        motivos.push(`Eventos recientes: ${resumenEv}.`);
    }

    if (casosSimilares?.resumenTexto) {
        motivos.push(String(casosSimilares.resumenTexto).replace(/%/g, ' pct'));
    }
    if (bloqueos.length) motivos.push(`Lectura filtrada: ${bloqueos[0]}`);
    return motivos;
}

/**
 * Análisis completo de un partido EN VIVO específico.
 * Si `partidoSeed` ya viene de `buscarPartidoEnVivoGlobal`, consulta `summary`
 * para traer estadísticas en vivo exactas y calcula el dictamen.
 */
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
 * Verifica si una jugada oficial fijada anteriormente ya se resolvió con el marcador/minuto actual
 * (ej: Más de 1.5 Goles cuando ya van 3-0, o Más de 0.5 1T cuando ya están en HT 2-0).
 */
function estadoJugadaBloqueadaEnVivo(clave, mercado, info, estado) {
    const c = String(clave || '').toUpperCase();
    const m = String(mercado || '').toLowerCase();
    const gL = Number(info?.local?.goles) || 0;
    const gV = Number(info?.visitante?.goles) || 0;
    const gAct = gL + gV;
    const min = Number(estado?.minuto ?? info?.minuto) || 0;
    const esHT = /HT|Halftime|Descanso|Entretiempo/i.test(String(info?.estado || '')) || min >= 45;

    const es1T = c.startsWith('HT_') || /1\.?er\s*tiempo|\(1t\)|primer\s*tiempo/i.test(m);
    const mOver = c.match(/^(?:HT_)?OVER_(\d+(?:\.\d+)?)$/) || m.match(/m[aá]s\s+de\s+(\d+(?:\.\d+)?)/i);
    if (mOver) {
        const linea = Number(mOver[1]);
        if (gAct > linea) return 'YA_GANADA';
        if (es1T && esHT) return 'YA_CERRADA_1T';
        return 'ACTIVA';
    }
    const mUnder = c.match(/^(?:HT_)?UNDER_(\d+(?:\.\d+)?)$/) || m.match(/menos\s+de\s+(\d+(?:\.\d+)?)/i);
    if (mUnder) {
        const linea = Number(mUnder[1]);
        if (gAct > linea) return 'YA_PERDIDA';
        if (es1T && esHT) return 'YA_GANADA';
        return 'ACTIVA';
    }
    if (c === 'BTTS_SI' || /ambos.*anotan.*s[ií]/i.test(m)) {
        return (gL >= 1 && gV >= 1) ? 'YA_GANADA' : 'ACTIVA';
    }
    if (es1T && esHT) return 'YA_CERRADA_1T';
    return 'ACTIVA';
}

function registrarJugadaOficialAnalisis(analisis, { origen = 'USUARIO' } = {}) {
    if (!AA || process.env.NODE_TEST_CONTEXT || !analisis?.info?.partidoId || !analisis?.info?.esEnVivo) return false;
    const { info, base, estado, seleccion } = analisis;
    if (!seleccion?.operar || !seleccion?.jugada) return false;
    try {
        const oficial = typeof AA.obtenerJugadaOficialPartido === 'function'
            ? AA.obtenerJugadaOficialPartido(info.partidoId)
            : null;
        if (oficial && oficial.mercado) {
            if (origen !== 'CENTINELA' && typeof AA.marcarJugadaMostradaAlUsuario === 'function') {
                AA.marcarJugadaMostradaAlUsuario(info.partidoId, origen);
            }
            return true;
        }
        const p = [estado.probs.L, estado.probs.E, estado.probs.V];
        const c = info.cuotas || null;
        const esUsuario = origen !== 'CENTINELA';
        AA.guardarPrediccion({
            partidoId: info.partidoId,
            ligaId: info.ligaId,
            local: info.local.nombre,
            visita: info.visitante.nombre,
            p, pDC: p, pML: p, pQ: p,
            cuotas: c ? { H: c.H, D: c.D, A: c.A, Over: c.Over, Under: c.Under } : null,
            mercado: seleccion.jugada.mercado || seleccion.jugada.jugadaLimpia,
            cuota: seleccion.jugada.cuotaMercado ?? resolverCuotaRealParaMercado(seleccion.jugada, info.cuotas, { minuto: info.minuto, golesActuales: estado.golesActuales }),
            aprobado: 1,
            motivo: seleccion.decision,
            minuto: info.minuto,
            metadata: {
                tipo: 'ANALISIS_VIVO_GLOBAL',
                versionMotor: 'v2_puro',
                origen,
                mostradoAlUsuario: esUsuario,
                origenUsuario: esUsuario ? origen : null,
                mostradoAlUsuarioEn: esUsuario ? new Date().toISOString() : null,
                origenFuerza: base?.origenFuerza || null,
                lambdaBaseL: base?.lambdaBaseL ?? null,
                lambdaBaseV: base?.lambdaBaseV ?? null,
                telemetriaDisponible: info.telemetriaDisponible,
                calidadDatos: info.calidadDatos || null,
                eliminatoria: info.eliminatoria?.esVuelta || info.eliminatoria?.esAmistoso ? info.eliminatoria : null,
                claveJugada: seleccion.jugada.clave || null,
                cuotaMinima: seleccion.jugada.cuotaMinima ?? null,
                evEstimado: seleccion.jugada.ev ?? null,
                cuotaEsLive: Boolean(seleccion.jugada.cuotaEsLive),
                timestampCuota: seleccion.jugada.cuotaEsLive ? new Date().toISOString() : null,
                marcador: { local: info.local.goles, visitante: info.visitante.goles },
                golesAlMomento: { local: info.local.goles, visita: info.visitante.goles },
                statsL: info.statsL,
                statsV: info.statsV,
                contextoVivo: info.contextoVivo?.disponible ? {
                    lesiones: (info.contextoVivo.lesiones || []).slice(0, 4).map(x => `${x.jugador || x.equipo} (${x.min})`),
                    porteroSalioL: info.contextoVivo.porteroSalioL,
                    porteroSalioV: info.contextoVivo.porteroSalioV,
                    palosL: info.contextoVivo.palosL,
                    palosV: info.contextoVivo.palosV,
                    ocasionClaraL: info.contextoVivo.ocasionClaraL,
                    ocasionClaraV: info.contextoVivo.ocasionClaraV
                } : null
            }
        });
        return true;
    } catch (e) {
        return false;
    }
}

async function analizarPartidoEnVivo(partidoSeed, { guardarSnapshot = true, origen = 'USUARIO', registrarOficial = true } = {}) {
    const pid = partidoSeed?.id || partidoSeed?.partidoId;
    const info = await obtenerResumenEnVivoESPN(pid);
    if (!info.ligaId || info.ligaId === 'soccer') {
        info.ligaId = partidoSeed.ligaId || info.ligaId;
        info.ligaNombre = partidoSeed.ligaNombre || info.ligaNombre;
    }

    const idL = info.local.id || partidoSeed.local?.id;
    const idV = info.visitante.id || partidoSeed.visitante?.id;
    const [formaL, formaV] = await Promise.all([
        obtenerFormaEquipoESPN(idL),
        obtenerFormaEquipoESPN(idV)
    ]);

    const base = estimarFuerzaBase({
        ligaId: info.ligaId,
        local: info.local.nombre,
        visita: info.visitante.nombre,
        formaL,
        formaV,
        cuotas: info.cuotas,
        tabla: info.tabla || null
    });

    const delta = (MEMORIA_CASOS && info.esEnVivo && info.telemetriaDisponible)
        ? MEMORIA_CASOS.calcularDeltaReciente(info.partidoId, info.minuto, info.statsL, info.statsV)
        : null;

    const estado = calcularEstadoEnVivo({
        ligaId: info.ligaId || null,
        minuto: info.minuto,
        esTiempoAnadido: info.esTiempoAnadido,
        golesLocal: info.local.goles,
        golesVisita: info.visitante.goles,
        statsL: info.statsL,
        statsV: info.statsV,
        rojasLocal: info.local.rojas,
        rojasVisita: info.visitante.rojas,
        telemetriaDisponible: info.telemetriaDisponible,
        lambdaBaseL: base.lambdaBaseL,
        lambdaBaseV: base.lambdaBaseV,
        rho: base.rho,
        delta,
        cuotasLive: info.cuotas?.live || null,
        cuotasPre: info.cuotas || null,
        tabla: info.tabla || null,
        alineaciones: info.alineaciones || null,
        contextoVivo: info.contextoVivo || null,
        eliminatoria: info.eliminatoria || null,
        formaL,
        formaV
    });

    const casosSimilares = (MEMORIA_CASOS && info.esEnVivo && info.telemetriaDisponible)
        ? MEMORIA_CASOS.buscarCasosSimilares({
            minuto: info.minuto,
            gL: info.local.goles,
            gV: info.visitante.goles,
            sotL: estado.sotL,
            sotV: estado.sotV,
            corL: estado.corL,
            corV: estado.corV,
            rojasL: estado.rojasL,
            rojasV: estado.rojasV,
            deltaSotL: delta?.deltaSotL || 0,
            deltaSotV: delta?.deltaSotV || 0
        })
        : null;

    const seleccion = seleccionarJugadaEnVivo({ info, estado, formaL, formaV, delta, casosSimilares });

    // REGLA INMUTABLE: 1 PARTIDO = 1 SOLA JUGADA OFICIAL (la primera emitida).
    // Si este partido ya tiene una jugada oficial guardada en BD, se mantiene esa misma jugada
    // y jamás se sugiere ni se guarda una segunda apuesta distinta para el mismo partido.
    if (AA && info.esEnVivo && info.partidoId && !process.env.NODE_TEST_CONTEXT) {
        try {
            const oficial = typeof AA.obtenerJugadaOficialPartido === 'function'
                ? AA.obtenerJugadaOficialPartido(info.partidoId)
                : null;
            if (oficial && oficial.mercado) {
                let metaOf = {};
                try { metaOf = JSON.parse(oficial.metadata_json || '{}') || {}; } catch (_) {}
                const claveOf = metaOf.claveJugada || null;
                const marcOf = metaOf.marcador
                    ? `${metaOf.marcador.local}-${metaOf.marcador.visitante ?? metaOf.marcador.visita ?? 0}`
                    : null;
                const cuotaOf = (oficial.cuota !== null && oficial.cuota !== undefined && Number(oficial.cuota) > 1.01)
                    ? Number(oficial.cuota)
                    : null;
                const estOf = estadoJugadaBloqueadaEnVivo(claveOf, oficial.mercado, info, estado);

                if (estOf === 'ACTIVA') {
                    seleccion.operar = true;
                    seleccion.decision = 'JUGADA OFICIAL EN CURSO';
                    seleccion.jugada = {
                        clave: claveOf,
                        tipo: seleccion.jugada?.tipo || 'OFICIAL',
                        mercado: oficial.mercado,
                        jugadaLimpia: oficial.mercado.replace(/1\.er/gi, '1er'),
                        cuotaMercado: cuotaOf,
                        cuotaEsLive: Boolean(metaOf.cuotaEsLive && cuotaOf),
                        esJugadaBloqueada: true,
                        estadoOficial: estOf,
                        minutoOriginal: oficial.minuto,
                        marcadorOriginal: marcOf,
                        explicacion: `Jugada oficial única fijada en el min ${oficial.minuto ?? '-'}'.`
                    };
                    seleccion.alternativa = null;
                    if (registrarOficial && origen !== 'CENTINELA' && typeof AA.marcarJugadaMostradaAlUsuario === 'function') {
                        AA.marcarJugadaMostradaAlUsuario(info.partidoId, origen);
                    }
                } else {
                    // La jugada oficial fijada ya se resolvió (ej: Más de 1.5 cuando ya van 3-0, o 1T ya terminó):
                    // NO volver a ofrecerla como apuesta activa en /radar ni inventar una 2.ª apuesta.
                    const etiqRes = estOf === 'YA_GANADA' ? 'YA ACERTADA' : (estOf === 'YA_PERDIDA' ? 'YA FALLADA' : '1T FINALIZADO');
                    seleccion.operar = false;
                    seleccion.decision = `JUGADA OFICIAL (min ${oficial.minuto ?? '-'}'): ${oficial.mercado.replace(/1\.er/gi, '1er')} — ${etiqRes}`;
                    seleccion.jugada = null;
                    seleccion.inclinacion = null;
                    seleccion.alternativa = null;
                    seleccion.estadoOficial = estOf;
                }
            } else if (registrarOficial && seleccion.operar && seleccion.jugada && (info.telemetriaDisponible || guardarSnapshot || seleccion.jugada.clave)) {
                registrarJugadaOficialAnalisis({ info, base, estado, seleccion }, { origen });
            }
        } catch (e) {}
    }

    if (guardarSnapshot && AA && info.esEnVivo && (info.telemetriaDisponible || !seleccion.operar)) {
        try {
            let omitirPredDuplicada = false;
            try {
                const dbQuant = require('../base_datos_quant').obtenerDB();
                if (dbQuant && info.partidoId) {
                    const pidStr = String(info.partidoId);
                    const yaExiste = seleccion.operar
                        ? dbQuant.prepare(`SELECT 1 FROM predicciones_ia WHERE partido_id = ? AND aprobado = 1 LIMIT 1`).get(pidStr)
                        : dbQuant.prepare(`SELECT 1 FROM predicciones_ia WHERE partido_id = ? LIMIT 1`).get(pidStr);
                    if (yaExiste) omitirPredDuplicada = true;
                }
            } catch (e) {}

            if (!omitirPredDuplicada) {
                const p = [estado.probs.L, estado.probs.E, estado.probs.V];
                const c = info.cuotas || null;
                const esUsuarioSnap = origen !== 'CENTINELA';
                AA.guardarPrediccion({
                    partidoId: info.partidoId,
                    ligaId: info.ligaId,
                    local: info.local.nombre,
                    visita: info.visitante.nombre,
                    p, pDC: p, pML: p, pQ: p,
                    cuotas: c ? { H: c.H, D: c.D, A: c.A, Over: c.Over, Under: c.Under } : null,
                    mercado: seleccion.jugada?.mercado || null,
                    cuota: seleccion.jugada?.cuotaMercado ?? resolverCuotaRealParaMercado(seleccion.jugada, info.cuotas, { minuto: info.minuto, golesActuales: estado.golesActuales }),
                    aprobado: seleccion.operar ? 1 : 0,
                    motivo: seleccion.decision,
                    minuto: info.minuto,
                    metadata: {
                        tipo: 'ANALISIS_VIVO_GLOBAL',
                        origen,
                        mostradoAlUsuario: esUsuarioSnap,
                        origenUsuario: esUsuarioSnap ? origen : null,
                        origenFuerza: base.origenFuerza,
                        telemetriaDisponible: info.telemetriaDisponible,
                        claveJugada: seleccion.jugada?.clave || null,
                        evEstimado: seleccion.jugada?.ev ?? null,
                        cuotaEsLive: Boolean(seleccion.jugada?.cuotaEsLive),
                        timestampCuota: seleccion.jugada?.cuotaEsLive ? new Date().toISOString() : null,
                        marcador: { local: info.local.goles, visitante: info.visitante.goles },
                        golesAlMomento: { local: info.local.goles, visita: info.visitante.goles },
                        statsL: info.statsL,
                        statsV: info.statsV
                    }
                });
            }
            if (CONOCIMIENTO) CONOCIMIENTO.registrarSnapshotVivo();
            if (MEMORIA_CASOS && info.telemetriaDisponible) {
                MEMORIA_CASOS.guardarObservacionVivo({
                    partidoId: info.partidoId,
                    ligaId: info.ligaId,
                    ligaNombre: info.ligaNombre,
                    local: info.local.nombre,
                    visita: info.visitante.nombre,
                    minuto: info.minuto,
                    golesL: info.local.goles,
                    golesV: info.visitante.goles,
                    statsL: info.statsL,
                    statsV: info.statsV,
                    rojasL: info.local.rojas,
                    rojasV: info.visitante.rojas,
                    delta,
                    cambiosOfL: estado.balanceCambiosL || 0,
                    cambiosOfV: estado.balanceCambiosV || 0,
                    presionRec10L: estado.presionRec10L || 0,
                    presionRec10V: estado.presionRec10V || 0,
                    lambdaBaseL: base.lambdaBaseL,
                    lambdaBaseV: base.lambdaBaseV,
                    lambdaVivoL: estado.lambdaVivoL,
                    lambdaVivoV: estado.lambdaVivoV,
                    jugadaClave: seleccion.jugada?.clave || null,
                    jugadaMercado: seleccion.jugada?.mercado || null,
                    cuotas: info.cuotas || null,
                    tabla: info.tabla || null,
                    formaL,
                    formaV
                });
            }
        } catch (e) {}
    }

    return { info, base, formaL, formaV, delta, casosSimilares, estado, seleccion };
}

function probPoissonAlMenos(kMin, lam) {
    if (!(lam > 0)) return 0;
    let cdfMenor = 0;
    let term = Math.exp(-lam);
    for (let k = 0; k < kMin; k++) {
        cdfMenor += term;
        term *= lam / (k + 1);
    }
    return U.clamp(1 - cdfMenor, 0, 1);
}

/**
 * Calibra lambdas pre-partido usando la línea de Totales (Over/Under) y 1X2 reales de la casa.
 */
function calibrarLambdasPreviaConTotales(base, cuotas, ctx = {}) {
    if (!base) return base;
    let lamL = U.finito(base.lambdaBaseL, 1.30);
    let lamV = U.finito(base.lambdaBaseV, 1.05);
    const rho = U.finito(base.rho, -0.04);

    if (cuotas && Number.isFinite(cuotas.lineaTotales) && cuotas.lineaTotales >= 1.5 && cuotas.Over > 1.05 && cuotas.Under > 1.05) {
        const invO = 1 / Number(cuotas.Over);
        const invU = 1 / Number(cuotas.Under);
        const pOverMkt = invO / (invO + invU);
        const kMin = Math.ceil(cuotas.lineaTotales);
        let lo = 1.0, hi = 4.8;
        for (let it = 0; it < 14; it++) {
            const mid = (lo + hi) / 2;
            if (probPoissonAlMenos(kMin, mid) < pOverMkt) lo = mid;
            else hi = mid;
        }
        const lambdaTotMkt = (lo + hi) / 2;
        const sumBase = Math.max(lamL + lamV, 0.5);
        const lambdaTotal = U.clamp(0.40 * sumBase + 0.60 * lambdaTotMkt, 1.35, 4.40);
        const mkt = shareDesdeCuotasMercado(cuotas, lambdaTotal, rho);
        if (mkt) {
            lamL = mkt.lambdaMktL;
            lamV = mkt.lambdaMktV;
        } else {
            const factor = lambdaTotal / sumBase;
            lamL = U.clamp(lamL * factor, 0.35, 3.3);
            lamV = U.clamp(lamV * factor, 0.35, 3.3);
        }
    } else if (!cuotas?.H || !cuotas?.A) {
        // Sin cuotas de mercado pre-partido: regresión a la media de liga para evitar inflación de goles
        // y sesgo por diferencia de categoría en copas.
        const textoLiga = `${ctx.ligaId || ''} ${ctx.ligaNombre || ''}`.toLowerCase();
        const esCopa = /\b(copa|cup|pokal|trofeo|shield|taça|coupe)\b/.test(textoLiga);
        const pesoForma = esCopa ? 0.48 : 0.68;
        lamL = U.clamp(pesoForma * lamL + (1 - pesoForma) * 1.30, 0.45, 2.55);
        lamV = U.clamp(pesoForma * lamV + (1 - pesoForma) * 1.05, 0.40, 2.30);
    }

    return {
        lambdaBaseL: +lamL.toFixed(3),
        lambdaBaseV: +lamV.toFixed(3),
        rho,
        origenFuerza: base.origenFuerza
    };
}

/**
 * Selector exclusivo PRE-PARTIDO (antes del pitazo inicial):
 * Evalúa 1X2, Doble Oportunidad, DNB, Ambos Equipos Anotan (BTTS Sí/No),
 * Totales (Over/Under) y 1er Tiempo (1T), exigiendo datos reales previos o cuotas.
 */
function seleccionarJugadaPrevia({ info, estado, formaL = null, formaV = null }) {
    const pjL = formaL?.pj || 0;
    const pjV = formaV?.pj || 0;
    const pjTot = pjL + pjV;
    const tieneCuotasReales = Boolean(
        (info?.cuotas?.H > 1.01 && info?.cuotas?.A > 1.01) ||
        (info?.cuotas?.Over > 1.01 && info?.cuotas?.Under > 1.01)
    );
    const faltaHistorialUnLado = (formaL !== null || formaV !== null) && (pjL < 3 || pjV < 3);
    const faltaMuestraSinCuotas = !tieneCuotasReales && (pjTot < 10 || (formaL !== null && pjL < 5) || (formaV !== null && pjV < 5));
    if ((!tieneCuotasReales && (pjTot < 4 || faltaHistorialUnLado)) || faltaMuestraSinCuotas) {
        return {
            operar: false,
            decision: 'SIN DATOS PREVIOS SUFICIENTES',
            jugada: null,
            alternativa: null,
            motivos: ['No hay cuotas pre-partido ni historial suficiente de ambos equipos en ESPN para dar una jugada fiable.']
        };
    }

    const deltaSinCuotas = tieneCuotasReales ? 0 : 0.03;
    const empBtts = (Number.isFinite(formaL?.tasaBtts) && Number.isFinite(formaV?.tasaBtts))
        ? 0.5 * (formaL.tasaBtts + formaV.tasaBtts)
        : null;
    const empOver15 = (Number.isFinite(formaL?.tasaOver15) && Number.isFinite(formaV?.tasaOver15))
        ? 0.5 * (formaL.tasaOver15 + formaV.tasaOver15)
        : null;
    const empOver25 = (Number.isFinite(formaL?.tasaOver25) && Number.isFinite(formaV?.tasaOver25))
        ? 0.5 * (formaL.tasaOver25 + formaV.tasaOver25)
        : null;

    const local = info.local?.nombre || 'Local';
    const visita = info.visitante?.nombre || 'Visitante';
    const p = estado?.probs || {};
    const h = estado?.ht || null;
    const c = info.cuotas || null;
    const lamL = U.finito(estado?.lambdaBaseL ?? estado?.lambdaVivoL, 1.30);
    const lamV = U.finito(estado?.lambdaBaseV ?? estado?.lambdaVivoV, 1.05);
    const der = (c && c.H > 1.01 && c.D > 1.01 && c.A > 1.01)
        ? (() => { try { return ODDS.derivarDe1X2(c); } catch { return null; } })()
        : null;

    const pBaseMercadoPrevia = (clave) => {
        const k = String(clave || '');
        if (k === 'L') return 0.44;
        if (k === 'V') return 0.40;
        if (k === 'OVER_2.5') return 0.49;
        if (k === 'UNDER_2.5') return 0.51;
        if (k === 'BTTS_SI' || k === 'BTTS_NO') return 0.50;
        if (k === 'HT_L' || k === 'HT_V') return 0.41;
        if (k === 'HT_E') return 0.42;
        if (k === 'DNB_L' || k === 'DNB_V') return 0.57;
        if (k === '1X' || k === 'X2') return 0.66;
        if (k === 'OVER_1.5') return 0.68;
        if (k === 'HT_OVER_0.5') return 0.66;
        return 0.55;
    };

    const candidatos = [];
    const addCand = (cand, prob, cuotaDirecta = null, bonusUtilidad = 0) => {
        if (!Number.isFinite(prob) || prob <= 0) return;
        const cNum = Number(cuotaDirecta);
        const tieneCuota = Number.isFinite(cNum) && cNum > 1.01;
        // Piso duro anti-cuota basura: jamás recomendar en pre-partido una jugada que paga menos de 1.35
        if (tieneCuota && cNum < 1.35) return;
        const pBase = pBaseMercadoPrevia(cand.clave);
        const lift = +(prob - pBase).toFixed(4);
        let ajusteValor = Number(bonusUtilidad) || 0;
        let ev = null;
        if (tieneCuota) {
            ev = +(prob * cNum - 1).toFixed(4);
            ajusteValor += U.clamp(0.32 * ev, -0.05, 0.12);
        } else if (prob > 0.78) {
            ajusteValor -= 0.45 * (prob - 0.76);
        }
        // Score por ventaja real sobre tasa base del mercado (evita que Over 1.5 o 1X ganen solo por tener mayor prob base)
        const scoreUtilidad = 0.60 + 1.15 * lift + ajusteValor;
        candidatos.push({
            ...cand,
            prob: +prob.toFixed(4),
            probRef: +prob.toFixed(4),
            liftPrevia: lift,
            cuotaMercado: tieneCuota ? +cNum.toFixed(2) : null,
            cuotaEsLive: false,
            ev,
            score: +scoreUtilidad.toFixed(4)
        });
    };

    // 1. Ganador directo 1X2 (cuando el favorito tiene ventaja real y su cuota es operable >= 1.35)
    if (p.L >= (0.56 + deltaSinCuotas)) {
        addCand({
            clave: 'L', tipo: '1X2',
            mercado: `${local} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${local}`,
            explicacion: `Ganas si ${local} gana el partido al final de los 90 minutos.`
        }, p.L, c?.H, 0.03);
    }
    if (p.V >= (0.56 + deltaSinCuotas)) {
        addCand({
            clave: 'V', tipo: '1X2',
            mercado: `${visita} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${visita}`,
            explicacion: `Ganas si ${visita} gana el partido al final de los 90 minutos.`
        }, p.V, c?.A, 0.03);
    }

    // 2. Doble Oportunidad y Sin Empate (DNB): PROHIBIDO en favoritos claros (p.L >= 0.53 o p.V >= 0.53) donde paga 1.02-1.22
    if (p['1X'] >= (0.75 + deltaSinCuotas) && p.L < 0.53) {
        addCand({
            clave: '1X', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${local} o Empate (Doble Oportunidad 1X)`,
            jugadaLimpia: `${local} o Empate (1X)`,
            explicacion: `Ganas si ${local} gana o si el partido termina empatado.`
        }, p['1X'], der?.m1X);
    }
    if (p.X2 >= (0.75 + deltaSinCuotas) && p.V < 0.53) {
        addCand({
            clave: 'X2', tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${visita} o Empate (Doble Oportunidad X2)`,
            jugadaLimpia: `${visita} o Empate (X2)`,
            explicacion: `Ganas si ${visita} gana o si el partido termina empatado.`
        }, p.X2, der?.mX2);
    }
    if (p.dnbL >= (0.68 + deltaSinCuotas) && p.L < 0.58) {
        addCand({
            clave: 'DNB_L', tipo: 'DNB',
            mercado: `${local} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${local}; si empatan te devuelven el importe.`
        }, p.dnbL, der?.dnbL, 0.01);
    }
    if (p.dnbV >= (0.68 + deltaSinCuotas) && p.V < 0.58) {
        addCand({
            clave: 'DNB_V', tipo: 'DNB',
            mercado: `${visita} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
            explicacion: `Ganas si gana ${visita}; si empatan te devuelven el importe.`
        }, p.dnbV, der?.dnbV, 0.01);
    }

    // 3. Ambos Equipos Anotan (BTTS Sí / No): exige respaldo empírico cuando no hay cuotas
    const bttsEmpOk = tieneCuotasReales || empBtts === null || empBtts >= 0.50;
    if (Number.isFinite(p.btts) && p.btts >= (0.60 + deltaSinCuotas) && lamL >= 1.15 && lamV >= 1.08 && bttsEmpOk) {
        addCand({
            clave: 'BTTS_SI', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (Sí)',
            jugadaLimpia: 'Ambos Equipos Anotan (Sí)',
            explicacion: 'Aciertas si ambos equipos anotan al menos 1 gol en el partido.'
        }, p.btts, null, 0.02);
    } else if (Number.isFinite(p.btts) && (1 - p.btts) >= (0.64 + deltaSinCuotas) && Math.min(lamL, lamV) <= 0.78) {
        addCand({
            clave: 'BTTS_NO', tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (No)',
            jugadaLimpia: 'Ambos Equipos Anotan (No)',
            explicacion: 'Aciertas si al menos uno de los dos equipos termina con 0 goles.'
        }, 1 - p.btts, null, 0.01);
    }

    // 4. Totales Over / Under: cuando Over 2.5 ya es probable (>=0.58), no degradar a Over 1.5 de cuota ~1.18; exige respaldo empírico sin cuotas
    const cOver25 = (c?.Over25 > 1.01) ? c.Over25 : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Over : null);
    const cUnder25 = (c?.Under25 > 1.01) ? c.Under25 : (Number.isFinite(c?.lineaTotales) && Math.abs(c.lineaTotales - 2.5) < 0.05 ? c.Under : null);
    const over15EmpOk = tieneCuotasReales || empOver15 === null || empOver15 >= 0.68;
    const over25EmpOk = tieneCuotasReales || empOver25 === null || empOver25 >= 0.50;
    if (p.over15 >= (0.75 + deltaSinCuotas) && (p.over25 || 0) < 0.58 && over15EmpOk) {
        addCand({
            clave: 'OVER_1.5', tipo: 'TOTALES',
            mercado: 'Más de 1.5 Goles',
            jugadaLimpia: 'Más de 1.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 2 o más goles en el partido.'
        }, p.over15, null);
    }
    if (p.over25 >= (0.58 + deltaSinCuotas) && over25EmpOk) {
        addCand({
            clave: 'OVER_2.5', tipo: 'TOTALES',
            mercado: 'Más de 2.5 Goles',
            jugadaLimpia: 'Más de 2.5 Goles',
            explicacion: 'Aciertas si entre ambos equipos suman 3 o más goles en el partido.'
        }, p.over25, cOver25, 0.03);
    }
    if (p.under25 >= (0.62 + deltaSinCuotas)) {
        addCand({
            clave: 'UNDER_2.5', tipo: 'TOTALES',
            mercado: 'Menos de 2.5 Goles',
            jugadaLimpia: 'Menos de 2.5 Goles',
            explicacion: 'Aciertas si el partido termina con 2 goles o menos en total.'
        }, p.under25, cUnder25, 0.02);
    }

    // 5. 1er Tiempo (1T): Over 0.5 1T, Ganador 1T (clave cuando el favorito 1X2 paga <1.35) o Empate 1T
    if (h) {
        if (h.pGolAntesDescanso >= 0.73 && (p.over25 || 0) < 0.62) {
            addCand({
                clave: 'HT_OVER_0.5', tipo: 'PRIMER_TIEMPO',
                mercado: 'Más de 0.5 Goles (1er Tiempo)',
                jugadaLimpia: 'Más de 0.5 Goles en 1er Tiempo (1T)',
                explicacion: 'Aciertas si cae al menos 1 gol antes del descanso.'
            }, h.pGolAntesDescanso, null);
        }
        if (h.pL >= 0.52 && p.L >= 0.62) {
            addCand({
                clave: 'HT_L', tipo: 'PRIMER_TIEMPO',
                mercado: `${local} — Ganador 1er Tiempo (1T)`,
                jugadaLimpia: `Gana ${local} el 1er Tiempo (1T)`,
                explicacion: `Aciertas si ${local} se va ganando al término de la primera mitad.`
            }, Math.max(h.pL, 0.60), null, 0.03);
        }
        if (h.pV >= 0.52 && p.V >= 0.62) {
            addCand({
                clave: 'HT_V', tipo: 'PRIMER_TIEMPO',
                mercado: `${visita} — Ganador 1er Tiempo (1T)`,
                jugadaLimpia: `Gana ${visita} el 1er Tiempo (1T)`,
                explicacion: `Aciertas si ${visita} se va ganando al término de la primera mitad.`
            }, Math.max(h.pV, 0.60), null, 0.03);
        }
        if (h.pE >= 0.52 && (lamL + lamV) <= 2.25 && Math.abs(lamL - lamV) <= 0.35) {
            addCand({
                clave: 'HT_E', tipo: 'PRIMER_TIEMPO',
                mercado: 'Empate en el 1er Tiempo (1T)',
                jugadaLimpia: 'Empate en 1er Tiempo (1T)',
                explicacion: 'Aciertas si se van empatados al descanso de la primera mitad.'
            }, h.pE, null, -0.02);
        }
    }

    if (!process.env.NODE_TEST_CONTEXT) {
        try {
            const PREV_AP = require('./previa_aprendizaje');
            const bonosPrev = PREV_AP.obtenerBonosMercadoPrevia();
            for (const cand of candidatos) {
                const b = PREV_AP.bucketMercadoPrevia(cand.clave);
                if (b && Number.isFinite(bonosPrev[b])) {
                    cand.score = +(cand.score + bonosPrev[b]).toFixed(4);
                }
            }
        } catch (e) {}
    }

    candidatos.sort((a, b) => b.score - a.score);
    if (!candidatos.length) {
        const inclinacion = calcularMejorInclinacion(info, estado);
        return {
            operar: false,
            decision: 'PREVIA CERRADA · RIESGO ALTO',
            jugada: null,
            inclinacion,
            alternativa: null,
            motivos: ['Partido parejo antes del pitazo; si decides entrar, usa stake mínimo o valida en vivo.']
        };
    }

    const principal = candidatos[0];
    const esBttsO1T = (cand) => cand.tipo === 'BTTS' || cand.tipo === 'PRIMER_TIEMPO';
    const alternativa = candidatos.find(x => x.clave !== principal.clave && x.tipo !== principal.tipo && esBttsO1T(x))
        || candidatos.find(x => x.clave !== principal.clave && x.tipo !== principal.tipo)
        || null;

    const motivos = [];
    if (formaL?.pj || formaV?.pj) {
        motivos.push(`Forma reciente: ${local} promedia ${formaL?.gfMedio ?? '-'} GF / ${formaL?.gcMedio ?? '-'} GC (${formaL?.pj || 0} PJ) y ${visita} ${formaV?.gfMedio ?? '-'} GF / ${formaV?.gcMedio ?? '-'} GC (${formaV?.pj || 0} PJ).`);
    }
    if (info?.tabla?.local?.rank && info?.tabla?.visita?.rank) {
        motivos.push(`Tabla: ${local} #${info.tabla.local.rank} vs ${visita} #${info.tabla.visita.rank}.`);
    }
    if (c?.H && c?.A) {
        const totTxt = (c.lineaTotales && c.Over) ? ` · Over ${c.lineaTotales} a ${c.Over}` : '';
        motivos.push(`Mercado previo (${c.proveedor || 'casa'}): ${local} ${c.H} · Empate ${c.D} · ${visita} ${c.A}${totTxt}.`);
    }

    return {
        operar: true,
        decision: 'JUGADA PRE-PARTIDO',
        jugada: principal,
        alternativa,
        motivos,
        scoreInterno: +principal.score.toFixed(3)
    };
}

/**
 * Análisis pre-partido real con forma reciente ESPN, tabla y cuotas previas.
 * Nunca escribe en predicciones_ia ni observaciones_vivo (separado del live).
 */
async function analizarPartidoPrevia(partidoBase, opts = {}) {
    const [formaL, formaV, resumen] = await Promise.all([
        obtenerFormaEquipoESPN(partidoBase.local?.id, 10).catch(() => ({ pj: 0, gfMedio: null, gcMedio: null })),
        obtenerFormaEquipoESPN(partidoBase.visitante?.id, 10).catch(() => ({ pj: 0, gfMedio: null, gcMedio: null })),
        (!partidoBase.esPreviaDirecta && partidoBase.id)
            ? obtenerResumenEnVivoESPN(partidoBase.id, { usarTheOdds: !opts.silencioso }).catch(() => null)
            : Promise.resolve(null)
    ]);

    const info = {
        partidoId: String(partidoBase.id),
        ligaId: resumen?.ligaId || partidoBase.ligaId || 'soccer',
        ligaNombre: resumen?.ligaNombre || partidoBase.ligaNombre || 'Fútbol',
        estado: resumen?.estado || partidoBase.estado || 'Previa antes del partido',
        fecha: partidoBase.fecha || null,
        esEnVivo: false,
        esFinal: false,
        esPrevia: true,
        esPreviaDirecta: Boolean(partidoBase.esPreviaDirecta),
        minuto: 0,
        telemetriaDisponible: false,
        local: { id: partidoBase.local?.id, nombre: resumen?.local?.nombre || partidoBase.local?.nombre || 'Local', goles: 0, rojas: 0 },
        visitante: { id: partidoBase.visitante?.id, nombre: resumen?.visitante?.nombre || partidoBase.visitante?.nombre || 'Visitante', goles: 0, rojas: 0 },
        cuotas: resumen?.cuotas || null,
        alineaciones: resumen?.alineaciones || null,
        tabla: resumen?.tabla || null,
        ultimos5: resumen?.ultimos5 || null
    };

    const baseCruda = estimarFuerzaBase({
        ligaId: info.ligaId,
        local: info.local.nombre,
        visita: info.visitante.nombre,
        formaL,
        formaV,
        cuotas: info.cuotas,
        tabla: info.tabla || null
    });
    const base = calibrarLambdasPreviaConTotales(baseCruda, info.cuotas, { ligaId: info.ligaId, ligaNombre: info.ligaNombre });

    // Ajuste real por rotación fuerte confirmada en alineaciones (>= 5 cambios vs último XI)
    if (info.alineaciones?.disponible) {
        if (info.alineaciones.rotacionFuerteL && !info.alineaciones.rotacionFuerteV) {
            base.lambdaBaseL = +(base.lambdaBaseL * 0.88).toFixed(3);
            base.lambdaBaseV = +(base.lambdaBaseV * 1.08).toFixed(3);
        } else if (info.alineaciones.rotacionFuerteV && !info.alineaciones.rotacionFuerteL) {
            base.lambdaBaseV = +(base.lambdaBaseV * 0.88).toFixed(3);
            base.lambdaBaseL = +(base.lambdaBaseL * 1.08).toFixed(3);
        }
    }

    // Ajuste suave por asimetría real de descanso / calendario (<= 3.3 días vs >= 5.5 días)
    if (formaL?.fatigado && Number(formaV?.diasDescanso) >= 5.5 && (formaV?.partidos14d || 0) <= 2) {
        base.lambdaBaseL = +(base.lambdaBaseL * 0.95).toFixed(3);
        base.lambdaBaseV = +(base.lambdaBaseV * 1.03).toFixed(3);
    } else if (formaV?.fatigado && Number(formaL?.diasDescanso) >= 5.5 && (formaL?.partidos14d || 0) <= 2) {
        base.lambdaBaseV = +(base.lambdaBaseV * 0.95).toFixed(3);
        base.lambdaBaseL = +(base.lambdaBaseL * 1.03).toFixed(3);
    }

    const estado = calcularEstadoEnVivo({
        minuto: 0,
        golesLocal: 0,
        golesVisita: 0,
        telemetriaDisponible: false,
        lambdaBaseL: base.lambdaBaseL,
        lambdaBaseV: base.lambdaBaseV,
        rho: base.rho,
        formaL,
        formaV,
        tabla: info.tabla,
        cuotasPre: info.cuotas
    });
    estado.lambdaBaseL = base.lambdaBaseL;
    estado.lambdaBaseV = base.lambdaBaseV;
    info.h2h = calcularH2HDesdeFormas(formaL, formaV, info.local?.id, info.visitante?.id, info.local?.nombre, info.visitante?.nombre);

    // Mezclar 75% distribución Poisson/Dixon-Coles con 25% frecuencia empírica real de los últimos partidos de ambos clubes
    if (estado.probs && (formaL?.pj || 0) >= 5 && (formaV?.pj || 0) >= 5) {
        if (Number.isFinite(formaL.tasaBtts) && Number.isFinite(formaV.tasaBtts) && Number.isFinite(estado.probs.btts)) {
            const empBtts = 0.5 * (formaL.tasaBtts + formaV.tasaBtts);
            estado.probs.btts = +(0.75 * estado.probs.btts + 0.25 * empBtts).toFixed(4);
        }
        if (Number.isFinite(formaL.tasaOver25) && Number.isFinite(formaV.tasaOver25) && Number.isFinite(estado.probs.over25)) {
            const empO25 = 0.5 * (formaL.tasaOver25 + formaV.tasaOver25);
            estado.probs.over25 = +(0.75 * estado.probs.over25 + 0.25 * empO25).toFixed(4);
            estado.probs.under25 = +(1 - estado.probs.over25).toFixed(4);
        }
        if (Number.isFinite(formaL.tasaOver15) && Number.isFinite(formaV.tasaOver15) && Number.isFinite(estado.probs.over15)) {
            const empO15 = 0.5 * (formaL.tasaOver15 + formaV.tasaOver15);
            estado.probs.over15 = +(0.75 * estado.probs.over15 + 0.25 * empO15).toFixed(4);
            estado.probs.under15 = +(1 - estado.probs.over15).toFixed(4);
        }
    }

    if (estado.ht) {
        const h = estado.ht;
        const diffHT = (h.pL || 0) - (h.pV || 0);
        if (diffHT >= 0.08 && h.pGolAntesDescanso >= 0.68) {
            h.marcadorHT = '1-0';
        } else if (diffHT <= -0.08 && h.pGolAntesDescanso >= 0.68) {
            h.marcadorHT = '0-1';
        } else if (h.pGolAntesDescanso >= 0.78 && base.lambdaBaseL >= 1.65 && base.lambdaBaseV >= 1.55) {
            h.marcadorHT = '1-1';
        } else {
            h.marcadorHT = '0-0';
        }
    }

    const seleccion = seleccionarJugadaPrevia({ info, estado, formaL, formaV });
    if (!process.env.NODE_TEST_CONTEXT && !info.esPreviaDirecta) {
        try {
            const PREV_AP = require('./previa_aprendizaje');
            const oficialPrev = PREV_AP.obtenerPronosticoPreviaOficial
                ? PREV_AP.obtenerPronosticoPreviaOficial(info.partidoId)
                : null;
            const esCuotaBasuraVieja = oficialPrev && /^(1X|X2)$/.test(String(oficialPrev.clave_jugada || '')) &&
                (Number(oficialPrev.cuota) > 1.0 && Number(oficialPrev.cuota) < 1.35);
            if (oficialPrev && oficialPrev.clave_jugada && oficialPrev.mercado && !esCuotaBasuraVieja) {
                seleccion.operar = true;
                seleccion.decision = 'JUGADA PRE-PARTIDO OFICIAL';
                seleccion.jugada = {
                    clave: oficialPrev.clave_jugada,
                    tipo: PREV_AP.bucketMercadoPrevia(oficialPrev.clave_jugada) || 'PREVIA',
                    mercado: oficialPrev.mercado,
                    jugadaLimpia: oficialPrev.mercado,
                    cuotaMercado: Number.isFinite(Number(oficialPrev.cuota)) ? Number(oficialPrev.cuota) : null,
                    prob: Number.isFinite(Number(oficialPrev.prob_modelo)) ? Number(oficialPrev.prob_modelo) : 0.65,
                    esJugadaBloqueada: true
                };
            } else if (!opts.silencioso && opts.registrarOficial !== false && seleccion?.operar && seleccion?.jugada) {
                PREV_AP.registrarPronosticoPrevia({ esPrevia: true, info, base, formaL, formaV, estado, seleccion });
            }
        } catch (e) {}
    }
    const resultado = { esPrevia: true, info, base, formaL, formaV, estado, seleccion };
    return resultado;
}

function resumenTresPreguntasPrevia(analisis) {
    const { info, estado } = analisis;
    const p = estado?.probs || {};
    const h = estado?.ht || null;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visitante';
    const lamL = estado.lambdaBaseL ?? estado.lambdaVivoL ?? 1.2;
    const lamV = estado.lambdaBaseV ?? estado.lambdaVivoV ?? 1.0;

    // 1. Quién gana (FT) + marcador final coherente
    let quienGana = 'Duelo parejo en 90 min (sin ganador claro)';
    let marFT = estado.marcadorMasProbable || '1-1';
    let [ftL, ftV] = String(marFT).split('-').map(Number);
    if (!Number.isFinite(ftL) || !Number.isFinite(ftV)) { ftL = 1; ftV = 1; }

    let ladoFT = 'EMPATE';
    if (p.L >= 0.55) {
        quienGana = `Favorito claro ${loc} a ganar`;
        ladoFT = 'L';
        if (ftL <= ftV) marFT = p.btts >= 0.54 ? '2-1' : (lamL >= 2.0 ? '2-0' : '1-0');
    } else if (p.V >= 0.55) {
        quienGana = `Favorito claro ${vis} a ganar`;
        ladoFT = 'V';
        if (ftV <= ftL) marFT = p.btts >= 0.54 ? '1-2' : (lamV >= 2.0 ? '0-2' : '0-1');
    } else if (p.L - p.V >= 0.11 && p.L >= 0.42) {
        quienGana = `Ligera ventaja ${loc} (${loc} o Empate 1X)`;
        ladoFT = 'L';
        if (ftL <= ftV) marFT = p.btts >= 0.52 ? '2-1' : '1-0';
    } else if (p.V - p.L >= 0.11 && p.V >= 0.42) {
        quienGana = `Ligera ventaja ${vis} (${vis} o Empate X2)`;
        ladoFT = 'V';
        if (ftV <= ftL) marFT = p.btts >= 0.52 ? '1-2' : '0-1';
    } else {
        marFT = (p.btts >= 0.52 || p.over25 >= 0.52) ? '1-1' : '0-0';
    }

    // 2. Ambos equipos marcan (BTTS)
    let bttsTexto = `Dividido (${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)} xG)`;
    if (p.btts >= 0.60 && lamL >= 1.10 && lamV >= 1.00) {
        bttsTexto = `SÍ (${loc} ${lamL.toFixed(2)} y ${vis} ${lamV.toFixed(2)} xG)`;
    } else if ((1 - p.btts) >= 0.62 && Math.min(lamL, lamV) <= 0.78) {
        const debil = lamL < lamV ? loc : vis;
        bttsTexto = `NO (${debil} con baja producción: ${Math.min(lamL, lamV).toFixed(2)} xG)`;
    }

    // 3. Primera mitad (1T) realista (en fútbol real ~38% de los 1T terminan 0-0; solo proyectar ventaja si hay brecha y ritmo 1T altos)
    let htTexto = 'Primera mitad pareja (0-0 probable)';
    if (h) {
        let marHT = '0-0';
        const diffHT = h.pL - h.pV;
        let lado1T = 'Empate parcial al descanso';
        if (diffHT >= 0.12 && ladoFT !== 'V' && h.pGolAntesDescanso >= 0.68) {
            lado1T = diffHT >= 0.16 ? `Ventaja de ${loc} al descanso` : `Ligera ventaja de ${loc} en 1T`;
            marHT = '1-0';
        } else if (diffHT <= -0.12 && ladoFT !== 'L' && h.pGolAntesDescanso >= 0.68) {
            lado1T = diffHT <= -0.16 ? `Ventaja de ${vis} al descanso` : `Ligera ventaja de ${vis} en 1T`;
            marHT = '0-1';
        } else if (h.pGolAntesDescanso >= 0.78 && lamL >= 1.65 && lamV >= 1.55) {
            lado1T = 'Primera mitad abierta de ida y vuelta';
            marHT = '1-1';
        } else {
            lado1T = 'Empate parcial al descanso';
            marHT = '0-0';
        }
        const gol1T = h.pGolAntesDescanso >= 0.70
            ? 'alta opción de gol en 1T'
            : (h.pGolAntesDescanso <= 0.56 ? '1T cerrado de estudio' : 'opción moderada de gol en 1T');
        htTexto = `${lado1T} (${gol1T}, marcador 1T proyectado ${marHT})`;
    }

    return { quienGana, marFT, bttsTexto, htTexto };
}

function formatearAnalisisPrevia(analisis) {
    const { info, formaL, formaV, seleccion } = analisis;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visitante';
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const r3 = resumenTresPreguntasPrevia(analisis);

    let msg = `<b>PRONÓSTICO PRE-PARTIDO</b>\n` +
        `<b>${loc} vs ${vis}</b> (${ligaVis} | ${info.estado || 'Programado'})\n`;

    if (info.cuotas?.H && info.cuotas?.A) {
        const totL = info.cuotas.lineaTotales && info.cuotas.Over ? ` | O/U ${info.cuotas.lineaTotales}: ${info.cuotas.Over}/${info.cuotas.Under}` : '';
        msg += `Cuotas: ${loc} ${info.cuotas.H} | Empate ${info.cuotas.D} | ${vis} ${info.cuotas.A}${totL}\n`;
    }
    if (info.alineaciones?.disponible && (info.alineaciones.rotacionFuerteL || info.alineaciones.rotacionFuerteV)) {
        const rotPartes = [];
        if (info.alineaciones.rotacionFuerteL) rotPartes.push(`${loc} ${info.alineaciones.cambiosL} cambios`);
        if (info.alineaciones.rotacionFuerteV) rotPartes.push(`${vis} ${info.alineaciones.cambiosV} cambios`);
        msg += `Alineación (rotación): ${rotPartes.join(' | ')}\n`;
    }

    const basePartes = [];
    if ((formaL?.pj || 0) > 0 || (formaV?.pj || 0) > 0) {
        const splitL = (formaL?.pjCasa >= 3 && Number.isFinite(formaL.gfCasa)) ? `, Casa ${formaL.gfCasa}/${formaL.gcCasa}` : '';
        const splitV = (formaV?.pjFuera >= 3 && Number.isFinite(formaV.gfFuera)) ? `, Visita ${formaV.gfFuera}/${formaV.gcFuera}` : '';
        basePartes.push(`${loc} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC${splitL}) vs ${vis} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC${splitV})`);
    }
    if (info.tabla?.local?.rank && info.tabla?.visita?.rank) {
        basePartes.push(`Tabla #${info.tabla.local.rank} vs #${info.tabla.visita.rank}`);
    } else if ((formaL?.pjTemporada || 0) >= 6 && (formaV?.pjTemporada || 0) >= 6 && Number.isFinite(formaL?.ppgTemporada) && Number.isFinite(formaV?.ppgTemporada)) {
        basePartes.push(`Temporada: ${loc} ${formaL.ppgTemporada} pts/PJ vs ${vis} ${formaV.ppgTemporada} pts/PJ`);
    }
    if (info.h2h?.resumen) {
        basePartes.push(info.h2h.resumen);
    }
    if (basePartes.length) {
        msg += `<b>Base:</b> ${basePartes.join(' · ')}\n`;
    }

    msg += `<b>1. ¿Quién gana? (Final FT):</b> ${r3.quienGana} (${r3.marFT})\n` +
        `<b>2. ¿Ambos equipos marcan? (BTTS):</b> ${r3.bttsTexto}\n` +
        `<b>3. ¿Cómo queda la 1.ª mitad? (1T):</b> ${r3.htTexto}\n`;

    let riesgoNivel = 'MEDIO';
    if (!seleccion?.operar) riesgoNivel = 'ALTO';
    else if (seleccion.jugada?.cuotaMercado && !info.esPreviaDirecta && (formaL?.pj >= 6 && formaV?.pj >= 6)) riesgoNivel = 'BAJO';

    if (seleccion?.operar && seleccion?.jugada) {
        const j = seleccion.jugada;
        const cTxt = j.cuotaMercado ? ` | Ref. ${Number(j.cuotaMercado).toFixed(2)}` : '';
        msg += `<b>JUGADA PRE-PARTIDO:</b> ${j.jugadaLimpia}${cTxt} | Riesgo: ${riesgoNivel}\n`;
        if (seleccion.alternativa) {
            const altC = seleccion.alternativa.cuotaMercado ? ` (Ref. ${Number(seleccion.alternativa.cuotaMercado).toFixed(2)})` : '';
            msg += `<b>Alternativa:</b> ${seleccion.alternativa.jugadaLimpia}${altC}\n`;
        }
    } else if (seleccion?.inclinacion) {
        const inc = seleccion.inclinacion;
        msg += `<b>JUGADA PRE-PARTIDO:</b> ${inc.jugadaLimpia} | Riesgo: ALTO\n`;
    } else {
        msg += `<b>Estado:</b> Sin datos suficientes para pronosticar.\n`;
    }

    return msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1');
}

function prioridadLigaPrevia(ligaId, ligaNombre) {
    if (esLigaUniversitaria(ligaId, ligaNombre)) return 4;
    const s = `${ligaId || ''} ${ligaNombre || ''}`.toLowerCase();
    if (/\b(u17|u19|u20|u21|u23|sub[-\s]?\d+|youth|juvenil|reserve|reservas|premier league 2)\b/.test(s)) return 3;
    if (/^(eng\.1|esp\.1|ita\.1|ger\.1|fra\.1|ned\.1|por\.1|bra\.1|arg\.1|mex\.1|usa\.1|tur\.1|gre\.1|bel\.1|sco\.1|sui\.1|aut\.1|rus\.1|per\.1|col\.1|chi\.1|ecu\.1|uru\.1|par\.1|bol\.1|ven\.1|jpn\.1|kor\.1|ksa\.1|aus\.1|eng\.2|esp\.2|ita\.2|ger\.2|fra\.2|bra\.2|uefa\.champions|uefa\.europa|uefa\.europa\.conf|conmebol\.libertadores|conmebol\.sudamericana|concacaf\.champions|afc\.champions|fifa\.world|uefa\.nations|conmebol\.america|uefa\.euro)$/i.test(String(ligaId || ''))) {
        return 1;
    }
    return 2;
}

async function escanearPreviaHoy(maxAnalizar = 8) {
    const todos = await obtenerPartidosGlobal({ soloEnVivo: false }).catch(() => []);
    const programados = todos
        .filter(p => p && !p.esEnVivo && !p.esFinal)
        .sort((a, b) => {
            const pA = prioridadLigaPrevia(a.ligaId, a.ligaNombre);
            const pB = prioridadLigaPrevia(b.ligaId, b.ligaNombre);
            if (pA !== pB) return pA - pB;
            return (a.fecha instanceof Date ? a.fecha.getTime() : 0) - (b.fecha instanceof Date ? b.fecha.getTime() : 0);
        });

    if (!programados.length) {
        return {
            totalProgramados: 0,
            oportunidades: [],
            todos,
            texto: `<b>PREVIA DE HOY</b>\nSin partidos programados pendientes en ESPN.`
        };
    }

    const poolSize = Math.min(programados.length, Math.max(maxAnalizar * 3, 24));
    const objetivos = programados.slice(0, poolSize);
    const analizadosPool = [];
    const batchSize = 8;
    for (let i = 0; i < objetivos.length; i += batchSize) {
        const lote = objetivos.slice(i, i + batchSize);
        const resLote = (await Promise.all(lote.map(p => analizarPartidoPrevia(p, { silencioso: true }).catch(() => null)))).filter(Boolean);
        analizadosPool.push(...resLote);
    }

    const baseOrden = analizadosPool
        .filter(a => a.seleccion?.operar && a.seleccion?.jugada)
        .sort((a, b) => {
            const cA = Number(a.seleccion?.jugada?.cuotaMercado) > 1 ? 0 : 1;
            const cB = Number(b.seleccion?.jugada?.cuotaMercado) > 1 ? 0 : 1;
            if (cA !== cB) return cA - cB;
            const tA = prioridadLigaPrevia(a.info?.ligaId, a.info?.ligaNombre);
            const tB = prioridadLigaPrevia(b.info?.ligaId, b.info?.ligaNombre);
            if (tA !== tB) return tA - tB;
            return (b.seleccion?.scoreInterno || 0) - (a.seleccion?.scoreInterno || 0);
        });
    const oportunidades = baseOrden.slice(0, maxAnalizar);

    if (!oportunidades.length) {
        return {
            totalProgramados: programados.length,
            oportunidades: [],
            todos,
            texto: `<b>PRONÓSTICOS PRE-PARTIDO DE HOY</b> (0 de ${programados.length})\n` +
                `Se evaluaron ${analizadosPool.length} partidos programados, pero ninguno superó el filtro de cuotas/historial verificado para publicar pronóstico oficial.`
        };
    }

    let msg = `<b>PRONÓSTICOS PRE-PARTIDO DE HOY</b> (${oportunidades.length} verificados de ${programados.length})\n\n`;
    const PREV_AP = !process.env.NODE_TEST_CONTEXT ? require('./previa_aprendizaje') : null;

    oportunidades.forEach((a, i) => {
        if (PREV_AP) {
            try { PREV_AP.registrarPronosticoPrevia(a); } catch (e) {}
        }
        const { info, seleccion } = a;
        const r3 = resumenTresPreguntasPrevia(a);
        const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
        const j = seleccion.jugada;
        const riesgo = j.cuotaMercado ? 'BAJO' : 'MEDIO';
        const cTxt = j.cuotaMercado
            ? ` | Ref. ${Number(j.cuotaMercado).toFixed(2)}`
            : '';
        msg += `<b>${i + 1}. ${info.local.nombre} vs ${info.visitante.nombre}</b> (${ligaVis} | ${info.estado})\n` +
            `FT: ${r3.quienGana} (${r3.marFT}) | 1T: ${r3.htTexto}\n` +
            `BTTS: ${r3.bttsTexto}\n` +
            `<b>Pronóstico:</b> ${j.jugadaLimpia}${cTxt} | Riesgo: ${riesgo}\n\n`;
    });

    return {
        totalProgramados: programados.length,
        oportunidades,
        todos,
        texto: msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1')
    };
}

function resolverCuotaDetalleParaMercado(jugada, cuotas, ctx = {}) {
    if (!jugada || !cuotas) return null;
    const live = cuotas.live || null;
    const hayLive = !!(live && (live.H > 1.01 || live.D > 1.01 || live.A > 1.01 || live.Over > 1.01 || live.Under > 1.01));
    const golesAct = Number(ctx.golesActuales) || 0;
    const minAct = Number(ctx.minuto) || 0;

    // Detectar si el feed live repite exactamente la misma línea 1X2 o Totales pre-partido cuando ya hubo goles (cuota congelada)
    const live1X2Congelada = Boolean(
        golesAct > 0 && live &&
        Number(cuotas.H) > 1.01 && Number(cuotas.D) > 1.01 && Number(cuotas.A) > 1.01 &&
        Number(live.H) > 1.01 && Number(live.D) > 1.01 && Number(live.A) > 1.01 &&
        Math.abs(Number(live.H) - Number(cuotas.H)) < 1e-3 &&
        Math.abs(Number(live.D) - Number(cuotas.D)) < 1e-3 &&
        Math.abs(Number(live.A) - Number(cuotas.A)) < 1e-3
    );
    const liveTotCongelada = Boolean(
        golesAct > 0 && live &&
        Number.isFinite(Number(cuotas.lineaTotales)) && Number.isFinite(Number(live.lineaTotales)) &&
        Math.abs(Number(live.lineaTotales) - Number(cuotas.lineaTotales)) < 0.05 &&
        Number(cuotas.Over) > 1.01 && Number(cuotas.Under) > 1.01 &&
        Number(live.Over) > 1.01 && Number(live.Under) > 1.01 &&
        Math.abs(Number(live.Over) - Number(cuotas.Over)) < 1e-3 &&
        Math.abs(Number(live.Under) - Number(cuotas.Under)) < 1e-3
    );

    const probarFuente = (src, esLive) => {
        if (!src) return null;
        if (esLive && live1X2Congelada && ['L', 'E', 'V', '1X', 'X2', 'DNB_L', 'DNB_V'].includes(jugada.clave)) {
            return null;
        }
        if (jugada.clave === 'L' && src.H > 1.01) return { cuota: src.H, esLive };
        if (jugada.clave === 'E' && src.D > 1.01) return { cuota: src.D, esLive };
        if (jugada.clave === 'V' && src.A > 1.01) return { cuota: src.A, esLive };
        if (jugada.clave === '1X' || jugada.clave === 'X2' || jugada.clave === 'DNB_L' || jugada.clave === 'DNB_V') {
            try {
                const der = ODDS.derivarDe1X2(src);
                if (jugada.clave === '1X' && der.m1X > 1.01) return { cuota: der.m1X, esLive };
                if (jugada.clave === 'X2' && der.mX2 > 1.01) return { cuota: der.mX2, esLive };
                if (jugada.clave === 'DNB_L' && der.dnbL > 1.01) return { cuota: der.dnbL, esLive };
                if (jugada.clave === 'DNB_V' && der.dnbV > 1.01) return { cuota: der.dnbV, esLive };
            } catch (e) {}
        }
        const mTot = String(jugada.clave || '').match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (mTot && Number.isFinite(src.lineaTotales)) {
            if (!esLive && (minAct >= 10 || golesAct > 0)) return null;
            if (esLive && liveTotCongelada) return null;
            const linea = Number(mTot[2]);
            if (Math.abs(src.lineaTotales - linea) < 0.05) {
                const c = mTot[1] === 'OVER' ? src.Over : src.Under;
                if (c > 1.01) return { cuota: c, esLive };
            }
        }
        return null;
    };
    const resLive = probarFuente(live, true);
    if (resLive) return resLive;
    // Si ya existe feed Live Odds, o ya pasó el min 10, o ya hubo goles, jamás usar cuotas pre-partido obsoletas
    if (hayLive || minAct >= 10 || golesAct > 0) return null;
    return probarFuente(cuotas, false);
}

function resolverCuotaRealParaMercado(jugada, cuotas, ctx = {}) {
    return resolverCuotaDetalleParaMercado(jugada, cuotas, ctx)?.cuota || null;
}

function evaluarEVJugada(jugada, estado, cuotas) {
    if (!jugada || !estado?.probs || !cuotas) return null;
    const det = resolverCuotaDetalleParaMercado(jugada, cuotas, {
        minuto: estado.minuto,
        golesActuales: estado.golesActuales
    });
    if (!det || !det.esLive || !(det.cuota > 1.01)) return null;
    const p = estado.probs;
    let prob = null;
    if (jugada.clave === 'L') prob = p.L;
    else if (jugada.clave === 'E') prob = p.E;
    else if (jugada.clave === 'V') prob = p.V;
    else if (jugada.clave === '1X') prob = p['1X'];
    else if (jugada.clave === 'X2') prob = p.X2;
    else if (jugada.clave === 'DNB_L') prob = p.dnbL;
    else if (jugada.clave === 'DNB_V') prob = p.dnbV;
    else {
        const mTot = String(jugada.clave || '').match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (mTot) {
            const linea = Number(mTot[2]);
            const gAct = Number(estado.golesActuales) || 0;
            if (mTot[1] === 'OVER') {
                if (Math.abs(linea - (gAct + 0.5)) < 0.05) prob = p.alMenosUnGolMas;
                else if (Math.abs(linea - 1.5) < 0.05) prob = p.over15;
                else if (Math.abs(linea - 2.5) < 0.05) prob = p.over25;
                else if (Math.abs(linea - 3.5) < 0.05) prob = p.over35;
            } else {
                if (Math.abs(linea - (gAct + 0.5)) < 0.05) prob = p.sinMasGoles;
                else if (Math.abs(linea - 1.5) < 0.05) prob = p.under15;
                else if (Math.abs(linea - 2.5) < 0.05) prob = p.under25;
                else if (Math.abs(linea - 3.5) < 0.05) prob = p.under35;
            }
        }
    }
    if (!Number.isFinite(prob)) return null;
    const ev = +(prob * det.cuota - 1).toFixed(4);
    return { cuota: det.cuota, probModelo: +prob.toFixed(4), ev, esLive: det.esLive };
}

/**
 * Traduce la proyección numérica del modelo (1X2, gol adicional, próximo gol y
 * marcador más probable) a lectura clara sin porcentajes.
 */
function describirTendenciaModelo(analisis) {
    const { info, estado } = analisis || {};
    const p = estado?.probs;
    if (!info || !p) return '';
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';

    let escenario1X2;
    if (p.E >= p.L && p.E >= p.V) {
        if (p.L >= p.V + 0.08 && p['1X'] >= 0.70) escenario1X2 = `empate con inclinación hacia ${loc} (1X)`;
        else if (p.V >= p.L + 0.08 && p.X2 >= 0.70) escenario1X2 = `empate con inclinación hacia ${vis} (X2)`;
        else escenario1X2 = 'empate como resultado más probable';
    } else if (p.L >= p.V) {
        escenario1X2 = p.L >= 0.55 ? `triunfo de ${loc}` : `duelo equilibrado inclinado hacia ${loc} o empate`;
    } else {
        escenario1X2 = p.V >= 0.55 ? `triunfo de ${vis}` : `duelo equilibrado inclinado hacia ${vis} o empate`;
    }

    let escenarioGol;
    if (p.alMenosUnGolMas >= 0.62) {
        let quien = 'ambos con opciones';
        if (p.proxGolL >= p.proxGolV * 1.35) quien = `más probable que anote ${loc}`;
        else if (p.proxGolV >= p.proxGolL * 1.35) quien = `más probable que anote ${vis}`;
        escenarioGol = `probable al menos un gol más (${quien})`;
    } else if (p.sinMasGoles >= 0.60) {
        escenarioGol = 'tendencia a que no caigan más goles';
    } else {
        escenarioGol = 'opción dividida de gol adicional';
    }

    let marcadorProy = estado.marcadorMasProbable;
    if (p.alMenosUnGolMas >= 0.62 && marcadorProy === `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`) {
        const gL = Number(info.local?.goles) || 0;
        const gV = Number(info.visitante?.goles) || 0;
        marcadorProy = p.proxGolL >= p.proxGolV ? `${gL + 1}-${gV}` : `${gL}-${gV + 1}`;
    }
    if (marcadorProy) {
        const [mL, mV] = String(marcadorProy).split('-').map(Number);
        if (Number.isFinite(mL) && Number.isFinite(mV)) {
            if ((p.L >= 0.55 || escenario1X2.includes(`triunfo de ${loc}`) || escenario1X2.includes(`inclinado hacia ${loc}`)) && mL <= mV) {
                marcadorProy = `${Math.max(mL, mV + 1)}-${mV}`;
            } else if ((p.V >= 0.55 || escenario1X2.includes(`triunfo de ${vis}`) || escenario1X2.includes(`inclinado hacia ${vis}`)) && mV <= mL) {
                marcadorProy = `${mL}-${Math.max(mV, mL + 1)}`;
            } else if (escenario1X2 === 'empate como resultado más probable' && mL !== mV) {
                const eq = Math.max(mL, mV);
                marcadorProy = `${eq}-${eq}`;
            }
        }
    }
    const marcador = marcadorProy ? ` · marcador final proyectado ${marcadorProy}` : '';
    let bloqueHT = '';
    if (estado.ht) {
        const h = estado.ht;
        const marAct = `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`;
        let marHTVis = h.marcadorHT;
        if (h.pGolAntesDescanso >= 0.56 && marHTVis === marAct) {
            const gLAct = Number(info.local?.goles) || 0;
            const gVAct = Number(info.visitante?.goles) || 0;
            marHTVis = h.pL >= h.pV ? `${gLAct + 1}-${gVAct}` : `${gLAct}-${gVAct + 1}`;
        }
        const [htLStr, htVStr] = String(marHTVis || '').split('-');
        const htLNum = Number(htLStr);
        const htVNum = Number(htVStr);
        let favHT;
        if (h.pGolAntesDescanso >= 0.56 && Number.isFinite(htLNum) && Number.isFinite(htVNum) && htLNum !== htVNum) {
            favHT = htLNum > htVNum ? `ventaja de ${loc} al descanso` : `ventaja de ${vis} al descanso`;
        } else {
            favHT = h.pE >= h.pL && h.pE >= h.pV
                ? 'empate al descanso'
                : (h.pL >= h.pV ? `ventaja de ${loc} al descanso` : `ventaja de ${vis} al descanso`);
        }
        const golHT = h.pGolAntesDescanso >= 0.56
            ? 'alta opción de otro gol antes del descanso'
            : (h.pGolAntesDescanso <= 0.36 ? 'baja opción de otro gol antes del descanso' : 'opción moderada de gol en 1T');
        bloqueHT = ` Al descanso (1T): ${favHT} (${golHT}, marcador HT ${marHTVis}).`;
    }
    if (!info.telemetriaDisponible && info.minuto >= 10) {
        return `Lectura preliminar (sin stats de cancha): apunta a ${escenario1X2} y ${escenarioGol}${marcador}.${bloqueHT}`;
    }
    return `Final (FT): ${escenario1X2} y ${escenarioGol}${marcador}.${bloqueHT}`;
}

/**
 * Calcula el riesgo de forma puramente matemática y continua (indiceRiesgo en 0..1)
 * directamente desde las salidas del algoritmo (probabilidad de fallo, fragilidad ante
 * 1 gol adverso según tiempo/lambdas restantes, presión relativa en contra 10-vs-1 y
 * incertidumbre de datos). Sin reglas fijas tipo "if min >= 75 entonces MEDIO".
 */
function evaluarRiesgoYSugerencia(analisis) {
    const { info, estado, formaL, formaV, seleccion } = analisis || {};
    if (!info || !estado) return { nivel: 'ALTO', indiceRiesgo: 1, resumen: 'Sin lectura suficiente para medir riesgo.', sugerencia: 'No arriesgar a ciegas.' };

    const min = estado.minuto || 0;
    const p = estado.probs || {};
    const sotTotal = (estado.sotL || 0) + (estado.sotV || 0);
    const shotsTotal = (estado.shotsL || 0) + (estado.shotsV || 0);
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const rem = estado.esTiempoAnadido ? 0.04 : U.clamp((90 - min) / 90, 0.03, 1.0);
    const lamRemL = Number.isFinite(Number(estado.lambdaRemL)) ? Number(estado.lambdaRemL) : (U.finito(estado.lambdaVivoL, 1.2) * rem);
    const lamRemV = Number.isFinite(Number(estado.lambdaRemV)) ? Number(estado.lambdaRemV) : (U.finito(estado.lambdaVivoV, 1.0) * rem);

    const factores = [];

    if (!info.telemetriaDisponible && min >= 10) {
        if (seleccion?.operar && seleccion?.jugada) {
            const pSelST = obtenerProbTesis(seleccion.jugada.clave, estado);
            const pFalloST = Number.isFinite(pSelST) ? U.clamp(1 - pSelST, 0.05, 0.60) : 0.35;
            const idxST = +(U.clamp(0.45 * pFalloST + 0.22, 0, 1)).toFixed(3);
            const nivST = idxST < 0.27 ? 'BAJO' : (idxST <= 0.48 ? 'MEDIO' : 'ALTO');
            return {
                nivel: nivST,
                indiceRiesgo: idxST,
                resumen: `Riesgo ${nivST} (respaldo previo y marcador en vivo; sin conteo de remates en este torneo).`,
                sugerencia: `Se puede operar con prudencia en ${seleccion.jugada.jugadaLimpia}${seleccion.alternativa ? `, o cubrirte con ${seleccion.alternativa.jugadaLimpia}` : ''}.`
            };
        }
        return {
            nivel: 'ALTO',
            indiceRiesgo: 0.85,
            resumen: 'ESPN no entrega estadísticas en vivo (tiros, despejes ni córners).',
            sugerencia: 'No arriesgar: sin datos reales de cancha es apostar a ciegas.'
        };
    }

    const clave = String(seleccion?.jugada?.clave || seleccion?.inclinacion?.clave || '').toUpperCase();
    const probSel = clave ? obtenerProbTesis(clave, estado) : null;
    const pFallo = Number.isFinite(probSel) ? U.clamp(1 - probSel, 0.02, 0.85) : 0.48;

    // 1. Fragilidad matemática ante 1 solo gol adverso (0 para mercados de gol a favor; alta cuando 1 gol rival destruye la jugada sin tiempo de respuesta)
    const pGolLRest = 1 - Math.exp(-Math.max(lamRemL, 0.01));
    const pGolVRest = 1 - Math.exp(-Math.max(lamRemV, 0.01));
    const pGolTotRest = 1 - Math.exp(-Math.max(lamRemL + lamRemV, 0.01));
    const faltaTiempoResp = 1 - U.clamp(rem * 1.25, 0.05, 0.80); // 0.20 en min 25, ~0.85 en min 80

    let fragilidadUnGol = 0;
    if (/^(OVER|HT_OVER|PROX_GOL|BTTS_SI)/.test(clave)) {
        // Para Over, el peligro no es un gol sino la sequía (pSinGol ya está en pFallo) + poco tiempo restante
        fragilidadUnGol = U.clamp((1 - rem) * 0.22, 0, 0.22);
    } else if (/^(UNDER|HT_UNDER)/.test(clave) || clave === 'E' || clave === 'HT_E') {
        fragilidadUnGol = U.clamp(pGolTotRest * (0.55 + 0.45 * faltaTiempoResp), 0, 1);
    } else if (clave === 'L' || clave === '1X' || clave === 'DNB_L' || clave === 'HT_L') {
        // Si anota el visitante: impacto proporcional a la falta de tiempo de reacción y probabilidad de gol rival
        const pesoDef = (clave === '1X') ? 0.85 : 1.0;
        fragilidadUnGol = U.clamp((0.40 * pGolVRest + 0.60 * Math.sqrt(pGolVRest)) * faltaTiempoResp * pesoDef, 0, 1);
    } else if (clave === 'V' || clave === 'X2' || clave === 'DNB_V' || clave === 'HT_V') {
        const pesoDef = (clave === 'X2') ? 0.85 : 1.0;
        fragilidadUnGol = U.clamp((0.40 * pGolLRest + 0.60 * Math.sqrt(pGolLRest)) * faltaTiempoResp * pesoDef, 0, 1);
    } else {
        fragilidadUnGol = 0.40;
    }

    // 2. Presión RELATIVA en contra (proporción real vs el rival: ej. 1 tiro propio vs 10 del rival = 91% de presión en contra)
    const pelL = 3.0 * (estado.sotL || 0) + 1.0 * (estado.shotsL || 0) + 1.5 * (estado.corL || 0);
    const pelV = 3.0 * (estado.sotV || 0) + 1.0 * (estado.shotsV || 0) + 1.5 * (estado.corV || 0);
    const shareAcumL = (pelL + 2.0) / (pelL + pelV + 4.0);
    const shareRecL = (estado.eventosRec10Total >= 3 && Number.isFinite(estado.sharePresionRec10L))
        ? estado.sharePresionRec10L
        : shareAcumL;
    // Combina presión reciente (60%) y acumulada (40%) en una proporción continua 0..1
    const shareL = 0.60 * shareRecL + 0.40 * shareAcumL;
    const shareV = 1 - shareL;

    let contraPresionRelativa = 0.25;
    if (clave === 'L' || clave === '1X' || clave === 'DNB_L' || clave === 'HT_L' || clave === 'PROX_GOL_L') {
        contraPresionRelativa = U.clamp(shareV + 0.25 * (estado.desgasteDefL || 0), 0, 1);
    } else if (clave === 'V' || clave === 'X2' || clave === 'DNB_V' || clave === 'HT_V' || clave === 'PROX_GOL_V') {
        contraPresionRelativa = U.clamp(shareL + 0.25 * (estado.desgasteDefV || 0), 0, 1);
    } else if (/^(OVER|HT_OVER|BTTS_SI)/.test(clave)) {
        const xgTot = (estado.xgVivoL || 0) + (estado.xgVivoV || 0);
        const xgEsp = Math.max((min / 90) * 2.2, 0.65);
        contraPresionRelativa = U.clamp(1 - (xgTot / (xgEsp * 1.45)), 0, 1);
        if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) contraPresionRelativa = U.clamp(contraPresionRelativa + 0.25, 0, 1);
    } else if (/^(UNDER|HT_UNDER)/.test(clave) || clave === 'E' || clave === 'HT_E') {
        const xgTot = (estado.xgVivoL || 0) + (estado.xgVivoV || 0);
        const xgEsp = Math.max((min / 90) * 2.4, 0.70);
        contraPresionRelativa = U.clamp(xgTot / (xgEsp * 1.35), 0, 1);
    }

    // 3. Incertidumbre de información / disrupciones reales del partido (continua)
    let incertidumbre = 0;
    if (min < 15) incertidumbre += U.clamp((15 - min) / 30, 0.05, 0.35);
    if (info.calidadDatos === 'MEDIA') incertidumbre += 0.08;
    if (estado.rojasL !== estado.rojasV) incertidumbre += 0.14;
    if (estado.posesionEsterilL || estado.posesionEsterilV) incertidumbre += 0.10;
    if (info.contextoVivo?.porteroSalioL || info.contextoVivo?.porteroSalioV || info.contextoVivo?.lesionPorteroL || info.contextoVivo?.lesionPorteroV) incertidumbre += 0.14;
    if (info.eliminatoria?.ventajaGlobalDecidida) incertidumbre += 0.12;
    if (info.eliminatoria?.esAmistoso && min >= 45) incertidumbre += 0.16;
    incertidumbre = U.clamp(incertidumbre, 0, 0.50);

    // Índice matemático continuo de riesgo (0.00 = riesgo mínimo, 1.00 = riesgo máximo)
    const indiceRiesgo = +U.clamp(
        0.42 * pFallo +
        0.33 * fragilidadUnGol +
        0.20 * contraPresionRelativa +
        0.25 * incertidumbre +
        (seleccion?.operar ? 0 : 0.18),
        0, 1
    ).toFixed(3);

    if (fragilidadUnGol >= 0.35) factores.push('alta sensibilidad a un gol aislado en este tramo');
    if (contraPresionRelativa >= 0.55) factores.push('presión relativa rival elevada frente a esta lectura');
    if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) factores.push('muro defensivo rival (despejes y bloqueos altos)');
    if (estado.rojasL !== estado.rojasV) factores.push('expulsión en cancha altera el guion');
    if (info.contextoVivo?.porteroSalioL || info.contextoVivo?.porteroSalioV) factores.push('incidencia en portería');
    if (min < 15) factores.push(`muestra temprana (${min}')`);

    const nivel = indiceRiesgo < 0.27 ? 'BAJO' : (indiceRiesgo <= 0.48 ? 'MEDIO' : 'ALTO');
    const motivoRiesgo = factores.length ? factores.slice(0, 2).join('; ') : 'probabilidad alta y presión relativa favorable';

    if (seleccion?.operar && seleccion?.jugada) {
        const sug = nivel === 'BAJO'
            ? `Respaldo sólido en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`
            : (nivel === 'MEDIO'
                ? `Entrada moderada en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`
                : `Entrada especulativa en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`);
        return { nivel, indiceRiesgo, resumen: `Riesgo ${nivel} (${motivoRiesgo}).`, sugerencia: sug };
    }

    // No opera de forma segura: medir si vale la pena arriesgar o pasar
    const lineaInm = (estado.golesActuales || 0) + 0.5;
    let sugNoOp = seleccion?.cambioTesisNota || 'Mejor no arriesgar ahora: no hay ventaja clara frente al riesgo.';
    if (!seleccion?.cambioTesisNota && min < 45 && estado.ht) {
        if (estado.ht.pGolAntesDescanso >= 0.56 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV)) {
            sugNoOp = `Si decides arriesgar con prudencia en 1T: el modelo proyecta gol antes del descanso (HT ${estado.ht.marcadorHT}), opción Más de ${lineaInm} Goles (1T).`;
        } else if (estado.ht.pGolAntesDescanso >= 0.52 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV) && shotsTotal >= 4) {
            sugNoOp = `Si quieres arriesgar en 1T: hay llegada (HT esperado ${estado.ht.marcadorHT}), busca Más de ${lineaInm} Goles (1T) solo si sube la presión.`;
        } else if (estado.ht.pE >= 0.62 && info.local.goles === info.visitante.goles && sotTotal <= 3) {
            sugNoOp = `Si buscas arriesgar en 1T: duelo cerrado (${sotTotal} al arco), inclinado a Empate 1er Tiempo (HT ${estado.ht.marcadorHT}).`;
        } else {
            sugNoOp = `No arriesgar en 1T todavía (${motivoRiesgo}); espera al minuto 25-30 o al segundo tiempo.`;
        }
    } else if (!seleccion?.cambioTesisNota && p.alMenosUnGolMas >= 0.60 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV)) {
        const lado = p.proxGolL >= p.proxGolV * 1.3 ? loc : (p.proxGolV >= p.proxGolL * 1.3 ? vis : 'cualquiera de los dos');
        sugNoOp = `Si asumes riesgo moderado: el modelo ve gol probable (inclinado a ${lado}), opción especulativa Más de ${lineaInm} Goles.`;
    } else if (!seleccion?.cambioTesisNota && (formaL?.pj >= 3 || formaV?.pj >= 3) && min < 22) {
        sugNoOp = `Partido recién arrancado: espera 10-15 minutos para confirmar si el ritmo de tiros acompaña al estudio previo.`;
    }

    return { nivel, indiceRiesgo, resumen: `Riesgo ${nivel} (${motivoRiesgo}).`, sugerencia: sugNoOp };
}

function resumirIncidenciasVivas(info) {
    if (!info) return '';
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
        const palos = [];
        if (cv.palosL > 0) palos.push(`${loc} ${cv.palosL}`);
        if (cv.palosV > 0) palos.push(`${vis} ${cv.palosV}`);
        if (palos.length) partes.push(`tiros al palo (${palos.join(' · ')})`);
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

/**
 * Formato limpio para el usuario: SIN porcentajes ni @cuota, con lectura clara,
 * incidencias reales en cancha (lesiones, palos, rotación) y un solo pronóstico oficial.
 */
function formatearAnalisisEnVivo(analisis) {
    const { info, estado, formaL, formaV, seleccion } = analisis;
    const marcador = `${info.local.goles} - ${info.visitante.goles}`;
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const encabezado = `<b>${info.local.nombre} ${marcador} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"} | ${ligaVis})`;

    const tendencia = describirTendenciaModelo(analisis);
    const lineaTendencia = tendencia ? `\n<b>Proyección:</b> ${tendencia}` : '';
    const riesgo = evaluarRiesgoYSugerencia(analisis);

    const incTxt = resumirIncidenciasVivas(info);
    const lineaIncidencias = incTxt ? `\n<b>Incidencias:</b> ${incTxt}.` : '';

    const datosCancha = (info.telemetriaDisponible && estado)
        ? `\n<b>Datos:</b> ${info.local.nombre} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${info.visitante.nombre} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes).`
        : ((formaL?.pj || formaV?.pj)
            ? `\n<b>Previo:</b> ${info.local.nombre} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC) vs ${info.visitante.nombre} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`
            : '');

    const motivoPrincipal = Array.isArray(seleccion?.motivos)
        ? seleccion.motivos
            .map(m => String(m || '').replace(/^[📌⚠️🎯⚖️\s]+/, '').replace(/1\.er/gi, '1er').trim())
            .find(m => m && !/fijada en el min|Se mantiene/i.test(m))
        : '';
    const lineaPorQue = motivoPrincipal
        ? `\n<b>Base:</b> ${motivoPrincipal}`
        : (riesgo?.resumen ? `\n<b>Base:</b> ${String(riesgo.resumen).replace(/1\.er/gi, '1er')}` : '');

    if (!seleccion.operar) {
        const inc = seleccion.inclinacion;
        const bloqueInc = inc
            ? `\n<b>JUGADA:</b> ${inc.jugadaLimpia} | Riesgo: ALTO`
            : `\n<b>DECISIÓN:</b> ${seleccion.decision} | Riesgo: ALTO`;
        return `${encabezado}${lineaTendencia}${bloqueInc}${lineaPorQue}${lineaIncidencias}${datosCancha}`
            .replace(/1\.er/gi, '1er')
            .replace(/%/g, ' pct')
            .replace(/@(\d)/g, '$1');
    }

    const j = seleccion.jugada;
    const cuotaTxt = (j.cuotaEsLive && j.cuotaMercado !== null && j.cuotaMercado !== undefined && Number(j.cuotaMercado) > 1.01)
        ? ` | Ref. live ${Number(j.cuotaMercado).toFixed(2)}`
        : '';
    const alt = seleccion.alternativa
        ? `\n<b>Alternativa:</b> ${seleccion.alternativa.jugadaLimpia}`
        : '';
    const etiquetaJugada = j.esJugadaBloqueada
        ? `JUGADA OFICIAL (fijada min ${j.minutoOriginal ?? '-'}'${j.marcadorOriginal ? `, ${j.marcadorOriginal}` : ''})`
        : 'PRONÓSTICO';
    const notaAlerta = seleccion.cambioTesisNota ? `\n${seleccion.cambioTesisNota}` : '';

    return `${encabezado}${lineaTendencia}\n<b>${etiquetaJugada}:</b> ${j.jugadaLimpia}${cuotaTxt} | Riesgo: ${riesgo.nivel}${alt}${lineaPorQue}${notaAlerta}${lineaIncidencias}${datosCancha}`
        .replace(/1\.er/gi, '1er')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1');
}

const partidosEntregadosRadar = new Set();
function limpiarRadarEntregados() {
    partidosEntregadosRadar.clear();
}

function obtenerPartidosOmitidosRadar(opts = {}) {
    const omitidos = new Set(partidosEntregadosRadar);
    if (Array.isArray(opts.omitirIds)) {
        for (const id of opts.omitirIds) if (id) omitidos.add(String(id));
    }
    if (!process.env.NODE_TEST_CONTEXT && AA && typeof AA.obtenerPartidosMostradosAlUsuario === 'function') {
        for (const id of AA.obtenerPartidosMostradosAlUsuario()) {
            omitidos.add(String(id));
        }
    }
    return omitidos;
}

/**
 * Escanea partidos EN VIVO en todas las ligas ESPN y entrega una tanda limpia de
 * hasta 3 pronósticos claros (1 solo pronóstico oficial por partido, sin "Otros en juego"
 * ni "Sin señal"). En cada nueva llamada a `/radar`, omite los partidos ya entregados
 * al usuario y busca otros partidos nuevos en juego.
 */
async function escanearRadarEnVivo(maxCandidatos = 40, opts = {}) {
    const tanda = Math.max(1, Number(opts.tanda) || 3);
    const omitirYaMostrados = opts.omitirYaMostrados !== false;
    const vivos = Array.isArray(opts.vivosOverride)
        ? opts.vivosOverride
        : await obtenerPartidosGlobal({ soloEnVivo: true });

    if (!vivos.length) {
        return {
            totalEnVivo: 0,
            oportunidades: [],
            omitidosCount: 0,
            texto: '<b>RADAR EN VIVO</b>\nSin partidos en juego en ESPN.'
        };
    }

    // Priorizar ligas profesionales sobre universitarias NCAA
    const vivosRadar = vivos.filter(p => !esLigaUniversitaria(p.ligaId, p.ligaNombre));
    const poolBase = vivosRadar.length ? vivosRadar : vivos;

    const omitidos = omitirYaMostrados ? obtenerPartidosOmitidosRadar(opts) : new Set();
    const poolNuevo = poolBase.filter(p => !omitidos.has(String(p.id || p.partidoId)));
    const omitidosCount = poolBase.length - poolNuevo.length;

    if (!poolNuevo.length) {
        return {
            totalEnVivo: vivos.length,
            oportunidades: [],
            omitidosCount,
            texto: `<b>RADAR EN VIVO (${vivos.length} en juego)</b>\nYa te entregué los pronósticos de los partidos en juego disponibles (${omitidosCount} omitidos). Cuando arranque otro partido claro aparecerá aquí.`
        };
    }

    const ordenados = poolNuevo.slice().sort((a, b) => {
        const ma = parsearMinuto(a.estado).minuto;
        const mb = parsearMinuto(b.estado).minuto;
        const prio = m => (m >= 12 && m <= 80) ? 2 : ((m >= 1 && m < 12) ? 1 : 0);
        return prio(mb) - prio(ma);
    }).slice(0, Math.max(tanda, Number(maxCandidatos) || 40));

    const analizarFn = typeof opts.analizarOverride === 'function'
        ? opts.analizarOverride
        : (p => analizarPartidoEnVivo(p, { guardarSnapshot: false, origen: 'RADAR', registrarOficial: false }).catch(() => null));

    // Escaneo por lotes paralelos de 8 para cubrir todo el tablero sin saturar ESPN
    const resultados = [];
    const batchSize = 8;
    for (let i = 0; i < ordenados.length; i += batchSize) {
        const lote = ordenados.slice(i, i + batchSize);
        const resLote = (await Promise.all(lote.map(p => Promise.resolve(analizarFn(p)).catch(() => null)))).filter(Boolean);
        resultados.push(...resLote);
    }

    const scoreOrden = r => {
        const margen = Math.abs((r.info.local?.goles || 0) - (r.info.visitante?.goles || 0));
        const bonoCalidad = r.info?.calidadDatos === 'ALTA' ? 0.03 : 0;
        return (r.seleccion?.scoreInterno || 0) + bonoCalidad - (margen >= 2 ? 0.25 : 0);
    };
    const oportunidades = resultados
        .filter(r => r.seleccion?.operar && r.seleccion?.jugada && !omitidos.has(String(r.info?.partidoId)))
        .sort((a, b) => scoreOrden(b) - scoreOrden(a));

    if (!oportunidades.length) {
        const omitTxt = omitidosCount > 0 ? ` · ${omitidosCount} ya entregados` : '';
        return {
            totalEnVivo: vivos.length,
            oportunidades: [],
            omitidosCount,
            texto: `<b>RADAR EN VIVO (${vivos.length} en juego${omitTxt})</b>\nNo hay partidos nuevos con pronóstico claro en este momento. Cuando otro partido cumpla el criterio aparecerá en la próxima tanda.`
        };
    }

    const top = oportunidades.slice(0, tanda);
    // Registrar / marcar como entregados SOLO los partidos de esta tanda (máx. 3)
    for (const op of top) {
        if (omitirYaMostrados) {
            if (op.info?.partidoId) partidosEntregadosRadar.add(String(op.info.partidoId));
            registrarJugadaOficialAnalisis(op, { origen: 'RADAR' });
        }
    }

    const restantes = Math.max(0, oportunidades.length - top.length);
    const infoExtra = [
        omitidosCount > 0 ? `${omitidosCount} ya dados` : null,
        restantes > 0 ? `${restantes} más en cola` : null
    ].filter(Boolean).join(' · ');
    const subHeader = infoExtra ? ` · ${infoExtra}` : '';

    let msg = `<b>RADAR EN VIVO (${top.length} pronóstico${top.length === 1 ? '' : 's'} nuevos${subHeader})</b>\n\n`;
    top.forEach((op, idx) => {
        const { info, estado, seleccion } = op;
        const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
        const jR = seleccion.jugada;
        const riesgoR = evaluarRiesgoYSugerencia(op).nivel;
        const cuotaRadarTxt = (jR.cuotaEsLive && jR.cuotaMercado !== null && jR.cuotaMercado !== undefined && Number(jR.cuotaMercado) > 1.01)
            ? ` | Ref. live ${Number(jR.cuotaMercado).toFixed(2)}`
            : '';
        const incRadar = resumirIncidenciasVivas(info);
        const incLinea = incRadar ? `\nIncidencias: ${incRadar}` : '';
        const statsLinea = info.telemetriaDisponible
            ? `\nDatos: ${info.local.nombre} ${estado.sotL} al arco (${estado.shotsL} tiros) vs ${info.visitante.nombre} ${estado.sotV} al arco (${estado.shotsV} tiros)`
            : '';
        msg += `<b>${idx + 1}. ${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"} | ${ligaVis})\n` +
            `<b>Pronóstico:</b> ${jR.jugadaLimpia}${cuotaRadarTxt} | Riesgo: ${riesgoR}${incLinea}${statsLinea}\n\n`;
    });

    return {
        totalEnVivo: vivos.length,
        oportunidades: top,
        totalDisponibles: oportunidades.length,
        omitidosCount,
        texto: msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1')
    };
}

function inferirProbMercadoUsuario(textoSeg, estado) {
    const n = norm(textoSeg);
    const p = estado?.probs;
    if (!p) return null;
    if (/\b(1x|local o empate)\b/.test(n)) return { etiqueta: 'Doble Oportunidad 1X', prob: p['1X'] };
    if (/\b(x2|visita o empate|visitante o empate)\b/.test(n)) return { etiqueta: 'Doble Oportunidad X2', prob: p.X2 };
    if (/\b(dnb|sin empate)\b/.test(n)) {
        const esVis = /\b(visita|visitante|2)\b/.test(n);
        return { etiqueta: esVis ? 'Visita (DNB)' : 'Local (DNB)', prob: esVis ? p.dnbV : p.dnbL };
    }
    const mOver = n.match(/\b(?:over|mas de)\s*(\d+(?:\.\d+)?)\b/);
    if (mOver) {
        const l = Number(mOver[1]);
        const gAct = Number(estado.golesActuales) || 0;
        if (Math.abs(l - (gAct + 0.5)) < 0.05) return { etiqueta: `Más de ${l} Goles`, prob: p.alMenosUnGolMas };
        if (Math.abs(l - 2.5) < 0.05) return { etiqueta: 'Más de 2.5 Goles', prob: p.over25 };
        if (Math.abs(l - 3.5) < 0.05) return { etiqueta: 'Más de 3.5 Goles', prob: p.over35 };
    }
    const mUnder = n.match(/\b(?:under|menos de)\s*(\d+(?:\.\d+)?)\b/);
    if (mUnder) {
        const l = Number(mUnder[1]);
        const gAct = Number(estado.golesActuales) || 0;
        if (Math.abs(l - (gAct + 0.5)) < 0.05) return { etiqueta: `Menos de ${l} Goles`, prob: p.sinMasGoles };
        if (Math.abs(l - 2.5) < 0.05) return { etiqueta: 'Menos de 2.5 Goles', prob: p.under25 };
        if (Math.abs(l - 3.5) < 0.05) return { etiqueta: 'Menos de 3.5 Goles', prob: p.under35 };
    }
    if (/\bempate\b/.test(n)) return { etiqueta: 'Empate (1X2)', prob: p.E };
    return null;
}

async function armarTicketEnVivo(textoUsuario = '', { radarOverride = null } = {}) {
    const t = String(textoUsuario || '').trim();
    const tieneCuotasUsuario = /(\d+\.\d{1,2})/.test(t) && /[,;\n]|\b(a|cuota)\b/i.test(t);

    if (tieneCuotasUsuario) {
        const segmentos = t.replace(/^\/?ticket[:\s-]*/i, '').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
        const patasEvaluadas = [];
        for (const seg of segmentos.slice(0, 5)) {
            const mCuota = seg.match(/(?:cuota|a)?\s*(\d+\.\d{1,2})\s*$/i) || seg.match(/(\d+\.\d{1,2})/);
            if (!mCuota) continue;
            const cuota = Number(mCuota[1]);
            const busq = await buscarPartidoEnVivoGlobal(seg).catch(() => ({ encontrado: false }));
            if (!busq.encontrado || !busq.esEnVivo) {
                patasEvaluadas.push({ texto: seg, ok: false, motivo: 'no encontrado en vivo ahora en ESPN' });
                continue;
            }
            const analisis = await analizarPartidoEnVivo(busq.partido, { guardarSnapshot: false }).catch(() => null);
            if (!analisis) continue;
            const inf = inferirProbMercadoUsuario(seg, analisis.estado);
            const prob = inf ? inf.prob : (analisis.seleccion?.jugada ? (analisis.estado.probs[analisis.seleccion.jugada.clave] || analisis.estado.probs.alMenosUnGolMas) : null);
            const etiqueta = inf ? inf.etiqueta : (analisis.seleccion?.jugada?.jugadaLimpia || 'Jugada sugerida');
            if (!Number.isFinite(prob) || !(cuota >= 1.25)) {
                patasEvaluadas.push({ texto: `${analisis.info.local.nombre} vs ${analisis.info.visitante.nombre}`, ok: false, motivo: 'cuota demasiado baja (<1.25)' });
                continue;
            }
            const ev = +(prob * cuota - 1).toFixed(4);
            const riesgo = evaluarRiesgoYSugerencia(analisis);
            patasEvaluadas.push({
                ok: ev >= 0.02,
                partido: `${analisis.info.local.nombre} ${analisis.info.local.goles}-${analisis.info.visitante.goles} ${analisis.info.visitante.nombre} (${analisis.info.estado || analisis.info.minuto + "'"})`,
                jugada: etiqueta,
                cuota,
                ev,
                riesgo: riesgo.nivel,
                motivo: ev >= 0.02 ? 'tiene valor matemático positivo' : 'cuota por debajo del valor real (EV negativo)'
            });
        }
        const aprobadas = patasEvaluadas.filter(p => p.ok);
        if (!aprobadas.length) {
            const det = patasEvaluadas.map(p => `- ${p.partido || p.texto}: ${p.motivo}`).join('\n');
            return {
                tipo: 'ticket',
                texto: `<b>REVISIÓN DE TICKET</b>\nNinguna selección tiene valor positivo:\n${det || '- Partido no identificado en vivo.'}`,
                analisis: null
            };
        }
        const cuotaTotal = aprobadas.reduce((acc, p) => acc * p.cuota, 1);
        const pago10 = (10 * cuotaTotal).toFixed(2);
        const lineas = aprobadas.map((p, i) => `${i + 1}. <b>${p.partido}</b>\n   ${p.jugada} | Cuota ${p.cuota.toFixed(2)} | Riesgo ${p.riesgo}`);
        const desc = patasEvaluadas.filter(p => !p.ok).map(p => `- ${p.partido || p.texto} (${p.motivo})`).join('\n');
        return {
            tipo: 'ticket',
            texto: `<b>TICKET ARMADO (${aprobadas.length})</b>\n\n${lineas.join('\n')}` +
                (desc ? `\n\n<b>Descartadas:</b>\n${desc}` : '') +
                `\n\n<b>Cuota total:</b> ${cuotaTotal.toFixed(2)} (S/ 10 -> S/ ${pago10})`,
            analisis: null
        };
    }

    const radar = radarOverride || await escanearRadarEnVivo(40, { tanda: 3, omitirYaMostrados: false });
    const ops = radar.oportunidades || [];
    if (!ops.length) {
        if (!radarOverride) {
            const prev = await escanearPreviaHoy(8).catch(() => null);
            const opsPrev = (prev?.oportunidades || []).filter(op => op.seleccion?.operar && op.seleccion?.jugada);
            if (opsPrev.length) {
                const conCuotaPrev = opsPrev.filter(op => Number.isFinite(Number(op.seleccion?.jugada?.cuotaMercado)) && Number(op.seleccion?.jugada?.cuotaMercado) > 1.01);
                const elegidasPrev = (conCuotaPrev.length >= 2 ? conCuotaPrev : opsPrev).slice(0, 3);
                let cuotaCombPrev = 1;
                let todasConCuotaPrev = true;
                const lineasPrev = elegidasPrev.map((op, i) => {
                    const { info, formaL, formaV, seleccion } = op;
                    const j = seleccion.jugada;
                    const c = Number(j.cuotaMercado);
                    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
                    const riesgoPrev = (c > 1.01 && (formaL?.pj >= 6 && formaV?.pj >= 6)) ? 'BAJO' : 'MEDIO';
                    if (Number.isFinite(c) && c > 1.01) {
                        cuotaCombPrev *= c;
                        return `${i + 1}. <b>${info.local.nombre} vs ${info.visitante.nombre}</b> (${ligaVis} | ${info.estado || 'Hoy'})\n   ${j.jugadaLimpia} | Cuota ${c.toFixed(2)} | Riesgo ${riesgoPrev}`;
                    }
                    todasConCuotaPrev = false;
                    return `${i + 1}. <b>${info.local.nombre} vs ${info.visitante.nombre}</b> (${ligaVis} | ${info.estado || 'Hoy'})\n   ${j.jugadaLimpia} | Riesgo ${riesgoPrev}`;
                });
                const resumenPagoPrev = (todasConCuotaPrev && cuotaCombPrev > 1.01)
                    ? `\n\n<b>Cuota combinada:</b> ${cuotaCombPrev.toFixed(2)} (S/ 10 -> S/ ${(10 * cuotaCombPrev).toFixed(2)})`
                    : '';
                return {
                    tipo: 'ticket',
                    texto: `<b>TICKET PRE-PARTIDO SUGERIDO (${elegidasPrev.length})</b>\n<i>Sin partidos en vivo ahora mismo (${radar.totalEnVivo || 0} en juego); armado con las mejores previas verificadas de hoy:</i>\n\n${lineasPrev.join('\n')}${resumenPagoPrev}`
                        .replace(/%/g, ' pct')
                        .replace(/@(\d)/g, '$1'),
                    analisis: elegidasPrev[0] || null
                };
            }
        }
        return {
            tipo: 'ticket',
            texto: `<b>TICKET EN VIVO</b>\nSin jugadas de riesgo bajo/medio ahora mismo (${radar.totalEnVivo || 0} en juego).`,
            analisis: null
        };
    }

    const conCuota = ops.filter(op => Number.isFinite(Number(op.seleccion?.jugada?.cuotaMercado)));
    const elegidas = (conCuota.length >= 2 ? conCuota : ops).slice(0, 3);
    let cuotaComb = 1;
    let todasConCuota = true;
    const lineas = elegidas.map((op, i) => {
        const { info, seleccion } = op;
        const j = seleccion.jugada;
        const c = Number(j.cuotaMercado);
        const riesgo = evaluarRiesgoYSugerencia(op);
        if (Number.isFinite(c) && c > 1.01) {
            cuotaComb *= c;
            return `${i + 1}. <b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"})\n   ${j.jugadaLimpia} | Cuota ${c.toFixed(2)} | Riesgo ${riesgo.nivel}`;
        }
        todasConCuota = false;
        return `${i + 1}. <b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"})\n   ${j.jugadaLimpia} | Riesgo ${riesgo.nivel}`;
    });

    const resumenPago = todasConCuota
        ? `\n\n<b>Cuota combinada:</b> ${cuotaComb.toFixed(2)} (S/ 10 -> S/ ${(10 * cuotaComb).toFixed(2)})`
        : '';

    return {
        tipo: 'ticket',
        texto: `<b>TICKET SUGERIDO EN VIVO (${elegidas.length})</b>\n\n${lineas.join('\n')}${resumenPago}`,
        analisis: elegidas[0] || null
    };
}

async function formatearListaEnVivo() {
    const vivos = await obtenerPartidosGlobal({ soloEnVivo: true });
    if (!vivos.length) {
        return 'Ahora mismo no hay ningún partido jugándose en vivo en ESPN. Apenas empiece alguno te lo analizo.';
    }
    const lineas = vivos.slice(0, 20).map(p =>
        `• <b>${p.local.nombre}</b> ${p.local.goles}-${p.visitante.goles} <b>${p.visitante.nombre}</b> (${p.estado} · ${etiquetaLigaVisible(p.ligaId, p.ligaNombre)})`
    );
    const extra = vivos.length > 20 ? `\n<i>...y ${vivos.length - 20} partidos más en juego.</i>` : '';
    return `Ahora mismo se están jugando <b>${vivos.length}</b> partido(s) en vivo:\n\n` +
        `${lineas.join('\n')}${extra}\n\n` +
        `Dime cuál quieres que mire a fondo (por ejemplo <i>"${vivos[0].local.nombre} vs ${vivos[0].visitante.nombre}"</i>) o pon <b>/radar</b> si quieres que busque dónde hay jugada clara.`;
}

function esPreguntaConversacionalSinEquipo(textoNorm) {
    if (/\bvs\b|\bcontra\b/.test(textoNorm)) return false;
    if (/^(por que|porque|pq\b|como asi|expl|razona|dime|y\s+(entonces|de esos|cual|ahora|que)|que\s+(piensas|opinas|ves|hay|pasa|tal)|como\s+(vas|ves|funciona|aprendes|esta)|hay\s+algo|cual\s+(te\s+gusta|recomiendas|ves))/.test(textoNorm)) {
        return true;
    }
    const palabras = textoNorm.split(/\s+/).filter(Boolean);
    return palabras.length >= 4;
}

const tesisActivaPorPartido = new Map();
function limpiarTesisActivas() {
    tesisActivaPorPartido.clear();
}

function grupoMercadoTesis(clave) {
    const c = String(clave || '').toUpperCase();
    if (/^(OVER|PROX_GOL|HT_OVER|BTTS_SI)/.test(c)) return 'PRO_GOL';
    if (/^(UNDER|HT_UNDER)/.test(c) || c === 'E' || c === 'HT_E') return 'ANTI_GOL';
    if (c === 'L' || c === '1X' || c === 'DNB_L' || c === 'HT_L') return 'LADO_L';
    if (c === 'V' || c === 'X2' || c === 'DNB_V' || c === 'HT_V') return 'LADO_V';
    return c;
}

function esMercadoOpuestoTesis(claveA, claveB) {
    const gA = grupoMercadoTesis(claveA);
    const gB = grupoMercadoTesis(claveB);
    return (gA === 'PRO_GOL' && gB === 'ANTI_GOL') ||
        (gA === 'ANTI_GOL' && gB === 'PRO_GOL') ||
        (gA === 'LADO_L' && gB === 'LADO_V') ||
        (gA === 'LADO_V' && gB === 'LADO_L');
}

function obtenerProbTesis(clave, estado) {
    const p = estado?.probs;
    const h = estado?.ht;
    const c = String(clave || '').toUpperCase();
    if (!p) return null;
    if (c === 'L') return p.L;
    if (c === 'E') return p.E;
    if (c === 'V') return p.V;
    if (c === '1X') return p['1X'];
    if (c === 'X2') return p.X2;
    if (c === 'DNB_L') return p.dnbL;
    if (c === 'DNB_V') return p.dnbV;
    if (c === 'PROX_GOL_L') return p.proxGolL;
    if (c === 'PROX_GOL_V') return p.proxGolV;
    if (c === 'BTTS_SI') return p.btts ?? null;
    if (c === 'HT_E') return h?.pE ?? null;
    if (c === 'HT_L') return h?.pL ?? null;
    if (c === 'HT_V') return h?.pV ?? null;
    if (c.startsWith('HT_OVER_')) return h?.pGolAntesDescanso ?? null;
    if (c.startsWith('HT_UNDER_')) return h ? (1 - h.pGolAntesDescanso) : null;
    const m = c.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
    if (m) {
        const l = Number(m[2]);
        const gAct = Number(estado?.golesActuales) || 0;
        if (m[1] === 'OVER') {
            if (Math.abs(l - (gAct + 0.5)) < 0.05) return p.alMenosUnGolMas;
            if (Math.abs(l - 1.5) < 0.05) return p.over15;
            if (Math.abs(l - 2.5) < 0.05) return p.over25;
            if (Math.abs(l - 3.5) < 0.05) return p.over35;
        } else {
            if (Math.abs(l - (gAct + 0.5)) < 0.05) return p.sinMasGoles;
            if (Math.abs(l - 1.5) < 0.05) return p.under15;
            if (Math.abs(l - 2.5) < 0.05) return p.under25;
            if (Math.abs(l - 3.5) < 0.05) return p.under35;
        }
    }
    return null;
}

function aplicarCoherenciaTesisActiva(analisis) {
    if (!analisis?.info?.partidoId || !analisis?.seleccion) return analisis;
    const pid = String(analisis.info.partidoId);
    const { info, estado, delta, seleccion } = analisis;
    const marcadorActual = `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`;
    const min = estado?.minuto || 0;
    const rojasL = estado?.rojasL || 0;
    const rojasV = estado?.rojasV || 0;
    const sotTotal = (estado?.sotL || 0) + (estado?.sotV || 0);
    const deltaSot = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const sequiaReciente = Boolean(delta?.disponible && delta.deltaMin >= 10 && deltaSot === 0);
    const prev = tesisActivaPorPartido.get(pid);

    if (prev && (Date.now() - prev.ts) < 25 * 60 * 1000 && prev.marcador === marcadorActual && prev.rojasL === rojasL && prev.rojasV === rojasV) {
        const sequiaSinTiro = sequiaReciente || ((min - prev.minuto) >= 15 && sotTotal === prev.sotTotal);
        if (!seleccion.operar) {
            const probPrev = obtenerProbTesis(prev.clave, estado);
            const umbral = (prev.clave === '1X' || prev.clave === 'X2') ? 0.72 : 0.58;
            if (!sequiaSinTiro && !(estado?.muroDefensivoContraL && estado?.muroDefensivoContraV) && Number.isFinite(probPrev) && probPrev >= umbral && min <= 82) {
                seleccion.operar = true;
                seleccion.decision = 'JUGADA DETECTADA';
                seleccion.jugada = prev.jugada;
                seleccion.motivos = [`📌 Se mantiene la jugada activa detectada en el min ${prev.minuto}' (${prev.jugada.jugadaLimpia}).`, ...(seleccion.motivos || [])];
            } else {
                const nota = `⚠️ Cambio respecto al min ${prev.minuto}' (${prev.jugada.jugadaLimpia}): el ritmo cayó en los últimos minutos; si ya entraste mantén sin sumar más, y si no entraste mejor esperar.`;
                seleccion.motivos = [nota, ...(seleccion.motivos || [])];
                seleccion.cambioTesisNota = nota;
            }
        } else if (seleccion.jugada && seleccion.jugada.clave !== prev.clave) {
            // Regla estricta: 1 partido = 1 solo pronóstico oficial. Jamás se cambia ni se inventa otro para "cubrir" el primero.
            const claveNueva = seleccion.jugada.clave;
            const cambioJustificado = (min - prev.minuto >= 15) && sequiaSinTiro;
            const eraOpuesto = esMercadoOpuestoTesis(prev.clave, claveNueva);
            seleccion.jugada = prev.jugada;
            if (cambioJustificado || eraOpuesto) {
                const nota = `⚠️ Alerta sobre el pronóstico oficial del min ${prev.minuto}' (${prev.jugada.jugadaLimpia}): el ritmo cambió (${min - prev.minuto} min); no se emite otro pronóstico para cubrir este partido.`;
                seleccion.motivos = [nota, ...(seleccion.motivos || [])];
                seleccion.cambioTesisNota = nota;
            } else {
                seleccion.motivos = [`📌 Se mantiene el pronóstico oficial del min ${prev.minuto}' (${prev.jugada.jugadaLimpia}).`, ...(seleccion.motivos || [])];
            }
        }
    }

    if (seleccion.operar && seleccion.jugada) {
        tesisActivaPorPartido.set(pid, {
            clave: seleccion.jugada.clave,
            tipo: seleccion.jugada.tipo,
            jugada: seleccion.jugada,
            marcador: marcadorActual,
            minuto: min,
            rojasL,
            rojasV,
            sotTotal,
            ts: Date.now()
        });
    }
    return analisis;
}

const ultimoContextoVivo = {
    partidoNombre: null,
    partidoId: null,
    ultimoAnalisis: null,
    listaAnalisisRadar: [],
    historialTurnos: [],
    actualizadoMs: 0
};

function hidratarContextoConversacionDesdeDB() {
    if (ultimoContextoVivo.historialTurnos.length > 0) return;
    if (process.env.NODE_TEST_CONTEXT) return;
    try {
        const db = require('../base_datos_quant').obtenerDB();
        const rows = db.prepare(`SELECT pregunta, partido, respuesta FROM conversaciones ORDER BY id DESC LIMIT 10`).all();
        if (!rows || !rows.length) return;
        ultimoContextoVivo.historialTurnos = rows.reverse().map(r => ({
            pregunta: String(r.pregunta || '').slice(0, 200),
            respuesta: String(r.respuesta || '').replace(/<[^>]+>/g, '').slice(0, 320),
            partido: r.partido || null,
            ts: Date.now()
        }));
        const ultimoConPartido = [...ultimoContextoVivo.historialTurnos].reverse().find(h => h.partido);
        if (ultimoConPartido && !ultimoContextoVivo.partidoNombre) {
            ultimoContextoVivo.partidoNombre = ultimoConPartido.partido;
            ultimoContextoVivo.actualizadoMs = Date.now();
        }
    } catch (e) {}
}

function registrarTurnoContexto(pregunta, respuesta, partido = null) {
    ultimoContextoVivo.historialTurnos.push({
        pregunta: String(pregunta || '').slice(0, 200),
        respuesta: String(respuesta || '').replace(/<[^>]+>/g, '').slice(0, 320),
        partido: partido || ultimoContextoVivo.partidoNombre || null,
        ts: Date.now()
    });
    if (ultimoContextoVivo.historialTurnos.length > 10) {
        ultimoContextoVivo.historialTurnos.shift();
    }
}

function formatearSeguimientoPartido(pregunta, analisisActual, analisisPrevio = null) {
    const q = norm(pregunta || '');
    const pidePorQue = /\b(por que|porque|pq|explica|explicame|razon|razona|motivo|como asi|en que te basas|argumento|fundamento|analis)\b/.test(q);
    const pideBtts = /\b(ambos\s*(marcan|anotan)|btts|marcan\s*los\s*dos|anotan\s*los\s*dos|ambos)\b/.test(q);
    const pide1T = /\b(primer\s*tiempo|primera\s*mitad|1t|descanso|antes\s*del\s*descanso|al\s*descanso)\b/.test(q);
    const pideGoles = /\b(proximo\s*gol|quien\s*(mete|anota|marca)|habra\s*otro\s*gol|otro\s*gol|mas\s*goles|over|under|goles)\b/.test(q);
    const pideRiesgo = /\b(riesgo|arriesg|vale\s*la\s*pena|le\s*entro|entro|entrar|le\s*apuesto|apuesto|apostar|seguro|segura|paso|espero|cuota)\b/.test(q);

    if (analisisActual?.esPrevia) {
        const { info, estado, formaL, formaV, seleccion } = analisisActual;
        const loc = info.local?.nombre || 'Local';
        const vis = info.visitante?.nombre || 'Visitante';
        const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
        const r3 = resumenTresPreguntasPrevia(analisisActual);
        const lamL = U.finito(estado?.lambdaBaseL ?? estado?.lambdaVivoL, 1.25);
        const lamV = U.finito(estado?.lambdaBaseV ?? estado?.lambdaVivoV, 1.05);
        const jFinal = (seleccion?.operar && seleccion?.jugada) ? seleccion.jugada : seleccion?.inclinacion;
        const riesgoPrev = !seleccion?.operar
            ? 'ALTO'
            : (seleccion.jugada?.cuotaMercado && !info.esPreviaDirecta && (formaL?.pj >= 6 && formaV?.pj >= 6) ? 'BAJO' : 'MEDIO');
        const cTxt = jFinal?.cuotaMercado ? ` | Ref. ${Number(jFinal.cuotaMercado).toFixed(2)}` : '';

        const bloques = [];
        if (pideBtts) {
            bloques.push(`<b>Sobre Ambos Marcan (BTTS):</b> ${r3.bttsTexto}. ${loc} promedia ${formaL?.gfMedio ?? '-'} GF / ${formaL?.gcMedio ?? '-'} GC (${formaL?.pj || 0} PJ) y ${vis} ${formaV?.gfMedio ?? '-'} GF / ${formaV?.gcMedio ?? '-'} GC (${formaV?.pj || 0} PJ).`);
        }
        if (pide1T) {
            bloques.push(`<b>Sobre el 1er Tiempo (1T):</b> ${r3.htTexto}. En los primeros 45 min se proyecta ${(lamL * 0.45).toFixed(2)} vs ${(lamV * 0.45).toFixed(2)} xG.`);
        }
        if (pideGoles) {
            bloques.push(`<b>Proyección de Goles:</b> Total esperado ${(lamL + lamV).toFixed(2)} xG (${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)}). Marcador final proyectado: ${r3.marFT} (${r3.quienGana}).`);
        }
        if (pidePorQue) {
            const motivosTxt = Array.isArray(seleccion?.motivos) && seleccion.motivos.length
                ? ` ${seleccion.motivos.join(' ')}`
                : '';
            const expTxt = jFinal?.explicacion ? ` ${jFinal.explicacion}` : '';
            bloques.push(`<b>Por qué:</b> El modelo pre-partido proyecta ${loc} ${lamL.toFixed(2)} vs ${vis} ${lamV.toFixed(2)} xG (${r3.quienGana}, marcador esperado ${r3.marFT}).${motivosTxt}${expTxt}`);
        }
        if (pideRiesgo) {
            const detRiesgo = info.cuotas?.H
                ? `respaldado por cuotas de mercado (${loc} ${info.cuotas.H} / Empate ${info.cuotas.D} / ${vis} ${info.cuotas.A}) y muestra de ${formaL?.pj || 0}+${formaV?.pj || 0} partidos`
                : `basado en forma reciente (${formaL?.pj || 0} y ${formaV?.pj || 0} PJ) sin cuotas de casa confirmadas`;
            bloques.push(`<b>Riesgo y Entrada:</b> Riesgo ${riesgoPrev} (${detRiesgo}). ${riesgoPrev === 'ALTO' ? 'Si entras, hazlo con prudencia o espera a confirmar los primeros 15-20 min en vivo.' : `Entrada viable antes del pitazo en ${jFinal?.jugadaLimpia || 'la lectura principal'}.`}`);
        }
        if (!bloques.length) {
            return formatearAnalisisPrevia(analisisActual);
        }

        const veredictoPrev = jFinal
            ? `<b>Jugada:</b> ${jFinal.jugadaLimpia}${cTxt} | Riesgo: ${riesgoPrev}`
            : `<b>Estado:</b> Sin datos suficientes para pronosticar.`;

        return (`<b>${loc} vs ${vis}</b> (Pre-partido · ${ligaVis})\n` +
            `${bloques.join('\n')}\n` +
            `${veredictoPrev}`)
            .replace(/1\.er/gi, '1er')
            .replace(/%/g, ' pct')
            .replace(/@(\d)/g, '$1');
    }

    const { info, estado, formaL, formaV, seleccion } = analisisActual;
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const gL = info.local?.goles ?? 0;
    const gV = info.visitante?.goles ?? 0;
    const marcador = `${gL} - ${gV}`;
    const minVis = info.estado || `${estado.minuto}'`;
    const tendencia = describirTendenciaModelo(analisisActual);
    const riesgo = evaluarRiesgoYSugerencia(analisisActual);

    let segTxt = '';
    const prevJ = analisisPrevio?.seleccion?.jugada?.jugadaLimpia;
    if (prevJ && String(analisisPrevio?.info?.partidoId) === String(info.partidoId)) {
        if (seleccion?.operar && seleccion?.jugada) {
            segTxt = prevJ === seleccion.jugada.jugadaLimpia
                ? `\nSeguimiento: misma jugada (${prevJ}) activa en el ${minVis}.`
                : `\nSeguimiento: antes ${prevJ} (min ${analisisPrevio.estado?.minuto || '-'}'), ahora ${seleccion.jugada.jugadaLimpia}.`;
        } else if (seleccion?.inclinacion) {
            segTxt = `\nSeguimiento: antes ${prevJ}, ahora lectura ${seleccion.inclinacion.jugadaLimpia} (Riesgo ALTO).`;
        }
    }

    const statsLinea = info.telemetriaDisponible
        ? `\nDatos (${minVis}): ${loc} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${vis} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes).`
        : ((formaL?.pj || formaV?.pj)
            ? `\nPrevio: ${loc} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC) vs ${vis} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`
            : '');

    const bloquesVivo = [];
    if (pidePorQue) {
        const motivosLimpios = Array.isArray(seleccion?.motivos)
            ? seleccion.motivos.map(m => String(m || '').replace(/^[📌⚠️🎯⚖️\s]+/, '').trim()).filter(Boolean).slice(0, 2).join(' ')
            : '';
        const remFrac = Math.max(0.05, (90 - (estado.minuto || 0)) / 90);
        const xgRestL = Number.isFinite(Number(estado.lambdaRemL)) ? Number(estado.lambdaRemL) : ((estado.lambdaVivoL || 1.1) * remFrac);
        const xgRestV = Number.isFinite(Number(estado.lambdaRemV)) ? Number(estado.lambdaRemV) : ((estado.lambdaVivoV || 0.9) * remFrac);
        const capaExtra = [];
        if (estado.guionMarkov && estado.guionMarkov !== 'NEUTRO') capaExtra.push(`guion ${estado.guionMarkov.toLowerCase().replace(/_/g, ' ')}`);
        if ((estado.hawkesL || 0) >= 0.45 || (estado.hawkesV || 0) >= 0.45) capaExtra.push(`ráfaga ofensiva activa (${(estado.hawkesL || 0) >= (estado.hawkesV || 0) ? loc : vis})`);
        if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) capaExtra.push('muro defensivo en área');
        const txtCapas = capaExtra.length ? ` (${capaExtra.join(', ')})` : '';
        bloquesVivo.push(`<b>Por qué:</b> En lo que resta del partido el modelo proyecta ${loc} ${xgRestL.toFixed(2)} vs ${vis} ${xgRestV.toFixed(2)} xG restante${txtCapas}. ${motivosLimpios || riesgo.resumen}`);
    }
    if (pideBtts) {
        if (gL > 0 && gV > 0) {
            bloquesVivo.push(`<b>Sobre Ambos Marcan (BTTS):</b> YA CUMPLIDO en cancha con el marcador actual (${marcador}).`);
        } else {
            const pBtts = estado.probs?.btts ?? 0;
            const faltanAmbos = gL === 0 && gV === 0;
            const eqFalta = gL === 0 ? loc : vis;
            const sotFalta = gL === 0 ? estado.sotL : estado.sotV;
            const shotsFalta = gL === 0 ? estado.shotsL : estado.shotsV;
            const lecturaBtts = pBtts >= 0.58
                ? 'Favorable para Ambos Marcan (Sí)'
                : (pBtts <= 0.38 ? 'Baja opción para Ambos Marcan (mejor No o evitar)' : 'Escenario dividido para Ambos Marcan');
            const detalleFalta = faltanAmbos
                ? `ambos siguen en 0 (${loc} ${estado.sotL} al arco / ${estado.shotsL} tiros vs ${vis} ${estado.sotV} al arco / ${estado.shotsV} tiros)`
                : `falta el gol de ${eqFalta} (lleva ${sotFalta} al arco y ${shotsFalta} tiros totales)`;
            bloquesVivo.push(`<b>Sobre Ambos Marcan (BTTS):</b> ${lecturaBtts}; ${detalleFalta}.`);
        }
    }
    if (pide1T) {
        if ((estado.minuto || 0) >= 45 || !estado.ht) {
            bloquesVivo.push(`<b>Sobre el 1er Tiempo (1T):</b> La primera mitad ya terminó (minuto actual ${minVis}, marcador ${marcador}). La lectura vigente aplica al cierre del partido.`);
        } else {
            const h = estado.ht;
            const rest1T = Math.max(1, 45 - (estado.minuto || 0));
            const op1T = h.pGolAntesDescanso >= 0.56
                ? 'alta opción de gol antes del descanso'
                : (h.pGolAntesDescanso <= 0.36 ? 'ritmo cerrado en 1T, probable mantener marcador al descanso' : 'opción moderada de gol en lo que queda del 1T');
            bloquesVivo.push(`<b>Sobre el 1er Tiempo (1T):</b> Quedan ~${rest1T} min más descuento; ${op1T} (marcador 1T proyectado ${h.marcadorHT}, tiros al arco ${estado.sotL}-${estado.sotV}).`);
        }
    }
    if (pideGoles) {
        const pMas = estado.probs?.alMenosUnGolMas ?? 0.5;
        const pGL = estado.probs?.proxGolL ?? 0.25;
        const pGV = estado.probs?.proxGolV ?? 0.25;
        const ritmoTxt = pMas >= 0.66
            ? 'Ritmo ofensivo favorable para al menos 1 gol más'
            : (pMas <= 0.44 ? 'Ritmo cerrado; baja expectativa de otro gol' : 'Ritmo intermedio de gol adicional');
        const domGol = pGL >= pGV * 1.25
            ? `mayor peligro de ${loc} para el próximo gol`
            : (pGV >= pGL * 1.25 ? `mayor peligro de ${vis} para el próximo gol` : 'llegada repartida entre ambos equipos');
        bloquesVivo.push(`<b>Sobre Goles / Próximo Gol:</b> ${ritmoTxt}, con ${domGol}.`);
    }
    if (pideRiesgo) {
        bloquesVivo.push(`<b>Riesgo y Decisión:</b> ${riesgo.resumen} ${riesgo.sugerencia}`);
    }

    const jFinal = (seleccion?.operar && seleccion?.jugada) ? seleccion.jugada : seleccion?.inclinacion;
    const cFinal = (jFinal?.cuotaEsLive && jFinal?.cuotaMercado && Number(jFinal.cuotaMercado) > 1.01)
        ? `Ref. live ${Number(jFinal.cuotaMercado).toFixed(2)}`
        : '';
    const veredicto = jFinal
        ? `<b>Jugada:</b> ${jFinal.jugadaLimpia}${cFinal ? ` | ${cFinal}` : ''} | Riesgo: ${seleccion?.operar ? riesgo.nivel : 'ALTO'}`
        : `<b>Estado:</b> ${seleccion?.decision || 'Partido cerrado'}`;

    const cuerpoExtra = bloquesVivo.length ? `\n${bloquesVivo.join('\n')}` : '';

    return (`<b>${loc} ${marcador} ${vis}</b> (${minVis})${segTxt}\n` +
        `<b>Proyección:</b> ${tendencia}${cuerpoExtra}${statsLinea}\n` +
        `${veredicto}`)
        .replace(/1\.er/gi, '1er')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1');
}

/**
 * Punto de entrada unificado para CLI y Telegram (solo partidos EN VIVO).
 */
async function resolverConsultaEnVivo(textoUsuario, opts = {}) {
    hidratarContextoConversacionDesdeDB();
    const t = String(textoUsuario || '').trim();
    const n = norm(t);

    const tieneCruceExplicito = /\bvs\b|\bcontra\b/.test(n) || separarEquiposConsulta(t).esPar;
    const pidePreviaHoy = /^\/(hoy|previa)\b/i.test(t) ||
        (!tieneCruceExplicito && !/\ben vivo\b/.test(n) && (
            /^(partidos de hoy|pronosticos de hoy|previa de hoy|jugadas de hoy|hoy)\b/i.test(n) ||
            (/\b(partidos?|pronosticos?|previas?|jugadas?)\b/.test(n) && /\b(hoy|antes del partido)\b/.test(n))
        ));

    if (pidePreviaHoy) {
        const prev = await escanearPreviaHoy(8);
        if (prev.oportunidades[0]?.info) {
            ultimoContextoVivo.partidoNombre = `${prev.oportunidades[0].info.local.nombre} vs ${prev.oportunidades[0].info.visitante.nombre}`;
            ultimoContextoVivo.partidoId = prev.oportunidades[0].info.partidoId;
            ultimoContextoVivo.ultimoAnalisis = prev.oportunidades[0];
            ultimoContextoVivo.actualizadoMs = Date.now();
        }
        registrarTurnoContexto(t, prev.texto, ultimoContextoVivo.partidoNombre);
        return { tipo: 'previa_hoy', texto: prev.texto, analisis: prev.oportunidades[0] || null };
    }

    const pideListaEnVivo = !tieneCruceExplicito && (
        /^\/?(partidos|en vivo|partidos en vivo|lista en vivo|agenda en vivo)$/i.test(n) ||
        (/\b(partidos?|juegos?|encuentros?|ligas?)\b/.test(n) && /\b(ahora|vivo|jugando|hay|cuales|disponibles|ver|dime|muestra|lista)\b/.test(n)) ||
        /^(que hay|cuales hay|cuales estan|que estan jugando)\b/.test(n)
    );

    if (pideListaEnVivo) {
        const texto = await formatearListaEnVivo();
        registrarTurnoContexto(t, texto, null);
        return { tipo: 'lista_en_vivo', texto, analisis: null };
    }

    const esPreguntaRazonamiento = /\b(por que|porque|pq|explica|razona)\b/.test(n);
    const pideRadarDirecto = /^\/radar\b/i.test(t) ||
        (!tieneCruceExplicito && !esPreguntaRazonamiento && /\b(radar|mejores jugadas|oportunidades en vivo|partidos para apostar|algo bueno|que ves bueno|que me recomiendas|que recomiendas|que apuesto|que jugar)\b/.test(n));

    const pideTicket = /^\/ticket\b/i.test(t) ||
        (!tieneCruceExplicito && /\b(arma|armar|haz|crea|dame)\b.*\b(ticket|boleto|combinada|parlay)\b/i.test(n)) ||
        (/\bticket\b/i.test(n) && /\b(cuota|apuestatotal|apuesta total)\b|\d+\.\d{1,2}/.test(n));

    if (pideTicket) {
        const resT = await armarTicketEnVivo(t);
        registrarTurnoContexto(t, resT.texto, resT.analisis ? `${resT.analisis.info.local.nombre} vs ${resT.analisis.info.visitante.nombre}` : null);
        return resT;
    }

    if (pideRadarDirecto) {
        const radar = await escanearRadarEnVivo(40, { tanda: 3 });
        (radar.oportunidades || []).forEach(op => aplicarCoherenciaTesisActiva(op));
        ultimoContextoVivo.listaAnalisisRadar = (radar.oportunidades || []).slice(0, 3);
        if (radar.oportunidades[0]?.info) {
            ultimoContextoVivo.partidoNombre = `${radar.oportunidades[0].info.local.nombre} vs ${radar.oportunidades[0].info.visitante.nombre}`;
            ultimoContextoVivo.partidoId = radar.oportunidades[0].info.partidoId;
            ultimoContextoVivo.ultimoAnalisis = radar.oportunidades[0];
            ultimoContextoVivo.actualizadoMs = Date.now();
        }
        registrarTurnoContexto(t, radar.texto, ultimoContextoVivo.partidoNombre);
        return { tipo: 'radar', texto: radar.texto, analisis: radar.oportunidades[0] || null };
    }

    const busq = opts.vivosOverride
        ? { encontrado: false }
        : await buscarPartidoEnVivoGlobal(t);
    if (!busq.encontrado) {
        const esSeguimientoDecision = !tieneCruceExplicito && /\b(apuesto|apostar|entro|entrar|meto|arriesg|riesgo|otro gol|gol|empate|gana|ambos|marcan|btts|cuota|1t|2t|primer\s*tiempo|primera\s*mitad|segundo\s*tiempo|antes del descanso|seguro|segura|jugada|recomend|dices|dijiste|entonces|paso|hago|ese|esa|otro|otra|porque|por que|pq|detalle|mas)\b/.test(n);
        const pideLectura1T = !tieneCruceExplicito && /\b(primer\s*tiempo|primera\s*mitad|1t\b|antes del descanso|otro gol|arriesgar|riesgo)\b/.test(n);

        const vivos = opts.vivosOverride || await obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []);
        const tieneCtxReciente = ultimoContextoVivo.partidoId && (Date.now() - ultimoContextoVivo.actualizadoMs) < 4 * 60 * 60 * 1000;
        let matchCtx = tieneCtxReciente ? vivos.find(p => String(p.partidoId) === String(ultimoContextoVivo.partidoId)) : null;
        if (!matchCtx && ultimoContextoVivo.historialTurnos.length) {
            const turnoConPartido = [...ultimoContextoVivo.historialTurnos].reverse().find(h => h.partido);
            if (turnoConPartido) {
                const nomP = norm(turnoConPartido.partido);
                matchCtx = vivos.find(p => nomP.includes(norm(p.local?.nombre)) || nomP.includes(norm(p.visitante?.nombre))) || null;
            }
        }

        if (esSeguimientoDecision && (matchCtx || opts.analisisOverride || (tieneCtxReciente && ultimoContextoVivo.ultimoAnalisis))) {
            const analisisPrevio = ultimoContextoVivo.ultimoAnalisis;
            const analisisActual = opts.analisisOverride
                || (matchCtx ? await analizarPartidoEnVivo(matchCtx, { guardarSnapshot: false }).catch(() => null) : null)
                || analisisPrevio;
            if (analisisActual) {
                aplicarCoherenciaTesisActiva(analisisActual);
                ultimoContextoVivo.ultimoAnalisis = analisisActual;
                ultimoContextoVivo.partidoId = analisisActual.info?.partidoId || ultimoContextoVivo.partidoId;
                ultimoContextoVivo.partidoNombre = `${analisisActual.info?.local?.nombre || ''} vs ${analisisActual.info?.visitante?.nombre || ''}`.trim();
                ultimoContextoVivo.actualizadoMs = Date.now();
                const textoSeg = formatearSeguimientoPartido(t, analisisActual, analisisPrevio, ultimoContextoVivo.historialTurnos);
                registrarTurnoContexto(t, textoSeg, ultimoContextoVivo.partidoNombre);
                return { tipo: 'seguimiento', texto: textoSeg, analisis: analisisActual };
            }
        }

        if (pideLectura1T && vivos.length) {
            const en1T = vivos.filter(p => parsearMinuto(p.estado).minuto < 45 && !esLigaUniversitaria(p.ligaId, p.ligaNombre)).slice(0, 4);
            const objetivos = en1T.length ? en1T : vivos.slice(0, 4);
            if (objetivos.length) {
                const analisis1T = await Promise.race([
                    Promise.all(objetivos.map(p => analizarPartidoEnVivo(p, { guardarSnapshot: false }).catch(() => null))).then(r => r.filter(Boolean)),
                    new Promise(resolve => setTimeout(() => resolve([]), 12000))
                ]);
                if (analisis1T.length) {
                    analisis1T.forEach(a => aplicarCoherenciaTesisActiva(a));
                    if (analisis1T.length === 1) {
                        const txt1 = formatearAnalisisEnVivo(analisis1T[0]);
                        registrarTurnoContexto(t, txt1, `${analisis1T[0].info.local.nombre} vs ${analisis1T[0].info.visitante.nombre}`);
                        return { tipo: 'lectura_1t', texto: txt1, analisis: analisis1T[0] };
                    }
                    const lineas = analisis1T.map(a => {
                        const { info, estado, seleccion } = a;
                        const h = estado.ht;
                        const riesgo = evaluarRiesgoYSugerencia(a);
                        const lecturaHT = h
                            ? `${h.pGolAntesDescanso >= 0.56 ? 'alta opción de otro gol antes del descanso' : (h.pGolAntesDescanso <= 0.36 ? 'baja opción de otro gol en 1T' : 'opción moderada de gol en 1T')} · HT esperado ${h.marcadorHT}`
                            : `${estado.probs?.alMenosUnGolMas >= 0.62 ? 'alta opción de otro gol en lo que queda' : 'ritmo cerrado de gol adicional'}`;
                        const jugadaTxt = seleccion?.operar && seleccion?.jugada ? `🎯 ${seleccion.jugada.jugadaLimpia}` : `🎲 ${riesgo.sugerencia}`;
                        return `• <b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> (${info.estado || info.minuto + "'"})\n  ⏱️ ${lecturaHT} (al arco ${estado.sotL}-${estado.sotV} · tiros ${estado.shotsL}-${estado.shotsV})\n  ⚖️ Riesgo ${riesgo.nivel} · ${jugadaTxt}`;
                    });
                    const txtMulti = `⏱️ <b>Lectura de goles / 1er Tiempo y Riesgo (${analisis1T.length} en juego):</b>\n\n${lineas.join('\n\n')}\n\n👉 <i>Dime el nombre de uno para ver su estudio previo completo.</i>`;
                    registrarTurnoContexto(t, txtMulti, null);
                    return {
                        tipo: 'lectura_1t',
                        texto: txtMulti,
                        analisis: analisis1T[0]
                    };
                }
            }
        }
        if (esPreguntaConversacionalSinEquipo(n)) {
            const texto = CONOCIMIENTO
                ? await CONOCIMIENTO.responderConversacionHumana(t, {
                    vivos,
                    analisisActivo: ultimoContextoVivo.ultimoAnalisis,
                    historialTurnos: ultimoContextoVivo.historialTurnos
                })
                : await formatearListaEnVivo();
            registrarTurnoContexto(t, texto, ultimoContextoVivo.partidoNombre);
            return { tipo: 'conversacion', texto, analisis: null };
        }
        return {
            tipo: 'no_encontrado',
            texto: `No veo ningún partido en vivo ahora mismo para "${t}" en ESPN. Si quieres pregúntame qué partidos hay en vivo ahorita.`,
            analisis: null
        };
    }

    if (!busq.esEnVivo) {
        if (busq.esProgramado && busq.partido) {
            const analisisPrev = await analizarPartidoPrevia(busq.partido);
            ultimoContextoVivo.partidoNombre = `${analisisPrev.info.local.nombre} vs ${analisisPrev.info.visitante.nombre}`;
            ultimoContextoVivo.partidoId = analisisPrev.info.partidoId;
            ultimoContextoVivo.ultimoAnalisis = analisisPrev;
            ultimoContextoVivo.actualizadoMs = Date.now();
            const textoPrev = formatearAnalisisPrevia(analisisPrev);
            registrarTurnoContexto(t, textoPrev, ultimoContextoVivo.partidoNombre);
            return { tipo: 'previa', texto: textoPrev, analisis: analisisPrev };
        }
        return { tipo: 'no_en_vivo', texto: busq.motivo, analisis: null };
    }

    const analisis = await analizarPartidoEnVivo(busq.partido, { guardarSnapshot: true });
    aplicarCoherenciaTesisActiva(analisis);
    ultimoContextoVivo.partidoNombre = `${analisis.info.local.nombre} vs ${analisis.info.visitante.nombre}`;
    ultimoContextoVivo.partidoId = analisis.info.partidoId;
    ultimoContextoVivo.ultimoAnalisis = analisis;
    ultimoContextoVivo.actualizadoMs = Date.now();
    const textoBase = formatearAnalisisEnVivo(analisis);
    registrarTurnoContexto(t, textoBase, ultimoContextoVivo.partidoNombre);

    return {
        tipo: 'analisis',
        texto: textoBase,
        analisis
    };
}

module.exports = {
    norm,
    coincideNombre,
    parsearMinuto,
    obtenerPartidosGlobal,
    buscarPartidoEnVivoGlobal,
    obtenerFormaEquipoESPN,
    calcularH2HDesdeFormas,
    extraerContextoVivoESPN,
    extraerContextoEliminatoriaESPN,
    resumirIncidenciasVivas,
    obtenerResumenEnVivoESPN,
    estimarFuerzaBase,
    calcularEstadoEnVivo,
    seleccionarJugadaEnVivo,
    analizarPartidoEnVivo,
    formatearAnalisisEnVivo,
    escanearRadarEnVivo,
    limpiarRadarEntregados,
    calibrarLambdasPreviaConTotales,
    seleccionarJugadaPrevia,
    analizarPartidoPrevia,
    formatearAnalisisPrevia,
    escanearPreviaHoy,
    resolverCuotaRealParaMercado,
    evaluarEVJugada,
    describirTendenciaModelo,
    evaluarRiesgoYSugerencia,
    formatearListaEnVivo,
    esPreguntaConversacionalSinEquipo,
    esLigaUniversitaria,
    inferirProbMercadoUsuario,
    armarTicketEnVivo,
    aplicarCoherenciaTesisActiva,
    estadoJugadaBloqueadaEnVivo,
    limpiarTesisActivas,
    ultimoContextoVivo,
    limpiarConsultaPartido,
    separarEquiposConsulta,
    esConsultaSoloMercadoOSeguimiento,
    prioridadLigaPrevia,
    formatearSeguimientoPartido,
    resolverConsultaEnVivo
};
