const { procesarConsulta, obtenerPartidosEnVivo, auditarPartidoEnProfundidad } = require('./analitica_futbol');

async function testear() {
    console.log('==================================================================');
    console.log(' 🧪 SUITE DE PRUEBAS REALES: ASERTIVIDAD Y PRECISIÓN CUANTITATIVA');
    console.log('==================================================================\n');

    const partidos = await obtenerPartidosEnVivo();
    console.log(`[INFO] Partidos cargados de ESPN: ${partidos.length}`);

    // TEST 1: Consulta general de recomendación
    console.log('\n--- PRUEBA 1: "¿Qué me recomiendas para hoy?" ---');
    const t0 = Date.now();
    const resp1 = await procesarConsulta('que me recomiendas para hoy', partidos);
    console.log(`⏱️ Tiempo: ${Date.now() - t0}ms`);
    console.log('RESPUESTA DEL AGENTE:\n', resp1);

    // TEST 2: Consulta sobre un partido programado real de hoy
    console.log('\n--- PRUEBA 2: Consulta sobre partido de hoy ---');
    const prog = partidos.filter(p => !p.esEnVivo && !p.esFinal);
    if (prog.length > 0) {
        const pTest = prog[0];
        const query = `${pTest.local.nombre} vs ${pTest.visitante.nombre}`;
        console.log(`Consultando: "${query}"`);
        const resp2 = await procesarConsulta(query, partidos);
        console.log('RESPUESTA DEL AGENTE:\n', resp2);
    }

    // TEST 3: Consulta sobre si habrá goles
    console.log('\n--- PRUEBA 3: "¿Habrá gol?" sobre un partido simulado en vivo (1-1, min 65\') ---');
    const mockPartido = {
        id: 'mock_1',
        ligaId: 'esp.1',
        ligaNombre: 'LaLiga (España)',
        local: { nombre: 'Real Madrid', goles: 1, rojas: 0 },
        visitante: { nombre: 'Sevilla', goles: 1, rojas: 0 },
        estado: '65\'',
        esEnVivo: true,
        esFinal: false
    };
    const resp3 = await procesarConsulta('habra gol en Real Madrid vs Sevilla?', [mockPartido, ...partidos]);
    console.log('RESPUESTA DEL AGENTE:\n', resp3);

    console.log('\n==================================================================');
    console.log(' ✅ PRUEBAS FINALIZADAS');
    console.log('==================================================================');
    process.exit(0);
}

testear().catch(e => {
    console.error('Error en pruebas:', e);
    process.exit(1);
});
