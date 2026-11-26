/**
 * CENTRO DE ANALÍTICA Y APUESTAS DEPORTIVAS QUANT (TIEMPO REAL)
 * SUITE DE 5 MOTORES CONECTADOS + MEMORIA DE APRENDIZAJE + GEMINI
 * 1. FÍSICA, PRESIÓN EN ÁREA Y MULTIPLICADORES DE LAMBDA EN VIVO
 * 2. PREDICCIÓN ESTOCÁSTICA 50,000 ITERACIONES MARKOV (DIXON-COLES)
 * 3. MATRIZ MULTI-MERCADO (+EV REAL VS BASE) & FILTRO DE ACIERTO (>=56%)
 * 4. DETECTOR DE TRAMPAS (ROJAS, POSESIÓN PANTALLA, PRESTIGIO)
 * 5. EVITADOR DE PÉRDIDAS Y BLOQUEO ESTRICTO (>82' Y DESCUENTOS)
 */

const readline = require('readline');
const { razonarConGemini, generarDictamenDeterminista, responderConversacionNatural } = require('./gemini_cerebro');
const { guardarConversacion, obtenerHistorial } = require('./historial');
const { auditarEvolucionConversacion } = require('./cerebro_adaptativo');
const { fetchConTimeout } = require('./utilidades_red');

// LIGAS Y TORNEOS MONITOREADOS EN TIEMPO REAL (LIGAS TOP + SEGUNDAS DIVISIONES Y SUDAMÉRICA)
const LIGAS_CONFIG = [
    { id: 'uefa.champions', nombre: 'UEFA Champions League' },
    { id: 'uefa.europa', nombre: 'UEFA Europa League' },
    { id: 'uefa.europa.conf', nombre: 'UEFA Conference League' },
    { id: 'conmebol.libertadores', nombre: 'Copa Libertadores' },
    { id: 'conmebol.sudamericana', nombre: 'Copa Sudamericana' },
    { id: 'eng.1', nombre: 'Premier League (Inglaterra)' },
    { id: 'eng.2', nombre: 'Championship (Inglaterra)' },
    { id: 'eng.fa', nombre: 'FA Cup (Inglaterra)' },
    { id: 'esp.1', nombre: 'LaLiga (España)' },
    { id: 'esp.2', nombre: 'LaLiga 2 (España)' },
    { id: 'ita.1', nombre: 'Serie A (Italia)' },
    { id: 'ita.2', nombre: 'Serie B (Italia)' },
    { id: 'ger.1', nombre: 'Bundesliga (Alemania)' },
    { id: 'fra.1', nombre: 'Ligue 1 (Francia)' },
    { id: 'por.1', nombre: 'Primeira Liga (Portugal)' },
    { id: 'ned.1', nombre: 'Eredivisie (Países Bajos)' },
    { id: 'tur.1', nombre: 'Süper Lig (Turquía)' },
    { id: 'bel.1', nombre: 'Pro League (Bélgica)' },
    { id: 'arg.1', nombre: 'Liga Profesional (Argentina)' },
    { id: 'bra.1', nombre: 'Brasileirao (Brasil)' },
    { id: 'mex.1', nombre: 'Liga MX (México)' },
    { id: 'col.1', nombre: 'Liga BetPlay (Colombia)' },
    { id: 'ecu.1', nombre: 'LigaPro (Ecuador)' },
    { id: 'par.1', nombre: 'División de Honor (Paraguay)' },
    { id: 'per.1', nombre: 'Liga 1 (Perú)' },
    { id: 'chi.1', nombre: 'Campeonato Nacional (Chile)' },
    { id: 'uru.1', nombre: 'Primera División (Uruguay)' },
    { id: 'usa.1', nombre: 'MLS (Estados Unidos)' },
    { id: 'fifa.worldq.conmebol', nombre: 'Eliminatorias Sudamericanas' }
];

const cacheTablas = {};

function normalizar(t) {
    return (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function convertirMoneylineADecimal(ml) {
    const num = Number(ml);
    if (!num || !isFinite(num)) return null;
    const dec = num > 0 ? (num / 100) + 1 : (100 / Math.abs(num)) + 1;
    return dec > 1.01 ? +dec.toFixed(2) : null;
}

function traducirEstadoEspanol(est, fecha) {
    if (!est) return 'Programado';
    let s = String(est);
    if (/HT|Halftime|Descanso/i.test(s)) return 'Entretiempo';
    if (/FT|Final/i.test(s)) return 'Finalizado';
    if (/Postponed/i.test(s)) return 'Postergado';
    if (/Canceled|Cancelled/i.test(s)) return 'Cancelado';
    if (/Delayed/i.test(s)) return 'Demorado';

    // Si está en vivo (ej: "34'", "90'+3"), conservar el minuto
    if (/^\d+\s*['’]/.test(s.trim())) return s;

    if (fecha) {
        try {
            const f = new Date(fecha);
            if (!isNaN(f.getTime())) {
                const dia = f.toLocaleDateString('es-PE', { timeZone: 'America/Lima', weekday: 'short', day: 'numeric', month: 'short' });
                const hora = f.toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit' });
                return `Hoy ${dia}, ${hora}`;
            }
        } catch (e) {}
    }

    s = s.replace(/Mon,/i, 'Lun,').replace(/Tue,/i, 'Mar,').replace(/Wed,/i, 'Mié,').replace(/Thu,/i, 'Jue,').replace(/Fri,/i, 'Vie,').replace(/Sat,/i, 'Sáb,').replace(/Sun,/i, 'Dom,');
    s = s.replace(/November/i, 'Nov').replace(/December/i, 'Dic').replace(/January/i, 'Ene').replace(/February/i, 'Feb');
    s = s.replace(/\bat\b/i, 'a las');
    return s;
}

// 1. OBTENER PARTIDOS EN VIVO Y ESTRICTAMENTE DEL DÍA DE HOY
async function obtenerPartidosEnVivo() {
    const ahora = Date.now();
    const dHoy = new Date();
    const y = dHoy.getFullYear();
    const m = String(dHoy.getMonth() + 1).padStart(2, '0');
    const d = String(dHoy.getDate()).padStart(2, '0');
    const fechaHoyStr = `${y}${m}${d}`;
    const limiteHoy = ahora + (22 * 60 * 60 * 1000); // Ventana de hoy y esta noche (máx 22 horas)

    const lista = [];
    const idsVistos = new Set();

    await Promise.all(LIGAS_CONFIG.map(async (liga) => {
        try {
            // Se consulta el scoreboard del día actual para obtener partidos en vivo y programados para hoy
            const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${liga.id}/scoreboard?dates=${fechaHoyStr}`;
            const res = await fetchConTimeout(url);
            const data = await res.json();

            for (const ev of data.events || []) {
                if (idsVistos.has(ev.id)) continue;
                const comp = ev.competitions?.[0];
                if (!comp) continue;
                const loc = comp.competitors?.find(c => c.homeAway === 'home');
                const vis = comp.competitors?.find(c => c.homeAway === 'away');
                if (!loc || !vis) continue;

                const fechaEv = new Date(ev.date);
                const esEnVivo = ev.status?.type?.state === 'in';
                const esFinal = !!ev.status?.type?.completed;

                // Si la hora programada ya pasó hace más de 30 mins y sigue en 'pre', es desactualizado/postergado
                const esPasadoDesactualizado = !esFinal && !esEnVivo && fechaEv.getTime() < (ahora - 30 * 60 * 1000);
                if (esPasadoDesactualizado) continue;

                // FILTRO ESTRICTO DE HOY: En vivo, o programado dentro de las próximas 22 horas, o finalizado hoy
                const esDeHoy = esEnVivo || (fechaEv.getTime() >= (ahora - 30 * 60 * 1000) && fechaEv.getTime() <= limiteHoy) || esFinal;
                if (!esDeHoy) continue;

                idsVistos.add(ev.id);
                lista.push({
                    id: ev.id,
                    ligaId: liga.id,
                    ligaNombre: liga.nombre,
                    nombreEvento: ev.name,
                    fecha: fechaEv,
                    estado: traducirEstadoEspanol(ev.status?.type?.detail, fechaEv),
                    esEnVivo,
                    esFinal,
                    local: {
                        id: loc.team?.id,
                        nombre: loc.team.displayName,
                        goles: Number(loc.score || 0),
                        rojas: Number(loc.redCards || 0)
                    },
                    visitante: {
                        id: vis.team?.id,
                        nombre: vis.team.displayName,
                        goles: Number(vis.score || 0),
                        rojas: Number(vis.redCards || 0)
                    }
                });
            }
        } catch (e) {}
    }));

    // Si ninguna liga devolvió partidos con ?dates=, fallback al scoreboard directo pero con filtro estricto de hoy
    if (lista.length === 0) {
        await Promise.all(LIGAS_CONFIG.slice(0, 15).map(async (liga) => {
            try {
                const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${liga.id}/scoreboard`;
                const res = await fetchConTimeout(url);
                const data = await res.json();
                for (const ev of data.events || []) {
                    if (idsVistos.has(ev.id)) continue;
                    const comp = ev.competitions?.[0];
                    if (!comp) continue;
                    const loc = comp.competitors?.find(c => c.homeAway === 'home');
                    const vis = comp.competitors?.find(c => c.homeAway === 'away');
                    if (!loc || !vis) continue;

                    const fechaEv = new Date(ev.date);
                    const esEnVivo = ev.status?.type?.state === 'in';
                    const esFinal = !!ev.status?.type?.completed;
                    const esDeHoy = esEnVivo || (fechaEv.getTime() >= (ahora - 30 * 60 * 1000) && fechaEv.getTime() <= limiteHoy);
                    if (!esDeHoy && !esFinal) continue;

                    idsVistos.add(ev.id);
                    lista.push({
                        id: ev.id,
                        ligaId: liga.id,
                        ligaNombre: liga.nombre,
                        nombreEvento: ev.name,
                        fecha: fechaEv,
                        estado: traducirEstadoEspanol(ev.status?.type?.detail, fechaEv),
                        esEnVivo,
                        esFinal,
                        local: {
                            id: loc.team?.id,
                            nombre: loc.team.displayName,
                            goles: Number(loc.score || 0),
                            rojas: Number(loc.redCards || 0)
                        },
                        visitante: {
                            id: vis.team?.id,
                            nombre: vis.team.displayName,
                            goles: Number(vis.score || 0),
                            rojas: Number(vis.redCards || 0)
                        }
                    });
                }
            } catch (e) {}
        }));
    }

    // Filtro inteligente de enfoque diario (R24): Máximo 10 en vivo y 15 programados estrictamente de HOY
    const enVivo = lista.filter(p => p.esEnVivo).slice(0, 10);
    const programadosHoy = lista
        .filter(p => !p.esEnVivo && !p.esFinal && p.fecha && p.fecha.getTime() >= (ahora - 30 * 60 * 1000) && p.fecha.getTime() <= limiteHoy)
        .sort((a, b) => a.fecha.getTime() - b.fecha.getTime()) // Los más próximos primero
        .slice(0, 15);
    const finalizados = lista.filter(p => p.esFinal).slice(-50);

    return [...enVivo, ...programadosHoy, ...finalizados];
}

// 2. OBTENER ESTADÍSTICAS DETALLADAS EN VIVO (CON ASIGNACIÓN EXACTA LOCAL/VISITANTE)
async function obtenerEstadisticasEnVivo(ligaId, eventId) {
    try {
        const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${ligaId}/summary?event=${eventId}`;
        const res = await fetchConTimeout(url);
        const data = await res.json();

        const box = data.boxscore?.teams || [];
        const comps = data.header?.competitions?.[0]?.competitors || [];
        const homeComp = comps.find(c => c.homeAway === 'home');
        const awayComp = comps.find(c => c.homeAway === 'away');

        const statsMap = { statsLocal: {}, statsVisita: {} };

        if (box.length >= 2 && homeComp && awayComp) {
            const boxLocal = box.find(b => String(b.team?.id) === String(homeComp.id)) || box[0];
            const boxVisita = box.find(b => String(b.team?.id) === String(awayComp.id)) || box[1];
            boxLocal.statistics?.forEach(s => statsMap.statsLocal[s.name] = s.displayValue);
            boxVisita.statistics?.forEach(s => statsMap.statsVisita[s.name] = s.displayValue);
        } else {
            if (box[0]) box[0].statistics?.forEach(s => statsMap.statsLocal[s.name] = s.displayValue);
            if (box[1]) box[1].statistics?.forEach(s => statsMap.statsVisita[s.name] = s.displayValue);
        }

        // FEED DE CUOTAS REALES: extrae 1X2, Over/Under 2.5, apertura, cierre,
        // spread y movimiento de mercado de TODOS los proveedores que ESPN
        // entrega. Nunca usa la LÍNEA de goles como precio ni inventa mercados
        // que el corredor no cotiza (BTTS, Over 1.5/3.5, líneas dinámicas).
        let cuotasMercado = null;
        try {
            const ODDS = require('./ia/odds_feed');
            const feed = ODDS.extraerCuotas(data, { ligaId, eventId });
            if (feed) {
                const der = ODDS.derivarDe1X2(feed);
                cuotasMercado = {
                    // Compatibilidad con el código existente
                    proveedor: feed.proveedor,
                    overUnder: feed.lineaOverUnder,   // ojo: es la LÍNEA, NO un precio
                    cuotaDecimalLocal: feed.H,
                    cuotaDecimalVisita: feed.A,
                    cuotaDecimalEmpate: feed.D,
                    // Precios reales nuevos
                    // Precio Over/Under SIEMPRE con su línea real (2.5, 3.5...).
                    cuotaDecimalOver: feed.Over,
                    cuotaDecimalUnder: feed.Under,
                    lineaTotales: feed.lineaTotales,
                    cuotaDecimalOver25: feed.Over25,
                    cuotaDecimalUnder25: feed.Under25,
                    cuotaDecimalOver35: feed.Over35,
                    cuotaDecimalUnder35: feed.Under35,
                    cuotaDecimal1X: der.m1X,
                    cuotaDecimalX2: der.mX2,
                    cuotaDecimalDnbLocal: der.dnbL,
                    cuotaDecimalDnbVisita: der.dnbV,
                    lineaOverUnder: feed.lineaOverUnder,
                    spreadLinea: feed.spreadLinea,
                    spreadLocal: feed.spreadLocal,
                    spreadVisita: feed.spreadVisita,
                    apertura: feed.apertura,
                    cierre: feed.cierre,
                    movimientoPp: feed.movimientoPp,
                    proveedores: feed.proveedores,
                    numProveedores: feed.numProveedores,
                    completo1X2: feed.completo1X2,
                    completosTotales: feed.completosTotales,
                    capturadoEn: feed.capturadoEn,
                    fuente: feed.fuente,
                    esPrecioEnVivoVerificado: feed.esPrecioEnVivoVerificado,
                    nota: feed.nota,
                    tieneCuotasReales: feed.completo1X2
                };
            }
        } catch (e) {
            console.error('[ODDS] Extracción no bloqueante:', e.message);
            cuotasMercado = null;
        }

        return {
            statsLocal: statsMap.statsLocal,
            statsVisita: statsMap.statsVisita,
            cuotasMercado
        };
    } catch (e) {
        return null;
    }
}

// 2.5 OBTENER ALINEACIONES TITULARES (ESPN ROSTERS)
async function obtenerAlineaciones(ligaId, eventId) {
    try {
        const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${ligaId}/summary?event=${eventId}`;
        const res = await fetchConTimeout(url, {}, 15000, 1);
        const data = await res.json();

        const rosters = data.rosters || [];
        const home = rosters.find(r => r.homeAway === 'home');
        const away = rosters.find(r => r.homeAway === 'away');

        const extraer = (r) => {
            if (!r || !r.roster) return [];
            return r.roster
                .filter(p => p.starter)
                .map(p => ({
                    nombre: p.athlete?.displayName || 'Desconocido',
                    posicion: p.position?.abbreviation || '',
                    dorsal: p.jersey || ''
                }));
        };

        const local = extraer(home);
        const visita = extraer(away);

        const { calcularCambios, guardarAlineacion } = require('./lineups_engine');
        const cambiosLocal = calcularCambios(home?.team?.displayName, local);
        const cambiosVisita = calcularCambios(away?.team?.displayName, visita);

        if (local.length > 0) guardarAlineacion(home?.team?.displayName, local);
        if (visita.length > 0) guardarAlineacion(away?.team?.displayName, visita);

        return {
            local,
            visita,
            cambiosLocal,
            cambiosVisita,
            formacionLocal: home?.formation || '',
            formacionVisita: away?.formation || '',
            disponible: !!(home || away)
        };
    } catch (e) {
        return null;
    }
}

// 3. TABLA DE POSICIONES CON EMPAREJAMIENTO DIFUSO DE NOMBRES
async function obtenerTablaPosiciones(ligaId) {
    if (cacheTablas[ligaId]) return cacheTablas[ligaId];
    try {
        const url = `https://site.api.espn.com/apis/v2/sports/soccer/${ligaId}/standings`;
        const res = await fetchConTimeout(url);
        const data = await res.json();
        const mapa = {};

        const entries = data.children?.[0]?.standings?.entries || [];
        for (const entry of entries) {
            const tName = entry.team.displayName;
            const stats = {};
            for (const s of entry.stats || []) stats[s.name] = Number(s.value);

            mapa[normalizar(tName)] = {
                nombre: tName,
                pj: stats.gamesPlayed || 0,
                gf: stats.pointsFor || 0,
                gc: stats.pointsAgainst || 0,
                dg: stats.pointDifferential || 0,
                pg: stats.wins || 0,
                pe: stats.ties || 0,
                pp: stats.losses || 0,
                pts: stats.points || 0,
                rank: stats.rank || '-'
            };
        }
        cacheTablas[ligaId] = mapa;
        return mapa;
    } catch (e) {
        return {};
    }
}

const PREFIJOS_GENERICOS = new Set([
    "real", "fc", "cf", "cd", "club", "deportivo", "atletico", "sporting", "racing",
    "city", "united", "inter", "as", "sc", "tsg", "1.", "el", "la", "los", "las", "vs",
    "contra", "de", "del", "universitario"
]);

function calcularLevenshtein(a, b) {
    const m = a.length, n = b.length;
    if (Math.abs(m - n) > 3) return 99;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
        }
    }
    return dp[m][n];
}

function encontrarEquipoEnTabla(tabla, nombreEquipo) {
    if (!tabla) return null;
    const keyExacta = normalizar(nombreEquipo);
    if (tabla[keyExacta]) return tabla[keyExacta];

    const palabras = keyExacta.split(/\s+/).filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));
    for (const [k, val] of Object.entries(tabla)) {
        if (k.includes(keyExacta) || keyExacta.includes(k)) return val;
        if (palabras.some(w => k.includes(w))) return val;
    }
    return null;
}

function parsearMinuto(estado) {
    if (!estado) return 0;
    const est = String(estado);
    if (/HT|Halftime|Descanso/i.test(est)) return 45;
    if (/FT|Final/i.test(est)) return 90;
    // Si es tiempo añadido como "90'+4'" o "45'+2'", sumar o marcar el minuto real
    const matchAnadido = est.match(/(\d+)\s*'\s*\+\s*(\d+)/);
    if (matchAnadido) {
        const base = Number(matchAnadido[1]);
        const extra = Number(matchAnadido[2]);
        return base === 45 ? 45 : Math.min(base + extra, 99);
    }
    const m = est.match(/(\d+)/);
    return m ? Number(m[1]) : 0;
}

function buscarPartido(texto, partidos, permitirContexto = false) {
    if (!partidos || partidos.length === 0) return null;
    const t = normalizar(texto);

    // 1. Caso 'Equipo A vs Equipo B'
    const partes = t.split(/\s+vs\s+|\s+contra\s+|\s+-\s+/);
    if (partes.length === 2) {
        const p1 = partes[0].trim().replace(/^(el|la|los|las|partido|de|del|ahora)\s+/g, '');
        const p2 = partes[1].trim().replace(/\s+(quien|que|ganara|va|a|ganar|\?)+$/g, '');

        for (const p of partidos) {
            const nomL = normalizar(p.local.nombre);
            const nomV = normalizar(p.visitante.nombre);
            const wL = nomL.split(/\s+/).filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));
            const wV = nomV.split(/\s+/).filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));

            const m1L = wL.some(w => p1.includes(w) || (w.length > 3 && calcularLevenshtein(w, p1) <= 1));
            const m1V = wV.some(w => p1.includes(w) || (w.length > 3 && calcularLevenshtein(w, p1) <= 1));
            const m2L = wL.some(w => p2.includes(w) || (w.length > 3 && calcularLevenshtein(w, p2) <= 1));
            const m2V = wV.some(w => p2.includes(w) || (w.length > 3 && calcularLevenshtein(w, p2) <= 1));

            if ((m1L && m2V) || (m1V && m2L)) return p;
        }
        // Si el usuario especificó dos equipos y no coinciden con ninguno de hoy, no forzar partido incorrecto
        return null;
    }

    // 2. Mención por país / liga / apodo
    if (/\b(ecuador|liga ecuador|ligapro)\b/i.test(t)) {
        const m = partidos.filter(p => p.ligaNombre && p.ligaNombre.includes('Ecuador'));
        if (m.length > 0) return m[0];
    }
    if (/\b(colombia|liga betplay|betplay|barranquilla)\b/i.test(t)) {
        const m = partidos.find(p => p.ligaNombre && p.ligaNombre.includes('Colombia'));
        if (m) return m;
    }
    if (/\b(paraguay|division de honor)\b/i.test(t)) {
        const m = partidos.filter(p => p.ligaNombre && p.ligaNombre.includes('Paraguay'));
        if (m.length > 0) return m[0];
    }
    if (/\b(espana|segunda espana|segunda division|laliga 2)\b/i.test(t)) {
        const m = partidos.filter(p => p.ligaNombre && p.ligaNombre.includes('LaLiga 2'));
        if (m.length > 0) return m[0];
    }

    // 3. Mención de un solo equipo con palabras distintivas o fuzzy (typos de voz/texto)
    for (const p of partidos) {
        const nomL = normalizar(p.local.nombre);
        const nomV = normalizar(p.visitante.nombre);
        const wL = nomL.split(/\s+/).filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));
        const wV = nomV.split(/\s+/).filter(w => w.length > 2 && !PREFIJOS_GENERICOS.has(w));

        const palabrasUsuario = t.split(/\s+/).filter(w => w.length > 2);
        for (const pu of palabrasUsuario) {
            if (PREFIJOS_GENERICOS.has(pu)) continue;
            for (const w of wL) {
                if (w === pu || (w.length > 4 && calcularLevenshtein(w, pu) <= 1)) return p;
            }
            for (const w of wV) {
                if (w === pu || (w.length > 4 && calcularLevenshtein(w, pu) <= 1)) return p;
            }
        }
    }

    // 4. Contexto previo (repreguntas de seguimiento: "a qué hora", "dame datos", "ese partido")
    if (permitirContexto || /\b(ese partido|este partido|el partido|a que hora|cuando juegan|donde juegan|dame datos|que datos|estadisticas|por que)\b/i.test(t)) {
        try {
            const hist = obtenerHistorial();
            let nomAnt = null;
            if (hist && hist.length > 0) {
                const primeroConPartido = hist.find(h => h.partido);
                if (primeroConPartido) nomAnt = normalizar(primeroConPartido.partido);
            }

            if (nomAnt) {
                const mAnt = (partidos || []).find(p => {
                    const nL = normalizar(p.local.nombre);
                    const nV = normalizar(p.visitante.nombre);
                    return nomAnt.includes(nL) || nomAnt.includes(nV) || nL.includes(nomAnt.split(' vs ')[0]) || nV.includes(nomAnt.split(' vs ')[0]);
                });
                if (mAnt) return mAnt;
            }
        } catch (e) {}
    }

    const enVivo = (partidos || []).filter(p => p.esEnVivo);
    if (enVivo.length === 1 && permitirContexto) return enVivo[0];

    return null;
}

// Búsqueda global de cualquier club o selección del mundo a través de ESPN Search API
async function buscarEquipoGlobal(texto) {
    const limpio = normalizar(texto)
        .replace(/^(quien|que|como|cuando|donde|opinas|dime|analiza|apuesto|apostar|juega|partido|de|del|el|la|los|las|vs|contra)\s+/g, '')
        .replace(/\s+(quien|que|ganara|va|a|ganar|hoy|manana|\?)+$/g, '')
        .trim();

    if (limpio.length < 3) return null;

    try {
        const url = `https://site.web.api.espn.com/apis/search/v2?query=${encodeURIComponent(limpio)}&type=team`;
        const res = await fetchConTimeout(url);
        if (!res.ok) return null;
        const data = await res.json();
        const item = data.results?.[0]?.contents?.find(c => c.sport === 'soccer') || data.results?.[0]?.contents?.[0];
        if (!item || item.sport !== 'soccer') return null;

        const teamId = item.uid?.split('~t:')[1] || item.id;
        const leagueSlug = item.defaultLeagueSlug || 'esp.1';
        const teamName = item.displayName;

        const resSch = await fetchConTimeout(`https://site.web.api.espn.com/apis/site/v2/sports/soccer/${leagueSlug}/teams/${teamId}/schedule`);
        if (!resSch.ok) return null;
        const dataSch = await resSch.json();
        const evs = dataSch.events || [];

        const enVivo = evs.find(e => e.competitions?.[0]?.status?.type?.state === 'in');
        const proximo = evs.find(e => !e.competitions?.[0]?.status?.type?.completed && e.competitions?.[0]?.status?.type?.state !== 'in');
        const ultimoFinal = evs.filter(e => e.competitions?.[0]?.status?.type?.completed).pop();

        const match = enVivo || proximo || ultimoFinal;
        if (!match) return null;

        const comp = match.competitions?.[0];
        const loc = comp?.competitors?.find(c => c.homeAway === 'home');
        const vis = comp?.competitors?.find(c => c.homeAway === 'away');

        const nomL = loc?.team?.displayName || 'Local';
        const nomV = vis?.team?.displayName || 'Visitante';
        const gL = Number(loc?.score?.value || loc?.score || 0);
        const gV = Number(vis?.score?.value || vis?.score || 0);
        const estado = comp?.status?.type?.detail || match.status?.type?.detail || '';
        const esFinal = !!comp?.status?.type?.completed;
        const esEnVivo = comp?.status?.type?.state === 'in';
        const fechaObj = new Date(match.date);

        return {
            teamName,
            leagueSlug,
            partidoId: match.id,
            nombreEvento: match.name,
            fecha: fechaObj,
            esEnVivo,
            esFinal,
            estado,
            local: { nombre: nomL, goles: gL },
            visitante: { nombre: nomV, goles: gV }
        };
    } catch (e) {
        return null;
    }
}

// Detecta si la consulta es conversacional, aclaratoria, de reglas de mercado o gestión de capital
function esConsultaConversacional(texto) {
    const t = normalizar(texto);
    if (/\b(no entiendo|no comprendo|que dijiste|no te entiendo|por que ingles|por que en ingles|hablas ingles|habla en espanol|en espanol|que paso|por que dijiste eso|no entendi)\b/i.test(t)) return true;
    if (/\b(que pasa si empatan|que significa dnb|que es dnb|empate no apuesta|como funciona|que es 1x|que es x2|como se cobra|si hay empate|y si empatan)\b/i.test(t)) return true;
    if (/\b(cuanto le meto|cuanto apostar|cuanto dinero|tengo \d+|con \d+ dolares|cuanto juego|recomiendas meter|que porcentaje|cuanto saldo)\b/i.test(t)) return true;
    if (/\b(aseguro o me arriesgo|me arriesgo|aseguro)\b/i.test(t)) return true;
    if (/\b(que opinas|que piensas|le tengo fe|sera que si|vale la pena|como lo ves|le entro o no)\b/i.test(t) && !/\b(vs|contra)\b/i.test(t)) return true;
    return false;
}

// Detecta si el mensaje es una repregunta táctica o de seguimiento sobre el partido anterior
function esRepreguntaDeSeguimiento(texto) {
    return /\b(ese partido|este partido|el partido|a que hora|a que tiempo|cuando juegan|cuando es|donde juegan|en que canal|dame datos|que datos|estadisticas|por que|por que esa|por que ese|cuanto van|como van|quien es local|seguro|cuanto le meto|cuanto apostar|gol|goles|gana|ganara|cuota|over|under|mas de|menos de|y ahora|sigue|mantengo|cierro)\b/i.test(texto);
}

// Detecta si el usuario está pidiendo recomendación directa o consejo de apuesta (Radar)
function esConsultaDeRecomendacion(texto) {
    return /\b(apuest[aoe]|apostar|recomiend[aoe]|recomendar|recomendacion|jugada|jugadas|ticket|tickets|radar|consejo|operar|jugamos|meto|meter|le voy|a que voy|que partido|que jugada|cual partido|a cual partido|dime un partido|dame un partido|que hay para hoy|que se gana|para ganar|que hago|que meto|que apostar|fija|fijas|mas segura|mas seguras|mas probable|mejor jugada|la mejor de hoy)\b/i.test(texto);
}

// Detecta si el usuario pide la lista / agenda de partidos (sin pedir consejo de apuesta ni repreguntar sobre uno)
function esConsultaDeAgenda(texto) {
    if (esConsultaDeRecomendacion(texto) || esRepreguntaDeSeguimiento(texto)) return false;
    if (/\b(a que hora|cuando juegan|donde juegan|datos|estadisticas|por que)\b/i.test(texto)) return false;
    return /\b(agenda|calendario|programacion|fixture|proxim[oa]s?|manana|pasado manana|semana|fin de semana|quien juega|quienes juegan|que hay hoy|que partidos hay|lista de partidos|cuales juegan)\b/i.test(texto)
        || (/^(partidos?|juegos?|\/partidos|\/agenda)$/i.test(texto.trim()));
}

// Partidos de las próximas fechas en torneos monitoreados (filtrando estrictamente horas pasadas)
async function obtenerProximosPartidos(maxPartidos = 20) {
    const dHoy = new Date();
    const hoyStr = `${dHoy.getFullYear()}-${String(dHoy.getMonth() + 1).padStart(2, '0')}-${String(dHoy.getDate()).padStart(2, '0')}`;
    const ahora = Date.now();
    const lista = [];
    const vistos = new Set();

    await Promise.all(LIGAS_CONFIG.map(async (liga) => {
        try {
            const res = await fetchConTimeout(`https://site.web.api.espn.com/apis/site/v2/sports/soccer/${liga.id}/scoreboard`);
            const data = await res.json();
            const cal = data.leagues?.[0]?.calendar || [];
            
            const fechasFuturas = cal
                .filter(c => String(c).slice(0, 10) >= hoyStr)
                .slice(0, 3);

            for (const f of fechasFuturas) {
                const fClean = String(f).slice(0, 10).replace(/-/g, '');
                try {
                    const resDia = await fetchConTimeout(`https://site.web.api.espn.com/apis/site/v2/sports/soccer/${liga.id}/scoreboard?dates=${fClean}`);
                    const dataDia = await resDia.json();

                    for (const ev of dataDia.events || []) {
                        if (vistos.has(ev.id)) continue;
                        if (ev.status?.type?.completed) continue; // Descartar completados

                        const fechaEv = new Date(ev.date);
                        const esEnVivo = ev.status?.type?.state === 'in';
                        // FILTRO ESTRICTO: Si no está en vivo y su hora programada ya pasó, descartar
                        const esFuturoReal = fechaEv.getTime() > (ahora - 5 * 60 * 1000);
                        if (!esFuturoReal && !esEnVivo) continue;

                        const comp = ev.competitions?.[0];
                        const loc = comp?.competitors?.find(c => c.homeAway === 'home');
                        const vis = comp?.competitors?.find(c => c.homeAway === 'away');
                        if (!loc || !vis) continue;

                        vistos.add(ev.id);
                        lista.push({
                            id: ev.id,
                            ligaId: liga.id,
                            ligaNombre: liga.nombre,
                            fecha: fechaEv,
                            esEnVivo,
                            estado: ev.status?.type?.detail || '',
                            local: loc.team.displayName,
                            visitante: vis.team.displayName,
                            marcador: `${loc.score || 0}-${vis.score || 0}`
                        });
                    }
                } catch (eDia) {}
            }
        } catch (eLiga) {}
    }));

    return lista.sort((a, b) => a.fecha - b.fecha).slice(0, maxPartidos);
}

function formatearAgendaProxima(lista) {
    if (!lista.length) {
        return `📅 <b>PRÓXIMOS PARTIDOS</b>\n\nNo se encontraron partidos próximos en el calendario de las 5 grandes ligas.`;
    }
    let salida = `📅 <b>PRÓXIMOS PARTIDOS PROGRAMADOS (${lista.length})</b>\n`;
    let diaActual = '';
    for (const p of lista) {
        const dia = p.fecha.toLocaleDateString('es-PE', { timeZone: 'America/Lima', weekday: 'long', day: 'numeric', month: 'long' });
        const hora = p.fecha.toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit' });
        if (dia !== diaActual) {
            salida += `\n🗓️ <b>${dia.toUpperCase()}</b>\n`;
            diaActual = dia;
        }
        const extra = p.esEnVivo ? `🔴 EN VIVO ${p.marcador} (${p.estado})` : `⏰ ${hora}`;
        salida += `• ${extra} — <b>${p.local} vs ${p.visitante}</b> <i>(${p.ligaNombre})</i>\n`;
    }
    salida += `\n💡 <i>Escribe el nombre de un partido (ej: "manchester city vs fulham") para auditarlo con los 5 motores.</i>`;
    return salida;
}

async function auditarPartidoEnProfundidad(partidoObj) {
    try {
        const tabla = await obtenerTablaPosiciones(partidoObj.ligaId);
        const sLoc = encontrarEquipoEnTabla(tabla, partidoObj.local.nombre) || null;
        const sVis = encontrarEquipoEnTabla(tabla, partidoObj.visitante.nombre) || null;

        // Si no hay tabla disponible, se usan lambdas neutrales. Nunca se inventan estadísticas.
        const DEFAULT_LAMBDA = 1.25;
        let lambdaLocal = DEFAULT_LAMBDA;
        let lambdaVisita = DEFAULT_LAMBDA;

        if (sLoc && sVis) {
            const gfL = sLoc.gf / Math.max(sLoc.pj, 1);
            const gcV = sVis.gc / Math.max(sVis.pj, 1);
            const gfV = sVis.gf / Math.max(sVis.pj, 1);
            const gcL = sLoc.gc / Math.max(sLoc.pj, 1);

            lambdaLocal = +((gfL * 0.55) + (gcV * 0.45) + 0.14).toFixed(2);
            lambdaVisita = +((gfV * 0.50) + (gcL * 0.50)).toFixed(2);
        }

        const statsEnVivo = await obtenerEstadisticasEnVivo(partidoObj.ligaId, partidoObj.id);
        const minutoNum = partidoObj.esEnVivo
            ? parsearMinuto(partidoObj.estado)
            : (partidoObj.esFinal ? 90 : 0);

        const vivo = require('./ia/vivo_global');
        const analisis = await vivo.analizarPartidoEnVivo(partidoObj, { guardarSnapshot: false });

        return {
            ...partidoObj,
            tablaLocal: sLoc,
            tablaVisita: sVis,
            statsEnVivo,
            minutoNum,
            lambdaLocal,
            lambdaVisita,
            suite: analisis?.estado || null
        };
    } catch (e) {
        return null;
    }
}

// 4. PROCESADOR DE CONSULTAS
function obtenerMejorJugada(suite) {
    if (!suite) return null;
    // Prioridad: motor IA REAL, pero SOLO si el gate aprobó y hay cuota real.
    // Si el gate está rechazado (estado actual) este bloque no se ejecuta y
    // el bot NO emite ninguna recomendación (ver centinela_quant.js).
    if (suite.modeloIA && suite.modeloIA.aprobado && suite.modeloIA.recomendar && suite.modeloIA.cuotaReal) {
        const m = suite.modeloIA;
        const idx = ['Local', 'Empate', 'Visita'].indexOf(m.mercado);
        const prob = (m.p && m.p[Math.max(0, idx)] ? m.p[Math.max(0, idx)] : 1 / 3) * 100;
        const ev = (m.ev || 0) * 100;
        return {
            nombre: m.mercadoNombre || m.mercado,
            tipo: '1X2_IA',
            probPct: +prob.toFixed(1),
            evPct: +ev.toFixed(2),
            edgePct: 0,
            cuotaEstimada: m.cuota,
            cuotaEsReal: true,
            stakeKelly: null,
            confianza: null,
            esAvanzado: true,
            esIA: true,
            scoreCalidad: +(ev * 1.2 + prob * 0.8 + (m.cuota || 1) * 6).toFixed(2)
        };
    }
    if (suite.modeloAvanzado && suite.modeloAvanzado.recomendacion) {
        const r = suite.modeloAvanzado.recomendacion;
        return {
            nombre: r.mercado,
            tipo: r.tipo,
            probPct: r.probPct,
            evPct: r.evPct,
            edgePct: r.edgePct,
            cuotaEstimada: r.cuota,
            stakeKelly: r.kelly,
            confianza: r.confianza,
            esAvanzado: true
        };
    }
    return suite.mercado?.mejorJugada || null;
}

function obtenerScoreJugada(suite) {
    const mj = obtenerMejorJugada(suite);
    if (!mj) return -999;
    if (mj.esAvanzado) {
        return (mj.edgePct * 1.5) + (mj.evPct * 1.2) + (mj.probPct * 0.8) + (mj.cuotaEstimada * 6);
    }
    return mj.scoreCalidad || -999;
}

async function procesarConsulta(mensaje, partidos) {
    const texto = normalizar(mensaje);

    // 1. Salir (CLI)
    if (/^(salir|exit|cerrar|chau|adios)$/i.test(texto)) {
        console.log("\n👋 Sesión finalizada.\n");
        process.exit(0);
    }

    // 2. Limpiar conversación y reiniciar memoria (/clear, /new, /limpiar, /reset)
    if (/^(\/clear|\/new|\/limpiar|\/reset|limpiar|reiniciar|nueva consulta|empezar de nuevo)$/i.test(texto)) {
        const { limpiarHistorial } = require('./historial');
        limpiarHistorial();
        return `<b>MEMORIA REINICIADA</b>\nComandos: /radar · /hoy · /alertas · /historial`;
    }

    // 3. Saludos y bienvenida (/start, /ayuda, "hola", "buenas", etc.)
    if (/^(hola|buenas|buen dia|buenas tardes|buenas noches|que tal|como estas|que haces|saludos|\/start|\/ayuda|menu)$/i.test(texto)) {
        return `<b>PANEL PRINCIPAL</b>\n` +
               `<pre>\n` +
               `Comando    | Uso\n` +
               `-----------+----------------------\n` +
               `/radar     | Jugadas en vivo ahora\n` +
               `/hoy       | Tickets de hoy\n` +
               `/encurso   | Mis jugadas activas\n` +
               `/historial | Mis resultados\n` +
               `/alertas   | Avisos Oro (on/off)\n` +
               `</pre>\n` +
               `O escribe directo un partido (ej: Arsenal vs Chelsea).`;
    }

    // 3.5 Control de alertas automáticas Nivel Oro (/alertas, /alertas on, /alertas off)
    if (/^\/?alertas(?:\s+(on|off|activar|desactivar|estado|si|no))?$/i.test(texto)) {
        const mAl = texto.match(/^\/?alertas(?:\s+(on|off|activar|desactivar|estado|si|no))?$/i);
        const arg = (mAl && mAl[1]) ? mAl[1].toLowerCase() : 'estado';
        const { configurarAlertasOro, obtenerEstadoAlertasOro } = require('./centinela_quant');
        if (arg === 'on' || arg === 'activar' || arg === 'si') {
            configurarAlertasOro(true);
        } else if (arg === 'off' || arg === 'desactivar' || arg === 'no') {
            configurarAlertasOro(false);
        }
        const st = obtenerEstadoAlertasOro();
        const estadoTxt = st.activas ? 'ACTIVAS (ON)' : 'PAUSADAS (OFF)';
        const oddsTxt = st.theOddsConfigurada ? 'ACTIVA' : 'SIN CLAVE';
        return `🚨 <b>ALERTAS NIVEL ORO</b>\n` +
               `<pre>\n` +
               `Estado       | ${estadoTxt}\n` +
               `Hoy enviadas | ${st.enviadasHoy} / ${st.maxDia}\n` +
               `ESPN Vivo    | ACTIVA\n` +
               `The Odds API | ${oddsTxt}\n` +
               `</pre>\n` +
               `<i>Solo te escribo cuando detecto una jugada 🥇 NIVEL ORO confirmada (máx. ${st.maxDia}/día).</i>\n` +
               `Usa <b>/alertas on</b> o <b>/alertas off</b> para cambiarlo.`;
    }

    // 4. Conocimiento vivo y retroalimentación acumulada
    if (/^(aprendizaje|conocimiento|lecciones|errores|memoria|\/aprendizaje|\/conocimiento|\/lecciones)$/i.test(texto)) {
        const { formatearResumenAprendizaje } = require('./ia/conocimiento_vivo');
        return formatearResumenAprendizaje();
    }

    // 4.4 Jugadas en curso / pendientes (/encurso, /pendientes, /activas) — separado de /historial
    if (/^\/?(encurso|en\s+curso|pendientes|activas)(?:\s+(radar|vivo|hoy|previa))?$/i.test(texto)) {
        const mCur = texto.match(/^\/?(?:encurso|en\s+curso|pendientes|activas)(?:\s+(radar|vivo|hoy|previa))?$/i);
        const sub = (mCur && mCur[1]) ? mCur[1].toLowerCase() : 'todos';
        const filtro = (sub === 'radar' || sub === 'vivo') ? 'radar' : ((sub === 'hoy' || sub === 'previa') ? 'hoy' : 'todos');
        const BT = require('./ia/backtest_roi');
        const histVivo = BT.obtenerHistorialReciente(20);
        let rp = null;
        try {
            const PREV_AP = require('./ia/previa_aprendizaje');
            rp = PREV_AP.resumenPreviaAuditoria(12);
        } catch (e) {}
        return BT.formatearEnCursoUsuario(histVivo, rp, { filtro });
    }

    // 4.5 Historial de pronósticos cerrados (/historial, /historial radar, /historial hoy, /historialdoc)
    if (/^\/?(historialdoc|historialcsv)\b/i.test(texto) || (/^\/?(historial|paper|pronosticos|aciertos)\b/i.test(texto) && /\b(doc|documento|exportar|descargar|archivo|csv|html|mes|ayer|\d{4}-\d{2}(?:-\d{2})?)\b/i.test(texto))) {
        const BT = require('./ia/backtest_roi');
        const solDoc = BT.parsearSolicitudDocumentoHistorial(texto);
        if (solDoc) {
            const doc = BT.generarDocumentoHistorial(solDoc);
            return `${doc.caption}\n<i>Archivo listo: ${doc.nombreArchivo} (${doc.totalPrevia} pre-partido, ${doc.totalVivo} en vivo)</i>`;
        }
    }
    if (/^\/?(historial|paper|pronosticos|aciertos)(?:\s+(radar|vivo|hoy|previa))?$/i.test(texto)) {
        const mHist = texto.match(/^\/?(?:historial|paper|pronosticos|aciertos)(?:\s+(radar|vivo|hoy|previa))?$/i);
        const sub = (mHist && mHist[1]) ? mHist[1].toLowerCase() : 'todos';
        const filtro = (sub === 'radar' || sub === 'vivo') ? 'radar' : ((sub === 'hoy' || sub === 'previa') ? 'hoy' : 'todos');

        if (!process.env.NODE_TEST_CONTEXT) {
            try {
                const { cerrarPartidosPendientesRapido } = require('./centinela_quant');
                if (typeof cerrarPartidosPendientesRapido === 'function') {
                    await Promise.race([
                        cerrarPartidosPendientesRapido(12),
                        new Promise(resolve => setTimeout(resolve, 5500))
                    ]);
                }
            } catch (e) {}
        }
        const BT = require('./ia/backtest_roi');
        const histVivo = BT.obtenerHistorialReciente(20);
        let rp = null;
        try {
            const PREV_AP = require('./ia/previa_aprendizaje');
            rp = PREV_AP.resumenPreviaAuditoria(12);
        } catch (e) {}
        return BT.formatearInformeUsuario(histVivo, rp, { filtro });
    }

    // 6.5 Ratings online
    if (/^(ratings|rating|\/ratings)$/i.test(texto)) {
        const { obtenerResumenRatings } = require('./ratings_engine');
        const ligas = ['eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1', 'por.1', 'ned.1'];
        let salida = `📊 <b>RATINGS ONLINE DE ATAQUE/DEFENSA</b>\n\n`;
        let hayDatos = false;
        for (const liga of ligas) {
            const res = obtenerResumenRatings(liga);
            if (!res.equipos || res.equipos.length === 0) continue;
            hayDatos = true;
            salida += `<b>${liga.toUpperCase()}</b> (Liga mu ${res.mu} | Localía ${res.home})\n`;
            res.equipos.slice(0, 5).forEach(e => {
                salida += `• ${e.nombre}: Ataque ${e.att} | Defensa ${e.def} (${e.n} PJ)\n`;
            });
            salida += `\n`;
        }
        if (!hayDatos) {
            salida += `<i>Aún no hay ratings online. Se generan automáticamente al finalizar partidos.</i>`;
        }
        return salida;
    }

    // 6.6 Alineaciones
    if (/^(alineaciones|alineacion|\/alineaciones|\/alineacion|plantel|quien juega)$/i.test(texto)) {
        let partidoAlineacion = null;
        const hist = obtenerHistorial();
        if (hist && hist.length > 0) {
            const ultConPart = hist.find(h => h.partido);
            if (ultConPart) {
                partidoAlineacion = (partidos || []).find(p => `${p.local.nombre} vs ${p.visitante.nombre}` === ultConPart.partido);
            }
        }
        if (!partidoAlineacion) {
            partidoAlineacion = buscarPartido(texto, partidos, true);
        }
        if (!partidoAlineacion) {
            const enVivo = (partidos || []).filter(p => p.esEnVivo);
            if (enVivo.length === 1) partidoAlineacion = enVivo[0];
        }
        if (!partidoAlineacion) {
            return `⚠️ <b>NO SE ENCONTRÓ EL PARTIDO</b>\n\nEscribe el nombre del partido (ej: "Real Madrid vs Sevilla") para ver su alineación.`;
        }
        const alineaciones = await obtenerAlineaciones(partidoAlineacion.ligaId, partidoAlineacion.id);
        if (!alineaciones || !alineaciones.disponible) {
            return `⚠️ <b>ALINEACIONES NO DISPONIBLES</b>\n\nEl partido ${partidoAlineacion.local.nombre} vs ${partidoAlineacion.visitante.nombre} aún no tiene alineaciones publicadas.`;
        }
        let salida = `📋 <b>ALINEACIONES TITULARES</b>\n\n`;
        salida += `<b>${partidoAlineacion.local.nombre}</b> (${alineaciones.formacionLocal || '?'})\n`;
        if (alineaciones.cambiosLocal && alineaciones.cambiosLocal.cambios > 0) {
            salida += `🔄 Cambios respecto al último partido: ${alineaciones.cambiosLocal.cambios}\n`;
        }
        alineaciones.local.forEach(j => {
            salida += `• ${j.dorsal} ${j.nombre} (${j.posicion})\n`;
        });
        salida += `\n<b>${partidoAlineacion.visitante.nombre}</b> (${alineaciones.formacionVisita || '?'})\n`;
        if (alineaciones.cambiosVisita && alineaciones.cambiosVisita.cambios > 0) {
            salida += `🔄 Cambios respecto al último partido: ${alineaciones.cambiosVisita.cambios}\n`;
        }
        alineaciones.visita.forEach(j => {
            salida += `• ${j.dorsal} ${j.nombre} (${j.posicion})\n`;
        });
        return salida;
    }

    // 4. Bloqueo de comando /proximos o consultas multi-día futuras (hoy y previas sí pasan al motor)
    if (/^\/proximos$/i.test(mensaje.trim()) || /\b(manana|semana|fin de semana|calendario)\b/i.test(texto)) {
        return `⛔ <b>SOLO ANALIZO PARTIDOS EN VIVO</b>\n\n` +
               `No analizo partidos próximos porque antes del pitazo no hay telemetría real en cancha.\n\n` +
               `👉 Escribe <b>/radar</b> para ver qué se está jugando AHORA MISMO, o dime un partido que esté en curso (ej: <i>"Barca vs Madrid"</i>).`;
    }

    // 5. Motor único EN VIVO (cualquier liga / cualquier equipo)
    const { resolverConsultaEnVivo } = require('./ia/vivo_global');
    const resultadoVivo = await resolverConsultaEnVivo(mensaje);

    try {
        guardarConversacion({
            pregunta: mensaje,
            partido: resultadoVivo.analisis ? `${resultadoVivo.analisis.info.local.nombre} vs ${resultadoVivo.analisis.info.visitante.nombre}` : null,
            minuto: resultadoVivo.analisis ? (resultadoVivo.analisis.info.estado || `${resultadoVivo.analisis.info.minuto}'`) : null,
            marcador: resultadoVivo.analisis ? `${resultadoVivo.analisis.info.local.goles} - ${resultadoVivo.analisis.info.visitante.goles}` : null,
            dictamen: resultadoVivo.analisis?.seleccion?.decision || resultadoVivo.tipo,
            respuesta: resultadoVivo.texto
        });
    } catch (e) {}

    return resultadoVivo.texto;
}

// 5. INICIALIZACIÓN CLI
async function iniciar() {
    console.clear();
    console.log("==================================================================");
    console.log(" ⚽ AGENTE DEPORTIVO QUANT - SUITE MATEMÁTICA REAL CONECTADA");
    console.log(" Física en Vivo + 50k Markov + +EV Real + Trap Hunter + Memoria");
    console.log("==================================================================");
    console.log("📡 Conectando al radar mundial EN VIVO (ESPN Global)...");

    let partidos = [];
    try {
        const { obtenerPartidosGlobal } = require('./ia/vivo_global');
        partidos = await obtenerPartidosGlobal({ soloEnVivo: true });
        console.log(`✅ Conexión establecida. ${partidos.length} partidos EN VIVO en este instante en todo el mundo.`);
    } catch (e) {
        console.log("⚠️ Advertencia: No se pudieron precargar los partidos en vivo.");
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let activo = true;
    rl.on('close', () => { activo = false; });

    function preguntar() {
        if (!activo || rl.closed) return;
        rl.question("👉 Consulta: ", async (entrada) => {
            if (!activo || rl.closed) return;
            if (!entrada || !entrada.trim()) {
                preguntar();
                return;
            }
            rl.pause();
            try {
                const salida = await procesarConsulta(entrada, partidos);
                console.log(`\n${salida}\n`);
            } catch (err) {
                console.log(`\nError: ${err.message}\n`);
            }
            rl.resume();
            if (activo && !rl.closed) preguntar();
        });
    }

    preguntar();
}

module.exports = {
    obtenerPartidosEnVivo,
    obtenerProximosPartidos,
    obtenerEstadisticasEnVivo,
    obtenerAlineaciones,
    obtenerTablaPosiciones,
    encontrarEquipoEnTabla,
    parsearMinuto,
    auditarPartidoEnProfundidad,
    buscarPartido,
    procesarConsulta
};

if (require.main === module) {
    iniciar();
}
