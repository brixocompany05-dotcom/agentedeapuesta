/**
 * VERIFICACIÓN HONESTA DEL LLM · `node ia/test_llm.js [--probar]`
 *
 * Por defecto hace una comprobación REAL de conexión y autenticación con
 * GET /v1/models del proveedor activo (NVIDIA NIM): petición HTTP auténtica, clave real,
 * y CERO tokens de inferencia (no se envía ningún prompt).
 *
 * Con --probar: hace UNA sola llamada de inferencia (la disparás vos) y
 * muestra el resultado VERDADERO, incluido el error si lo hay. Nunca simula.
 */
const L = require('./llm_cliente');

(async () => {
    const d = L.diagnostico();
    console.log('\n===== CONFIGURACIÓN VERIFICADA =====');
    console.log(JSON.stringify(d, null, 2));

    console.log('\n===== COMPROBACIÓN REAL DE CONEXIÓN (0 tokens) =====');
    const v = await L.verificarConexion();
    console.log(JSON.stringify(v, null, 2));
    if (v.modelosDisponibles) console.log('\nModelos que expone la cuenta:\n  ' + v.modelosDisponibles.join('\n  '));

    if (d.ultimoError) {
        console.log('\n⚠️  ÚLTIMO ERROR DEL PROVEEDOR:');
        console.log(JSON.stringify(d.ultimoError, null, 2));
    }

    console.log('\n===== FILTRO DE TEMA (local, 0 tokens) =====');
    for (const t of ['¿qué me recomiendas apostar hoy?', '¿cuál es el clima de mañana?', '/radar', 'háblame de política']) {
        console.log(`  "${t}" -> ${L.esDelTema(t) ? 'SÍ (permitido)' : 'NO (bloqueado, 0 tokens)'}`);
    }

    // Muestra el payload EXACTO que se enviaría, SIN enviarlo (0 tokens).
    const payload = L.construirPayload('¿Hay ventaja demostrada?');
    console.log('\n===== PAYLOAD CANÓNICO QUE SE ENVIARÍA (sin enviar, 0 tokens) =====');
    console.log(JSON.stringify({
        model: payload.model,
        reasoning_effort: payload.reasoning_effort,
        max_completion_tokens: payload.max_completion_tokens,
        stream: payload.stream,
        temperature: payload.temperature ?? '(no enviada)',
        roles: payload.messages.map(m => m.role),
        campos: Object.keys(payload)
    }, null, 2));

    if (!process.argv.includes('--probar')) {
        console.log('\nNo se ha hecho NINGUNA llamada de inferencia (0 tokens).');
        console.log('Para UNA llamada real ejecutá: node ia/test_llm.js --probar');
        return;
    }
    if (!d.listo) {
        console.log('\n❌ NO SE PUEDE PROBAR: configuración incompleta. No se simula nada.');
        return;
    }
    console.log('\nRealizando UNA llamada de inferencia real...');
    const r = await L.responder('Estado del sistema: ¿hay ventaja demostrada? Responde solo con las cifras medidas.');
    console.log('\n===== RESULTADO REAL =====');
    console.log(JSON.stringify(r, null, 2));
})();
