/**
 * DIAGNÓSTICO DEL FEED DE CUOTAS REALES · `node ia/test_odds.js`
 *
 * Hace UNA consulta real a ESPN, extrae los precios con ia/odds_feed.js y
 * muestra exactamente qué se obtiene. NO escribe en la BD ni gasta tokens.
 * Sirve para auditar que no se inventa ningún precio.
 */
const { obtenerEstadisticasEnVivo } = require('../analitica_futbol');
const ODDS = require('./odds_feed');

(async () => {
    const eventos = [
        { liga: 'eng.1', id: '401879244', nombre: 'Brentford at Brighton' },
        { liga: 'esp.1', id: '401882814', nombre: 'Real Betis at Elche' }
    ];
    for (const e of eventos) {
        console.log(`\n===== ${e.liga} · ${e.nombre} (${e.id}) =====`);
        try {
            const v = await obtenerEstadisticasEnVivo(e.liga, e.id);
            const c = v?.cuotasMercado;
            if (!c) { console.log('  Sin cuotas en el feed de ESPN para este evento.'); continue; }
            console.log('  proveedor:', c.proveedor, '| todos:', (c.proveedores || []).join(', '));
            console.log('  1X2 REAL (decimal)   :', c.cuotaDecimalLocal, '/', c.cuotaDecimalEmpate, '/', c.cuotaDecimalVisita);
            console.log('  LÍNEA real de goles  :', c.lineaTotales, '(esto NO es un precio)');
            console.log('  Over/Under de ESA línea:', c.cuotaDecimalOver, '/', c.cuotaDecimalUnder);
            console.log('  Alias por línea      : 2.5 ->', c.cuotaDecimalOver25, '/', c.cuotaDecimalUnder25,
                        '| 3.5 ->', c.cuotaDecimalOver35, '/', c.cuotaDecimalUnder35);
            console.log('  Derivados de 1X2 real:', c.cuotaDecimal1X, '/', c.cuotaDecimalX2, '/', c.cuotaDecimalDnbLocal, '/', c.cuotaDecimalDnbVisita);
            console.log('  Apertura -> cierre   :', JSON.stringify(c.apertura), '->', JSON.stringify(c.cierre));
            console.log('  Movimiento (pp)      :', JSON.stringify(c.movimientoPp));
            console.log('  Completo 1X2 / totales:', c.completo1X2, '/', c.completosTotales);
            console.log('  ¿Precio EN VIVO verificado?:', c.esPrecioEnVivoVerificado);
            console.log('  Campos NO inventados :', {
                underUnder: c.underUnder ?? '(ausente)',
                btts: c.btts ?? '(ausente)',
                overUnderNext: c.overUnderNext ?? '(ausente)'
            });
            console.log('  Nota:', c.nota);
        } catch (err) {
            console.log('  Error no bloqueante:', err.message);
        }
    }
    console.log('\n===== CONVERSIÓN AMERICANO -> DECIMAL =====');
    for (const x of ['-125', '+320', 290, '-145', 120, 'o2.5', null])
        console.log(`  ${String(x).padStart(6)} -> ${ODDS.desdeAmericano(x)}`);
    console.log('\n0 tokens de LLM consumidos. Solo lectura de ESPN.');
})();
