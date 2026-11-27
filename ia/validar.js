/**
 * GATE DE VALIDACIÓN (solo lectura) · `node ia/validar.js`
 * No reentrena: evalúa el último informe contra el benchmark innegociable.
 * Imprime PASS/FAIL y deja `umbral_aceptacion.json` auditable.
 */
const U = require('./util');
const { RUTAS, UMBRAL } = require('./config');
const PARAM = require('./parametros');

function ejecutar() {
    const informe = U.leerJSON(RUTAS.informe, null);
    const cand = PARAM.leerCandidato();
    const act = PARAM.leerActivos();
    const m = informe?.metricas || cand.metricas || {};

    const reglas = [
        { nombre: 'n >= minimo', valor: m.n, ok: Number.isFinite(m.n) && m.n >= UMBRAL.nMinimo, esperado: `>= ${UMBRAL.nMinimo}` },
        { nombre: 'log-loss modelo < Pinnacle cierre', valor: m.logLossModelo,
          ok: Number.isFinite(m.logLossModelo) && Number.isFinite(m.logLossPinnacle) &&
              m.logLossModelo < m.logLossPinnacle + UMBRAL.margenMejoraMinimo,
          esperado: `< ${m.logLossPinnacle?.toFixed(4) ?? UMBRAL.logLossPinnacleCierre}` },
        { nombre: 'IC95(yield) no negativo', valor: Array.isArray(m.yieldIC95) ? m.yieldIC95[0] : null,
          ok: Array.isArray(m.yieldIC95) && Number.isFinite(m.yieldIC95[0]) && m.yieldIC95[0] >= UMBRAL.yieldIC95Minimo,
          esperado: `>= ${UMBRAL.yieldIC95Minimo}%` }
    ];
    const pasado = reglas.every(r => r.ok);

    const salida = {
        evaluadoEn: new Date().toISOString(),
        benchmark: UMBRAL,
        informeGeneradoEn: informe?.generadoEn || null,
        metricas: {
            n: m.n ?? null,
            logLossDixonColes: m.logLossDixonColes ?? null,
            logLossModelo: m.logLossModelo ?? null,
            logLossPinnacle: m.logLossPinnacle ?? null,
            logLossApertura: m.logLossApertura ?? null,
            brierModelo: m.brierModelo ?? null,
            brierPinnacle: m.brierPinnacle ?? null,
            apuestas: m.apuestas ?? null,
            aciertoPct: m.aciertoPct ?? null,
            yieldPct: m.yieldPct ?? null,
            yieldIC95: m.yieldIC95 ?? null
        },
        reglas, pasado,
        motivo: pasado ? 'Modelo con ventaja demostrada' : reglas.filter(r => !r.ok).map(r => r.nombre).join(' | '),
        activosAprobados: !!act.aprobado,
        detalleFolds: m.detalleFolds || []
    };
    U.escribirJSON(RUTAS.umbral, salida);

    console.log('\n===== GATE DE ACEPTACIÓN · Agente Deportivo =====');
    console.log(`Informe: ${salida.informeGeneradoEn || 'SIN INFORME (ejecuta node ia/entrenar.js)'}`);
    console.log(`Benchmark: log-loss cierre Pinnacle = ${UMBRAL.logLossPinnacleCierre} | n >= ${UMBRAL.nMinimo} | IC95(yield) >= ${UMBRAL.yieldIC95Minimo}%`);
    console.log('---------------------------------------------------------------');
    const fmt = v => Number.isFinite(v) ? (typeof v === 'number' ? v.toFixed(4) : String(v)) : 'n/d';
    console.log(`  Dixon-Coles (MLE)      : ${fmt(salida.metricas.logLossDixonColes)}`);
    console.log(`  Modelo final           : ${fmt(salida.metricas.logLossModelo)}`);
    console.log(`  Pinnacle CIERRE (ref)  : ${fmt(salida.metricas.logLossPinnacle)}`);
    console.log(`  Cuotas APERTURA        : ${fmt(salida.metricas.logLossApertura)}`);
    console.log(`  Brier modelo / ref     : ${fmt(salida.metricas.brierModelo)} / ${fmt(salida.metricas.brierPinnacle)}`);
    console.log(`  Apuestas / acierto     : ${salida.metricas.apuestas ?? 'n/d'} / ${salida.metricas.aciertoPct ?? 'n/d'}%`);
    console.log(`  Yield                  : ${fmt(salida.metricas.yieldPct)}%  IC95 [${(salida.metricas.yieldIC95 || []).join(', ')}]`);
    console.log('---------------------------------------------------------------');
    for (const r of reglas) console.log(`  ${r.ok ? '✅' : '❌'} ${r.nombre}: ${fmt(r.valor)} (requerido ${r.esperado})`);
    console.log(`\n  RESULTADO: ${pasado ? '✅ PASS — modelo promovible' : '❌ FAIL — sin edge demostrado; operar solo en paper/experimental'}`);
    console.log(`  Motivo: ${salida.motivo}`);
    console.log(`  Modelo activo aprobado: ${salida.activosAprobados ? 'SÍ' : 'NO'}`);
    console.log(`  Auditoría: ${RUTAS.umbral}\n`);
    return salida;
}

if (require.main === module) ejecutar();
module.exports = { ejecutar };
