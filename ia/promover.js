/** `node ia/promover.js` — promueve candidato -> activos SOLO si el gate lo aprueba. */
const PARAM = require('./parametros');
const r = PARAM.promover();
console.log(r.promovido ? `✅ PROMOVIDO: ${r.motivo}` : `❌ NO PROMOVIDO: ${r.motivo}`);
if (!r.promovido) {
    console.log('   El gate NO bloquea automáticamente: el agente queda en modo experimental.');
    console.log('   NO uses dinero real hasta que el gate pase y exista muestra cerrada suficiente.');
}
