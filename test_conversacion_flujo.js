const { procesarConsulta, obtenerPartidosEnVivo } = require('./analitica_futbol');

async function testConversacion() {
    console.log('Cargando partidos de hoy...');
    const list = await obtenerPartidosEnVivo();
    console.log('Partidos cargados:', list.length);

    console.log('\n--- PASO 1: "que me recomiendas para hoy" ---');
    const r1 = await procesarConsulta('que me recomiendas para hoy', list);
    console.log('RESPUESTA 1:\n', r1);

    console.log('\n--- PASO 2: "A que hora juega ese partido ?" ---');
    const r2 = await procesarConsulta('A que hora juega ese partido ?', list);
    console.log('RESPUESTA 2:\n', r2);

    console.log('\n--- PASO 3: "dame datos" ---');
    const r3 = await procesarConsulta('dame datos', list);
    console.log('RESPUESTA 3:\n', r3);

    console.log('\n--- PASO 4: "que partido" ---');
    const r4 = await procesarConsulta('que partido', list);
    console.log('RESPUESTA 4:\n', r4);
    
    process.exit(0);
}

testConversacion().catch(e => {
    console.error('Error:', e);
    process.exit(1);
});
