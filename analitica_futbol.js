'use strict';

/**
 * ROUTER CONVERSACIONAL Y DE COMANDOS QUANT (`analitica_futbol.js`)
 * ================================================================
 * Despacha comandos de Telegram / CLI (`/start`, `/banca`, `/radar`, `/hoy`,
 * `/ticket`, `/encurso`, `/historial`, `/aprendizaje`, `/ratings`, `/alineaciones`)
 * y delega cualquier análisis deportivo al motor único `ia/vivo_global.js`.
 */

const readline = require('readline');
const { guardarConversacion } = require('./historial');
const { fetchConTimeout } = require('./utilidades_red');

function normalizar(t) {
    return (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

/**
 * Extrae estadísticas y cuotas ESPN de un partido concreto (usado por scripts de auditoría).
 */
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
            boxLocal.statistics?.forEach(s => { statsMap.statsLocal[s.name] = s.displayValue; });
            boxVisita.statistics?.forEach(s => { statsMap.statsVisita[s.name] = s.displayValue; });
        } else {
            if (box[0]) box[0].statistics?.forEach(s => { statsMap.statsLocal[s.name] = s.displayValue; });
            if (box[1]) box[1].statistics?.forEach(s => { statsMap.statsVisita[s.name] = s.displayValue; });
        }

        let cuotasMercado = null;
        try {
            const ODDS = require('./ia/odds_feed');
            const feed = ODDS.extraerCuotas(data, { ligaId, eventId });
            if (feed) {
                const der = ODDS.derivarDe1X2(feed);
                cuotasMercado = {
                    proveedor: feed.proveedor,
                    overUnder: feed.lineaOverUnder,
                    cuotaDecimalLocal: feed.H,
                    cuotaDecimalVisita: feed.A,
                    cuotaDecimalEmpate: feed.D,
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

async function obtenerAlineaciones(ligaId, eventId) {
    try {
        const url = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${ligaId}/summary?event=${eventId}`;
        const res = await fetchConTimeout(url, {}, 15000, 1);
        const data = await res.json();

        const rosters = data.rosters || [];
        const home = rosters.find(r => r.homeAway === 'home');
        const away = rosters.find(r => r.homeAway === 'away');
        const extraer = (r) => (Array.isArray(r?.roster) ? r.roster.filter(p => p.starter) : []).map(p => ({
            nombre: p.athlete?.displayName || 'Desconocido',
            posicion: p.position?.abbreviation || '',
            dorsal: p.jersey || ''
        }));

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

async function cerrarRapidoSinBloquear(maxRevisar = 8, timeoutMs = 2500) {
    if (process.env.NODE_TEST_CONTEXT) return;
    try {
        const { cerrarPartidosPendientesRapido } = require('./centinela_quant');
        if (typeof cerrarPartidosPendientesRapido === 'function') {
            await Promise.race([
                cerrarPartidosPendientesRapido(maxRevisar),
                new Promise(resolve => setTimeout(resolve, timeoutMs))
            ]);
        }
    } catch (_) {}
}

async function procesarConsulta(mensaje, partidos = [], opts = {}) {
    const texto = normalizar(mensaje);
    const chatId = opts?.chatId || 'cli';
    const MENU = require('./ia/menu_partidos');

    // Modo menú: primero se lista, después el usuario elige por número.
    if (/^\/?(vivo|en\s+vivo)$/i.test(texto)) {
        return await MENU.listarVivo(chatId);
    }
    const mPartidos = texto.match(/^\/?(partidos)(?:\s+(\d+))?$/i);
    if (mPartidos) {
        return await MENU.listarPrevia(chatId, Number(mPartidos[2]) || 1);
    }
    if (/^\d{1,2}$/.test(texto)) {
        const r = await MENU.analizarSeleccion(chatId, texto);
        return r.texto;
    }

    // Paper trading: estado, lista, corrida y cierre. Sin dinero real.
    const mPaper = texto.match(/^\/?paper(?:\s+(run|lista|cierre|calibracion|eventos|vetadas|mercados|stats|radar(?:\s+cierre)?))?$/i);
    if (mPaper) {
        const PAPER = require('./ia/paper_telegram');
        const sub = String(mPaper[1] || '').replace(/\s+/g, ' ').trim();
        if (!sub) return PAPER.formatearEstado();
        if (sub === 'lista') return PAPER.formatearLista();
        if (sub === 'run') return (await PAPER.ejecutarPre({ max: 1 })).texto;
        if (sub === 'cierre') return (await PAPER.cerrarPre()).texto;
        if (sub === 'calibracion') return PAPER.formatearCalibracion();
        if (sub === 'eventos') return PAPER.formatearEventos();
        if (sub === 'vetadas') return PAPER.formatearVetadas();
        if (sub === 'mercados') return PAPER.formatearMercados();
        if (sub === 'stats') return PAPER.formatearStats();
        if (sub === 'radar') return (await PAPER.ejecutarRadar({ tanda: 3 })).texto;
        if (sub === 'radar cierre') return (await PAPER.cerrarRadar()).texto;
    }

    if (/^(salir|exit|cerrar|chau|adios)$/i.test(texto)) {
        console.log('\n👋 Sesión finalizada.\n');
        process.exit(0);
    }

    if (/^(\/clear|\/new|\/limpiar|\/reset|limpiar|reiniciar|nueva consulta|empezar de nuevo)$/i.test(texto)) {
        require('./historial').limpiarHistorial();
        return `<b>MEMORIA REINICIADA</b>\nComandos: /partidos · /vivo · /paper · /ticket · /banca · /historial`;
    }

    if (/^(hola|buenas|buen dia|buenas tardes|buenas noches|que tal|como estas|que haces|saludos|\/start|\/ayuda|menu)$/i.test(texto)) {
        return `<b>PANEL PRINCIPAL</b>\n` +
               `<pre>\n` +
               `Comando    | Uso\n` +
               `-----------+---------------------------\n` +
               `/partidos  | Lista pre-partido (número)\n` +
               `/vivo      | Lista en vivo (número)\n` +
               `/paper     | Paper multi-mercado\n` +
               `/ticket    | Ticket en vivo (3-7)\n` +
               `</pre>\n` +
               `<b>Extras:</b> /banca · /encurso · /historial\n` +
               `Enviá el número del partido para analizarlo.`;
    }

    if (/^\/?(banca|bankroll|bank)(?:\s+.+)?$/i.test(mensaje.trim())) {
        const respBanca = require('./ia/vivo/banca_kelly').procesarComandoBanca(mensaje);
        if (respBanca) return respBanca;
    }

    if (/^\/?alertas(?:\s+.+)?$/i.test(texto)) {
        return `ℹ️ <b>MODO BAJO DEMANDA ACTIVO</b>\nEl radar y las alertas en segundo plano fueron eliminados.\nUsa <b>/partidos</b>, <b>/vivo</b> o <b>/paper</b> cuando quieras consultar.`;
    }

    if (/^\/?(vetos|ia|auditoriaia)$/i.test(texto)) {
        await cerrarRapidoSinBloquear(6, 2500);
        const AUD_IA = require('./ia/auditoria_ia');
        return AUD_IA.formatearAuditoriaIATexto(AUD_IA.obtenerResumenAuditoriaIA());
    }

    if (/^(aprendizaje|conocimiento|lecciones|errores|memoria|\/aprendizaje|\/conocimiento|\/lecciones)$/i.test(texto)) {
        await cerrarRapidoSinBloquear(6, 2500);
        return require('./ia/conocimiento_vivo').formatearResumenAprendizaje();
    }

    if (/^\/?(encurso|en\s+curso|pendientes|activas)(?:\s+(radar|vivo|hoy|previa))?$/i.test(texto)) {
        const mCur = texto.match(/^\/?(?:encurso|en\s+curso|pendientes|activas)(?:\s+(radar|vivo|hoy|previa))?$/i);
        const sub = (mCur && mCur[1]) ? mCur[1].toLowerCase() : 'todos';
        const filtro = (sub === 'radar' || sub === 'vivo') ? 'radar' : ((sub === 'hoy' || sub === 'previa') ? 'hoy' : 'todos');
        await cerrarRapidoSinBloquear(8, 2500);
        const BT = require('./ia/backtest_roi');
        const histVivo = BT.obtenerHistorialReciente(20);
        let rp = null;
        try { rp = require('./ia/previa_aprendizaje').resumenPreviaAuditoria(12); } catch (_) {}
        return BT.formatearEnCursoUsuario(histVivo, rp, { filtro });
    }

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
        await cerrarRapidoSinBloquear(12, 5500);
        const BT = require('./ia/backtest_roi');
        const histVivo = BT.obtenerHistorialReciente(20);
        let rp = null;
        try { rp = require('./ia/previa_aprendizaje').resumenPreviaAuditoria(12); } catch (_) {}
        return BT.formatearInformeUsuario(histVivo, rp, { filtro });
    }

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
        return hayDatos ? salida : `📊 <b>RATINGS</b>\n<i>Aún no hay ratings online suficientes.</i>`;
    }

    if (/^(alineaciones|alineacion|\/alineaciones|\/alineacion|plantel|quien juega)$/i.test(texto)) {
        const VIVO = require('./ia/vivo_global');
        const lista = (Array.isArray(partidos) && partidos.length)
            ? partidos
            : await VIVO.obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []);
        const p = lista[0] || null;
        if (!p) {
            return `⚠️ <b>NO SE ENCONTRÓ EL PARTIDO</b>\n\nEscribe el nombre del partido (ej: "Real Madrid vs Sevilla") para analizarlo.`;
        }
        const al = await obtenerAlineaciones(p.ligaId, p.id || p.partidoId);
        if (!al || !al.disponible) {
            return `⚠️ <b>ALINEACIONES NO DISPONIBLES</b>\n\n${p.local?.nombre || 'Local'} vs ${p.visitante?.nombre || 'Visita'} aún no publica XI oficial.`;
        }
        let salida = `📋 <b>ALINEACIONES TITULARES</b>\n\n<b>${p.local.nombre}</b> (${al.formacionLocal || '?'})\n`;
        al.local.forEach(j => { salida += `• ${j.dorsal} ${j.nombre} (${j.posicion})\n`; });
        salida += `\n<b>${p.visitante.nombre}</b> (${al.formacionVisita || '?'})\n`;
        al.visita.forEach(j => { salida += `• ${j.dorsal} ${j.nombre} (${j.posicion})\n`; });
        return salida;
    }

    if (/^\/proximos$/i.test(mensaje.trim()) || /\b(manana|semana|fin de semana|calendario)\b/i.test(texto)) {
        return `⛔ <b>SOLO ANALIZO PARTIDOS EN VIVO</b> (y agenda de hoy)\n\n` +
               `Usa <b>/partidos</b> para pre-partido, <b>/vivo</b> para partidos en vivo, o escribe un partido directo.`;
    }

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
    } catch (_) {}

    return resultadoVivo.texto;
}

async function iniciar() {
    console.log('==================================================================');
    console.log(' ⚽ AGENTE DEPORTIVO QUANT · MODO CONSOLA');
    console.log('==================================================================');
    const { obtenerPartidosGlobal } = require('./ia/vivo_global');
    const partidos = await obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []);
    console.log(`📡 ${partidos.length} partidos EN VIVO disponibles ahora.`);

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let activo = true;
    rl.on('close', () => { activo = false; });

    function preguntar() {
        if (!activo || rl.closed) return;
        rl.question('👉 Consulta: ', async (entrada) => {
            if (!activo || rl.closed) return;
            if (!entrada || !entrada.trim()) { preguntar(); return; }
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
    normalizar,
    obtenerEstadisticasEnVivo,
    obtenerAlineaciones,
    procesarConsulta
};

if (require.main === module) {
    iniciar();
}
