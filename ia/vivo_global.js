'use strict';

/**
 * FACHADA DEL MOTOR EN VIVO GLOBAL (ia/vivo_global.js)
 * ====================================================
 * Re-exporta la API pública desde los 5 módulos especializados en `ia/vivo/`:
 *  1) espn_cliente.js     — Fetch ESPN, caché, emparejamiento y telemetría.
 *  2) modelo_estado.js    — Dixon-Coles, fuerza base, calibración y riesgo.
 *  3) selector_vivo.js    — Reglas de selección en vivo, tesis activa y /radar.
 *  4) selector_previa.js  — Selector pre-partido y escáner /hoy.
 *  5) formato_telegram.js — Render HTML, /ticket, seguimiento y router conversacional.
 */

const espn = require('./vivo/espn_cliente');
const fiveDollar = require('./vivo/five_dollar_cliente');
const banca = require('./vivo/banca_kelly');
const armadorTickets = require('./vivo/armador_tickets');
const fotmob = require('./vivo/fotmob_cliente');
const auditoriaIA = require('./auditoria_ia');
const plantillaXG = require('./vivo/plantilla_xg');
const modelo = require('./vivo/modelo_estado');
const selVivo = require('./vivo/selector_vivo');
const selPrevia = require('./vivo/selector_previa');
const formato = require('./vivo/formato_telegram');

module.exports = {
    // Plantilla, 5Dollar, Banca Kelly y Armador de Tickets
    plantillaXG,
    fiveDollar,
    fotmob,
    auditoriaIA,
    banca,
    armadorTickets,
    combinarCuotasConFiveDollar: espn.combinarCuotasConFiveDollar,
    // ESPN y utilidades de texto/contexto
    norm: espn.norm,
    coincideNombre: espn.coincideNombre,
    parsearMinuto: espn.parsearMinuto,
    obtenerPartidosGlobal: espn.obtenerPartidosGlobal,
    buscarPartidoEnVivoGlobal: espn.buscarPartidoEnVivoGlobal,
    obtenerFormaEquipoESPN: espn.obtenerFormaEquipoESPN,
    calcularH2HDesdeFormas: espn.calcularH2HDesdeFormas,
    extraerContextoVivoESPN: espn.extraerContextoVivoESPN,
    extraerContextoEliminatoriaESPN: espn.extraerContextoEliminatoriaESPN,
    resumirIncidenciasVivas: espn.resumirIncidenciasVivas,
    obtenerResumenEnVivoESPN: espn.obtenerResumenEnVivoESPN,
    esLigaUniversitaria: espn.esLigaUniversitaria,
    esCategoriaJuvenilOReserva: espn.esCategoriaJuvenilOReserva,
    limpiarConsultaPartido: espn.limpiarConsultaPartido,
    separarEquiposConsulta: espn.separarEquiposConsulta,
    esConsultaSoloMercadoOSeguimiento: espn.esConsultaSoloMercadoOSeguimiento,

    // Modelo matemático y riesgo
    estimarFuerzaBase: modelo.estimarFuerzaBase,
    calcularEstadoEnVivo: modelo.calcularEstadoEnVivo,
    calibrarLambdasPreviaConTotales: modelo.calibrarLambdasPreviaConTotales,
    resolverCuotaRealParaMercado: modelo.resolverCuotaRealParaMercado,
    evaluarEVJugada: modelo.evaluarEVJugada,
    evaluarHandicapAsiatico: modelo.evaluarHandicapAsiatico,
    evaluarTotalAsiatico: modelo.evaluarTotalAsiatico,
    describirTendenciaModelo: modelo.describirTendenciaModelo,
    evaluarRiesgoYSugerencia: modelo.evaluarRiesgoYSugerencia,

    // Selector en vivo y /radar
    seleccionarJugadaEnVivo: selVivo.seleccionarJugadaEnVivo,
    analizarPartidoEnVivo: selVivo.analizarPartidoEnVivo,
    escanearRadarEnVivo: selVivo.escanearRadarEnVivo,
    limpiarRadarEntregados: selVivo.limpiarRadarEntregados,
    clasificarNivelJugada: selVivo.clasificarNivelJugada,
    construirTablaCanchaVivo: selVivo.construirTablaCanchaVivo,
    formatearTarjetaAlertaOro: selVivo.formatearTarjetaAlertaOro,
    registrarJugadaOficialAnalisis: selVivo.registrarJugadaOficialAnalisis,
    aplicarCoherenciaTesisActiva: selVivo.aplicarCoherenciaTesisActiva,
    estadoJugadaBloqueadaEnVivo: selVivo.estadoJugadaBloqueadaEnVivo,
    limpiarTesisActivas: selVivo.limpiarTesisActivas,

    // Selector pre-partido y /hoy
    calibrarProbPreviaHonesta: selPrevia.calibrarProbPreviaHonesta,
    esPartidoAptoParaTicketPrevia: selPrevia.esPartidoAptoParaTicketPrevia,
    seleccionarJugadaPrevia: selPrevia.seleccionarJugadaPrevia,
    analizarPartidoPrevia: selPrevia.analizarPartidoPrevia,
    formatearAnalisisPrevia: selPrevia.formatearAnalisisPrevia,
    construirTicketsPrevia: selPrevia.construirTicketsPrevia,
    formatearTicketsPrevia: selPrevia.formatearTicketsPrevia,
    detectarMovimientoCuotaContra: selPrevia.detectarMovimientoCuotaContra,
    escanearPreviaHoy: selPrevia.escanearPreviaHoy,
    prioridadLigaPrevia: selPrevia.prioridadLigaPrevia,

    // Formato Telegram, /ticket y conversación
    formatearAnalisisEnVivo: formato.formatearAnalisisEnVivo,
    formatearListaEnVivo: formato.formatearListaEnVivo,
    esPreguntaConversacionalSinEquipo: formato.esPreguntaConversacionalSinEquipo,
    inferirProbMercadoUsuario: formato.inferirProbMercadoUsuario,
    armarTicketEnVivo: formato.armarTicketEnVivo,
    ultimoContextoVivo: formato.ultimoContextoVivo,
    formatearSeguimientoPartido: formato.formatearSeguimientoPartido,
    resolverConsultaEnVivo: formato.resolverConsultaEnVivo
};
