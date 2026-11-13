/**
 * PUNTO DE ENTRADA PRINCIPAL - AGENTE DEPORTIVO QUANT (TELEGRAM AUTÓNOMO)
 * Inicia el Centinela 24/7 con Suite Cuántica Integral y Bot de Telegram Bidireccional.
 */

if (process.argv.includes('--cli')) {
    require('./analitica_futbol.js');
} else {
    require('./centinela_quant.js').iniciarCentinela();
}
