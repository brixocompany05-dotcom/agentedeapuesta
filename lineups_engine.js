/**
 * MOTOR DE HISTORIAL DE ALINEACIONES
 * Guarda la última alineación de cada equipo y calcula cambios para detectar rotaciones.
 */

const fs = require('fs');
const path = require('path');

const LINEUPS_FILE = path.join(__dirname, 'lineups_history.json');
let state = null;

function cargarHistorial() {
    if (state) return state;
    try {
        if (fs.existsSync(LINEUPS_FILE)) {
            const raw = fs.readFileSync(LINEUPS_FILE, 'utf8').replace(/^\uFEFF/, '');
            state = JSON.parse(raw);
            return state;
        }
    } catch (e) {
        console.error('[LINEUPS] Error al cargar:', e.message);
    }
    state = {};
    guardarHistorial();
    return state;
}

function guardarHistorial() {
    try {
        fs.writeFileSync(LINEUPS_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
        console.error('[LINEUPS] Error al guardar:', e.message);
    }
}

function normalizarNombre(n) {
    return (n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function obtenerUltimaAlineacion(equipoNombre) {
    const s = cargarHistorial();
    return s[normalizarNombre(equipoNombre)] || null;
}

function calcularCambios(equipoNombre, alineacionActual) {
    const ultima = obtenerUltimaAlineacion(equipoNombre);
    if (!ultima || !Array.isArray(ultima.jugadores) || !Array.isArray(alineacionActual)) {
        return { cambios: 0, nuevos: [], ausentes: [] };
    }
    const ext = j => normalizarNombre(typeof j === 'string' ? j : j?.nombre);
    const actuales = new Set(alineacionActual.map(ext).filter(Boolean));
    const anteriores = new Set(ultima.jugadores.map(ext).filter(Boolean));
    if (!anteriores.size || !actuales.size) {
        return { cambios: 0, nuevos: [], ausentes: [] };
    }
    const nuevos = [...actuales].filter(n => !anteriores.has(n));
    const ausentes = [...anteriores].filter(n => !actuales.has(n));
    return { cambios: nuevos.length, nuevos, ausentes };
}

function guardarAlineacion(equipoNombre, alineacionActual) {
    const s = cargarHistorial();
    s[normalizarNombre(equipoNombre)] = {
        jugadores: (alineacionActual || []).map(j => (typeof j === 'string' ? j : j?.nombre)).filter(Boolean),
        fecha: new Date().toISOString()
    };
    guardarHistorial();
}

module.exports = {
    cargarHistorial,
    obtenerUltimaAlineacion,
    calcularCambios,
    guardarAlineacion
};
