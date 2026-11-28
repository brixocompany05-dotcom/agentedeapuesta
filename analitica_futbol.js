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

    // Bot reducido a 3 funciones: EN VIVO, PRE-PARTIDO, HISTORIAL separado.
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

    if (/^(salir|exit|cerrar|chau|adios)$/i.test(texto)) {
        console.log('\n👋 Sesión finalizada.\n');
        process.exit(0);
    }

    if (/^(\/clear|\/new|\/limpiar|\/reset|limpiar|reiniciar|nueva consulta|empezar de nuevo)$/i.test(texto)) {
        require('./historial').limpiarHistorial();
        return `<b>MEMORIA REINICIADA</b>\nComandos: /vivo · /partidos · /historial`;
    }

    if (/^(hola|buenas|buen dia|buenas tardes|buenas noches|que tal|como estas|que haces|saludos|\/start|\/ayuda|menu)$/i.test(texto)) {
        return `<b>PANEL PRINCIPAL</b>\n` +
               `<pre>\n` +
               `Comando    | Uso\n` +
               `-----------+--------------------------------------\n` +
               `/vivo      | Pronóstico EN VIVO (elegís número)\n` +
               `/partidos  | Pronóstico PRE-PARTIDO (número)\n` +
               `/historial | Historial separado (vivo y pre)\n` +
               `</pre>\n` +
               `Enviá el número del partido para analizarlo.`;
    }

    // Historial ESTRICTAMENTE separado: /historial (ambos), /historial vivo, /historial pre
    if (/^\/?historial(\s+(vivo|pre|previa|radar|hoy))?$/i.test(texto)) {
        const m = texto.match(/^\/?historial(?:\s+(vivo|pre|previa|radar|hoy))?$/i);
        const subRaw = (m && m[1]) ? m[1].toLowerCase() : 'ambos';
        const sub = (subRaw === 'radar' || subRaw === 'vivo') ? 'vivo'
            : ((subRaw === 'pre' || subRaw === 'previa' || subRaw === 'hoy') ? 'pre' : 'ambos');
        const HS = require('./ia/historial_separado');
        return await HS.historialSeparado({ sub });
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
