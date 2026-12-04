'use strict';

/**
 * Cliente ESPN y parsers de contexto de partido.
 * ==========================================
 * Encapsula consultas HTTP a ESPN, caché de forma reciente, emparejamiento de
 * nombres/alias, extracción de telemetría, comentarios, alineaciones y eliminatorias.
 */

const ODDS = require('./odds_feed');
const FIVE_DOLLAR = require('./five_dollar_cliente');

function num(value) {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(String(value).trim());
    return Number.isFinite(parsed) ? parsed : null;
}

async function fetchConTimeout(url, opciones = {}, timeoutMs = 15000, reintentos = 1) {
    const intentos = Math.max(1, reintentos);
    let ultimoError = null;
    for (let i = 0; i < intentos; i++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetch(url, { ...opciones, signal: controller.signal });
            clearTimeout(timeout);
            return response;
        } catch (error) {
            clearTimeout(timeout);
            ultimoError = error;
            if (i < intentos - 1) await new Promise(resolve => setTimeout(resolve, 500 * (i + 1)));
        }
    }
    throw ultimoError || new Error('Error de red');
}

const ESPN_ALL_SCOREBOARD = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard';
const ESPN_ALL_SUMMARY = 'https://site.web.api.espn.com/apis/site/v2/sports/soccer/all/summary';
const ESPN_SEARCH = 'https://site.web.api.espn.com/apis/search/v2';

const PREFIJOS_GENERICOS = new Set([
    'fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'deportivo',
    'atletico', 'real', 'sporting', 'united', 'city', 'inter', 'nacional',
    'union', 'de', 'del', 'la', 'el', 'los', 'las', 'san', 'santa'
]);

const cacheForma = new Map();
const TTL_FORMA_MS = 10 * 60 * 1000;
const cacheTablaLiga = new Map();
const TTL_TABLA_MS = 6 * 3600 * 1000;
const cacheScoreboardLeagues = new Map();
const TTL_SCOREBOARD_LEAGUE_MS = 6 * 3600 * 1000;

// Barrido simple: evita crecimiento sin límite en procesos 24/7 (Render).
function purgeExpiredCache(map, isExpired) {
    if (map.size <= 200) return;
    const now = Date.now();
    for (const [key, value] of map) {
        if (isExpired(value, now)) map.delete(key);
    }
}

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
    const ligaId = ev.league?.slug || comp.league?.slug || null;
    const ligaNombre = ev.league?.name || comp.league?.name || null;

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

function isCanonicalLeagueSlug(value) {
    return /^[a-z0-9_-]+\.[a-z0-9._-]+$/i.test(String(value || ''));
}

function scoreboardLeagueKey(event) {
    const uid = String(event?.uid || event?.competitions?.[0]?.uid || '');
    return uid.match(/(?:^|~)l:(\d+)(?:~|$)/)?.[1] || null;
}

function isRoundOrStageName(value) {
    return /^(?:round of \d+|first phase|second round|play in|final|finals|semi-?finals?|quarter-?finals?|group stage|league stage|playoffs?)(?:\b|$)/i.test(String(value || '').trim());
}

async function resolveScoreboardLeague(event, fetchImpl, options = {}) {
    const leagueKey = scoreboardLeagueKey(event);
    if (!leagueKey) return null;
    const cached = cacheScoreboardLeagues.get(leagueKey);
    if (cached && cached.expiresAt > Date.now()) return cached.promise || cached.value;

    const logger = options.logger || console;
    const timeoutMs = options.leagueMetadataTimeoutMs || 5000;
    const promise = (async () => {
        const url = `${ESPN_ALL_SUMMARY}?event=${encodeURIComponent(event.id)}`;
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response?.ok) throw new Error(`ESPN league summary HTTP ${response?.status || 'no_response'}`);
        const summary = await response.json();
        const league = summary?.header?.league;
        if (!isCanonicalLeagueSlug(league?.slug) || !league?.name || isRoundOrStageName(league.name)) {
            throw new Error('ESPN summary omitted canonical league metadata');
        }
        return { slug: league.slug, name: league.name };
    })();
    cacheScoreboardLeagues.set(leagueKey, {
        expiresAt: Date.now() + TTL_SCOREBOARD_LEAGUE_MS,
        promise
    });
    try {
        const league = await promise;
        cacheScoreboardLeagues.set(leagueKey, {
            expiresAt: Date.now() + TTL_SCOREBOARD_LEAGUE_MS,
            value: league
        });
        return league;
    } catch (error) {
        cacheScoreboardLeagues.delete(leagueKey);
        logger.error(JSON.stringify({
            event: 'espn_scoreboard_league_metadata_failed',
            league_id: leagueKey,
            event_id: String(event?.id || ''),
            error: String(error?.message || error)
        }));
        return null;
    }
}

async function mapScoreboardEvents(events, fetchImpl, options = {}) {
    const mapped = events.map(mapearEventoScoreboard);
    const lookupEvents = new Map();
    events.forEach((event, index) => {
        const fixture = mapped[index];
        if (!fixture) return;
        const directSlug = event?.league?.slug || event?.competitions?.[0]?.league?.slug;
        const directName = event?.league?.name || event?.competitions?.[0]?.league?.name;
        if (isCanonicalLeagueSlug(directSlug) && directName && !isRoundOrStageName(directName)) return;
        const key = scoreboardLeagueKey(event) || `event:${event.id}`;
        if (!lookupEvents.has(key)) lookupEvents.set(key, event);
    });

    const entries = [...lookupEvents.entries()];
    const resolved = new Map();
    let next = 0;
    const concurrency = Math.max(1, Math.min(8, Number(options.leagueMetadataConcurrency) || 8));
    await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
        while (next < entries.length) {
            const [key, event] = entries[next++];
            resolved.set(key, await resolveScoreboardLeague(event, fetchImpl, options));
        }
    }));

    return events.map((event, index) => {
        const fixture = mapped[index];
        if (!fixture) return null;
        const key = scoreboardLeagueKey(event) || `event:${event.id}`;
        const league = resolved.get(key);
        if (league) return { ...fixture, ligaId: league.slug, ligaNombre: league.name };

        const directSlug = event?.league?.slug || event?.competitions?.[0]?.league?.slug;
        const directName = event?.league?.name || event?.competitions?.[0]?.league?.name;
        if (isCanonicalLeagueSlug(directSlug) && directName && !isRoundOrStageName(directName)) {
            return { ...fixture, ligaId: directSlug, ligaNombre: directName };
        }
        return { ...fixture, ligaId: null, ligaNombre: 'Competencia no disponible' };
    }).filter(Boolean);
}

/**
 * Obtiene los partidos del día en TODAS las ligas disponibles en ESPN.
 * Por defecto devuelve solo los EN VIVO si `soloEnVivo=true`.
 */
async function obtenerPartidosGlobal({ soloEnVivo = false, incluirProximas24h = false } = {}) {
    let res = null;
    let errUlt = null;
    for (let intento = 0; intento < 2; intento++) {
        try {
            res = await fetchConTimeout(ESPN_ALL_SCOREBOARD, {}, 12000);
            if (res && res.ok) break;
            errUlt = new Error(`ESPN scoreboard respondió HTTP ${res?.status || 'sin respuesta'}`);
        } catch (e) {
            errUlt = e;
        }
    }
    if (!res || !res.ok) throw (errUlt || new Error('ESPN scoreboard no disponible'));
    const data = await res.json();
    const lista = [];
    const vistos = new Set();
    const eventosHoy = [];

    for (const ev of data.events || []) {
        const mapped = mapearEventoScoreboard(ev);
        if (!mapped || vistos.has(mapped.id)) continue;
        vistos.add(mapped.id);
        if (soloEnVivo && !mapped.esEnVivo) continue;
        eventosHoy.push(ev);
    }
    lista.push(...await mapScoreboardEvents(eventosHoy, globalThis.fetch));

    if (!soloEnVivo && incluirProximas24h) {
        const pendientesHoy = lista.filter(p => !p.esEnVivo && !p.esFinal).length;
        if (pendientesHoy < 12) {
            try {
                const manana = new Date(Date.now() + 24 * 60 * 60 * 1000);
                const y = manana.getFullYear();
                const m = String(manana.getMonth() + 1).padStart(2, '0');
                const d = String(manana.getDate()).padStart(2, '0');
                const resM = await fetchConTimeout(`${ESPN_ALL_SCOREBOARD}?dates=${y}${m}${d}`, {}, 10000);
                if (resM && resM.ok) {
                    const dataM = await resM.json().catch(() => null);
                    const ahoraMs = Date.now();
                    const lim24h = ahoraMs + 24 * 60 * 60 * 1000;
                    const eventosManana = [];
                    for (const ev of dataM?.events || []) {
                        const mapped = mapearEventoScoreboard(ev);
                        if (!mapped || vistos.has(mapped.id)) continue;
                        const tMs = mapped.fecha instanceof Date ? mapped.fecha.getTime() : 0;
                        if (tMs && (tMs > lim24h || tMs < ahoraMs - 2 * 3600 * 1000)) continue;
                        vistos.add(mapped.id);
                        eventosManana.push(ev);
                    }
                    lista.push(...await mapScoreboardEvents(eventosManana, globalThis.fetch));
                }
            } catch (_) {}
        }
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
    if (cached) cacheForma.delete(teamId);

    const eventos = await obtenerAgendaEquipoESPN(teamId);
    const ahora = Date.now();
    const todosFinalizados = eventos
        .filter(e => e.esFinal && e.fecha instanceof Date && !Number.isNaN(e.fecha.getTime()) && e.fecha.getTime() <= ahora)
        .sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
    const finalizados = todosFinalizados.slice(-limite);

    if (!finalizados.length) {
        const vacio = { pj: 0, gfMedio: null, gcMedio: null, victorias: 0, empates: 0, derrotas: 0 };
        cacheForma.set(teamId, { ts: Date.now(), data: vacio });
        purgeExpiredCache(cacheForma, (v, now) => (now - v.ts) >= TTL_FORMA_MS);
        return vacio;
    }

    let sumaW = 0, sumaGf = 0, sumaGc = 0;
    let victorias = 0, empates = 0, derrotas = 0;
    let cntBtts = 0, cntOver15 = 0, cntOver25 = 0, cntOver35 = 0, cntAnote = 0, cntArcoCero = 0;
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
        if ((gf + gc) >= 4) cntOver35++;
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
        let sGf = 0, sGc = 0, pts = 0, g = 0, e = 0, o15 = 0, o25 = 0, o35 = 0, btts = 0, an = 0, ac = 0;
        for (const m of rec) {
            sGf += m.gf > 4 ? 4 + (m.gf - 4) * 0.35 : m.gf;
            sGc += m.gc > 4 ? 4 + (m.gc - 4) * 0.35 : m.gc;
            if (m.gf > m.gc) { pts += 3; g++; }
            else if (m.gf === m.gc) { pts += 1; e++; }
            if ((m.gf + m.gc) >= 2) o15++;
            if ((m.gf + m.gc) >= 3) o25++;
            if ((m.gf + m.gc) >= 4) o35++;
            if (m.gf > 0 && m.gc > 0) btts++;
            if (m.gf > 0) an++;
            if (m.gc === 0) ac++;
        }
        const nR = rec.length;
        return {
            pj: nR,
            gf: +(sGf / nR).toFixed(2),
            gc: +(sGc / nR).toFixed(2),
            ppg: +(pts / nR).toFixed(2),
            tasaGanados: +(g / nR).toFixed(2),
            tasaEmpates: +(e / nR).toFixed(2),
            tasaOver15: +(o15 / nR).toFixed(2),
            tasaOver25: +(o25 / nR).toFixed(2),
            tasaOver35: +(o35 / nR).toFixed(2),
            tasaBtts: +(btts / nR).toFixed(2),
            tasaAnote: +(an / nR).toFixed(2),
            tasaArcoCero: +(ac / nR).toFixed(2)
        };
    };
    const splitCasa = calcSplit(juegosCasa);
    const splitFuera = calcSplit(juegosFuera);
    const nFin = finalizados.length;
    const nTemp = Math.max(1, todosFinalizados.length);

    const futuros = eventos
        .filter(e => !e.esFinal && !e.esEnVivo && e.fecha instanceof Date && !Number.isNaN(e.fecha.getTime()) &&
            e.fecha.getTime() > ahora + 18 * 3600000 && e.fecha.getTime() <= ahora + 4.5 * 86400000)
        .sort((a, b) => a.fecha.getTime() - b.fecha.getTime());
    const copaProxima = futuros.find(e =>
        /\b(champions|europa|conference|libertadores|sudamericana|copa|cup|pokal|coupe|ta[cç]a|carabao)\b/i.test(`${e.ligaId || ''} ${e.ligaNombre || ''}`)
    ) || null;
    const proximoTorneoImportante = copaProxima ? {
        liga: copaProxima.ligaNombre || copaProxima.ligaId || 'Copa',
        dias: +((copaProxima.fecha.getTime() - ahora) / 86400000).toFixed(1)
    } : null;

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
        splitCasa,
        pjFuera: splitFuera.pj,
        gfFuera: splitFuera.gf,
        gcFuera: splitFuera.gc,
        splitFuera,
        tasaBtts: +(cntBtts / nFin).toFixed(2),
        tasaOver15: +(cntOver15 / nFin).toFixed(2),
        tasaOver25: +(cntOver25 / nFin).toFixed(2),
        tasaOver35: +(cntOver35 / nFin).toFixed(2),
        tasaUnder25: +((nFin - cntOver25) / nFin).toFixed(2),
        tasaAnote: +(cntAnote / nFin).toFixed(2),
        tasaArcoCero: +(cntArcoCero / nFin).toFixed(2),
        ppgReciente: +((victorias * 3 + empates) / nFin).toFixed(2),
        pjTemporada: todosFinalizados.length,
        ppgTemporada: +(ptsTemp / nTemp).toFixed(2),
        dgMedioTemporada: +((gfTemp - gcTemp) / nTemp).toFixed(2),
        partidosTemporada: partidosTemporada.slice(-30),
        proximoTorneoImportante,
        diasDescanso: (() => {
            const ult = finalizados[finalizados.length - 1];
            if (!ult?.fecha) return null;
            return +Math.max(0, (ahora - ult.fecha.getTime()) / 86400000).toFixed(1);
        })(),
        partidos14d: finalizados.filter(ev => (ahora - ev.fecha.getTime()) <= 14 * 86400000).length
    };
    res.fatigado = Boolean((res.diasDescanso !== null && res.diasDescanso <= 3.3) || res.partidos14d >= 4);
    cacheForma.set(teamId, { ts: Date.now(), data: res });
    purgeExpiredCache(cacheForma, (v, now) => (now - v.ts) >= TTL_FORMA_MS);
    return res;
}

function describirMotivacionTabla(tL, tV, nombreLocal = 'Local', nombreVisita = 'Visitante') {
    const tot = tL?.totalEquipos || tV?.totalEquipos || 0;
    if (!tL?.rank || !tV?.rank || tot < 8) return null;
    const zona = (rk) => {
        if (rk <= Math.max(4, Math.round(tot * 0.22))) return 'zona alta';
        if (rk >= Math.max(tot - 3, Math.round(tot * 0.80))) return 'zona baja/descenso';
        return 'mitad de tabla';
    };
    const zL = zona(tL.rank), zV = zona(tV.rank);
    if (zL === 'zona alta' && zV === 'zona alta') return 'Duelo directo de zona alta';
    if (zL === 'zona baja/descenso' && zV === 'zona baja/descenso') return 'Duelo directo por permanencia';
    if (zL !== zV) return `${nombreLocal} (${zL}) vs ${nombreVisita} (${zV})`;
    return 'Ambos en mitad de tabla';
}

async function obtenerTablaLigaESPN(ligaId, idLocal = null, nombreLocal = '', idVisita = null, nombreVisita = '', opts = {}) {
    const slug = String(ligaId || '').trim();
    if (!/^[a-z]{2,6}\.[a-z0-9._-]+$/i.test(slug)) return null;

    let entries = null;
    const hit = cacheTablaLiga.get(slug);
    if (hit && (Date.now() - hit.ts) < TTL_TABLA_MS) {
        entries = hit.entries;
    } else {
        if (hit) cacheTablaLiga.delete(slug);
        if (!process.env.NODE_TEST_CONTEXT || opts.fetchOverride) {
            try {
                const url = `https://site.web.api.espn.com/apis/v2/sports/soccer/${encodeURIComponent(slug)}/standings`;
                let data = null;
                if (opts.fetchOverride) {
                    data = await opts.fetchOverride(url);
                } else {
                    const resp = await fetchConTimeout(url, {}, 4500, 1);
                    if (resp?.ok) data = await resp.json().catch(() => null);
                }
                const grp = Array.isArray(data?.children) && data.children[0]?.standings?.entries?.length
                    ? data.children[0].standings.entries
                    : (Array.isArray(data?.standings?.entries) ? data.standings.entries : []);
                if (grp.length) {
                    entries = grp;
                    cacheTablaLiga.set(slug, { ts: Date.now(), entries });
                    purgeExpiredCache(cacheTablaLiga, (v, now) => (now - v.ts) >= TTL_TABLA_MS);
                }
            } catch (_) {}
        }
    }
    if (!Array.isArray(entries) || !entries.length) return null;

    const buscar = (teamId, teamName) => {
        const e = entries.find(x =>
            (teamId && String(x.team?.id) === String(teamId)) ||
            (teamName && coincideNombre(x.team?.displayName || x.team?.shortDisplayName || '', teamName))
        );
        if (!e || !Array.isArray(e.stats)) return null;
        const statVal = k => e.stats.find(s => s.name === k || s.abbreviation === k)?.displayValue ?? null;
        return {
            rank: num(statVal('rank')),
            points: num(statVal('points')),
            gamesPlayed: num(statVal('gamesPlayed')),
            wins: num(statVal('wins')),
            ties: num(statVal('ties')),
            losses: num(statVal('losses')),
            pointsFor: num(statVal('pointsFor')),
            pointsAgainst: num(statVal('pointsAgainst')),
            pointDifferential: num(statVal('pointDifferential')),
            diff: statVal('pointDifferential') || null,
            totalEquipos: entries.length || null
        };
    };

    const local = buscar(idLocal, nombreLocal);
    const visita = buscar(idVisita, nombreVisita);
    return {
        local,
        visita,
        motivacion: describirMotivacionTabla(local, visita, nombreLocal, nombreVisita)
    };
}

function statNumber(entry, key) {
    const stat = entry?.stats?.find(item => item.name === key || item.abbreviation === key);
    return num(stat?.value ?? stat?.displayValue);
}

function normalizeStandingEntry(entry) {
    return {
        teamId: entry?.team?.id ? String(entry.team.id) : null,
        teamName: entry?.team?.displayName || entry?.team?.shortDisplayName || null,
        rank: statNumber(entry, 'rank'),
        points: statNumber(entry, 'points'),
        gamesPlayed: statNumber(entry, 'gamesPlayed'),
        wins: statNumber(entry, 'wins'),
        ties: statNumber(entry, 'ties'),
        losses: statNumber(entry, 'losses'),
        pointsFor: statNumber(entry, 'pointsFor'),
        pointsAgainst: statNumber(entry, 'pointsAgainst'),
        pointDifferential: statNumber(entry, 'pointDifferential')
    };
}

function completedScheduleMatches(payload, teamId, now = Date.now()) {
    const events = Array.isArray(payload?.events) ? payload.events : [];
    let officialFilterDegraded = false;
    const matches = [];
    for (const event of events) {
        const competition = event?.competitions?.[0];
        const competitors = competition?.competitors || event?.competitors || [];
        const home = competitors.find(item => item.homeAway === 'home');
        const away = competitors.find(item => item.homeAway === 'away');
        const status = competition?.status?.type || event?.statusType || event?.status?.type || event?.status || {};
        const isFinal = Boolean(status.completed || status.state === 'post' || status === 'post');
        const dateMs = Date.parse(event?.date || competition?.date || '');
        if (!home || !away || !isFinal || !Number.isFinite(dateMs) || dateMs > now) continue;

        const competitionType = competition?.type?.name || competition?.type?.type
            || (typeof competition?.type === 'string' ? competition.type : '');
        const seasonName = event?.season?.displayName || event?.season?.name || '';
        const seasonTypeName = event?.seasonType?.name || event?.seasonType?.abbreviation || '';
        const competitionName = `${competitionType} ${competition?.name || ''} ${competition?.league?.name || ''} ${competition?.league?.slug || ''} ${seasonName} ${seasonTypeName} ${event?.competitionName || ''} ${event?.name || ''}`;
        if (/\bfriendly|preseason|exhibition\b/i.test(competitionName)) continue;
        const hasCompetitionMetadata = Boolean(competitionType || competition?.name
            || competition?.league?.name || competition?.league?.slug || seasonName
            || seasonTypeName || event?.competitionName);
        if (!hasCompetitionMetadata) officialFilterDegraded = true;

        const homeId = String(home.team?.id || home.teamId || home.id || '');
        const awayId = String(away.team?.id || away.teamId || away.id || '');
        if (String(teamId) !== homeId && String(teamId) !== awayId) continue;
        const homeGoals = num(home.score?.value ?? home.score);
        const awayGoals = num(away.score?.value ?? away.score);
        if (homeGoals === null || awayGoals === null) continue;
        const isHome = String(teamId) === homeId;
        matches.push({
            date: dateMs,
            teamIsHome: isHome,
            goalsFor: isHome ? homeGoals : awayGoals,
            goalsAgainst: isHome ? awayGoals : homeGoals
        });
    }
    matches.sort((a, b) => a.date - b.date);
    const recent = matches.slice(-10);
    const summarize = list => ({
        games: list.length,
        goalsFor: list.length ? Number((list.reduce((sum, item) => sum + item.goalsFor, 0) / list.length).toFixed(3)) : null,
        goalsAgainst: list.length ? Number((list.reduce((sum, item) => sum + item.goalsAgainst, 0) / list.length).toFixed(3)) : null
    });
    return {
        matches: recent,
        overall: summarize(recent),
        home: summarize(recent.filter(item => item.teamIsHome)),
        away: summarize(recent.filter(item => !item.teamIsHome)),
        officialFilterDegraded
    };
}

function extractH2H(summary, homeTeamId, awayTeamId) {
    const series = Array.isArray(summary?.seasonseries) ? summary.seasonseries : [];
    const events = series.flatMap(item => Array.isArray(item?.events) ? item.events : []);
    const matches = [];
    for (const event of events) {
        const competition = event?.competitions?.[0];
        const competitors = competition?.competitors || event?.competitors || [];
        const home = competitors.find(item => item.homeAway === 'home');
        const away = competitors.find(item => item.homeAway === 'away');
        const status = competition?.status?.type || event?.statusType || event?.status?.type || event?.status || {};
        const isFinal = Boolean(status.completed || status.state === 'post' || status === 'post');
        if (!home || !away || !isFinal) continue;
        const homeGoals = num(home.score?.value ?? home.score);
        const awayGoals = num(away.score?.value ?? away.score);
        if (homeGoals === null || awayGoals === null) continue;
        const homeId = String(home.team?.id || home.id || '');
        const awayId = String(away.team?.id || away.id || '');
        if (homeId === String(homeTeamId) && awayId === String(awayTeamId)) {
            matches.push({ homeGoals, awayGoals });
        } else if (homeId === String(awayTeamId) && awayId === String(homeTeamId)) {
            matches.push({ homeGoals: awayGoals, awayGoals: homeGoals });
        }
    }
    const total = matches.length;
    const winsHome = matches.filter(item => item.homeGoals > item.awayGoals).length;
    const draws = matches.filter(item => item.homeGoals === item.awayGoals).length;
    const winsAway = matches.filter(item => item.homeGoals < item.awayGoals).length;
    const btts = matches.filter(item => item.homeGoals > 0 && item.awayGoals > 0).length;
    return {
        total,
        goalsAverage: total ? Number((matches.reduce((sum, item) => sum + item.homeGoals + item.awayGoals, 0) / total).toFixed(3)) : null,
        bttsPct: total ? Number((btts / total).toFixed(4)) : null,
        homeWins: winsHome,
        draws,
        awayWins: winsAway,
        gfHome: total ? Number((matches.reduce((sum, item) => sum + item.homeGoals, 0) / total).toFixed(3)) : null,
        gfAway: total ? Number((matches.reduce((sum, item) => sum + item.awayGoals, 0) / total).toFixed(3)) : null
    };
}

async function fetchPrematchContext({ matchId, leagueSlug, homeTeamId, awayTeamId } = {}, options = {}) {
    if (!matchId) throw new Error('matchId is required');
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const requestedTimeout = Number(options.timeoutMs);
    const timeoutMs = Math.max(1000, Math.min(15000, Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? requestedTimeout : 8000));
    const getJson = async url => {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response?.ok) throw new Error(`ESPN HTTP ${response?.status || 'no_response'}`);
        return response.json();
    };
    const requestedLeague = String(leagueSlug || '');
    const canonicalLeague = /^[a-z0-9-]+\.[a-z0-9.-]+$/i.test(requestedLeague) ? requestedLeague : null;
    const summaryUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${encodeURIComponent(canonicalLeague || 'all')}/summary?event=${encodeURIComponent(matchId)}`;
    const [summaryResult] = await Promise.allSettled([getJson(summaryUrl)]);
    const summary = summaryResult.status === 'fulfilled' ? summaryResult.value : null;
    const resolvedLeague = canonicalLeague || summary?.header?.league?.slug || null;
    const competition = summary?.header?.competitions?.[0];
    const competitors = competition?.competitors || [];
    const home = competitors.find(item => item.homeAway === 'home') || null;
    const away = competitors.find(item => item.homeAway === 'away') || null;
    const resolvedHomeId = String(homeTeamId || home?.id || home?.team?.id || '');
    const resolvedAwayId = String(awayTeamId || away?.id || away?.team?.id || '');
    const [homeScheduleResult, awayScheduleResult, standingsResult] = await Promise.allSettled([
        resolvedHomeId
            ? getJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/teams/${encodeURIComponent(resolvedHomeId)}/schedule`)
            : Promise.resolve(null),
        resolvedAwayId
            ? getJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/all/teams/${encodeURIComponent(resolvedAwayId)}/schedule`)
            : Promise.resolve(null),
        resolvedLeague
            ? getJson(`https://site.web.api.espn.com/apis/v2/sports/soccer/${encodeURIComponent(resolvedLeague)}/standings`)
            : Promise.resolve(null)
    ]);
    const standingPayload = standingsResult.status === 'fulfilled' ? standingsResult.value : null;
    const rawEntries = standingPayload?.children?.[0]?.standings?.entries
        || standingPayload?.standings?.entries || [];
    const entries = rawEntries.map(normalizeStandingEntry);
    const findTeam = id => entries.find(entry => String(entry.teamId) === String(id)) || null;
    const homeForm = homeScheduleResult.status === 'fulfilled' && homeScheduleResult.value
        ? completedScheduleMatches(homeScheduleResult.value, resolvedHomeId) : null;
    const awayForm = awayScheduleResult.status === 'fulfilled' && awayScheduleResult.value
        ? completedScheduleMatches(awayScheduleResult.value, resolvedAwayId) : null;
    let openingOdds = null;
    try {
        const extracted = ODDS.extraerCuotas(summary || {}, { eventId: matchId, ligaId: resolvedLeague });
        if (extracted) {
            const rawOdds = (summary?.odds || summary?.pickcenter || [])[0];
            const opening = extracted.apertura || {};
            const rawLine = rawOdds?.total?.over?.open?.line ?? rawOdds?.total?.under?.open?.line;
            const openingLine = num(rawLine)
                ?? num(typeof rawLine === 'string' ? rawLine.replace(/^[ou]/i, '') : rawLine);
            const line = openingLine ?? num(extracted.lineaTotales) ?? num(rawOdds?.overUnder);
            if (['H', 'D', 'A'].some(key => num(opening[key]) !== null)
                || ['Over', 'Under'].some(key => num(opening[key]) !== null)) {
                openingOdds = { ...opening, line };
            }
        }
    } catch (_) {}
    const h2h = extractH2H(summary, resolvedHomeId, resolvedAwayId);
    const flags = {
        summary: Boolean(summary),
        standings: entries.length > 0,
        homeSchedule: Boolean(homeForm?.matches.length),
        awaySchedule: Boolean(awayForm?.matches.length),
        h2h: h2h.total > 0,
        openingOdds: Boolean(openingOdds),
        officialCompetitionFilterDegraded: Boolean(homeForm?.officialFilterDegraded || awayForm?.officialFilterDegraded)
    };
    const bothStandings = Boolean(findTeam(resolvedHomeId) && findTeam(resolvedAwayId));
    const bothForms = Boolean(homeForm?.matches.length >= 3 && awayForm?.matches.length >= 3);
    const cupName = `${resolvedLeague || ''} ${summary?.header?.league?.name || ''} ${competition?.name || ''}`
        .replace(/[_-]+/g, ' ');
    const isKnockoutCup = /\b(?:cup|copa|pokal|coppa|coupe|knockout)\b/i.test(cupName);
    const bothCupForms = Boolean(homeForm?.matches.length >= 5 && awayForm?.matches.length >= 5);
    const complete = flags.summary
        && ((bothStandings && bothForms) || (!bothStandings && isKnockoutCup && bothCupForms));
    const hasData = bothStandings || homeForm?.matches.length || awayForm?.matches.length || openingOdds;
    const result = {
        match: {
            matchId: String(matchId),
            leagueSlug: resolvedLeague,
            leagueName: summary?.header?.league?.name || null,
            kickoff: competition?.date || null,
            state: competition?.status?.type?.state || null,
            minute: parsearMinuto(competition?.status?.type?.detail || '').minuto,
            scoreHome: num(home?.score?.value ?? home?.score) ?? 0,
            scoreAway: num(away?.score?.value ?? away?.score) ?? 0,
            home: { id: resolvedHomeId || null, name: home?.team?.displayName || null },
            away: { id: resolvedAwayId || null, name: away?.team?.displayName || null }
        },
        standings: {
            home: findTeam(resolvedHomeId),
            away: findTeam(resolvedAwayId),
            entries,
            leagueAverage: {
                goalsFor: entries.length ? Number((entries.reduce((sum, entry) => sum + (entry.pointsFor || 0), 0)
                    / Math.max(1, entries.reduce((sum, entry) => sum + (entry.gamesPlayed || 0), 0))).toFixed(3)) : null,
                goalsAgainst: entries.length ? Number((entries.reduce((sum, entry) => sum + (entry.pointsAgainst || 0), 0)
                    / Math.max(1, entries.reduce((sum, entry) => sum + (entry.gamesPlayed || 0), 0))).toFixed(3)) : null
            }
        },
        forms: {
            home: homeForm ? {
                matches: homeForm.matches.length,
                goalsFor: homeForm.overall.goalsFor,
                goalsAgainst: homeForm.overall.goalsAgainst,
                splitCasa: { pj: homeForm.home.games, gf: homeForm.home.goalsFor, gc: homeForm.home.goalsAgainst },
                splitFuera: { pj: homeForm.away.games, gf: homeForm.away.goalsFor, gc: homeForm.away.goalsAgainst },
                officialFilterDegraded: homeForm.officialFilterDegraded
            } : null,
            away: awayForm ? {
                matches: awayForm.matches.length,
                goalsFor: awayForm.overall.goalsFor,
                goalsAgainst: awayForm.overall.goalsAgainst,
                splitCasa: { pj: awayForm.home.games, gf: awayForm.home.goalsFor, gc: awayForm.home.goalsAgainst },
                splitFuera: { pj: awayForm.away.games, gf: awayForm.away.goalsFor, gc: awayForm.away.goalsAgainst },
                officialFilterDegraded: awayForm.officialFilterDegraded
            } : null
        },
        h2h,
        openingOdds,
        dataQuality: complete ? 'complete' : (hasData ? 'partial' : 'minimal'),
        sourceFlags: { ...flags, cupWithoutStandings: !bothStandings && isKnockoutCup }
    };
    Object.defineProperty(result, 'rawSummary', { value: summary, enumerable: false });
    return result;
}

async function obtenerPartidosPorFecha(date, options = {}) {
    const digits = String(date || new Date().toISOString().slice(0, 10)).replace(/\D/g, '').slice(0, 8);
    if (digits.length !== 8) throw new Error('date must be YYYY-MM-DD or YYYYMMDD');
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const url = `${ESPN_ALL_SCOREBOARD}?dates=${digits}`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
    if (!response?.ok) throw new Error(`ESPN scoreboard HTTP ${response?.status || 'no_response'}`);
    const data = await response.json();
    return mapScoreboardEvents(data.events || [], fetchImpl, options);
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
        rematesParsedL: 0,
        rematesParsedV: 0,
        sotParsedL: 0,
        sotParsedV: 0,
        xgShotL: 0,
        xgShotV: 0,
        peligroRec10XGL: 0,
        peligroRec10XGV: 0,
        contraataquesL: 0,
        contraataquesV: 0,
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
            const esPenalGol = /\b(converts the penalty|penalty scored|from the penalty spot)\b/i.test(txt) && /\bgoal!\b/i.test(txt);
            const esPenal = esPenalErr || esPenalGol;
            const esMuyClara = /\b(very close range|six yard box|six-yard box|close range)\b/i.test(txt);
            const esCentroArea = /\b(centre of the box|center of the box|penalty spot)\b/i.test(txt);
            const esLadoArea = /\b(left side of the box|right side of the box|inside the box)\b/i.test(txt);
            const esArea = esCentroArea || esLadoArea;
            const esFuera = /\b(outside the box|more than 35 yards|more than 40 yards|long range)\b/i.test(txt);
            const esAnguloDificil = /\b(difficult angle)\b/i.test(txt);
            const esCabeza = /\b(header|headed)\b/i.test(txt);
            const esBloqueado = /\b(attempt blocked|shot blocked|is blocked)\b/i.test(txt);
            const esTiroLibre = /\b(from a free kick|direct free kick)\b/i.test(txt);
            const esContra = /\b(fast break|through ball|counter)\b/i.test(txt);
            const esAlArcoCom = /\b(attempt saved|goal!|penalty saved)\b/i.test(txt) || /shot on target/i.test(String(c?.play?.type?.text || ''));

            // Modelo xG tiro-a-tiro desde texto jugada a jugada de ESPN (zona + parte del cuerpo + asistencia + bloqueo)
            let shotXg = 0.08;
            if (esPenal) {
                shotXg = 0.76;
            } else {
                if (esMuyClara) shotXg = 0.40;
                else if (esCentroArea) shotXg = 0.17;
                else if (esLadoArea) shotXg = 0.10;
                else if (esFuera) shotXg = esTiroLibre ? 0.055 : 0.032;
                if (esAnguloDificil) shotXg *= 0.55;
                if (esCabeza) shotXg *= 0.65;
                if (esBloqueado) shotXg *= 0.55;
                if (esContra) shotXg *= 1.25;
                if (esPalo) shotXg *= 1.20;
                shotXg = Math.max(0.015, Math.min(0.72, shotXg));
            }

            if (lado === 'L') {
                out.rematesParsedL++;
                out.xgShotL += shotXg;
                if (esAlArcoCom) out.sotParsedL++;
                if (esContra) out.contraataquesL++;
            } else {
                out.rematesParsedV++;
                out.xgShotV += shotXg;
                if (esAlArcoCom) out.sotParsedV++;
                if (esContra) out.contraataquesV++;
            }

            if (esReciente10) {
                const pesoRec = (esPalo || esPenalErr || esMuyClara) ? 3.2 : (esArea ? 2.4 : 1.4);
                if (lado === 'L') {
                    out.presionRec10L += pesoRec;
                    out.peligroRec10XGL += shotXg;
                } else {
                    out.presionRec10V += pesoRec;
                    out.peligroRec10XGV += shotXg;
                }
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
            if (esPenalGol || esMuyClara) {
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
        out.xgShotL = +out.xgShotL.toFixed(2);
        out.xgShotV = +out.xgShotV.toFixed(2);
        out.peligroRec10XGL = +out.peligroRec10XGL.toFixed(2);
        out.peligroRec10XGV = +out.peligroRec10XGV.toFixed(2);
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

function combinarCuotasConFiveDollar(base, c5) {
    const hasLive1X2 = (live) => !!(live && (live.completo1X2 || (live.H > 1.01 && live.D > 1.01 && live.A > 1.01)));
    if (!c5) {
        if (!base) return base;
        const fuente = base.live ? 'espn' : null;
        return { ...base, fuenteLive: fuente, live: base.live ? { ...base.live, fuenteLive: fuente } : base.live };
    }
    if (!base) {
        const fuente = c5.live ? '5dollar' : null;
        return {
            ...c5,
            fuenteLive: fuente,
            live: c5.live ? {
                ...c5.live,
                fuenteLive: fuente,
                fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
                fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null
            } : c5.live
        };
    }
    const merged = {
        ...c5,
        ...base,
        H: base.H || c5.H,
        D: base.D || c5.D,
        A: base.A || c5.A,
        Over: base.Over || c5.Over,
        Under: base.Under || c5.Under,
        lineaTotales: base.lineaTotales ?? c5.lineaTotales,
        lineaOverUnder: base.lineaOverUnder ?? c5.lineaOverUnder ?? c5.lineaTotales,
        Over15: base.Over15 || c5.Over15,
        Under15: base.Under15 || c5.Under15,
        Over25: base.Over25 || c5.Over25,
        Under25: base.Under25 || c5.Under25,
        Over35: base.Over35 || c5.Over35,
        Under35: base.Under35 || c5.Under35,
        totalesPorLinea: (base.totalesPorLinea || c5.totalesPorLinea)
            ? { ...(c5.totalesPorLinea || {}), ...(base.totalesPorLinea || {}) }
            : null,
        bttsSi: base.bttsSi || c5.bttsSi,
        bttsNo: base.bttsNo || c5.bttsNo,
        spreadLinea: base.spreadLinea ?? c5.spreadLinea,
        spreadLocal: base.spreadLocal || c5.spreadLocal,
        spreadVisita: base.spreadVisita || c5.spreadVisita,
        apertura: (base.apertura || c5.apertura)
            ? { ...(c5.apertura || {}), ...(base.apertura || {}) }
            : null,
        cierre: (base.cierre || c5.cierre)
            ? { ...(c5.cierre || {}), ...(base.cierre || {}) }
            : null,
        movimientoPp: base.movimientoPp || c5.movimientoPp
    };
    // Prioridad 5Dollar (Bet365) cuando trae 1X2 live valido; ESPN solo fallback.
    if (c5.live && hasLive1X2(c5.live)) {
        const mapaTotales = { ...(base.live?.totalesPorLinea || {}), ...(c5.live.totalesPorLinea || {}) };
        merged.live = {
            ...base.live,
            ...c5.live,
            H: c5.live.H || base.live?.H || null,
            D: c5.live.D || base.live?.D || null,
            A: c5.live.A || base.live?.A || null,
            Over: c5.live.Over || base.live?.Over || null,
            Under: c5.live.Under || base.live?.Under || null,
            lineaTotales: c5.live.lineaTotales ?? base.live?.lineaTotales ?? null,
            bttsSi: c5.live.bttsSi || base.live?.bttsSi || null,
            bttsNo: c5.live.bttsNo || base.live?.bttsNo || null,
            spreadLinea: c5.live.spreadLinea ?? base.live?.spreadLinea ?? null,
            spreadLocal: c5.live.spreadLocal || base.live?.spreadLocal || null,
            spreadVisita: c5.live.spreadVisita || base.live?.spreadVisita || null,
            totalesPorLinea: Object.keys(mapaTotales).length ? mapaTotales : null,
            htTotalesPorLinea: c5.live.htTotalesPorLinea || base.live?.htTotalesPorLinea || null,
            // Mapas puros de 5Dollar: cada línea lleva su bookmaker real. El
            // colector solo persiste precios desde aquí (nunca mezcla casas).
            fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null,
            spreadEsMarcadorFinal: false,
            completo1X2: !!(c5.live.H && c5.live.D && c5.live.A),
            completosTotales: !!((c5.live.Over || base.live?.Over) && (c5.live.Under || base.live?.Under)),
            fuenteLive: '5dollar',
            proveedor: c5.live.proveedor
        };
        merged.fuenteLive = '5dollar';
    } else if (base.live) {
        // 5Dollar sin cobertura 1X2 live: ESPN/DraftKings como fallback, 5Dollar solo rellena huecos.
        const mapaTotales = { ...(c5.live?.totalesPorLinea || {}), ...(base.live.totalesPorLinea || {}) };
        merged.live = {
            ...c5.live,
            ...base.live,
            H: base.live.H || c5.live?.H || null,
            D: base.live.D || c5.live?.D || null,
            A: base.live.A || c5.live?.A || null,
            Over: base.live.Over || c5.live?.Over || null,
            Under: base.live.Under || c5.live?.Under || null,
            lineaTotales: base.live.lineaTotales ?? c5.live?.lineaTotales ?? null,
            bttsSi: base.live.bttsSi || c5.live?.bttsSi || null,
            bttsNo: base.live.bttsNo || c5.live?.bttsNo || null,
            totalesPorLinea: Object.keys(mapaTotales).length ? mapaTotales : null,
            htTotalesPorLinea: base.live.htTotalesPorLinea || c5.live?.htTotalesPorLinea || null,
            fiveDollarTotalesPorLinea: c5.live?.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live?.htTotalesPorLinea || null,
            spreadEsMarcadorFinal: base.live.spreadEsMarcadorFinal !== false,
            completo1X2: !!( (base.live.H || c5.live?.H) && (base.live.D || c5.live?.D) && (base.live.A || c5.live?.A) ),
            completosTotales: !!( (base.live.Over || c5.live?.Over) && (base.live.Under || c5.live?.Under) ),
            fuenteLive: 'espn',
            proveedor: base.live.proveedor
        };
        merged.fuenteLive = 'espn';
    } else if (c5.live) {
        merged.live = {
            ...c5.live,
            spreadEsMarcadorFinal: false,
            fuenteLive: '5dollar',
            fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null
        };
        merged.fuenteLive = '5dollar';
    } else {
        merged.fuenteLive = null;
    }
    if (merged.live) {
        merged.esPrecioEnVivoVerificado = Boolean(
            merged.live && (merged.live.completo1X2 || merged.live.completosTotales || merged.live.totalesPorLinea || merged.live.bttsSi)
        );
        if (!merged.fuenteLive) merged.fuenteLive = merged.live.fuenteLive || null;
    }
    return merged;
}

/**
 * Extrae estadísticas en vivo, marcador real, liga real y cuotas reales (si existen)
 * desde `soccer/all/summary?event=...`.
 */
async function obtenerResumenEnVivoESPN(eventId, opts = {}) {
    let data = opts.summaryData || null;
    if (!data) {
        const url = `${ESPN_ALL_SUMMARY}?event=${encodeURIComponent(eventId)}`;
        const requestedTimeout = Number(opts.timeoutMs);
        const timeoutMs = Number.isFinite(requestedTimeout)
            ? Math.max(500, Math.min(10000, requestedTimeout)) : 10000;
        const retries = Number.isFinite(requestedTimeout) ? 0 : 1;
        const res = await fetchConTimeout(url, {}, timeoutMs, retries);
        if (!res.ok) throw new Error(`ESPN summary HTTP ${res.status}`);
        data = await res.json();
    }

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
                s[item.name] = item.displayValue ?? item.value;
            }
        }
        return s;
    };

    const rawL = mapStats(homeComp, 0);
    const rawV = mapStats(awayComp, 1);

    const numStat = (obj, ...keys) => {
        for (const k of keys) {
            const v = num(obj?.[k]);
            if (v !== null) return v;
        }
        return null;
    };

    const extraerStatsEquipo = (raw, compTeam) => ({
        totalShots: numStat(raw, 'totalShots', 'shotsSummary') ?? 0,
        shotsOnTarget: numStat(raw, 'shotsOnTarget', 'sOnTarget') ?? 0,
        attacks: numStat(raw, 'attacks'),
        wonCorners: numStat(raw, 'wonCorners', 'cornerKicks') ?? 0,
        possessionPct: numStat(raw, 'possessionPct', 'possession'),
        dangerousAttacks: numStat(raw, 'dangerousAttacks'),
        saves: numStat(raw, 'saves') ?? 0,
        foulsCommitted: numStat(raw, 'foulsCommitted', 'fouls') ?? 0,
        offsides: numStat(raw, 'offsides') ?? 0,
        yellowCards: numStat(raw, 'yellowCards') ?? 0,
        redCards: numStat(raw, 'redCards') ?? (Number(compTeam?.redCards || 0) || 0),
        blockedShots: numStat(raw, 'blockedShots') ?? 0,
        effectiveClearance: numStat(raw, 'effectiveClearance') ?? 0,
        interceptions: numStat(raw, 'interceptions') ?? 0,
        effectiveTackles: numStat(raw, 'effectiveTackles') ?? 0,
        totalTackles: numStat(raw, 'totalTackles') ?? 0,
        accurateCrosses: numStat(raw, 'accurateCrosses') ?? 0,
        totalCrosses: numStat(raw, 'totalCrosses') ?? 0,
        accuratePasses: numStat(raw, 'accuratePasses') ?? 0,
        totalPasses: numStat(raw, 'totalPasses') ?? 0,
        passPct: numStat(raw, 'passPct'),
        accurateLongBalls: numStat(raw, 'accurateLongBalls') ?? 0,
        totalLongBalls: numStat(raw, 'totalLongBalls') ?? 0
    });

    const statsL = extraerStatsEquipo(rawL, homeComp);
    const statsV = extraerStatsEquipo(rawV, awayComp);
    const statsAvailability = {
        totalShots: numStat(rawL, 'totalShots', 'shotsSummary') !== null
            && numStat(rawV, 'totalShots', 'shotsSummary') !== null,
        shotsOnTarget: numStat(rawL, 'shotsOnTarget', 'sOnTarget') !== null
            && numStat(rawV, 'shotsOnTarget', 'sOnTarget') !== null,
        corners: numStat(rawL, 'wonCorners', 'cornerKicks') !== null
            && numStat(rawV, 'wonCorners', 'cornerKicks') !== null,
        possession: numStat(rawL, 'possessionPct', 'possession') !== null
            && numStat(rawV, 'possessionPct', 'possession') !== null,
        dangerousAttacks: numStat(rawL, 'dangerousAttacks') !== null
            && numStat(rawV, 'dangerousAttacks') !== null,
        attacks: numStat(rawL, 'attacks') !== null && numStat(rawV, 'attacks') !== null,
        fouls: numStat(rawL, 'foulsCommitted', 'fouls') !== null
            && numStat(rawV, 'foulsCommitted', 'fouls') !== null
    };

    // ESPN a veces publica 0.0/0.0 como placeholder cuando no hay boxscore.
    // Eso no es posesión real: se deja NULL (nunca 50/50).
    if (((statsL.possessionPct ?? 0) + (statsV.possessionPct ?? 0)) <= 0) {
        statsL.possessionPct = null;
        statsV.possessionPct = null;
        statsAvailability.possession = false;
    }

    // Marcador real del primer tiempo desde linescores[0]. Se usa para
    // backfill de ht_home/ht_away al HT/FT (labels M2), sin inventar.
    const lsHtHome = homeComp?.linescores?.[0]?.value ?? homeComp?.linescores?.[0]?.displayValue;
    const lsHtAway = awayComp?.linescores?.[0]?.value ?? awayComp?.linescores?.[0]?.displayValue;
    const htLocal = (lsHtHome !== undefined && lsHtHome !== null && Number.isFinite(Number(lsHtHome)))
        ? Number(lsHtHome) : null;
    const htVisitante = (lsHtAway !== undefined && lsHtAway !== null && Number.isFinite(Number(lsHtAway)))
        ? Number(lsHtAway) : null;

    const statusObj = comp?.status || data.header?.status || {};
    const state = statusObj?.type?.state || '';
    const esFinal = !!(statusObj?.type?.completed || state === 'post');
    const esEnVivo = state === 'in' && !esFinal;
    const estadoDetalle = statusObj?.type?.detail || '';
    const { minuto, esTiempoAnadido } = parsearMinuto(estadoDetalle);

    // Detección honesta de telemetría: ESPN en ligas muy chicas o amistosos devuelve
    // boxscore vacío o todo en cero incluso avanzado el partido.
    const tieneCamposPos = statsL.possessionPct !== null && statsV.possessionPct !== null;
    // Sin posesión real se deja NULL: nunca se inventa 50/50. El motor viejo
    // aplica su propio default aguas abajo si lo necesita.
    const actividad = statsL.totalShots + statsV.totalShots +
        statsL.shotsOnTarget + statsV.shotsOnTarget +
        statsL.wonCorners + statsV.wonCorners +
        statsL.foulsCommitted + statsV.foulsCommitted;

    let telemetriaDisponible = box.length >= 2 && (actividad > 0 || (tieneCamposPos && minuto < 12));

    let cuotas = null;
    try {
        cuotas = ODDS.extraerCuotas(data, { eventId });
        if (cuotas?.live && Number.isFinite(Number(cuotas.live.spreadLinea))) {
            cuotas.live.spreadEsMarcadorFinal = true;
        }
    } catch (e) { cuotas = null; }

    const idLocal = homeComp?.id ? String(homeComp.id) : (homeComp?.team?.id ? String(homeComp.team.id) : null);
    const idVisita = awayComp?.id ? String(awayComp.id) : (awayComp?.team?.id ? String(awayComp.team.id) : null);
    const nombreLocal = homeComp?.team?.displayName || 'Local';
    const nombreVisita = awayComp?.team?.displayName || 'Visitante';

    // Refuerzo 5DollarFootballAPI: aporta cuotas multi-mercado (BTTS, Over/Under 1.5/2.25/2.5/3.5) y cuotas live reales
    const usar5D = opts?.usarFiveDollar !== false;
    const fechaEvento = data.header?.competitions?.[0]?.date || null;
    const fdOpts = {
        ...(opts?.fiveDollarTimeoutMs ? { timeoutMs: opts.fiveDollarTimeoutMs } : {}),
        ...(opts?.fiveDollarMaxIntentos !== undefined ? { maxIntentos: opts.fiveDollarMaxIntentos } : {})
    };
    const faltaPrecioLive = esEnVivo && !cuotas?.esPrecioEnVivoVerificado;
    const faltaLiveMultiLinea = esEnVivo && !cuotas?.live?.totalesPorLinea;
    const faltaMultiPre = !esEnVivo && opts?.usarFiveDollar && (!cuotas?.bttsSi || !cuotas?.totalesPorLinea || !cuotas?.H);
    let fiveDollarOddsStatus = 'not_requested';
    let fiveDollarOddsError = null;
    if (usar5D && (faltaPrecioLive || faltaLiveMultiLinea || faltaMultiPre)) {
        const hasFiveDollarKey = Boolean(FIVE_DOLLAR.obtenerFiveDollarApiKey());
        fiveDollarOddsStatus = hasFiveDollarKey ? 'no_market_or_fixture' : 'no_api_key';
        try {
            const c5 = await FIVE_DOLLAR.obtenerCuotasMatch(nombreLocal, nombreVisita, {
                esEnVivo,
                soloCache: Boolean(opts?.soloFiveDollarCache),
                fecha: fechaEvento,
                opts: fdOpts
            });
            if (c5) {
                cuotas = combinarCuotasConFiveDollar(cuotas, c5);
                fiveDollarOddsStatus = 'loaded';
            }
        } catch (error) {
            fiveDollarOddsStatus = 'error';
            fiveDollarOddsError = String(error?.message || error);
        }
    }
    // Si 5Dollar no participó (rate limit, sin cobertura o error), las cuotas live
    // son 100% ESPN: etiquetar la fuente para que observaciones_vivo.fuente_cuota_live
    // no quede NULL teniendo live_h/live_d/live_a poblados.
    if (cuotas && !cuotas.fuenteLive) cuotas = combinarCuotasConFiveDollar(cuotas, null);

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
            alineaciones = {
                disponible: true,
                titularesL: titL.length,
                titularesV: titV.length,
                nombresTitularesL: titL,
                nombresTitularesV: titV,
                cambiosL: null,
                cambiosV: null,
                rotacionFuerteL: null,
                rotacionFuerteV: null,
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
                    rank: num(statVal('rank')),
                    points: num(statVal('points')),
                    gamesPlayed: num(statVal('gamesPlayed')),
                    wins: num(statVal('wins')),
                    ties: num(statVal('ties')),
                    losses: num(statVal('losses')),
                    pointsFor: num(statVal('pointsFor')),
                    pointsAgainst: num(statVal('pointsAgainst')),
                    pointDifferential: num(statVal('pointDifferential')),
                    diff: statVal('pointDifferential') || null,
                    totalEquipos: entries.length || null
                };
            }
        }
        return null;
    };

    let tablaL = buscarEnTabla(idLocal, nombreLocal);
    let tablaV = buscarEnTabla(idVisita, nombreVisita);
    const slugLigaRes = data.header?.league?.slug || '';
    if ((!tablaL || !tablaV) && slugLigaRes && !opts?.omitirExtrasLentos && !process.env.NODE_TEST_CONTEXT) {
        const tablaExt = await obtenerTablaLigaESPN(slugLigaRes, idLocal, nombreLocal, idVisita, nombreVisita).catch(() => null);
        if (tablaExt) {
            if (!tablaL && tablaExt.local) tablaL = tablaExt.local;
            if (!tablaV && tablaExt.visita) tablaV = tablaExt.visita;
        }
    }
    const motivacionTabla = describirMotivacionTabla(tablaL, tablaV, nombreLocal, nombreVisita);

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

    // Explotar datos crudos extra de ESPN ($0) para cubrir huecos del boxscore y promover tiros en área:
    // 1) Si boxscore de equipo llegó atrasado/vacío, sumar estadísticas reales por jugador desde `rosters`
    try {
        const rostersRaw = Array.isArray(data.rosters) ? data.rosters : [];
        for (const r of rostersRaw) {
            const dst = r?.homeAway === 'home' ? statsL : (r?.homeAway === 'away' ? statsV : null);
            if (!dst || !Array.isArray(r.roster)) continue;
            let sumSot = 0, sumShots = 0, sumSaves = 0, sumOff = 0;
            for (const p of r.roster) {
                for (const st of (p.stats || [])) {
                    const v = Number(st?.value ?? st?.displayValue) || 0;
                    if (st?.name === 'shotsOnTarget') sumSot += v;
                    else if (st?.name === 'totalShots') sumShots += v;
                    else if (st?.name === 'saves') sumSaves += v;
                    else if (st?.name === 'offsides') sumOff += v;
                }
            }
            if (!(dst.shotsOnTarget > 0) && sumSot > 0) dst.shotsOnTarget = sumSot;
            if (!(dst.totalShots > 0) && sumShots > 0) dst.totalShots = sumShots;
            if (!(dst.saves > 0) && sumSaves > 0) dst.saves = sumSaves;
            if (!(dst.offsides > 0) && sumOff > 0) dst.offsides = sumOff;
        }
        statsAvailability.shotsOnTarget ||= statsL.shotsOnTarget > 0 && statsV.shotsOnTarget > 0;
        statsAvailability.totalShots ||= statsL.totalShots > 0 && statsV.totalShots > 0;
    } catch (_) {}

    // 2) Si el minuto a minuto crudo ya registró remates/área, sincronizar vacíos y poblar shotsInsideBox/OutsideBox ($0)
    if (contextoVivo?.tieneComentario) {
        if (!(statsL.shotsOnTarget > 0) && contextoVivo.sotParsedL > 0) statsL.shotsOnTarget = contextoVivo.sotParsedL;
        if (!(statsV.shotsOnTarget > 0) && contextoVivo.sotParsedV > 0) statsV.shotsOnTarget = contextoVivo.sotParsedV;
        if (!(statsL.totalShots > 0) && contextoVivo.rematesParsedL > 0) statsL.totalShots = contextoVivo.rematesParsedL;
        if (!(statsV.totalShots > 0) && contextoVivo.rematesParsedV > 0) statsV.totalShots = contextoVivo.rematesParsedV;
        statsAvailability.shotsOnTarget ||= statsL.shotsOnTarget > 0 && statsV.shotsOnTarget > 0;
        statsAvailability.totalShots ||= statsL.totalShots > 0 && statsV.totalShots > 0;
        const areaL = (contextoVivo.ocasionClaraL || 0) + (contextoVivo.tirosAreaL || 0);
        const areaV = (contextoVivo.ocasionClaraV || 0) + (contextoVivo.tirosAreaV || 0);
        const fueraL = contextoVivo.tirosFueraAreaL || 0;
        const fueraV = contextoVivo.tirosFueraAreaV || 0;
        if ((areaL + areaV + fueraL + fueraV) >= 2) {
            statsL.shotsInsideBox = areaL;
            statsV.shotsInsideBox = areaV;
            statsL.shotsOutsideBox = fueraL;
            statsV.shotsOutsideBox = fueraV;
        }
        if (!telemetriaDisponible && (statsL.totalShots + statsV.totalShots + statsL.shotsOnTarget + statsV.shotsOnTarget) > 0) {
            telemetriaDisponible = true;
        }
    }

    const golesLocalNum = Number(homeComp?.score?.value ?? homeComp?.score ?? 0) || 0;
    const golesVisitaNum = Number(awayComp?.score?.value ?? awayComp?.score ?? 0) || 0;

    // 3) Rescate y complemento desde 5DollarFootballAPI cuando falta telemetría, faltan SOT con goles, o faltan dangerousAttacks
    const sotTotalEspn = (statsL.shotsOnTarget || 0) + (statsV.shotsOnTarget || 0);
    const faltaSotConGoles = (golesLocalNum + golesVisitaNum) >= 1 && sotTotalEspn === 0;
    // 5Dollar es la única fuente de dangerous_attacks: se pide siempre que
    // ESPN no las traiga, haya o no commentary.
    const faltaPeligroDA = !(((statsL.dangerousAttacks || 0) + (statsV.dangerousAttacks || 0)) > 0);
    const faltanAtaques = statsL.attacks === null || statsL.attacks === undefined
        || statsV.attacks === null || statsV.attacks === undefined;
    let fiveDollarStatsStatus = 'not_requested';
    let fiveDollarStatsError = null;
    if (esEnVivo && (!telemetriaDisponible || faltaSotConGoles || faltaPeligroDA || faltanAtaques)
        && opts?.usarFiveDollar !== false && !opts?.soloFiveDollarCache) {
        const hasFiveDollarKey = Boolean(FIVE_DOLLAR.obtenerFiveDollarApiKey());
        fiveDollarStatsStatus = hasFiveDollarKey ? 'no_match_or_stats' : 'no_api_key';
        try {
            const s5 = await FIVE_DOLLAR.obtenerStatsMatch(nombreLocal, nombreVisita, {
                esEnVivo: true,
                fecha: fechaEvento,
                opts: fdOpts
            });
            if (s5?.telemetriaDisponible) {
                fiveDollarStatsStatus = 'loaded';
                if (!telemetriaDisponible) {
                    Object.assign(statsL, s5.statsL);
                    Object.assign(statsV, s5.statsV);
                    telemetriaDisponible = true;
                } else {
                    if (sotTotalEspn === 0 && (s5.statsL.shotsOnTarget + s5.statsV.shotsOnTarget) > 0) {
                        statsL.shotsOnTarget = Math.max(statsL.shotsOnTarget || 0, s5.statsL.shotsOnTarget || 0);
                        statsV.shotsOnTarget = Math.max(statsV.shotsOnTarget || 0, s5.statsV.shotsOnTarget || 0);
                    }
                    if (!(statsL.wonCorners + statsV.wonCorners) && (s5.statsL.wonCorners + s5.statsV.wonCorners) > 0) {
                        statsL.wonCorners = s5.statsL.wonCorners;
                        statsV.wonCorners = s5.statsV.wonCorners;
                    }
                    statsL.attacks = s5.statsL.attacks || 0;
                    statsV.attacks = s5.statsV.attacks || 0;
                    statsL.dangerousAttacks = s5.statsL.dangerousAttacks || 0;
                    statsV.dangerousAttacks = s5.statsV.dangerousAttacks || 0;
                }
                statsL.attacks = s5.statsL.attacks ?? statsL.attacks;
                statsV.attacks = s5.statsV.attacks ?? statsV.attacks;
                if (!statsAvailability.dangerousAttacks) {
                    statsL.dangerousAttacks = s5.statsL.dangerousAttacks ?? statsL.dangerousAttacks;
                    statsV.dangerousAttacks = s5.statsV.dangerousAttacks ?? statsV.dangerousAttacks;
                }
                statsAvailability.shotsOnTarget ||= s5.statsAvailability?.shotsOnTarget === true;
                statsAvailability.totalShots ||= s5.statsAvailability?.totalShots === true;
                statsAvailability.corners ||= s5.statsAvailability?.corners === true;
                statsAvailability.possession ||= s5.statsAvailability?.possession === true;
                statsAvailability.dangerousAttacks ||= s5.statsAvailability?.dangerousAttacks === true;
                statsAvailability.attacks ||= s5.statsAvailability?.attacks === true;
            }
        } catch (error) {
            fiveDollarStatsStatus = 'error';
            fiveDollarStatsError = String(error?.message || error);
        }
    }

    let calidadDatos = !telemetriaDisponible
        ? 'BAJA'
        : ((contextoVivo?.tieneComentario || alineaciones?.disponible) ? 'ALTA' : 'MEDIA');

    const kickoffMsEvento = Date.parse(String(data.header?.competitions?.[0]?.date || ''));
    const eventosClave = Array.isArray(data.keyEvents)
        ? data.keyEvents
            .filter(ev => ev?.scoringPlay || /goal|red card|yellow card|penalty|var|substitution|delay/i.test(ev?.type?.text || '') || /injur|lesion/i.test(ev?.text || ''))
            // Guardamos más eventos de los que muestra la ficha: el colector
            // necesita capturar todo lo ocurrido entre polls (20 min).
            .slice(-40)
            .map(ev => {
                const display = ev.clock?.displayValue || '';
                const parsed = parsearMinuto(display);
                const clockSec = Number(ev.clock?.value);
                const minutoEv = Number.isFinite(Number(parsed?.minuto)) ? Number(parsed.minuto) : null;
                // Timestamp real si ESPN publica segundos; si no, kickoff + minuto.
                const tsMs = Number.isFinite(kickoffMsEvento)
                    ? kickoffMsEvento + (Number.isFinite(clockSec) && clockSec > 0
                        ? clockSec * 1000
                        : (minutoEv !== null ? minutoEv * 60000 : 0))
                    : NaN;
                return {
                    min: display,
                    minuto: minutoEv,
                    tipo: ev.type?.text || '',
                    equipo: ev.team?.displayName || '',
                    texto: String(ev.text || '').slice(0, 120),
                    gol: !!ev.scoringPlay,
                    ts_utc: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : null
                };
            })
        : [];

    const venueObj = data.gameInfo?.venue || comp?.venue || null;
    const sede = venueObj ? {
        estadio: venueObj.fullName || venueObj.name || null,
        ciudad: venueObj.address?.city || null,
        pais: venueObj.address?.country || null
    } : null;
    const arbitroEspn = Array.isArray(data.gameInfo?.officials) && data.gameInfo.officials[0]?.displayName
        ? String(data.gameInfo.officials[0].displayName).trim()
        : null;
    const arbitro = arbitroEspn;

    return {
        partidoId: String(eventId),
        ligaId: data.header?.league?.slug || 'soccer',
        ligaNombre: data.header?.league?.name || 'Fútbol',
        estado: estadoDetalle,
        esEnVivo,
        esFinal,
        minuto,
        esTiempoAnadido,
        sede,
        arbitro,
        htLocal,
        htVisitante,
        local: {
            id: idLocal,
            nombre: nombreLocal,
            goles: golesLocalNum,
            rojas: statsL.redCards
        },
        visitante: {
            id: idVisita,
            nombre: nombreVisita,
            goles: golesVisitaNum,
            rojas: statsV.redCards
        },
        statsL,
        statsV,
        statsAvailability,
        fiveDollarStatsStatus,
        fiveDollarStatsError,
        fiveDollarOddsStatus,
        fiveDollarOddsError,
        telemetriaDisponible,
        scoreAvailable: homeComp?.score !== null && homeComp?.score !== undefined
            && awayComp?.score !== null && awayComp?.score !== undefined,
        calidadDatos,
        cuotas,
        alineaciones,
        contextoVivo,
        eliminatoria,
        tabla: {
            local: tablaL,
            visita: tablaV,
            motivacion: motivacionTabla
        },
        ultimos5: {
            local: extraerUltimos5(idLocal, nombreLocal),
            visita: extraerUltimos5(idVisita, nombreVisita)
        },
        eventosClave,
        news: Array.isArray(data.news?.articles)
            ? data.news.articles.slice(0, 8).map(a => ({ headline: a?.headline || '', description: a?.description || '' }))
            : [],
        injuriesRaw: Array.isArray(data.injuries) ? data.injuries : null
    };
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

function esCategoriaJuvenilOReserva(ligaId, ligaNombre, local = '', visita = '') {
    const loc = typeof local === 'object' ? (local?.nombre || '') : String(local || '');
    const vis = typeof visita === 'object' ? (visita?.nombre || '') : String(visita || '');
    const texto = `${ligaId || ''} ${ligaNombre || ''} ${loc} ${vis}`.toLowerCase();
    return /(?:^|[\s._\-\/(])(u1[5-9]|u2[0-3]|sub[-\s]?1[5-9]|sub[-\s]?2[0-3]|under[-\s]?1[5-9]|under[-\s]?2[0-3]|youth|juvenil(?:es)?|reserve[sd]?|reservas|premier league 2|pl2|jong)(?=$|[\s._\-\/)])/.test(texto);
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

module.exports = {
    norm,
    tokensEquipo,
    levenshtein,
    expandirAlias,
    coincideNombre,
    parsearMinuto,
    mapearEventoScoreboard,
    obtenerPartidosGlobal,
    obtenerPartidosPorFecha,
    buscarEquipoEnESPNSearch,
    obtenerAgendaEquipoESPN,
    limpiarConsultaPartido,
    separarEquiposConsulta,
    esConsultaSoloMercadoOSeguimiento,
    buscarPartidoEnVivoGlobal,
    obtenerFormaEquipoESPN,
    calcularH2HDesdeFormas,
    extraerContextoVivoESPN,
    extraerContextoEliminatoriaESPN,
    obtenerResumenEnVivoESPN,
    obtenerTablaLigaESPN,
    fetchPrematchContext,
    describirMotivacionTabla,
    combinarCuotasConFiveDollar,
    etiquetaLigaVisible,
    esLigaUniversitaria,
    esCategoriaJuvenilOReserva,
    resumirIncidenciasVivas
};
