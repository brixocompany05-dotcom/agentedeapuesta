const { auditarPartidoCompleto } = require('./motor_cuantico');

const t0 = Date.now();
const res = auditarPartidoCompleto({
    lambdaL: 1.55,
    lambdaV: 1.05,
    minutoActual: 44,
    marcadorActual: { local: 0, visitante: 0 },
    statsL: { totalShots: 9, shotsOnTarget: 2, wonCorners: 4, saves: 0, possessionPct: 75 },
    statsV: { totalShots: 2, shotsOnTarget: 0, wonCorners: 1, saves: 2, possessionPct: 25 },
    cuotaMercado: 1.56
});
const elapsed = Date.now() - t0;

console.log(`4 Motores ejecutados en ${elapsed}ms:`);
console.log("- Física:", res.fisica);
console.log("- Predicción 50k:", res.prediccion);
console.log("- Mercado EV:", res.mercado);
console.log("- Evitador Pérdidas:", res.seguridad);
console.log("- Modelo Avanzado:", res.modeloAvanzado);
