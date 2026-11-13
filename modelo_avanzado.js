/**
 * MODELO AVANZADO DE PREDICCIÓN DEPORTIVA
 *
 * Mejoras sobre el motor clásico:
 * 1. Ratings de ataque/defensa con localía y promedio de liga (calibrado por liga).
 * 2. Ajuste en vivo por tiros al arco, córners, posesión, tarjetas rojas y minutos.
 * 3. Poisson con tasa dependiente del tiempo + Dixon-Coles exacto (matriz de marcadores).
 * 4. Cálculo de_edge real vs probabilidad implícita del mercado.
 * 5. Regla estricta: solo apuesta si hay ventaja esperada significativa.
 * 6. Kelly fraccionado con tope de riesgo.
 */

const { obtenerCalibracionLiga } = require('./base_datos_quant');
const { predecirLambdas, tieneRatingsSuficientes } = require('./ratings_engine');

// RHO por defecto SÓLO como fallback de compatibilidad. En producción se usa
// el rho ESTIMADO por MLE para la liga (ver obtenerRhoEstimado más abajo).
const RHO_DIXON_COLES = -0.11;
const MAX_GOLS = 10;

/** Parámetros de liga estimados de datos reales (MLE + re-estimación en vivo). */
function obtenerEstimados(ligaId) {
    if (!ligaId) return null;
    try { return require('./ia/parametros').obtenerCalibracionEstimada(ligaId); }
    catch (e) { return null; }
}
function obtenerRhoEstimado(ligaId) {
    try {
        const d = require('./ia/auto_alimentacion').obtenerCalibracionDinamica(ligaId);
        if (d && Number.isFinite(d.rho)) return d.rho;
    } catch (e) {}
    const e = obtenerEstimados(ligaId);
    return e && Number.isFinite(e.rho) ? e.rho : null;
}

// ------------------------------------------------------------ UTILIDADES POISSON
function poissonPMF(lambda, maxGols = MAX_GOLS) {
    const pmf = [Math.exp(-lambda)];
    for (let k = 1; k <= maxGols; k++) {
        pmf.push(pmf[k - 1] * lambda / k);
    }
    return pmf;
}

function tauDixonColes(x, y, lambda, mu, rho = RHO_DIXON_COLES) {
    const r = Number.isFinite(rho) ? Math.min(Math.max(rho, -0.30), 0.30) : RHO_DIXON_COLES;
    if (x === 0 && y === 0) return Math.max(1 - (lambda * mu * r), 0.1);
    if (x === 1 && y === 0) return Math.max(1 + (mu * r), 0.1);
    if (x === 0 && y === 1) return Math.max(1 + (lambda * r), 0.1);
    if (x === 1 && y === 1) return Math.max(1 - r, 0.1);
    return 1.0;
}

// Factor de intensidad por tramo (hazard rate del fútbol)
function factorIntensidadMinuto(minuto) {
    if (minuto <= 15) return 0.84;
    if (minuto <= 35) return 0.96;
    if (minuto <= 45) return 1.18;
    if (minuto <= 60) return 0.95;
    if (minuto <= 75) return 1.08;
    return 1.28;
}

function factorMedioRemanente(minutoActual) {
    const min = Math.min(Math.max(Number(minutoActual) || 0, 0), 90);
    if (min >= 90) return 1.0;
    let suma = 0;
    let n = 0;
    for (let m = min; m < 90; m += 2) {
        suma += factorIntensidadMinuto(m + 1);
        n++;
    }
    return n > 0 ? suma / n : 1.0;
}

// ------------------------------------------------------------ RATINGS Y LAMBDAS
function calcularRatings(tablaLocal, tablaVisita, promedioGolesLiga = 2.5) {
    if (!tablaLocal || !tablaVisita) return null;

    const pjL = Math.max(Number(tablaLocal.pj) || 1, 1);
    const pjV = Math.max(Number(tablaVisita.pj) || 1, 1);
    const gfL = Number(tablaLocal.gf) || 0;
    const gcL = Number(tablaLocal.gc) || 0;
    const gfV = Number(tablaVisita.gf) || 0;
    const gcV = Number(tablaVisita.gc) || 0;

    const avgGfL = gfL / pjL;
    const avgGcL = gcL / pjL;
    const avgGfV = gfV / pjV;
    const avgGcV = gcV / pjV;

    // Ratings relativos al promedio de liga (por equipo)
    const avgGolesLiga = Math.max(promedioGolesLiga / 2, 0.5);
    const attackL = avgGfL / avgGolesLiga;
    const defenseL = avgGcL / avgGolesLiga;
    const attackV = avgGfV / avgGolesLiga;
    const defenseV = avgGcV / avgGolesLiga;

    // Localía histórica ~1.15 goles de ventaja para el equipo local
    const homeAdvantage = 1.15;

    const lambdaL = Math.max(avgGolesLiga * attackL * defenseV * homeAdvantage, 0.25);
    const lambdaV = Math.max(avgGolesLiga * attackV * defenseL, 0.25);

    return { lambdaL, lambdaV, attackL, defenseL, attackV, defenseV, avgGfL, avgGcL, avgGfV, avgGcV };
}

// ------------------------------------------------------------ AJUSTE EN VIVO
function ajusteEnVivo(statsL, statsV, minutoActual, lambdaBaseL, lambdaBaseV, rojasL = 0, rojasV = 0) {
    const min = Math.min(Math.max(Number(minutoActual) || 0, 0), 90);
    const sL = statsL || {};
    const sV = statsV || {};

    const sOnTargetL = Number(sL.shotsOnTarget || 0);
    const sOnTargetV = Number(sV.shotsOnTarget || 0);
    const totalShotsL = Number(sL.totalShots || 0);
    const totalShotsV = Number(sV.totalShots || 0);
    const cornersL = Number(sL.wonCorners || 0);
    const cornersV = Number(sV.wonCorners || 0);
    const posL = Number(sL.possessionPct || 50);
    const posV = Number(sV.possessionPct || 50);

    // xG en vivo acumulado (proxy con volumen y calidad de llegadas)
    const xGL = (sOnTargetL * 0.19) + (Math.max(totalShotsL - sOnTargetL, 0) * 0.05) + (cornersL * 0.035);
    const xGV = (sOnTargetV * 0.19) + (Math.max(totalShotsV - sOnTargetV, 0) * 0.05) + (cornersV * 0.035);

    // xG esperado a ese minuto según el modelo base
    const xGEsL = Math.max((min / 90) * lambdaBaseL, 0.15);
    const xGEsV = Math.max((min / 90) * lambdaBaseV, 0.15);

    let multL = 1.0;
    let multV = 1.0;

    if (min >= 10 && (totalShotsL + totalShotsV + cornersL + cornersV) > 0) {
        const ratioL = xGL / xGEsL;
        const ratioV = xGV / xGEsV;
        const pesoCancha = Math.min(min / 55, 0.70);
        multL = (1 - pesoCancha) * 1.0 + pesoCancha * Math.min(Math.max(ratioL, 0.45), 1.85);
        multV = (1 - pesoCancha) * 1.0 + pesoCancha * Math.min(Math.max(ratioV, 0.45), 1.85);
    }

    // Posesión estéril: mucho toque sin remates al arco
    if (min >= 28 && posL >= 60 && sOnTargetL <= 1) multL *= 0.80;
    if (min >= 28 && posV >= 60 && sOnTargetV <= 1) multV *= 0.80;

    // Tarjetas rojas
    const rL = Number(rojasL || sL.redCards || 0);
    const rV = Number(rojasV || sV.redCards || 0);
    if (rL > rV) {
        const dif = rL - rV;
        multL *= Math.pow(0.65, dif);
        multV *= Math.pow(1.30, dif);
    } else if (rV > rL) {
        const dif = rV - rL;
        multV *= Math.pow(0.65, dif);
        multL *= Math.pow(1.30, dif);
    }

    return {
        lambdaVivoL: Math.max(lambdaBaseL * multL, 0.20),
        lambdaVivoV: Math.max(lambdaBaseV * multV, 0.20),
        multL: +multL.toFixed(2),
        multV: +multV.toFixed(2),
        xGL: +xGL.toFixed(2),
        xGV: +xGV.toFixed(2)
    };
}

// ------------------------------------------------------------ DIXON-COLES EXACTO
function calcularProbabilidadesDixonColes(lambdaL, lambdaV, g0L, g0V, minutoActual, rho = null) {
    const min = Math.min(Math.max(Number(minutoActual) || 0, 0), 90);
    const minRestantes = Math.max(90 - min, 0);
    const factorRem = factorMedioRemanente(min);

    // Lambda restante para lo que queda de partido
    const lambdaRemL = Math.max((lambdaL * minRestantes / 90) * factorRem, 0.05);
    const lambdaRemV = Math.max((lambdaV * minRestantes / 90) * factorRem, 0.05);

    const pmfL = poissonPMF(lambdaRemL);
    const pmfV = poissonPMF(lambdaRemV);

    let pL = 0, pE = 0, pV = 0;
    let over15 = 0, over25 = 0, over35 = 0, btts = 0;
    let golesNuevos = 0, dosGolesNuevos = 0;
    const marcadores = {};
    let pesoTotal = 0;

    for (let i = 0; i <= MAX_GOLS; i++) {
        for (let j = 0; j <= MAX_GOLS; j++) {
            const gL = g0L + i;
            const gV = g0V + j;
            let p = pmfL[i] * pmfV[j];
            p *= tauDixonColes(gL, gV, lambdaL, lambdaV, rho);
            p = Math.max(p, 0);
            pesoTotal += p;

            if (gL > gV) pL += p;
            else if (gL === gV) pE += p;
            else pV += p;

            const tot = gL + gV;
            if (tot > 1.5) over15 += p;
            if (tot > 2.5) over25 += p;
            if (tot > 3.5) over35 += p;
            if (gL > 0 && gV > 0) btts += p;

            const nuevos = tot - (g0L + g0V);
            if (nuevos >= 1) golesNuevos += p;
            if (nuevos >= 2) dosGolesNuevos += p;

            const k = `${gL}-${gV}`;
            marcadores[k] = (marcadores[k] || 0) + p;
        }
    }

    const div = Math.max(pesoTotal, 1e-9);
    let topMarcador = `${g0L}-${g0V}`, maxC = 0;
    for (const [m, c] of Object.entries(marcadores)) {
        if (c > maxC) { maxC = c; topMarcador = m; }
    }

    return {
        probLocal: +(pL / div * 100).toFixed(1),
        probEmpate: +(pE / div * 100).toFixed(1),
        probVisita: +(pV / div * 100).toFixed(1),
        prob1X: +((pL + pE) / div * 100).toFixed(1),
        probX2: +((pV + pE) / div * 100).toFixed(1),
        probDnbLocal: +(pL / Math.max(pL + pV, 0.01) * 100).toFixed(1),
        probDnbVisita: +(pV / Math.max(pL + pV, 0.01) * 100).toFixed(1),
        probOver15: +(over15 / div * 100).toFixed(1),
        probOver25: +(over25 / div * 100).toFixed(1),
        probUnder25: +(100 - (over25 / div * 100)).toFixed(1),
        probOver35: +(over35 / div * 100).toFixed(1),
        probUnder35: +(100 - (over35 / div * 100)).toFixed(1),
        probBtts: +(btts / div * 100).toFixed(1),
        probNoBtts: +(100 - (btts / div * 100)).toFixed(1),
        probAlMenosUnGolMas: +(golesNuevos / div * 100).toFixed(1),
        probAlMenosDosGolesMas: +(dosGolesNuevos / div * 100).toFixed(1),
        probSinMasGoles: +(100 - (golesNuevos / div * 100)).toFixed(1),
        marcadorMasProbable: topMarcador,
        probMarcadorTop: +(maxC / div * 100).toFixed(1),
        lambdaRemL: +lambdaRemL.toFixed(2),
        lambdaRemV: +lambdaRemV.toFixed(2)
    };
}

// ------------------------------------------------------------ EDGE Y VALOR
function calcularEV(probRealPct, cuota, probPushPct = 0) {
    const pWin = Math.min(Math.max((Number(probRealPct) || 0) / 100, 0.01), 0.99);
    const pPush = Math.min(Math.max((Number(probPushPct) || 0) / 100, 0), 0.98 - pWin);
    const pLoss = Math.max(1 - pWin - pPush, 0.01);
    const c = Number(cuota);
    // Sin cuota REAL no se calcula EV; antes se sustituía por 1.50 inventado.
    if (!Number.isFinite(c) || c <= 1.01)
        return { ev: 0, edge: 0, probEfectiva: +(pWin * 100).toFixed(1), kelly: 0 };

    const ev = +(((pWin * (c - 1)) - pLoss) * 100).toFixed(2);
    // HONESTIDAD: probabilidad de acierto sobre TODOS los resultados (incluido
    // el empate/push). Antes se excluía el push y se inflaba el porcentaje.
    const probEfectivaPct = pWin;
    const edge = +((probEfectivaPct - (1 / c)) * 100).toFixed(2);
    const probEfectiva = +(probEfectivaPct * 100).toFixed(1);

    const b = Math.max(c - 1, 0.01);
    let kelly = ((b * pWin) - pLoss) / b;
    if (kelly < 0 || !isFinite(kelly)) kelly = 0;

    return { ev, edge, probEfectiva, kelly: +kelly.toFixed(4) };
}

function construirMercadosAvanzados(pred, cuotasMercado, nombreLocal, nombreVisita, minutoActual, golesActuales) {
    // ANTIMAQUILLAJE: SOLO precios REALES. Antes se usaba `overUnder` (la
    // LÍNEA de goles, ej. 2.5) como si fuera una cuota decimal, y campos que
    // no existen en el feed (`underUnder`, `btts`, `overUnderNext`).
    const num = v => (Number.isFinite(Number(v)) && Number(v) > 1.01) ? Number(v) : null;
    const cuotaL = num(cuotasMercado?.cuotaDecimalLocal);
    const cuotaV = num(cuotasMercado?.cuotaDecimalVisita);
    const cuotaE = num(cuotasMercado?.cuotaDecimalEmpate);
    const cO25 = num(cuotasMercado?.cuotaDecimalOver25);
    const cU25 = num(cuotasMercado?.cuotaDecimalUnder25);
    const cO35 = num(cuotasMercado?.cuotaDecimalOver35);
    const cU35 = num(cuotasMercado?.cuotaDecimalUnder35);
    const lineaTotales = cuotasMercado?.lineaTotales ?? null;
    const c1X = num(cuotasMercado?.cuotaDecimal1X);
    const cX2 = num(cuotasMercado?.cuotaDecimalX2);
    const cDNBL = num(cuotasMercado?.cuotaDecimalDnbLocal);
    const cDNBV = num(cuotasMercado?.cuotaDecimalDnbVisita);

    const mercados = [];
    const add = (nombre, tipo, probRealPct, cuota, probPushPct = 0) => {
        if (!cuota || cuota <= 1.01) return;   // sin precio real -> NO se evalúa
        const { ev, edge, probEfectiva, kelly } = calcularEV(probRealPct, cuota, probPushPct);
        mercados.push({
            nombre, tipo, probPct: probEfectiva, probBrutaWinPct: probRealPct,
            probPushPct: probPushPct, cuota, cuotaEsReal: true,
            evPct: ev, edgePct: edge, kelly,
            tieneValor: ev >= 0 && edge >= 0
        });
    };

    // 1X2 (precios reales del corredor)
    add(`${nombreLocal} (Ganador Directo 1X2)`, '1X2', pred.probLocal, cuotaL);
    add(`${nombreVisita} (Ganador Directo 1X2)`, '1X2', pred.probVisita, cuotaV);
    add(`Empate (1X2)`, '1X2', pred.probEmpate, cuotaE);

    // Derivados algebraicamente de 1X2 real (mismas fórmulas del backtest)
    add(`${nombreLocal} o Empate (Doble Oportunidad 1X)`, 'DOBLE_OPORTUNIDAD', pred.prob1X, c1X);
    add(`${nombreVisita} o Empate (Doble Oportunidad X2)`, 'DOBLE_OPORTUNIDAD', pred.probX2, cX2);
    add(`${nombreLocal} (Apuesta Sin Empate - DNB)`, 'DNB', pred.probLocal, cDNBL, pred.probEmpate);
    add(`${nombreVisita} (Apuesta Sin Empate - DNB)`, 'DNB', pred.probVisita, cDNBV, pred.probEmpate);

    // Totales: el precio va con su LÍNEA REAL. Si ESPN cotiza 3.5, se usa
    // probOver35/probUnder35, NO las de 2.5.
    if (cO25) add(`Más de 2.5 Goles`, 'TOTALES', pred.probOver25, cO25);
    if (cU25) add(`Menos de 2.5 Goles`, 'TOTALES', pred.probUnder25, cU25);
    if (cO35) add(`Más de 3.5 Goles`, 'TOTALES', pred.probOver35, cO35);
    if (cU35) add(`Menos de 3.5 Goles`, 'TOTALES', pred.probUnder35, cU35);

    // NO se añaden Over 1.5, Under 3.5, BTTS ni líneas de gol dinámicas:
    // ESPN no entrega precio para ellos y no se va a fabricar uno.

    const precioEnVivoVerificado = cuotasMercado?.esPrecioEnVivoVerificado === true;
    if (Number(minutoActual) > 0 && !precioEnVivoVerificado) {
        for (const m of mercados) {
            m.precioEsPreMatch = true;
            m.evNoValidoInPlay = true;
            m.advertencia = 'Precio de apertura/cierre, NO en-vivo: el EV no es una señal in-play válida.';
        }
    }
    return mercados;
}

// ------------------------------------------------------------ REGLA DE APUESTA
function elegirRecomendacion(mercados, { edgeMinimo = 5.0, evMinimo = 5.0, probMinima = 55.0, cuotaMinima = 1.50 } = {}) {
    const aptos = mercados.filter(m =>
        m.tieneValor &&
        !m.evNoValidoInPlay &&      // nunca recomendar EV calculado con precio pre-partido en vivo
        m.edgePct >= edgeMinimo &&
        m.evPct >= evMinimo &&
        m.probPct >= probMinima &&
        m.cuota >= cuotaMinima
    );

    if (aptos.length === 0) return null;

    // Score compuesto: edge + EV + probabilidad de acierto
    aptos.sort((a, b) => {
        const scoreA = a.edgePct * 1.5 + a.evPct * 1.2 + a.probPct * 0.8 + a.cuota * 6;
        const scoreB = b.edgePct * 1.5 + b.evPct * 1.2 + b.probPct * 0.8 + b.cuota * 6;
        return scoreB - scoreA;
    });

    const mejor = aptos[0];

    // ANTIMAQUILLAJE: se elimina `confianza = round(edge*10)`, que era un
    // porcentaje inventado sin calibración. La probabilidad del mercado ya es
    // el dato honesto; la fiabilidad del modelo se mide con log-loss/Brier
    // en ia/informe_validacion.json, no con un número por predicción.
    return {
        mercado: mejor.nombre,
        tipo: mejor.tipo,
        cuota: mejor.cuota,
        probPct: mejor.probPct,
        evPct: mejor.evPct,
        edgePct: mejor.edgePct,
        kelly: mejor.kelly,
        confianza: null,
        confianzaEliminada: 'edge*10 era un porcentaje inventado; usar log-loss/Brier del informe',
        motivo: `Ventaja esperada del ${mejor.edgePct}% sobre la probabilidad implícita del mercado.`
    };
}

// ------------------------------------------------------------ MODELO COMPLETO
function calcularModeloAvanzado({
    lambdaL, lambdaV,
    minutoActual, estadoTexto = "", marcadorActual,
    statsL, statsV,
    rojasLocal = 0, rojasVisita = 0,
    cuotaMercado, cuotasMercado = null,
    nombreLocal = "Local", nombreVisita = "Visitante",
    ligaId = null,
    tablaLocal = null, tablaVisita = null
}) {
    const min = Math.min(Math.max(Number(minutoActual) || 0, 0), 90);
    const marc = marcadorActual || { local: 0, visitante: 0 };
    const g0L = Number(marc.local) || 0;
    const g0V = Number(marc.visitante) || 0;

    // 1. Calibración por liga: PRIORIDAD a parámetros ESTIMADOS de datos reales.
    //    Orden: re-estimación en vivo (MLE con resultados reales) > MLE del
    //    entrenamiento > fila histórica de la BD > defaults de compatibilidad.
    let calibracion = null;
    let estimados = obtenerEstimados(ligaId);
    if (ligaId) {
        try { calibracion = obtenerCalibracionLiga(ligaId); } catch (e) { calibracion = null; }
        try {
            const din = require('./ia/auto_alimentacion').obtenerCalibracionDinamica(ligaId);
            if (din) calibracion = { ...(calibracion || {}), ...din };
            else if (estimados) calibracion = { ...(calibracion || {}), ...estimados };
        } catch (e) {
            if (estimados) calibracion = { ...(calibracion || {}), ...estimados };
        }
    }
    const promedioGolesLiga = Number(calibracion?.promedio_goles) || 2.45;
    const factorLocalLiga = Number(calibracion?.factor_local) || 1.15;
    const rhoLiga = obtenerRhoEstimado(ligaId);

    // 2. Ratings de ataque/defensa si hay tabla
    const ratings = calcularRatings(tablaLocal, tablaVisita, promedioGolesLiga);
    let lambdaBaseL = ratings ? ratings.lambdaL : (Number(lambdaL) || 1.25);
    let lambdaBaseV = ratings ? ratings.lambdaV : (Number(lambdaV) || 1.25);

    // Ajuste por factor local calibrado
    if (ratings) {
        lambdaBaseL = Math.max(lambdaBaseL * (factorLocalLiga / 1.15), 0.25);
        lambdaBaseV = Math.max(lambdaBaseV, 0.25);
    }

    // 2.5. Ratings online (si hay suficientes partidos)
    let ratingsOnline = null;
    if (ligaId && nombreLocal && nombreVisita &&
        tieneRatingsSuficientes(ligaId, nombreLocal) &&
        tieneRatingsSuficientes(ligaId, nombreVisita)) {
        const r = predecirLambdas(ligaId, nombreLocal, nombreVisita);
        lambdaBaseL = +r.lambdaL.toFixed(2);
        lambdaBaseV = +r.lambdaV.toFixed(2);
        ratingsOnline = r;
    }

    // 3. Ajuste en vivo
    const vivo = ajusteEnVivo(statsL, statsV, min, lambdaBaseL, lambdaBaseV, rojasLocal, rojasVisita);
    const lambdaFinalL = +vivo.lambdaVivoL.toFixed(2);
    const lambdaFinalV = +vivo.lambdaVivoV.toFixed(2);

    // 4. Probabilidades exactas con Dixon-Coles (rho ESTIMADO, no -0.11 fijo)
    const pred = calcularProbabilidadesDixonColes(lambdaFinalL, lambdaFinalV, g0L, g0V, min, rhoLiga);

    // 5. Mercados con cuotas reales y edge
    const golesActuales = g0L + g0V;
    const mercados = construirMercadosAvanzados(pred, cuotasMercado, nombreLocal, nombreVisita, min, golesActuales);

    // 6. Recomendación con regla estricta
    const recomendacion = elegirRecomendacion(mercados);

    return {
        probLocal: pred.probLocal,
        probEmpate: pred.probEmpate,
        probVisita: pred.probVisita,
        prob1X: pred.prob1X,
        probX2: pred.probX2,
        probDnbLocal: pred.probDnbLocal,
        probDnbVisita: pred.probDnbVisita,
        probOver15: pred.probOver15,
        probOver25: pred.probOver25,
        probUnder25: pred.probUnder25,
        probOver35: pred.probOver35,
        probUnder35: pred.probUnder35,
        probBtts: pred.probBtts,
        probNoBtts: pred.probNoBtts,
        probAlMenosUnGolMas: pred.probAlMenosUnGolMas,
        probAlMenosDosGolesMas: pred.probAlMenosDosGolesMas,
        probSinMasGoles: pred.probSinMasGoles,
        marcadorMasProbable: pred.marcadorMasProbable,
        probMarcadorTop: pred.probMarcadorTop,
        lambdaBaseL: +lambdaBaseL.toFixed(2),
        lambdaBaseV: +lambdaBaseV.toFixed(2),
        lambdaFinalL,
        lambdaFinalV,
        multL: vivo.multL,
        multV: vivo.multV,
        xGL: vivo.xGL,
        xGV: vivo.xGV,
        ratings: ratings ? {
            attackL: +ratings.attackL.toFixed(2),
            defenseL: +ratings.defenseL.toFixed(2),
            attackV: +ratings.attackV.toFixed(2),
            defenseV: +ratings.defenseV.toFixed(2)
        } : null,
        ratingsOnline: ratingsOnline ? {
            lambdaL: +ratingsOnline.lambdaL.toFixed(2),
            lambdaV: +ratingsOnline.lambdaV.toFixed(2)
        } : null,
        calibracion: calibracion ? {
            totalPartidos: calibracion.total_partidos,
            tasaAcierto: calibracion.tasa_acierto,
            factorLocal: calibracion.factor_local,
            promedioGoles: calibracion.promedio_goles,
            rho: rhoLiga,
            origen: calibracion.origen || 'ESTIMACION_MLE'
        } : null,
        mercados,
        recomendacion
    };
}

module.exports = {
    calcularModeloAvanzado,
    calcularProbabilidadesDixonColes,
    calcularRatings,
    ajusteEnVivo,
    calcularEV,
    elegirRecomendacion
};
