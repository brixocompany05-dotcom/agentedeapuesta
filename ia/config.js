/**
 * CONFIGURACIÓN DEL ENTRENAMIENTO
 *
 * REGLA ANTI-MAQUILLAJE: los hiperparámetros NO se eligen a dedo.
 * `GRID` define candidatos y `entrenar.js` los selecciona por log-loss
 * en una ventana de validación walk-forward. Ningún valor aquí entra
 * directamente en el modelo: solo se usa el ganador, guardado en
 * parametros_activos.json tras pasar el gate.
 */

const path = require('path');

const RAIZ = path.join(__dirname, '..');
const IA = __dirname;

const RUTAS = {
    datos: path.join(RAIZ, 'backtest', 'datos'),
    db: path.join(RAIZ, 'base_datos_quant.sqlite'),
    candidato: path.join(IA, 'parametros_candidato.json'),
    activos: path.join(IA, 'parametros_activos.json'),
    umbral: path.join(IA, 'umbral_aceptacion.json'),
    informe: path.join(IA, 'informe_validacion.json'),
    ratings: path.join(RAIZ, 'ratings.json'),
    memoria: path.join(RAIZ, 'memoria_aprendizaje.json')
};

/**
 * Referencia innegociable: precisión de la cuota de CIERRE de Pinnacle
 * medida en backtest/resultados_backtest.json sobre los mismos datos.
 * Un modelo que no la supere NO tiene ventaja predictiva demostrada.
 */
const UMBRAL = {
    logLossPinnacleCierre: 0.9691,
    nMinimo: 3000,
    yieldIC95Minimo: 0.0,   // exigimos que el límite inferior del IC95 no sea negativo
    margenMejoraMinimo: 0.0 // logLoss(modelo) debe ser < logLoss(pinnacle) + margen
};

/** Rejilla de candidatos. La selección es por validación, no por gusto. */
const GRID = {
    ventana: [6, 10, 16],                 // tamaño de la ventana rolling de forma
    halflifeDias: [180, 365, 730],        // decaimiento temporal del MLE
    l2DC: [0.002, 0.02],                 // regularización de ratings
    lrML: [0.05, 0.15],                  // learning rate de la regresión logística
    epocasML: [220, 400],
    l2ML: [0.0005, 0.005],
    pesoCuantico: [0, 0.25, 0.5, 0.75, 1]  // mezcla entre capa clásica y medición cuántica
};

/** Temporadas que se usan SÓLO para calentar (nunca se evalúan ni apuestan). */
const TEMPORADAS_CALENTAMIENTO = new Set(['1920', '2021']);

/**
 * MODO DE OPERACIÓN (decisión explícita del usuario, 2026-11-10).
 * El usuario quiere APOSTAR y asume el riesgo. El gate deja de ser un
 * INTERRUPTOR. Y sobre todo: el agente NO mira cuotas — su trabajo es
 * PREDECIR QUIÉN GANA con el modelo estimado, no calcular precios ni EV.
 * La salida es solo el pronóstico, sin sermón ni explicaciones.
 */
const MODO = {
    emitirJugadas: true,
    gateBloquea: false,
    salidaMinima: true,      // SOLO el pronóstico. Sin sermón ni explicaciones.
    numPiernas: 3,           // partidos por respuesta
    // DECISIÓN DEL USUARIO: el agente NO mira cuotas. Su trabajo es PREDECIR
    // QUIÉN GANA, no calcular precios, EV, vig, stake ni retorno. Eso es de la
    // casa de apuestas. Ver ia/prediccion.js.
    usaCuotas: false,
    modoPrediccion: 'pre-partido'
};

/** Máximo de combinaciones a evaluar en la búsqueda (acota el tiempo). */
const MAX_COMBINACIONES = 24;

const MAX_GOLES = 10;

module.exports = { RAIZ, IA, RUTAS, UMBRAL, MODO, GRID, TEMPORADAS_CALENTAMIENTO, MAX_COMBINACIONES, MAX_GOLES };
