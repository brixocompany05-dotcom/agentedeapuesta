const quant = require('./motor_cuantico');

console.log("Probando Motor Cuántico...");

// Simular Villarreal vs Getafe al HT (0-0)
const statsL = { totalShots: 9, shotsOnTarget: 2, wonCorners: 4, saves: 0, possessionPct: 75.4 };
const statsV = { totalShots: 2, shotsOnTarget: 0, wonCorners: 1, saves: 2, possessionPct: 24.6 };

const t0 = Date.now();
const monteCarlo = quant.ejecutarMonteCarlo(1.55, 1.05, 45, { local: 0, visitante: 0 }, 10000);
const elapsed = Date.now() - t0;

const fieldTilt = quant.calcularFieldTilt(statsL, statsV);
const fatiga = quant.calcularBiomecanicaFatiga(45);
const inminencia = quant.calcularInminenciaGol(statsL, statsV, 45);
const evKelly = quant.calcularEVYKelly(monteCarlo.probLocal, 1.85);

console.log(`Monte Carlo 10k ejecutado en ${elapsed}ms:`, monteCarlo);
console.log("Field Tilt:", fieldTilt);
console.log("Fatiga Biomecánica:", fatiga);
console.log("Inminencia de Gol:", inminencia);
console.log("EV & Kelly:", evKelly);
