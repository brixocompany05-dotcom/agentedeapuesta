/**
 * AGENTE AUTÓNOMO EN SEGUNDO PLANO (DAEMON VIVO)
 * 
 * Corre silenciosamente sin ventana de terminal.
 * Monitorea continuamente la red en vivo (ESPN) cada 30 segundos.
 * Cuando ocurre un evento real (Goles, Tarjetas Rojas, Finales):
 *  - Dispara una notificación emergente nativa de Windows en tu pantalla.
 *  - Escribe el evento en un archivo de log permanente (daemon_eventos.log).
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const NOTIFICADOR_PATH = path.join(__dirname, 'notificar.ps1');
const LOG_PATH = path.join(__dirname, 'daemon_eventos.log');

const LIGAS = [
    'uefa.champions', 'uefa.europa', 'uefa.europa.conf',
    'conmebol.libertadores', 'conmebol.sudamericana',
    'eng.1', 'eng.2', 'eng.fa',
    'esp.1', 'esp.2',
    'ita.1', 'ita.2',
    'ger.1', 'fra.1', 'por.1', 'ned.1', 'tur.1', 'bel.1',
    'arg.1', 'bra.1', 'mex.1', 'col.1', 'ecu.1', 'par.1', 'per.1', 'chi.1', 'uru.1', 'usa.1',
    'fifa.worldq.conmebol'
];

// MEMORIA DE EVENTOS EN CURSO (Para no repetir la misma alerta)
const estadoPartidos = new Map();

function registrarLog(texto) {
    const timestamp = new Date().toLocaleTimeString('es-PE');
    const linea = `[${timestamp}] ${texto}\n`;
    try {
        fs.appendFileSync(LOG_PATH, linea, 'utf8');
    } catch (e) {}
}

function notificarWindows(titulo, mensaje) {
    registrarLog(`${titulo}: ${mensaje}`);
    try {
        spawn('powershell', [
            '-ExecutionPolicy', 'Bypass',
            '-File', NOTIFICADOR_PATH,
            '-Titulo', titulo,
            '-Mensaje', mensaje
        ], { detached: true, stdio: 'ignore' }).unref();
    } catch (e) {}
}

async function consultarESPN() {
    const lista = [];
    await Promise.all(LIGAS.map(async (liga) => {
        try {
            const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${liga}/scoreboard`;
            const res = await fetch(url);
            const data = await res.json();
            for (const ev of data.events || []) {
                const comp = ev.competitions?.[0];
                if (!comp) continue;
                const loc = comp.competitors?.find(c => c.homeAway === 'home');
                const vis = comp.competitors?.find(c => c.homeAway === 'away');
                if (!loc || !vis) continue;

                lista.push({
                    id: ev.id,
                    liga: data.leagues?.[0]?.name || 'Fútbol',
                    nombre: ev.name,
                    estado: ev.status?.type?.detail || 'Programado',
                    esEnVivo: ev.status?.type?.state === 'in',
                    esFinal: ev.status?.type?.completed,
                    local: {
                        nombre: loc.team.displayName,
                        goles: Number(loc.score || 0),
                        rojas: Number(loc.redCards || 0)
                    },
                    visitante: {
                        nombre: vis.team.displayName,
                        goles: Number(vis.score || 0),
                        rojas: Number(vis.redCards || 0)
                    }
                });
            }
        } catch (e) {}
    }));
    return lista;
}

async function cicloMonitoreo() {
    try {
        const partidos = await consultarESPN();

        for (const p of partidos) {
            const id = p.id;
            const previo = estadoPartidos.get(id);

            if (!previo) {
                // Registrar primer estado
                estadoPartidos.set(id, {
                    localGoles: p.local.goles,
                    visitaGoles: p.visitante.goles,
                    localRojas: p.local.rojas,
                    visitaRojas: p.visitante.rojas,
                    esFinal: p.esFinal
                });
                continue;
            }

            // 1. DETECCIÓN DE GOL EN VIVO
            if (p.local.goles !== previo.localGoles || p.visitante.goles !== previo.visitaGoles) {
                const quienAnoto = p.local.goles > previo.localGoles ? p.local.nombre : p.visitante.nombre;
                const marcador = `${p.local.nombre} ${p.local.goles} - ${p.visitante.goles} ${p.visitante.nombre}`;
                notificarWindows(`⚽ ¡GOL DE ${quienAnoto.toUpperCase()}!`, `${marcador} (Minuto: ${p.estado})`);
                previo.localGoles = p.local.goles;
                previo.visitaGoles = p.visitante.goles;
            }

            // 2. DETECCIÓN DE TARJETA ROJA EN VIVO
            if (p.local.rojas > previo.localRojas || p.visitante.rojas > previo.visitaRojas) {
                const quienRoja = p.local.rojas > previo.localRojas ? p.local.nombre : p.visitante.nombre;
                notificarWindows(`🟥 ¡TARJETA ROJA!`, `Expulsión en ${quienRoja}. Partido: ${p.nombre}`);
                previo.localRojas = p.local.rojas;
                previo.visitaRojas = p.visitante.rojas;
            }

            // 3. DETECCIÓN DE PARTIDO FINALIZADO
            if (p.esFinal && !previo.esFinal) {
                const resultado = `${p.local.nombre} ${p.local.goles} - ${p.visitante.goles} ${p.visitante.nombre}`;
                notificarWindows(`🏁 PARTIDO FINALIZADO`, `${resultado} (Final)`);
                previo.esFinal = true;
            }
        }
    } catch (e) {
        registrarLog(`Error en ciclo: ${e.message}`);
    }
}

// ARRANQUE AUTÓNOMO
notificarWindows("🤖 Agente Deportivo Autónomo", "Iniciado en segundo plano. Vigilando partidos de hoy en tiempo real.");
registrarLog("Daemon iniciado en segundo plano. Ciclo de sondeo: 30 segundos.");

// Sondeo continuo cada 30 segundos
setInterval(cicloMonitoreo, 30000);
