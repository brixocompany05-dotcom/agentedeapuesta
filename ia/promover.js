/** `node ia/promover.js` — promueve candidato -> activos SOLO si el gate lo aprueba. */
const PARAM = require('./parametros');
const r = PARAM.promover();
console.log(r.promovido ? `✅ PROMOVIDO: ${r.motivo}` : `❌ NO PROMOVIDO: ${r.motivo}`);
if (!r.promovido) {
    console.log('   El agente en vivo NO recomendará apuestas (modo sin edge).');
    console.log('   Esto es intencional: un sistema honesto debe poder abstenerse.');
}
