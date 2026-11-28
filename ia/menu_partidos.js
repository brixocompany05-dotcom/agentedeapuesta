'use strict';

/**
 * MENÚ NUMERADO DE PARTIDOS
 * =========================
 * Primero se lista, después el usuario elige por número.
 * No analiza nada hasta que llega la selección.
 *
 * - `/vivo`     -> partidos en vivo, numerados.
 * - `/partidos` -> próximos 24 h, numerados y paginados.
 * - Un número   -> analiza exactamente ese partido.
 *
 * La lista se guarda por chat 15 minutos. Si el partido ya arrancó,
 * terminó o desapareció, se avisa antes de gastar una llamada de IA.
 */

const TTL_MS = 15 * 60 * 1000;
const POR_PAGINA = 10;
const MAX_VIVO = 15;
const MAX_PREVIA = 30;

const estado = new Map();

function clave(chatId) {
    return String(chatId || 'cli');
}

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const NOMBRES_LIGA = [
    [/\b(esp\.1|spanish-la-liga)\b/i, 'LaLiga'],
    [/\b(eng\.1|english-premier-league)\b/i, 'Premier League'],
    [/\b(ita\.1|italian-serie-a)\b/i, 'Serie A'],
    [/\b(ger\.1|german-bundesliga)\b/i, 'Bundesliga'],
    [/\b(fra\.1|french-ligue-1)\b/i, 'Ligue 1'],
    [/brasileiro-serie-a/i, 'Brasileirão Série A'],
    [/brasileiro-serie-b/i, 'Brasileirão Série B'],
    [/bolivian-liga/i, 'Liga Boliviana'],
    [/torneo-reducido/i, 'Torneo Reducido'],
    [/championship-playoff/i, 'Championship Playoffs'],
    [/eastern-conference-playoffs/i, 'MLS Playoffs']
];

function nombreLiga(p) {
    const raw = `${p?.ligaId || ''} ${p?.ligaNombre || ''}`;
    for (const [re, nombre] of NOMBRES_LIGA) {
        if (re.test(raw)) return nombre;
    }
    let base = String(p?.ligaNombre || p?.ligaId || 'Fútbol').trim();
    if (/^[a-z0-9.\-]+$/.test(base) && /-/.test(base)) {
        base = base.replace(/^20\d\d-/, '').replace(/-+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }
    return base;
}

function etiquetaLiga(p) {
    return esc(nombreLiga(p));
}

function esPartidoRelevante(p) {
    if (!p) return false;
    const { esLigaUniversitaria, esCategoriaJuvenilOReserva } = require('./vivo/espn_cliente');
    const raw = `${p.ligaId || ''} ${p.ligaNombre || ''}`;
    if (esLigaUniversitaria(p.ligaId, p.ligaNombre)) return false;
    if (esCategoriaJuvenilOReserva(p.ligaId, p.ligaNombre, p.local?.nombre, p.visitante?.nombre)) return false;
    if (/\bw\b|women|femenin|feminin|nwsl/i.test(raw)) return false;
    if (/\bfriendly|amistoso|club\.friendly\b/i.test(raw)) return false;
    return true;
}

function horaPartido(p) {
    const f = p?.fecha;
    if (!(f instanceof Date) || Number.isNaN(f.getTime())) return esc(p?.estado || 'Hoy');
    try {
        return new Intl.DateTimeFormat('es-AR', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            timeZone: 'America/Argentina/Buenos_Aires'
        }).format(f);
    } catch (_) {
        return esc(p?.estado || 'Hoy');
    }
}

function minutoVivo(p) {
    const m = String(p?.estado || '').match(/(\d{1,3})\s*['’]/);
    if (m) return `${m[1]}'`;
    return esc(p?.estado || 'EN VIVO');
}

function guardarLista(chatId, tipo, partidos) {
    estado.set(clave(chatId), {
        tipo,
        partidos: Array.isArray(partidos) ? partidos.slice() : [],
        ts: Date.now(),
        pagina: 1
    });
}

function obtenerLista(chatId) {
    const k = clave(chatId);
    const e = estado.get(k);
    if (!e) return null;
    if (Date.now() - e.ts > TTL_MS) {
        estado.delete(k);
        return null;
    }
    return e;
}

function limpiarEstado(chatId) {
    if (chatId === undefined) estado.clear();
    else estado.delete(clave(chatId));
}

function textoVivo(partidos) {
    if (!Array.isArray(partidos) || !partidos.length) {
        return '⚽ <b>EN VIVO</b>\nNo hay partidos en vivo ahora mismo.';
    }
    const fichas = partidos.map((p, i) => {
        const marcador = `${esc(p.local?.nombre || 'Local')} <b>${Number(p.local?.goles || 0)}-${Number(p.visitante?.goles || 0)}</b> ${esc(p.visitante?.nombre || 'Visitante')}`;
        return [
            `<b>${i + 1}.</b> 🏆 <b>${etiquetaLiga(p)}</b>`,
            `⏱ ${minutoVivo(p)} · ${marcador}`
        ].join('\n');
    });
    return `⚽ <b>EN VIVO (${partidos.length})</b>\n<i>Elegí uno por número</i>\n\n${fichas.join('\n\n')}\n\nEnviá el número (1-${partidos.length}) para analizarlo.`;
}

function textoPrevia(partidos, pagina = 1) {
    if (!Array.isArray(partidos) || !partidos.length) {
        return '📅 <b>PRÓXIMOS</b>\nNo hay partidos próximos en las próximas 24 horas.';
    }
    const total = partidos.length;
    const totalPaginas = Math.max(1, Math.ceil(total / POR_PAGINA));
    const pag = Math.max(1, Math.min(Number(pagina) || 1, totalPaginas));
    const inicio = (pag - 1) * POR_PAGINA;
    const fin = Math.min(inicio + POR_PAGINA, total);
    const fichas = partidos.slice(inicio, fin).map((p, i) => {
        const n = inicio + i + 1;
        return [
            `<b>${n}.</b> 🏆 <b>${etiquetaLiga(p)}</b>`,
            `🕘 ${horaPartido(p)} · <b>${esc(p.local?.nombre || 'Local')} vs ${esc(p.visitante?.nombre || 'Visitante')}</b>`
        ].join('\n');
    });
    const pie = totalPaginas > 1
        ? `\n\nEnviá el número (${inicio + 1}-${fin}). Página ${pag}/${totalPaginas}: /partidos ${pag < totalPaginas ? pag + 1 : 1}`
        : `\n\nEnviá el número (1-${total}) para analizarlo.`;
    return `📅 <b>PRÓXIMOS (${total})</b>\n<i>Elegí uno por número</i>\n\n${fichas.join('\n\n')}${pie}`;
}

function cabeceraSeleccion(partido, tipo, numero = null) {
    const n = numero ? `PARTIDO ${numero} · ` : '';
    const liga = etiquetaLiga(partido);
    if (tipo === 'vivo') {
        const marcador = `${esc(partido.local?.nombre || 'Local')} <b>${Number(partido.local?.goles || 0)}-${Number(partido.visitante?.goles || 0)}</b> ${esc(partido.visitante?.nombre || 'Visitante')}`;
        return [
            `🎯 <b>${n}EN VIVO</b>`,
            `🏆 <b>${liga}</b>`,
            `⏱ ${minutoVivo(partido)} · ${marcador}`,
            '────────────'
        ].join('\n');
    }
    return [
        `🎯 <b>${n}PRE-PARTIDO</b>`,
        `🏆 <b>${liga}</b>`,
        `🕘 ${horaPartido(partido)} · <b>${esc(partido.local?.nombre || 'Local')} vs ${esc(partido.visitante?.nombre || 'Visitante')}</b>`,
        '────────────'
    ].join('\n');
}

async function listarVivo(chatId) {
    const { obtenerPartidosGlobal } = require('./vivo/espn_cliente');
    const { prioridadLigaPrevia } = require('./vivo/selector_previa');
    const vivos = await obtenerPartidosGlobal({ soloEnVivo: true });
    const partidos = (vivos || [])
        .filter(esPartidoRelevante)
        .sort((a, b) => prioridadLigaPrevia(a.ligaId, a.ligaNombre) - prioridadLigaPrevia(b.ligaId, b.ligaNombre))
        .slice(0, MAX_VIVO);
    guardarLista(chatId, 'vivo', partidos);
    return textoVivo(partidos);
}

async function listarPrevia(chatId, pagina = 1) {
    const { obtenerPartidosGlobal } = require('./vivo/espn_cliente');
    const { prioridadLigaPrevia, esPartidoAptoParaTicketPrevia } = require('./vivo/selector_previa');

    const pag = Math.max(1, Number(pagina) || 1);
    let e = obtenerLista(chatId);
    const necesitaRefresco = !e || e.tipo !== 'previa' || (pag === 1 && Date.now() - e.ts > 60 * 1000);

    if (necesitaRefresco) {
        const todos = await obtenerPartidosGlobal({ soloEnVivo: false, incluirProximas24h: true });
        const partidos = (todos || [])
            .filter(p => p && !p.esEnVivo && !p.esFinal && esPartidoAptoParaTicketPrevia(p) && esPartidoRelevante(p))
            .sort((a, b) => {
                const pa = prioridadLigaPrevia(a.ligaId, a.ligaNombre);
                const pb = prioridadLigaPrevia(b.ligaId, b.ligaNombre);
                if (pa !== pb) return pa - pb;
                return (a.fecha instanceof Date ? a.fecha.getTime() : 0) - (b.fecha instanceof Date ? b.fecha.getTime() : 0);
            })
            .slice(0, MAX_PREVIA);
        guardarLista(chatId, 'previa', partidos);
        e = obtenerLista(chatId);
    }

    return textoPrevia(e?.partidos || [], pag);
}

function elegir(chatId, numero) {
    const e = obtenerLista(chatId);
    if (!e) return { error: 'No tengo una lista reciente. Pedí /vivo o /partidos.' };
    const n = Number(String(numero).trim());
    if (!Number.isInteger(n) || n < 1 || n > e.partidos.length) {
        return { error: `Número fuera de rango. Elegí entre 1 y ${e.partidos.length}.` };
    }
    return { tipo: e.tipo, partido: e.partidos[n - 1] };
}

function nombrePartido(p) {
    return `${p?.local?.nombre || 'Local'} vs ${p?.visitante?.nombre || 'Visitante'}`;
}

async function resolverSeleccion(chatId, numero) {
    const sel = elegir(chatId, numero);
    if (sel.error) return sel;

    const { obtenerPartidosGlobal } = require('./vivo/espn_cliente');
    try {
        const actuales = await obtenerPartidosGlobal({
            soloEnVivo: sel.tipo === 'vivo',
            incluirProximas24h: sel.tipo !== 'vivo'
        });
        const p = (actuales || []).find(x => String(x.id) === String(sel.partido.id));
        const nombre = nombrePartido(sel.partido);
        if (!p) {
            return {
                tipo: sel.tipo,
                error: sel.tipo === 'vivo'
                    ? `${nombre} ya no está en vivo.`
                    : `${nombre} ya no está disponible.`
            };
        }
        if (sel.tipo === 'previa' && p.esEnVivo) {
            return { tipo: sel.tipo, error: `${nombre} ya arrancó.` };
        }
        if (sel.tipo === 'previa' && p.esFinal) {
            return { tipo: sel.tipo, error: `${nombre} ya terminó.` };
        }
        return { tipo: sel.tipo, partido: p };
    } catch (_) {
        // Si ESPN falla, usamos el partido guardado en la lista.
        return sel;
    }
}

async function analizarSeleccion(chatId, numero) {
    const sel = await resolverSeleccion(chatId, numero);
    if (sel.error) {
        let extra = '';
        try {
            if (sel.tipo === 'vivo') extra = await listarVivo(chatId);
            else if (sel.tipo === 'previa') extra = await listarPrevia(chatId, 1);
        } catch (_) {}
        return {
            tipo: 'error',
            texto: extra ? `${sel.error}\n\n${extra}` : sel.error,
            analisis: null
        };
    }
    try {
        const FORMATO = require('./vivo/formato_telegram');
        const r = await FORMATO.analizarPartidoSeleccionado(sel.partido, { esEnVivo: sel.tipo === 'vivo' });
        const header = cabeceraSeleccion(sel.partido, sel.tipo, numero);
        return { ...r, texto: `${header}\n\n${r.texto}` };
    } catch (e) {
        return {
            tipo: 'error',
            texto: `No pude analizar ese partido: ${String(e?.message || e).slice(0, 140)}`,
            analisis: null
        };
    }
}

module.exports = {
    guardarLista,
    obtenerLista,
    limpiarEstado,
    textoVivo,
    textoPrevia,
    listarVivo,
    listarPrevia,
    elegir,
    resolverSeleccion,
    analizarSeleccion,
    nombrePartido,
    cabeceraSeleccion
};
