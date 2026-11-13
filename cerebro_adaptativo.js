/**
 * CEREBRO ADAPTATIVO CON CONCIENCIA CONTEXTUAL & MEMORIA HISTÓRICA
 * Elimina contradicciones entre alertas, turnos de chat y posiciones abiertas.
 * Provee al cerebro la verdad unificada:
 * 1. Qué posiciones tenemos abiertas en el Bankroll en este segundo.
 * 2. Qué le dijimos al usuario en los últimos turnos.
 * 3. Cómo ha evolucionado el partido (goles, minuto, cuota) desde la última recomendación.
 */

const { obtenerHistorial } = require('./historial');

function auditarEvolucionConversacion(nombrePartido, minutoActual, marcadorActual, statsActuales) {
    const historial = obtenerHistorial() || [];

    let partidoReferencia = nombrePartido || null;
    if (!partidoReferencia && historial.length > 0 && historial[0].partido) {
        partidoReferencia = historial[0].partido;
    }

    let posicionAbiertaEnEstePartido = null;

    // 2. Extraer turnos recientes del historial para mantener la conversación viva y coherente
    const turnosPrevios = historial
        .slice(0, 3)
        .map(h => ({
            pregunta: h.pregunta,
            partido: h.partido,
            minuto: h.minuto,
            marcador: h.marcador,
            respuesta: h.respuesta ? h.respuesta.replace(/\n+/g, ' | ').slice(0, 200) : ''
        }));

    // 3. Evaluar evolución si ya se habló de este partido antes
    let evolucionPartido = null;
    if (partidoReferencia) {
        const consultasEstePartido = historial.filter(h => 
            h.partido && h.partido.toLowerCase().includes(partidoReferencia.toLowerCase().split(' vs ')[0])
        );

        if (consultasEstePartido.length > 0) {
            const ultima = consultasEstePartido[0];
            evolucionPartido = {
                minutoAnterior: ultima.minuto,
                marcadorAnterior: ultima.marcador,
                dictamenAnterior: ultima.dictamen,
                respuestaAnterior: ultima.respuesta
            };
        }
    }

    // Construcción del informe de conciencia para Gemini
    let memoriaContextual = `🧠 CONCIENCIA Y MEMORIA OPERATIVA:\n`;

    if (abiertas.length > 0) {
        memoriaContextual += `⏳ APUESTAS ACTIVAS EN MONITOREO REAL (${abiertas.length}):\n`;
        abiertas.forEach(a => {
            memoriaContextual += `   • ${a.partidoNombre}: "${a.mercado}" @${a.cuota} (tomada en ${a.minuto} [${a.marcadorMomento}])\n`;
        });
        memoriaContextual += `-> REGLA DE NO-CONTRADICCIÓN: El usuario ya tiene estas posiciones colocadas. Si pregunta qué apostar o duda sobre estos partidos, recuérdale que ya estamos posicionados en ellas y que la orden es dejarlas correr sin meter a ganador directo 1X2.\n\n`;
    }

    if (posicionAbiertaEnEstePartido) {
        memoriaContextual += `🚨 POSICIÓN YA ACTIVA EN RADAR: Ya tenemos una jugada abierta en este partido: "${posicionAbiertaEnEstePartido.mercado}" a cuota ${posicionAbiertaEnEstePartido.cuota} (tomada en min ${posicionAbiertaEnEstePartido.minuto} con marcador ${posicionAbiertaEnEstePartido.marcadorMomento}).\n`;
        memoriaContextual += `-> REGLA DE COHERENCIA: NUNCA digas simplemente "no apostar" como si hubieras olvidado esta jugada. Explica si debemos MANTENER la posición que ya tenemos abierta, y que lo que NO debemos hacer es doblar o meter a ganador directo 1X2.\n`;
    }

    if (evolucionPartido) {
        memoriaContextual += `📊 EVOLUCIÓN EN CANCHA: En el turno anterior (${evolucionPartido.minutoAnterior}, iba ${evolucionPartido.marcadorAnterior}), dijiste: "${evolucionPartido.respuestaAnterior ? evolucionPartido.respuestaAnterior.slice(0, 120) : ''}".\n`;
        memoriaContextual += `Ahora el partido va ${minutoActual} [${marcadorActual}]. Si el equipo ya empató o anotó, explica que la jugada previa ya está haciendo su trabajo y por qué la cuota actual ya no tiene el mismo valor.\n`;
    }

    if (turnosPrevios.length > 0) {
        memoriaContextual += `💬 HILO DE CHARLA INMEDIATO:\n`;
        turnosPrevios.forEach((t, i) => {
            memoriaContextual += `   [Hace ${i + 1} turno(s)] Usuario preguntó: "${t.pregunta}" -> Tú dijiste: "${t.respuesta}"\n`;
        });
        memoriaContextual += `-> OBLIGATORIO: Mantén coherencia lógica total con estas respuestas. Si el usuario pregunta "¿entonces qué apuesto?", no digas que todo está bloqueado si ya le diste una posición o aclara exactamente por qué el mercado cambió.\n`;
    }

    return {
        esSeguimiento: !!evolucionPartido || !!posicionAbiertaEnEstePartido || turnosPrevios.length > 0,
        posicionAbierta: posicionAbiertaEnEstePartido,
        evolucion: evolucionPartido,
        turnosPrevios,
        contextoEvolucion: memoriaContextual
    };
}

module.exports = {
    auditarEvolucionConversacion
};
