const fs = require('fs');
const path = require('path');

const FILE_PATH = path.join(__dirname, 'historial_conversaciones.json');

function obtenerHistorial() {
    try {
        if (fs.existsSync(FILE_PATH)) {
            const data = fs.readFileSync(FILE_PATH, 'utf8');
            return JSON.parse(data);
        }
    } catch (e) {
        console.error('Error al leer historial:', e.message);
    }
    return [];
}

function guardarConversacion(item) {
    try {
        const historial = obtenerHistorial();
        const registro = {
            id: Date.now().toString(),
            fecha: new Date().toLocaleString('es-ES', { timeZone: 'America/Lima' }),
            pregunta: item.pregunta,
            partido: item.partido || null,
            minuto: item.minuto || null,
            marcador: item.marcador || null,
            dictamen: item.dictamen || null,
            stake: item.stake || null,
            statsEnVivo: item.statsEnVivo || null,
            respuesta: item.respuesta
        };
        historial.unshift(registro);
        // Limitar a los ultimos 100 registros
        if (historial.length > 100) historial.length = 100;
        fs.writeFileSync(FILE_PATH, JSON.stringify(historial, null, 2), 'utf8');
        return registro;
    } catch (e) {
        console.error('Error al guardar historial:', e.message);
        return null;
    }
}

function limpiarHistorial() {
    try {
        fs.writeFileSync(FILE_PATH, '[]', 'utf8');
        return true;
    } catch (e) {
        return false;
    }
}

module.exports = {
    obtenerHistorial,
    guardarConversacion,
    limpiarHistorial
};
