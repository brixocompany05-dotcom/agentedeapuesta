'use strict';

/**
 * SELECTOR DE JUGADAS EN VIVO Y ESCÁNER /RADAR
 * ============================================
 * Aplica vetos tácticos, Auto-Gating Beta-Binomial, regla inmutable de 1 jugada
 * oficial por partido, coherencia de tesis activa y escaneo por tandas de /radar.
 */

const U = require('../util');
const ODDS = require('../odds_feed');
const BANCA = require('./banca_kelly');
const PLANTILLA_XG = require('./plantilla_xg');
const IA_TR = require('./ia_tiempo_real');
const MODO_OP = require('../modo_operacion');
const EVENTOS_VIVO = require('../eventos_vivo');
const RANKING = require('../ranking_jugadas');
const {
    parsearMinuto,
    obtenerPartidosGlobal,
    obtenerResumenEnVivoESPN,
    obtenerFormaEquipoESPN,
    etiquetaLigaVisible,
    esLigaUniversitaria,
    esCategoriaJuvenilOReserva,
    resumirIncidenciasVivas
} = require('./espn_cliente');
const {
    estimarFuerzaBase,
    calibrarLambdasPreviaConTotales,
    calcularEstadoEnVivo,
    resolverCuotaDetalleParaMercado,
    resolverCuotaRealParaMercado,
    evaluarHandicapAsiatico,
    evaluarTotalAsiatico,
    evaluarEVJugada,
    obtenerProbTesis,
    evaluarRiesgoYSugerencia
} = require('./modelo_estado');

let AA = null;
try { AA = require('../auto_alimentacion'); } catch (e) { /* opcional */ }
let CONOCIMIENTO = null;
try { CONOCIMIENTO = require('../conocimiento_vivo'); } catch (e) { /* opcional */ }
let MEMORIA_CASOS = null;
try { MEMORIA_CASOS = require('../memoria_casos'); } catch (e) { /* opcional */ }
let CALIBRADOR_VIVO = null;
try { CALIBRADOR_VIVO = require('../calibrador_vivo'); } catch (e) { /* opcional */ }

/**
 * Motor de decisión selectivo (A2 + A3):
 * Elige UNA jugada principal (y una conservadora si aplica) basada en
 * dominio real en cancha + modelo Dixon-Coles, o decide NO APOSTAR / ESPERAR.
 */
function seleccionarJugadaEnVivo({ info, estado, formaL, formaV, delta = null, casosSimilares = null }) {
    const local = info.local.nombre;
    const visita = info.visitante.nombre;
    const gL = info.local.goles;
    const gV = info.visitante.goles;
    const min = estado.minuto;
    const p = estado.probs;

    const bloqueos = [];
    if (!info.esEnVivo) {
        return {
            operar: false,
            decision: 'NO APOSTAR · PARTIDO NO ESTÁ EN VIVO',
            jugada: null,
            alternativa: null,
            motivos: [info.esFinal ? 'El encuentro ya finalizó.' : 'El partido todavía no ha iniciado; solo analizo encuentros en vivo.'],
            scoreInterno: 0
        };
    }

    if (!info.telemetriaDisponible && min >= 10) {
        // Sin telemetría en vivo (calidad BAJA): solo permite respaldo previo en desequilibrios
        // claros (min >= 15, >= 8 PJ combinados y brecha fuerte de nivel 1X2 >= 0.25), jamás partidos parejos al min 10.
        const hayEstudioPrevioFuerte = min >= 15 &&
            ((formaL?.pj || 0) + (formaV?.pj || 0)) >= 8 &&
            min <= 70 && gL === gV &&
            Math.abs(p.L - p.V) >= 0.25;

        if (!hayEstudioPrevioFuerte) {
            return {
                operar: false,
                decision: 'NO APOSTAR · SIN ESTADÍSTICAS EN VIVO',
                jugada: null,
                alternativa: null,
                motivos: [
                    'ESPN no está entregando estadísticas en vivo (remates al arco, tiros ni córners) para este encuentro.',
                    'Sin lectura real de cancha ni muestra previa sólida no fuerzo una jugada a ciegas.'
                ],
                scoreInterno: 0
            };
        }

        const candsPrevio = [];
        const lineaST = estado.golesActuales + 0.5;
        if (gL === gV && p.L >= 0.56) {
            candsPrevio.push({
                clave: 'L', tipo: '1X2',
                mercado: `${local} (Ganador Directo 1X2)`,
                jugadaLimpia: `Gana ${local}`,
                score: +(p.L + 0.04).toFixed(4),
                explicacion: `Ganas si ${local} termina ganando el partido.`
            });
            candsPrevio.push({
                clave: 'DNB_L', tipo: 'DNB',
                mercado: `${local} (Apuesta Sin Empate - DNB)`,
                jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
                score: +(p.dnbL - 0.04).toFixed(4),
                explicacion: `Ganas si gana ${local}. Si termina empatado te reembolsan la apuesta.`
            });
        }
        if (gL === gV && p.V >= 0.56) {
            candsPrevio.push({
                clave: 'V', tipo: '1X2',
                mercado: `${visita} (Ganador Directo 1X2)`,
                jugadaLimpia: `Gana ${visita}`,
                score: +(p.V + 0.04).toFixed(4),
                explicacion: `Ganas si ${visita} termina ganando el partido.`
            });
            candsPrevio.push({
                clave: 'DNB_V', tipo: 'DNB',
                mercado: `${visita} (Apuesta Sin Empate - DNB)`,
                jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
                score: +(p.dnbV - 0.04).toFixed(4),
                explicacion: `Ganas si gana ${visita}. Si termina empatado te reembolsan la apuesta.`
            });
        }
        if (min >= 20 && estado.golesActuales >= 1 && p.alMenosUnGolMas >= 0.82 && ((formaL?.gfMedio || 0) + (formaV?.gfMedio || 0)) >= 3.2) {
            candsPrevio.push({
                clave: `OVER_${lineaST}`, tipo: 'TOTALES',
                mercado: `Más de ${lineaST} Goles`,
                jugadaLimpia: `Más de ${lineaST} Goles (al menos 1 gol más)`,
                score: +(p.alMenosUnGolMas - 0.06).toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más en el partido (total > ${lineaST}).`
            });
        }
        if (candsPrevio.length > 0) {
            candsPrevio.sort((a, b) => b.score - a.score);
            const principalST = candsPrevio[0];
            const alternativaST = candsPrevio.find(c => c.clave !== principalST.clave && c.tipo !== principalST.tipo)
                || candsPrevio.find(c => c.clave !== principalST.clave)
                || null;
            return {
                operar: true,
                decision: 'JUGADA DETECTADA',
                jugada: principalST,
                alternativa: alternativaST,
                motivos: [
                    `Respaldo previo sólido (${local} ${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} GF/${formaL?.gcMedio ?? '-'} GC vs ${visita} ${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} GF/${formaV?.gcMedio ?? '-'} GC).`,
                    `ESPN no publica conteo de remates en este torneo; la ventaja surge de la diferencia real de ataque/defensa y el reloj en vivo (${min}').`
                ],
                scoreInterno: +principalST.score.toFixed(3)
            };
        }

        return {
            operar: false,
            decision: 'NO APOSTAR · SIN ESTADÍSTICAS EN VIVO',
            jugada: null,
            alternativa: null,
            motivos: [
                'ESPN no está entregando estadísticas en vivo (remates al arco, tiros ni córners) para este encuentro.',
                'Sin lectura real de cancha no fuerzo una jugada a ciegas.'
            ],
            scoreInterno: 0
        };
    }

    if (min >= 92 || (estado.esTiempoAnadido && min >= 93)) {
        return {
            operar: false,
            decision: 'NO ENTRAR · TRAMO FINAL / DESCUENTO',
            jugada: null,
            alternativa: null,
            motivos: [
                `El partido está en el minuto ${info.estado || min + "'"} (cierre definitivo).`,
                'Ya no queda margen operativo para que el mercado pague valor real antes del pitazo final.'
            ],
            scoreInterno: 0
        };
    }

    // Antes del min 24: no disparar pronósticos en vivo prematuros (en min 15-23 el modelo pesa ~90% cuota previa
    // y casi nada de cancha real; solo se habilita antes si ya hubo expulsión confirmada desde min 18+).
    const hayRojaTemprana = min >= 18 && estado.rojasL !== estado.rojasV;
    if (min < 24 && !hayRojaTemprana) {
        return {
            operar: false,
            decision: 'ARRANQUE TEMPRANO · ESPERANDO LECTURA REAL (MIN < 24)',
            jugada: null,
            inclinacion: calcularMejorInclinacion(info, estado),
            alternativa: null,
            motivos: [
                `Minuto ${min}' (${gL}-${gV}): demasiado temprano para validar el ritmo real en cancha sin depender de la cuota previa.`,
                'A partir del minuto 24 con llegadas confirmadas en cancha el motor emite pronóstico en vivo.'
            ],
            scoreInterno: 0
        };
    }

    // Vetar también equipos bajo asedio claro aunque vayan arriba en el marcador (ej: Mali 8 vs Rwanda 1 / 71 pct pos)
    const asediadoL = min >= 25 && (
        (estado.shotsV >= Math.max(estado.shotsL * 2, estado.shotsL + 5) && estado.sotV > estado.sotL) ||
        (estado.shotsV >= Math.max(estado.shotsL * 3, estado.shotsL + 6) && estado.posV >= 62 && estado.sotL <= 1)
    );
    const asediadoV = min >= 25 && (
        (estado.shotsL >= Math.max(estado.shotsV * 2, estado.shotsV + 5) && estado.sotL > estado.sotV) ||
        (estado.shotsL >= Math.max(estado.shotsV * 3, estado.shotsV + 6) && estado.posL >= 62 && estado.sotV <= 1)
    );

    const vetadoL = estado.rojasL > estado.rojasV || estado.posesionEsterilL || asediadoL;
    const vetadoV = estado.rojasV > estado.rojasL || estado.posesionEsterilV || asediadoV;

    if (estado.rojasL > estado.rojasV) bloqueos.push(`${local} juega con expulsado (${estado.rojasL} roja/s): queda vetado ir a su favor.`);
    if (estado.rojasV > estado.rojasL) bloqueos.push(`${visita} juega con expulsado (${estado.rojasV} roja/s): queda vetado ir a su favor.`);
    if (estado.posesionEsterilL) bloqueos.push(`${local} tiene posesión alta (${estado.posL} de posesión) pero casi nula profundidad (${estado.sotL} tiro al arco): trampa de posesión estéril.`);
    if (estado.posesionEsterilV) bloqueos.push(`${visita} tiene posesión alta (${estado.posV} de posesión) pero casi nula profundidad (${estado.sotV} tiro al arco): trampa de posesión estéril.`);
    if (asediadoL) bloqueos.push(`${local} sufre asedio rival (${estado.shotsV} tiros vs ${estado.shotsL}): evitar ir a su favor.`);
    if (asediadoV) bloqueos.push(`${visita} sufre asedio rival (${estado.shotsL} tiros vs ${estado.shotsV}): evitar ir a su favor.`);
    const cLive = info.cuotas?.live || null;
    const liveMkt = estado.mercadoLive || (cLive ? ODDS.probImplicitaMercado(cLive) : null);

    const inferiorL = gL <= gV && estado.sotL < estado.sotV + 3 && (
        (cLive?.H && Number(cLive.H) >= 3.40) ||
        (info.tabla?.local?.rank && info.tabla?.visita?.rank && info.tabla.local.rank >= info.tabla.visita.rank + 6)
    );
    const inferiorV = gV <= gL && estado.sotV < estado.sotL + 3 && (
        (cLive?.A && Number(cLive.A) >= 3.40) ||
        (info.tabla?.visita?.rank && info.tabla?.local?.rank && info.tabla.visita.rank >= info.tabla.local.rank + 6)
    );
    const falsoDominioL = (estado.tirosSinPunteriaL && gL <= gV) || inferiorL;
    const falsoDominioV = (estado.tirosSinPunteriaV && gV <= gL) || inferiorV;

    if (estado.muroDefensivoContraL) bloqueos.push(`${visita} sostiene muro defensivo (${estado.clrV} despejes, ${estado.blkV} tiros bloqueados y solo ${estado.sotL} al arco recibidos).`);
    if (estado.muroDefensivoContraV) bloqueos.push(`${local} sostiene muro defensivo (${estado.clrL} despejes, ${estado.blkL} tiros bloqueados y solo ${estado.sotV} al arco recibidos).`);
    if (estado.tirosSinPunteriaL && estado.shotsL >= estado.shotsV) bloqueos.push(`${local} acumula ${estado.shotsL} tiros pero solo ${estado.sotL} al arco (${estado.blkV} bloqueados): volumen de tiros sin puntería, no garantiza victoria.`);
    if (estado.tirosSinPunteriaV && estado.shotsV >= estado.shotsL) bloqueos.push(`${visita} acumula ${estado.shotsV} tiros pero solo ${estado.sotV} al arco (${estado.blkL} bloqueados): volumen de tiros sin puntería, no garantiza victoria.`);

    const candidatos = [];

    // 1. GANADOR DIRECTO (L o V): predicción por probabilidad y dominio real (sin vetar ni forzar por cuota)
    const dominaL = !falsoDominioL && ((estado.sotL >= estado.sotV + 2 && estado.sotL >= 2) ||
        (estado.sotL >= estado.sotV && (estado.shotsInsideBoxL || 0) >= (estado.shotsInsideBoxV || 0) + 3 && (estado.xgVivoL || 0) >= (estado.xgVivoV || 0) + 0.45) ||
        (gL > gV && min >= 58 && estado.sotL > estado.sotV && estado.shotsL >= estado.shotsV) ||
        estado.rojasV > estado.rojasL);
    const dominaV = !falsoDominioV && ((estado.sotV >= estado.sotL + 2 && estado.sotV >= 2) ||
        (estado.sotV >= estado.sotL && (estado.shotsInsideBoxV || 0) >= (estado.shotsInsideBoxL || 0) + 3 && (estado.xgVivoV || 0) >= (estado.xgVivoL || 0) + 0.45) ||
        (gV > gL && min >= 58 && estado.sotV > estado.sotL && estado.shotsV >= estado.shotsL) ||
        estado.rojasL > estado.rojasV);

    // Sin ventaja previa: jamás emitimos Ganador 1X2 sobre un equipo que YA va ganando en el marcador (evita inflar aciertos con 1-0 tardíos)
    const ventajaObviaL = (gL > gV);
    const ventajaObviaV = (gV > gL);
    if (gL !== gV) {
        bloqueos.push(`Ventaja previa en marcador (${gL}-${gV}): no se emiten ganadores 1X2 sobre quien ya va ganando; solo mercados que aún deben ocurrir.`);
    }

    // Rigor proporcional a la calidad de datos y contexto competitivo:
    // en ligas chicas sin comentario/alineaciones (calidad MEDIA) o amistosos en 2T exige mayor margen de probabilidad.
    const calidadDatos = info.calidadDatos || null;
    const esAmistoso2T = Boolean(info.eliminatoria?.esAmistoso && min >= 45);
    const deltaCalidad = (calidadDatos === 'MEDIA' ? 0.03 : 0) + (esAmistoso2T ? 0.04 : 0);

    const dominaFuerte00L = gL === gV && min >= 20 && min <= 68 &&
        estado.sotL >= 4 && estado.sotL >= estado.sotV + 3 &&
        estado.shotsL >= estado.shotsV + 4 &&
        (estado.corL >= estado.corV + 2 || (estado.xgVivoL || 0) >= (estado.xgVivoV || 0) + 0.55) &&
        Boolean(cLive?.H >= 1.35 || info.cuotas?.H >= 1.35);
    const dominaFuerte00V = gL === gV && min >= 20 && min <= 68 &&
        estado.sotV >= 4 && estado.sotV >= estado.sotL + 3 &&
        estado.shotsV >= estado.shotsL + 4 &&
        (estado.corV >= estado.corL + 2 || (estado.xgVivoV || 0) >= (estado.xgVivoL || 0) + 0.55) &&
        Boolean(cLive?.A >= 1.35 || info.cuotas?.A >= 1.35);

    const umbralGanadorL = (dominaFuerte00L ? 0.50 : 0.52) + deltaCalidad;
    const umbralGanadorV = (dominaFuerte00V ? 0.50 : 0.52) + deltaCalidad;
    const acorraladoDefendiendoL = min >= 45 && estado.clrL >= 16 && (
        (gL - gV === 1 && (estado.shotsL <= estado.shotsV + 2 || estado.clrL >= estado.clrV * 2)) ||
        (gL === gV && estado.clrL >= 20 && estado.clrL >= estado.clrV * 1.8 && estado.posV >= 51)
    );
    const acorraladoDefendiendoV = min >= 45 && estado.clrV >= 16 && (
        (gV - gL === 1 && (estado.shotsV <= estado.shotsL + 2 || estado.clrV >= estado.clrL * 2)) ||
        (gL === gV && estado.clrV >= 20 && estado.clrV >= estado.clrL * 1.8 && estado.posL >= 51)
    );

    if (!vetadoL && !ventajaObviaL && !acorraladoDefendiendoL && !(estado.muroDefensivoContraL && gL <= gV) && dominaL && p.L >= umbralGanadorL) {
        candidatos.push({
            clave: 'L',
            tipo: '1X2',
            mercado: `${local} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${local}`,
            score: +p.L.toFixed(4),
            explicacion: `Ganas si ${local} termina ganando el partido.`
        });
    }
    if (!vetadoV && !ventajaObviaV && !acorraladoDefendiendoV && !(estado.muroDefensivoContraV && gV <= gL) && dominaV && p.V >= umbralGanadorV) {
        candidatos.push({
            clave: 'V',
            tipo: '1X2',
            mercado: `${visita} (Ganador Directo 1X2)`,
            jugadaLimpia: `Gana ${visita}`,
            score: +p.V.toFixed(4),
            explicacion: `Ganas si ${visita} termina ganando el partido.`
        });
    }

    // 2. EMPATE DIRECTO (en cualquier empate 0-0 / 1-1 / 2-2 tardío y trabado con telemetría SOT íntegra y volumen bajo)
    const ritmoBajo = (estado.sotL + estado.sotV) <= 5 && (estado.xgVivoL + estado.xgVivoV) <= Math.max((min / 90) * 1.9, 0.85);
    const diferenciaGoles = Math.abs(gL - gV);
    const sotTotal = estado.sotL + estado.sotV;
    const shotsTotal = estado.shotsL + estado.shotsV;
    const sotIncompleto = Boolean(
        info.telemetriaDisponible && (
            ((gL + gV) >= 1 && sotTotal < (gL + gV)) ||
            (shotsTotal >= 10 && sotTotal === 0)
        )
    );
    const deltaSotPreEmp = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const umbralEmpateTardio = cLive?.D >= 1.45 ? 0.68 : 0.72;
    const empateConValor = !cLive?.D || (cLive.D >= 1.45 && (p.E * cLive.D - 1) >= 0.03);
    if (!sotIncompleto && gL === gV && min >= 75 && min <= 86 && p.E >= umbralEmpateTardio && empateConValor && Math.abs(estado.sotL - estado.sotV) <= 1 && deltaSotPreEmp === 0 && (estado.hawkesTotal || 0) < 0.35 && (gL === 0 ? (sotTotal <= 2 && shotsTotal <= 10) : (sotTotal <= 5 && shotsTotal <= 15))) {
        candidatos.push({
            clave: 'E',
            tipo: '1X2',
            mercado: 'Empate (1X2)',
            jugadaLimpia: 'Empate',
            score: +p.E.toFixed(4),
            explicacion: 'Ganas si el partido termina empatado al pitazo final.'
        });
    }

    // 3. TOTALES OVER / PRÓXIMO GOL (puramente por probabilidad calibrada >= 72%, respetando estado Markov de ventaja congelada)
    const lineaInmediata = estado.golesActuales + 0.5;
    const deltaSotReciente = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const presionAlta = sotTotal >= 3 && (
        sotTotal >= Math.max(min <= 35 ? 3 : 5, Math.round(min / 9)) ||
        (sotTotal >= 4 && (estado.xgVivoL + estado.xgVivoV) >= Math.max((min / 90) * 2.55, 1.15)) ||
        (min <= 55 && Math.abs(estado.sotL - estado.sotV) >= 3 && Math.max(estado.sotL, estado.sotV) >= 5) ||
        (estado.guionMarkov === 'FAVORITO_REMONTANDO' && sotTotal >= 4)
    );
    const partidoTrabado = min >= 58 && gL === gV && sotTotal <= 4 && deltaSotReciente < 2;
    const ambosMuros = estado.muroDefensivoContraL && estado.muroDefensivoContraV;
    const sequiaReciente = Boolean(delta?.disponible && delta.deltaMin >= 8 && deltaSotReciente === 0);
    const perdedorSinAtaque = min >= 28 && (
        estado.guionMarkov === 'VENTAJA_CONGELADA' ||
        (gL > gV && ((estado.sotV === 0 && (estado.shotsV <= 2 || estado.clrV >= 10)) || (min >= 45 && estado.sotV <= 1 && estado.shotsV <= 3 && estado.corV <= 1))) ||
        (gV > gL && ((estado.sotL === 0 && (estado.shotsL <= 2 || estado.clrL >= 10)) || (min >= 45 && estado.sotL <= 1 && estado.shotsL <= 3 && estado.corL <= 1)))
    );
    const despejesAltos = ((estado.clrL || 0) + (estado.clrV || 0)) >= 18 && min >= 35;
    const umbralGol = 0.58 + deltaCalidad;
    const sinMuroBloqueante = !(estado.muroDefensivoContraL || estado.muroDefensivoContraV) || sotTotal >= 5;
    const ventajaComodaSinRespuesta = lineaInmediata >= 2.5 && diferenciaGoles >= 2 &&
        Math.min(estado.sotL, estado.sotV) < 2 && sotTotal < 7;
    // Regresión a la media tras sobre-eficiencia temprana: ya cayeron >=2 goles con muy poco xG, pocos tiros (<=8) y casi sin córners (<=2)
    const sobreEficienciaSinVolumen = estado.golesActuales >= 2 &&
        (estado.golesActuales - (estado.xgVivoL + estado.xgVivoV)) >= 0.90 &&
        (estado.shotsL + estado.shotsV) <= 8 &&
        (estado.corL + estado.corV) <= 2 &&
        (sotTotal - estado.golesActuales) <= 2;

    // Veto duro por falso peligro verificado (xG real paupérrimo o casi todos tiros lejanos fuera del área)
    const xgRealTot = estado.usaXGReal ? ((Number(estado.xgRealL) || 0) + (Number(estado.xgRealV) || 0)) : null;
    const tieneAreaAF = Number.isFinite(estado.shotsInsideBoxL) && Number.isFinite(estado.shotsInsideBoxV);
    const insideTot = tieneAreaAF ? (Number(estado.shotsInsideBoxL) + Number(estado.shotsInsideBoxV)) : null;
    const outsideTot = tieneAreaAF ? ((Number(estado.shotsOutsideBoxL) || 0) + (Number(estado.shotsOutsideBoxV) || 0)) : null;
    const falsoPeligroReal = Boolean(
        (xgRealTot !== null && min >= 32 && xgRealTot < Math.max((min / 90) * 1.15, 0.50)) ||
        (tieneAreaAF && min >= 35 && insideTot <= 2 && outsideTot >= 5)
    );

    // Veto de "1er tiempo movido, 2do tiempo muerto": cuando hay minuto a minuto ESPN y en los últimos 10 min
    // casi no hubo acciones o el xG real de remates recientes cayó por debajo de 0.04
    const xgRec10Tot = (Number.isFinite(estado.peligroRec10XGL) && Number.isFinite(estado.peligroRec10XGV))
        ? (estado.peligroRec10XGL + estado.peligroRec10XGV)
        : null;
    const segundoTiempoMuerto = Boolean(
        min >= 52 &&
        info.contextoVivo?.tieneComentario &&
        deltaSotReciente === 0 && (
            (Number.isFinite(estado.eventosRec10Total) && estado.eventosRec10Total <= 1) ||
            (min >= 54 && xgRec10Tot !== null && xgRec10Tot < 0.04)
        )
    );

    if (!falsoPeligroReal && !segundoTiempoMuerto && !ventajaComodaSinRespuesta && !sobreEficienciaSinVolumen && !sequiaReciente && !perdedorSinAtaque && !despejesAltos && !partidoTrabado && !ambosMuros && sinMuroBloqueante && min <= 82 && presionAlta && p.alMenosUnGolMas >= umbralGol) {
        const dominadorClaroL = min >= 25 && gL <= gV && !vetadoL && !estado.muroDefensivoContraL && estado.sotL >= estado.sotV + 4 && estado.xgVivoL >= estado.xgVivoV * 2.0 && p.proxGolL >= 0.62;
        const dominadorClaroV = min >= 25 && gV <= gL && !vetadoV && !estado.muroDefensivoContraV && estado.sotV >= estado.sotL + 4 && estado.xgVivoV >= estado.xgVivoL * 2.0 && p.proxGolV >= 0.62;

        if (lineaInmediata === 0.5 && min < 50) {
            if (Number.isFinite(p.over25) && p.over25 >= 0.52) {
                candidatos.push({
                    clave: 'OVER_2.5',
                    tipo: 'TOTALES',
                    mercado: 'Más de 2.5 Goles',
                    jugadaLimpia: 'Más de 2.5 Goles',
                    score: +p.over25.toFixed(4),
                    explicacion: 'Aciertas si en el partido se anotan 3 o más goles en total (total > 2.5).'
                });
            }
            if (Number.isFinite(p.over15) && p.over15 >= 0.60 && (min >= 28 || (cLive?.Over >= 1.45 && Number(cLive?.lineaTotales) === 1.5))) {
                candidatos.push({
                    clave: 'OVER_1.5',
                    tipo: 'TOTALES',
                    mercado: 'Más de 1.5 Goles',
                    jugadaLimpia: 'Más de 1.5 Goles',
                    score: +p.over15.toFixed(4),
                    explicacion: 'Aciertas si en el partido se anotan 2 o más goles en total (total > 1.5).'
                });
            }
            if (min <= 38 && estado.ht?.pGolAntesDescanso >= 0.56) {
                candidatos.push({
                    clave: 'HT_OVER_0.5',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: 'Más de 0.5 Goles (1er Tiempo)',
                    jugadaLimpia: 'Más de 0.5 Goles en 1er Tiempo (1T)',
                    score: +estado.ht.pGolAntesDescanso.toFixed(4),
                    explicacion: 'Aciertas si cae al menos un gol antes del descanso (1T > 0.5).'
                });
            }
        } else {
            candidatos.push({
                clave: `OVER_${lineaInmediata}`,
                tipo: 'TOTALES',
                mercado: `Más de ${lineaInmediata} Goles`,
                jugadaLimpia: `Más de ${lineaInmediata} Goles (al menos 1 gol más)`,
                score: +p.alMenosUnGolMas.toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más en lo que queda de partido (total > ${lineaInmediata}).`
            });
        }
        // Si la casa live cotiza una línea asiática (.0, .25, .75) >= 1.45, evaluar esa línea exactamente
        const linLiveAsiatica = Number(cLive?.lineaTotales);
        if (Number.isFinite(linLiveAsiatica) && Math.abs((linLiveAsiatica * 2) - Math.round(linLiveAsiatica * 2)) > 0.05 && Number(cLive?.Over) >= 1.45 && min <= 75) {
            const evAs = evaluarTotalAsiatico(estado, 'OVER', linLiveAsiatica, cLive.Over);
            if (evAs && evAs.probEfectiva >= 0.54 && evAs.ev >= 0) {
                candidatos.push({
                    clave: `OVER_${linLiveAsiatica}`,
                    tipo: 'TOTALES',
                    mercado: `Más de ${linLiveAsiatica} Goles (Asiático)`,
                    jugadaLimpia: `Más de ${linLiveAsiatica} Goles (Asiático)`,
                    score: +evAs.probEfectiva.toFixed(4),
                    explicacion: `Línea asiática en vivo (> ${linLiveAsiatica}) con protección parcial en caso de quedar exacto.`
                });
            }
        }
        if (dominadorClaroL && min <= 82) {
            candidatos.push({
                clave: 'PROX_GOL_L',
                tipo: 'PROXIMO_GOL',
                mercado: `Próximo Gol: ${local}`,
                jugadaLimpia: `Próximo Gol: ${local}`,
                score: +p.proxGolL.toFixed(4),
                explicacion: `Aciertas si el siguiente gol del partido lo anota ${local}.`
            });
        } else if (dominadorClaroV && min <= 82) {
            candidatos.push({
                clave: 'PROX_GOL_V',
                tipo: 'PROXIMO_GOL',
                mercado: `Próximo Gol: ${visita}`,
                jugadaLimpia: `Próximo Gol: ${visita}`,
                score: +p.proxGolV.toFixed(4),
                explicacion: `Aciertas si el siguiente gol del partido lo anota ${visita}.`
            });
        }
    } else if (!falsoPeligroReal && !segundoTiempoMuerto && !ambosMuros && !ventajaComodaSinRespuesta && !sobreEficienciaSinVolumen && !sequiaReciente && min >= 28 && min <= 80 && cLive) {
        // Búsqueda inteligente en líneas reales en vivo cuando hay peligro real en área/córners aunque despejes o 0-SOT oculten el bloque tradicional
        const peligroRealArea = (insideTot !== null && insideTot >= 4) ||
            (sotTotal >= 4) ||
            ((estado.xgVivoL + estado.xgVivoV) >= 0.75 && shotsTotal >= 8 && (estado.corL + estado.corV) >= 4);
        const muroBloqueaSinArea = (estado.muroDefensivoContraL || estado.muroDefensivoContraV) && sotTotal <= 2 && (insideTot === null || insideTot < 4);
        if (peligroRealArea && !muroBloqueaSinArea) {
            const lineasO = new Map();
            if (Number.isFinite(Number(cLive.lineaTotales)) && Number(cLive.Over) >= 1.45) {
                lineasO.set(Number(cLive.lineaTotales), Number(cLive.Over));
            }
            if (cLive.totalesPorLinea && typeof cLive.totalesPorLinea === 'object') {
                for (const [kLin, par] of Object.entries(cLive.totalesPorLinea)) {
                    const lNum = Number(kLin);
                    if (Number.isFinite(lNum) && Number(par?.Over) >= 1.45) lineasO.set(lNum, Number(par.Over));
                }
            }
            for (const [linO, cO] of lineasO.entries()) {
                if (linO < estado.golesActuales + 0.5 || linO > estado.golesActuales + 1.5) continue;
                const evO = evaluarTotalAsiatico(estado, 'OVER', linO, cO);
                if (evO && evO.probEfectiva >= 0.60 && evO.ev >= 0.05) {
                    candidatos.push({
                        clave: `OVER_${linO}`,
                        tipo: 'TOTALES',
                        mercado: `Más de ${linO} Goles`,
                        jugadaLimpia: `Más de ${linO} Goles`,
                        score: +evO.probEfectiva.toFixed(4),
                        explicacion: `Llegada real al área (${shotsTotal} tiros, ${estado.corL + estado.corV} córners) con valor matemático positivo frente a la cuota en vivo.`
                    });
                }
            }
        }
    }

    // 4. MENOS DE (G + 0.5) o (G + 1.5) GOLES (Under con filtro Weibull: bloqueado en festivales de goles >= 3, ráfaga Hawkes activa o SOT incompleto)
    const peligrososRealesUnder = sotIncompleto ||
        (sotTotal >= 2 && (estado.shotsL + estado.shotsV) >= 8 && !(estado.muroDefensivoContraL || estado.muroDefensivoContraV)) ||
        (estado.shotsL + estado.shotsV) >= 14 || (estado.corL + estado.corV) >= 7 || (estado.hawkesTotal || 0) >= 0.40;
    const hayExpulsado = estado.rojasL !== estado.rojasV;
    if (!hayExpulsado && !peligrososRealesUnder && estado.golesActuales <= 3 && min >= 64 && ritmoBajo && p.sinMasGoles >= 0.70) {
        candidatos.push({
            clave: `UNDER_${lineaInmediata}`,
            tipo: 'TOTALES',
            mercado: `Menos de ${lineaInmediata} Goles`,
            jugadaLimpia: `Menos de ${lineaInmediata} Goles (no hay más goles)`,
            score: +p.sinMasGoles.toFixed(4),
            explicacion: `Aciertas si el marcador no se mueve más (${gL}-${gV} o menos de ${lineaInmediata} goles).`
        });
    } else if (!hayExpulsado && !peligrososRealesUnder && estado.golesActuales <= 2 && min >= 62 && ritmoBajo && sotTotal <= 3 && p.sinMasGoles < 0.70) {
        const lineaColchon = estado.golesActuales + 1.5;
        const lamTot = (estado.lambdaVivoL + estado.lambdaVivoV) * (estado.esTiempoAnadido ? 0.04 : Math.max((90 - min) / 90, 0.03));
        const pMax1Gol = Math.exp(-lamTot) * (1 + lamTot);
        if (pMax1Gol >= 0.86) {
            candidatos.push({
                clave: `UNDER_${lineaColchon}`,
                tipo: 'TOTALES',
                mercado: `Menos de ${lineaColchon} Goles`,
                jugadaLimpia: `Menos de ${lineaColchon} Goles`,
                score: +pMax1Gol.toFixed(4),
                explicacion: `Aciertas si caen como máximo 1 gol adicional hasta el final (total < ${lineaColchon}).`
            });
        }
    }

    // 4B. Under con colchón (>= +1.20 goles sobre marcador) en partido controlado o muro defensivo desde min 38 con cuota live real +EV
    const maxShotsUnder = Math.round(7 + min * 0.14);
    const maxCornersUnder = Math.round(4 + min * 0.09);
    const sotRotoAltoVolumen = sotIncompleto && (shotsTotal >= 14 || (estado.golesActuales >= 2 && sotTotal === 0));
    const maxSotUnder = Math.max(3, Math.floor(min / 15));
    const entornoUnderCerrado = !hayExpulsado && !sotRotoAltoVolumen && min >= 38 &&
        shotsTotal <= maxShotsUnder && (estado.corL + estado.corV) <= maxCornersUnder && (estado.hawkesTotal || 0) < 0.62 &&
        (estado.muroDefensivoContraL || estado.muroDefensivoContraV || (ritmoBajo && sotTotal <= maxSotUnder));
    if (entornoUnderCerrado && cLive) {
        const lineasU = new Map();
        if (Number.isFinite(Number(cLive.lineaTotales)) && Number(cLive.Under) >= 1.45) {
            lineasU.set(Number(cLive.lineaTotales), Number(cLive.Under));
        }
        if (cLive.totalesPorLinea && typeof cLive.totalesPorLinea === 'object') {
            for (const [kLin, par] of Object.entries(cLive.totalesPorLinea)) {
                const lNum = Number(kLin);
                if (Number.isFinite(lNum) && Number(par?.Under) >= 1.45) {
                    const prevC = lineasU.get(lNum);
                    if (!prevC || Number(par.Under) > prevC) lineasU.set(lNum, Number(par.Under));
                }
            }
        }
        for (const [linU, cU] of lineasU.entries()) {
            if (linU < estado.golesActuales + 1.20 || linU > estado.golesActuales + 2.25) continue;
            const evU = evaluarTotalAsiatico(estado, 'UNDER', linU, cU);
            if (evU && evU.probEfectiva >= 0.60 && evU.ev >= 0.04) {
                candidatos.push({
                    clave: `UNDER_${linU}`,
                    tipo: 'TOTALES',
                    mercado: `Menos de ${linU} Goles`,
                    jugadaLimpia: `Menos de ${linU} Goles`,
                    score: +evU.probEfectiva.toFixed(4),
                    explicacion: `Partido controlado (${gL}-${gV} al ${min}', ${shotsTotal} tiros y defensa firme): aciertas si el total de goles queda debajo de ${linU}.`
                });
            }
        }
    }

    // 5. DOBLE OPORTUNIDAD / APUESTA SIN EMPATE (con protección Weibull tardía: nunca 1X/X2 inflado solo por p.E cuando el rival tiene >= prob de ganar)
    const freezeL = delta?.disponible && delta.deltaMin >= 8 && delta.deltaSotL === 0 && delta.deltaSotV >= 2 && (estado.sotV >= estado.sotL);
    const freezeV = delta?.disponible && delta.deltaMin >= 8 && delta.deltaSotV === 0 && delta.deltaSotL >= 2 && (estado.sotL >= estado.sotV);

    const umbralDoble = 0.66 + deltaCalidad;
    const umbralDnb = 0.56 + deltaCalidad;
    const minDnbParaDoble = (min >= 55 && gL === gV) ? 0.54 : 0.48;
    const dominioTardioSuficienteL = min < 50 || gL !== gV || (estado.shotsL >= estado.shotsV && estado.sotL >= estado.sotV + 2);
    const dominioTardioSuficienteV = min < 50 || gL !== gV || (estado.shotsV >= estado.shotsL && estado.sotV >= estado.sotL + 2);

    // Evitar doble oportunidad trivial de cuota baja (< 1.45 implícita o real) cuando el equipo ya es muy favorito
    const permite1XSinBasura = (liveMkt?.m1X ? liveMkt.m1X >= 1.45 : p['1X'] <= 0.74);
    const permiteX2SinBasura = (liveMkt?.mX2 ? liveMkt.mX2 >= 1.45 : p.X2 <= 0.74);
    if (min <= 74 && permite1XSinBasura && !falsoDominioL && !vetadoL && !freezeL && !acorraladoDefendiendoL && !estado.muroDefensivoContraL && gL <= gV && min >= 25 && dominaL && dominioTardioSuficienteL && estado.sotL >= 3 && p['1X'] >= umbralDoble && p.dnbL >= minDnbParaDoble && p.L < 0.52 && diferenciaGoles <= 1) {
        candidatos.push({
            clave: '1X',
            tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${local} o Empate (Doble Oportunidad 1X)`,
            jugadaLimpia: `${local} o Empate (1X)`,
            score: +p['1X'].toFixed(4),
            explicacion: `Ganas si ${local} gana o si el partido termina empatado.`
        });
    }
    if (min <= 74 && permiteX2SinBasura && !falsoDominioV && !vetadoV && !freezeV && !acorraladoDefendiendoV && !estado.muroDefensivoContraV && gV <= gL && min >= 25 && dominaV && dominioTardioSuficienteV && estado.sotV >= 3 && p.X2 >= umbralDoble && p.dnbV >= minDnbParaDoble && p.V < 0.52 && diferenciaGoles <= 1) {
        candidatos.push({
            clave: 'X2',
            tipo: 'DOBLE_OPORTUNIDAD',
            mercado: `${visita} o Empate (Doble Oportunidad X2)`,
            jugadaLimpia: `${visita} o Empate (X2)`,
            score: +p.X2.toFixed(4),
            explicacion: `Ganas si ${visita} gana o si el partido termina empatado.`
        });
    }
    if (min <= 74 && !falsoDominioL && !vetadoL && !freezeL && !acorraladoDefendiendoL && !estado.muroDefensivoContraL && dominaL && dominioTardioSuficienteL && p.dnbL >= umbralDnb && p.L < 0.65 && gL <= gV) {
        candidatos.push({
            clave: 'DNB_L',
            tipo: 'DNB',
            mercado: `${local} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${local} — Apuesta Sin Empate (DNB)`,
            score: +p.dnbL.toFixed(4),
            explicacion: `Ganas si gana ${local}. Si termina empatado te reembolsan la apuesta.`
        });
    }
    if (min <= 74 && !falsoDominioV && !vetadoV && !freezeV && !acorraladoDefendiendoV && !estado.muroDefensivoContraV && dominaV && dominioTardioSuficienteV && p.dnbV >= umbralDnb && p.V < 0.65 && gV <= gL) {
        candidatos.push({
            clave: 'DNB_V',
            tipo: 'DNB',
            mercado: `${visita} (Apuesta Sin Empate - DNB)`,
            jugadaLimpia: `${visita} — Apuesta Sin Empate (DNB)`,
            score: +p.dnbV.toFixed(4),
            explicacion: `Ganas si gana ${visita}. Si termina empatado te reembolsan la apuesta.`
        });
    }

    // 5C. HÁNDICAP ASIÁTICO EN VIVO (solo cuando spreadEsMarcadorFinal === true, p.ej. DraftKings marcador completo)
    if (cLive?.spreadEsMarcadorFinal && Number.isFinite(Number(cLive.spreadLinea)) && min >= 25 && min <= 78) {
        const spL = Number(cLive.spreadLinea);
        const bloqAhL = vetadoL || acorraladoDefendiendoL || (spL <= 0 && (falsoDominioL || estado.muroDefensivoContraL));
        if (Number(cLive.spreadLocal) >= 1.45 && !bloqAhL && gL <= gV) {
            const evAhL = evaluarHandicapAsiatico(estado, 'L', spL, Number(cLive.spreadLocal));
            if (evAhL && evAhL.probEfectiva >= (spL > 0 ? 0.60 : 0.57) && evAhL.ev >= 0.05 && evAhL.ev <= 0.30) {
                const txtSpL = spL >= 0 ? `+${spL}` : `${spL}`;
                candidatos.push({
                    clave: `AH_L_${spL}`,
                    tipo: 'HANDICAP',
                    mercado: `${local} Hándicap Asiático ${txtSpL}`,
                    jugadaLimpia: `${local} (${txtSpL})`,
                    score: +evAhL.probEfectiva.toFixed(4),
                    explicacion: `Hándicap asiático ${txtSpL} para ${local} con valor matemático positivo en vivo.`
                });
            }
        }
        const spV = -spL;
        const bloqAhV = vetadoV || acorraladoDefendiendoV || (spV <= 0 && (falsoDominioV || estado.muroDefensivoContraV));
        if (Number(cLive.spreadVisita) >= 1.45 && !bloqAhV && gV <= gL) {
            const evAhV = evaluarHandicapAsiatico(estado, 'V', spL, Number(cLive.spreadVisita));
            if (evAhV && evAhV.probEfectiva >= (spV > 0 ? 0.60 : 0.57) && evAhV.ev >= 0.05 && evAhV.ev <= 0.30) {
                const txtSpV = spV >= 0 ? `+${spV}` : `${spV}`;
                candidatos.push({
                    clave: `AH_V_${spV}`,
                    tipo: 'HANDICAP',
                    mercado: `${visita} Hándicap Asiático ${txtSpV}`,
                    jugadaLimpia: `${visita} (${txtSpV})`,
                    score: +evAhV.probEfectiva.toFixed(4),
                    explicacion: `Hándicap asiático ${txtSpV} para ${visita} con valor matemático positivo en vivo.`
                });
            }
        }
    }

    // 5B. AMBOS EQUIPOS ANOTAN (BTTS_SI): partido abierto con llegada real de ambos y al menos un cero
    if (!falsoPeligroReal && !segundoTiempoMuerto && (gL === 0 || gV === 0) && min >= 18 && min <= 75 &&
        estado.sotL >= 2 && estado.sotV >= 2 && estado.shotsL >= 3 && estado.shotsV >= 3 &&
        !vetadoL && !vetadoV && !(estado.muroDefensivoContraL || estado.muroDefensivoContraV) &&
        !sequiaReciente && Number.isFinite(p.btts) && p.btts >= 0.55) {
        candidatos.push({
            clave: 'BTTS_SI',
            tipo: 'BTTS',
            mercado: 'Ambos Equipos Anotan (Sí)',
            jugadaLimpia: 'Ambos Equipos Anotan (Sí)',
            score: +(p.btts).toFixed(4),
            explicacion: 'Aciertas si tanto el local como el visitante terminan el partido con al menos 1 gol.'
        });
    }

    // 6. MERCADOS DE 1.ER TIEMPO (1T): otro gol antes del descanso, empate 1T o ganador 1T
    if (estado.ht && min >= 14 && min <= 41) {
        const h = estado.ht;
        if (!ambosMuros && sinMuroBloqueante && presionAlta && min <= 38 && h.pGolAntesDescanso >= 0.56) {
            candidatos.push({
                clave: `HT_OVER_${lineaInmediata}`,
                tipo: 'PRIMER_TIEMPO',
                mercado: `Más de ${lineaInmediata} Goles (1er Tiempo)`,
                jugadaLimpia: `Más de ${lineaInmediata} Goles en 1er Tiempo (otro gol antes del descanso)`,
                score: +(h.pGolAntesDescanso - 0.02).toFixed(4),
                explicacion: `Aciertas si cae al menos un gol más antes del pitazo del descanso (1T > ${lineaInmediata}).`
            });
        }
        const tirosRealesConfirmadosHT = (estado.shotsL + estado.shotsV) >= 2 && (estado.clrL + estado.clrV + estado.sotL + estado.sotV) >= 2;
        const minMinimoHTCerrado = (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.60 ? 32 : 36;
        if (gL === gV && tirosRealesConfirmadosHT && min >= minMinimoHTCerrado && min <= 40 && (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.65 && estado.sotL === estado.sotV && (estado.corL + estado.corV) <= 2 && h.pE >= 0.56 && sotTotal <= 3 && (estado.shotsL + estado.shotsV) <= 6) {
            candidatos.push({
                clave: 'HT_E',
                tipo: 'PRIMER_TIEMPO',
                mercado: 'Empate en el 1er Tiempo (1T)',
                jugadaLimpia: 'Empate 1er Tiempo (1T)',
                score: +(h.pE - 0.03).toFixed(4),
                explicacion: 'Aciertas si el primer tiempo termina empatado al descanso.'
            });
        } else if (gL === gV && min <= 38) {
            if (!vetadoL && !estado.muroDefensivoContraL && dominaL && h.pL >= 0.50) {
                candidatos.push({
                    clave: 'HT_L',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: `${local} — Ganador 1er Tiempo (1T)`,
                    jugadaLimpia: `Gana ${local} el 1er Tiempo (1T)`,
                    score: +(h.pL - 0.02).toFixed(4),
                    explicacion: `Aciertas si ${local} se va ganando al descanso.`
                });
            }
            if (!vetadoV && !estado.muroDefensivoContraV && dominaV && h.pV >= 0.50) {
                candidatos.push({
                    clave: 'HT_V',
                    tipo: 'PRIMER_TIEMPO',
                    mercado: `${visita} — Ganador 1er Tiempo (1T)`,
                    jugadaLimpia: `Gana ${visita} el 1er Tiempo (1T)`,
                    score: +(h.pV - 0.02).toFixed(4),
                    explicacion: `Aciertas si ${visita} se va ganando al descanso.`
                });
            }
        }
        if (tirosRealesConfirmadosHT && min >= minMinimoHTCerrado && min <= 41 && (estado.lambdaVivoL + estado.lambdaVivoV) <= 1.65 && estado.sotL === estado.sotV && (estado.corL + estado.corV) <= 2 && ritmoBajo && !peligrososRealesUnder && (estado.shotsL + estado.shotsV) <= 6 && (1 - h.pGolAntesDescanso) >= 0.72) {
            candidatos.push({
                clave: `HT_UNDER_${lineaInmediata}`,
                tipo: 'PRIMER_TIEMPO',
                mercado: `Menos de ${lineaInmediata} Goles (1er Tiempo)`,
                jugadaLimpia: `Menos de ${lineaInmediata} Goles en 1er Tiempo (sin más goles antes del descanso)`,
                score: +((1 - h.pGolAntesDescanso) - 0.07).toFixed(4),
                explicacion: `Aciertas si no caen más goles antes del descanso (1T < ${lineaInmediata}).`
            });
        }
    }

    // Auto-Gating Beta-Binomial por [Mercado × Franja de Minuto] + Ranking por Lift Táctico sobre línea base de reloj/marcador
    const autoGating = ((!process.env.NODE_TEST_CONTEXT || info.dbOverride) && CALIBRADOR_VIVO && typeof CALIBRADOR_VIVO.obtenerAutoGatingMercadoMinuto === 'function')
        ? CALIBRADOR_VIVO.obtenerAutoGatingMercadoMinuto(info.dbOverride || null)
        : null;
    const remReloj = U.clamp((90 - min) / 90, 0.04, 1.0);
    const lamReloj = 2.60 * remReloj;
    const p1GolReloj = 1 - Math.exp(-lamReloj);
    const p2GolReloj = 1 - Math.exp(-lamReloj) * (1 + lamReloj);
    const calcularProbBaseReloj = (clave) => {
        const c = String(clave || '');
        if (c.startsWith('OVER_')) {
            const lin = Number(c.slice(5));
            const faltan = Math.max(1, Math.ceil(lin - (gL + gV)));
            return faltan === 1 ? p1GolReloj : p2GolReloj;
        }
        if (c.startsWith('UNDER_')) {
            const lin = Number(c.slice(6));
            const maxAdic = Math.floor(lin - (gL + gV));
            return maxAdic <= 0 ? (1 - p1GolReloj) : (1 - p2GolReloj);
        }
        if (c === '1X' || c === 'X2') return 0.66 + 0.16 * (1 - remReloj);
        if (c.startsWith('DNB_')) return 0.54;
        if (c === 'L' || c === 'V') return 0.38 * remReloj + 0.16;
        if (c === 'E') return 0.26 + 0.50 * (1 - remReloj);
        return 0.62;
    };

    const candidatosFiltrados = [];
    const candidatosTodos = []; // Fase 2: TODOS los evaluados, con su bloqueo (antes del filtro)
    const registrarTodos = (cand, bloqueo) => {
        candidatosTodos.push({
            clave: cand.clave,
            prob: Number(cand.prob ?? cand.score) || 0,
            cuota: Number.isFinite(Number(cand.cuotaMercado)) ? Number(cand.cuotaMercado) : null,
            ev: Number.isFinite(Number(cand.ev)) ? Number(cand.ev) : null,
            cuotaEsLive: Boolean(cand.cuotaEsLive),
            bloqueo: bloqueo || null
        });
    };
    for (const cand of candidatos) {
        const detLive = resolverCuotaDetalleParaMercado(cand, info.cuotas, {
            minuto: estado.minuto,
            golesActuales: estado.golesActuales,
            marcadorEmpatado: gL === gV
        });
        if (detLive && detLive.esLive && detLive.cuota > 1.01) {
            cand.cuotaMercado = detLive.cuota;
            cand.cuotaEsLive = true;
            if (Number.isFinite(detLive.probMkt)) cand.probMercadoLive = +detLive.probMkt.toFixed(4);
        }
        const ag = autoGating ? autoGating.evaluar(cand.clave, min, cand.mercado) : null;
        if (ag?.vetado) {
            const bloq = `Auto-Gating Bayesiano: mercado ${ag.bucket} en franja ${ag.franja} vetado por bajo acierto histórico (${ag.g}/${ag.n}).`;
            bloqueos.push(bloq);
            registrarTodos(cand, bloq);
            continue;
        }
        const probBruta = Number(cand.score) || 0;
        if (formaL && formaV && String(cand.clave || '') === 'BTTS_SI' && (gL === 0 || gV === 0)) {
            const ladoCero = gV === 0 ? formaV : formaL;
            const splitCero = gV === 0 ? ladoCero.splitFuera : ladoCero.splitCasa;
            const pjCero = splitCero?.pj >= 4 ? splitCero.pj : (ladoCero?.pj || 0);
            const anoteCero = splitCero?.pj >= 4 && Number.isFinite(splitCero.tasaAnote) ? splitCero.tasaAnote : ladoCero?.tasaAnote;
            const sotCero = gV === 0 ? (estado.sotV || 0) : (estado.sotL || 0);
            if (pjCero >= 5 && Number.isFinite(anoteCero) && anoteCero < 0.40 && sotCero < 3) {
                const bloq = `Coherencia BTTS: equipo sin goles anota poco en esa condición (${Math.round(anoteCero * 100)} pct) y suma ${sotCero} al arco.`;
                bloqueos.push(bloq);
                registrarTodos(cand, bloq);
                continue;
            }
        }
        if (detLive?.esLive && Number.isFinite(detLive.probMkt)) {
            const diffMkt = probBruta - detLive.probMkt;
            const sinVentajaExtrema = estado.rojasL === estado.rojasV && Math.max(estado.sotL || 0, estado.sotV || 0) < 5;
            if ((probBruta >= 0.72 && detLive.probMkt < 0.50 && diffMkt >= 0.22) ||
                (sinVentajaExtrema && detLive.probMkt < 0.46 && diffMkt >= 0.22)) {
                const bloq = `Consenso mercado live: el precio real en vivo (${detLive.cuota}) contradice fuertemente a ${cand.clave}; jugada vetada por seguridad.`;
                bloqueos.push(bloq);
                registrarTodos(cand, bloq);
                continue;
            }
        }
        if (ag?.deltaUmbral > 0 && probBruta < 0.70 + ag.deltaUmbral) {
            registrarTodos(cand, `Auto-Gating: probabilidad ${probBruta.toFixed(2)} por debajo del umbral con delta (${(0.70 + ag.deltaUmbral).toFixed(2)}).`);
            continue;
        }
        const pBaseReloj = calcularProbBaseReloj(cand.clave);
        const lift = +(probBruta - pBaseReloj).toFixed(4);
        cand.probBruta = probBruta;
        cand.liftTactico = lift;
        if (ag && ag.n > 0) {
            cand.autoGating = { tasaBayes: ag.tasaBayes, n: ag.n, bonoScore: ag.bonoScore };
        }
        let ajusteValorLive = 0;
        if (cand.cuotaEsLive && Number.isFinite(cand.cuotaMercado) && cand.cuotaMercado > 1.01) {
            if (cand.cuotaMercado < 1.45) {
                const bloq = `Cuota live baja (${cand.cuotaMercado.toFixed(2)} < 1.45) en ${cand.clave}: descartada para priorizar cuotas rentables.`;
                bloqueos.push(bloq);
                registrarTodos(cand, bloq);
                continue;
            }
            const mTotAs = String(cand.clave || '').match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
            let evCalc = null;
            if (mTotAs && Math.abs((Number(mTotAs[2]) * 2) - Math.round(Number(mTotAs[2]) * 2)) > 0.05) {
                evCalc = evaluarTotalAsiatico(estado, mTotAs[1], Number(mTotAs[2]), cand.cuotaMercado)?.ev;
            }
            cand.ev = Number.isFinite(evCalc) ? evCalc : +(probBruta * cand.cuotaMercado - 1).toFixed(4);
            if (cand.ev < 0) {
                const bloq = `Sin valor esperado positivo (${cand.clave} @ ${cand.cuotaMercado.toFixed(2)}, EV ${(cand.ev * 100).toFixed(1)} pct < 0 pct): descartada.`;
                bloqueos.push(bloq);
                registrarTodos(cand, bloq);
                continue;
            }
            if (cand.ev >= 0.36 && Number.isFinite(cand.probMercadoLive) && cand.probMercadoLive < 0.48 && (probBruta - cand.probMercadoLive) >= 0.20) {
                const bloq = `Cuota live congelada o desfasada (${cand.clave} @ ${cand.cuotaMercado.toFixed(2)}, EV irreal +${(cand.ev * 100).toFixed(0)} pct): descartada para esperar actualización de la casa.`;
                bloqueos.push(bloq);
                registrarTodos(cand, bloq);
                continue;
            }
            ajusteValorLive = 0.14 + U.clamp(0.55 * cand.ev, 0, 0.22);
            if (cand.cuotaMercado >= 1.55 && cand.cuotaMercado <= 2.60) ajusteValorLive += 0.04;
        } else if (probBruta > 0.73) {
            // Sin cuota live explícita, penaliza mercados muy probables cuya cuota implícita ronda < 1.37
            ajusteValorLive = -0.18;
        }
        cand.score = +(probBruta + U.clamp(0.18 * lift, -0.03, 0.05) + (ag?.bonoScore || 0) + ajusteValorLive).toFixed(4);
        candidatosFiltrados.push(cand);
        registrarTodos(cand, null); // aprobado por el modelo (sin bloqueo)
    }

    candidatos.length = 0;
    candidatos.push(...candidatosFiltrados);
    candidatos.sort((a, b) => b.score - a.score);

    if (!candidatos.length) {
        const razones = [];
        if (info.telemetriaDisponible) {
            razones.push(`En cancha (${info.estado || min + "'"}): ${local} ${estado.sotL} al arco (${estado.shotsL} tiros, ${estado.corL} córners, ${estado.clrL} despejes) vs ${visita} ${estado.sotV} al arco (${estado.shotsV} tiros, ${estado.corV} córners, ${estado.clrV} despejes).`);
        }
        razones.push(...bloqueos);
        if (!bloqueos.length) {
            if (!info.telemetriaDisponible) {
                razones.push(`Trámite muy equilibrado en el minuto ${min}' (al arco: ${local} ${estado.sotL} vs ${visita} ${estado.sotV}; despejes: ${estado.clrL} vs ${estado.clrV}).`);
            }
            razones.push('Sin ventaja estadística clara todavía; partido de riesgo alto.');
        }
        const inclinacion = calcularMejorInclinacion(info, estado);
        return {
            operar: false,
            decision: min >= 84
                ? 'TRAMO FINAL · RIESGO ALTO'
                : (!info.telemetriaDisponible ? 'SIN TELEMETRÍA EN VIVO' : 'PARTIDO CERRADO · RIESGO ALTO'),
            jugada: null,
            inclinacion,
            alternativa: null,
            motivos: razones,
            candidatosTodos,
            bloqueosModelo: bloqueos.slice(0, 10),
            scoreInterno: 0
        };
    }

    const principal = candidatos[0];
    const probRef = obtenerProbTesis(principal.clave, estado) || principal.score || 0.70;
    principal.probModelo = +Number(probRef).toFixed(4);
    const alternativa = candidatos.find(c =>
        c.clave !== principal.clave &&
        (c.tipo === 'DOBLE_OPORTUNIDAD' || c.tipo === 'DNB' || c.tipo !== principal.tipo)
    ) || null;

    const motivos = construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos, principal });

    return {
        operar: true,
        decision: 'JUGADA DETECTADA',
        jugada: principal,
        alternativa,
        candidatosTop: candidatos.slice(0, 4),
        candidatosTodos,
        bloqueosModelo: bloqueos.slice(0, 10),
        motivos,
        scoreInterno: +principal.score.toFixed(3)
    };
}

/**
 * Calcula la lectura más probable cuando un partido está cerrado (operar === false),
 * ordenada estrictamente por probabilidad sin forzar cuotas altas.
 */
function calcularMejorInclinacion(info, estado) {
    if (!info || !estado?.probs) return null;
    const p = estado.probs;
    const local = info.local?.nombre || 'Local';
    const visita = info.visitante?.nombre || 'Visita';
    const min = Number(estado.minuto) || 0;
    const gL = Number(info.local?.goles) || 0;
    const gV = Number(info.visitante?.goles) || 0;
    const gAct = gL + gV;
    const lineaInm = gAct + 0.5;
    const opciones = [];

    const pushOpt = (clave, jugadaLimpia, prob, explicacion) => {
        if (!Number.isFinite(prob) || prob < 0.45) return;
        opciones.push({ clave, jugadaLimpia, prob: +prob.toFixed(4), explicacion });
    };

    if (lineaInm === 0.5 && min < 50) {
        if (Number.isFinite(p.over15) && p.over15 >= 0.55) {
            pushOpt('OVER_1.5', 'Más de 1.5 Goles', p.over15, 'Aciertas si en el partido se anotan 2 o más goles en total.');
        }
        if (min <= 35 && estado.ht && estado.ht.pGolAntesDescanso >= 0.55) {
            pushOpt('HT_OVER_0.5', 'Más de 0.5 Goles en 1er Tiempo (1T)', estado.ht.pGolAntesDescanso, 'Aciertas si cae al menos 1 gol antes del descanso.');
        }
    } else if (min >= 50 || gAct >= 1) {
        if (p.alMenosUnGolMas >= 0.55) {
            pushOpt(`OVER_${lineaInm}`, `Más de ${lineaInm} Goles`, p.alMenosUnGolMas, `Aciertas si cae al menos 1 gol más (total > ${lineaInm}).`);
        }
        if (p.sinMasGoles >= 0.55) {
            pushOpt(`UNDER_${lineaInm}`, `Menos de ${lineaInm} Goles`, p.sinMasGoles, `Aciertas si no caen más goles (total < ${lineaInm}).`);
        }
    }
    if (gAct === 0 && min === 0) {
        if (p.over25 >= 0.54) pushOpt('OVER_2.5', 'Más de 2.5 Goles', p.over25, 'Aciertas si se anotan 3 o más goles en el partido.');
        if (p.under25 >= 0.56) pushOpt('UNDER_2.5', 'Menos de 2.5 Goles', p.under25, 'Aciertas si hay 2 goles o menos en total.');
    }

    if (gL <= gV && p['1X'] >= 0.65) pushOpt('1X', `${local} o Empate (1X)`, p['1X'], `Ganas si ${local} gana o empata.`);
    if (gV <= gL && p.X2 >= 0.65) pushOpt('X2', `${visita} o Empate (X2)`, p.X2, `Ganas si ${visita} gana o empata.`);
    if (gL <= gV && p.dnbL >= 0.58) pushOpt('DNB_L', `${local} — Apuesta Sin Empate (DNB)`, p.dnbL, `Ganas si gana ${local}; si empatan te reembolsan.`);
    if (gV <= gL && p.dnbV >= 0.58) pushOpt('DNB_V', `${visita} — Apuesta Sin Empate (DNB)`, p.dnbV, `Ganas si gana ${visita}; si empatan te reembolsan.`);
    if (gL <= gV && p.L >= 0.52) pushOpt('L', `Gana ${local}`, p.L, `Ganas si ${local} gana el partido.`);
    if (gV <= gL && p.V >= 0.52) pushOpt('V', `Gana ${visita}`, p.V, `Ganas si ${visita} gana el partido.`);

    opciones.sort((a, b) => b.prob - a.prob);
    return opciones[0] || null;
}

function construirMotivosTacticos({ info, estado, formaL, formaV, delta, casosSimilares, bloqueos }) {
    const local = info.local.nombre;
    const visita = info.visitante.nombre;
    const motivos = [];

    if (info.telemetriaDisponible) {
        const blkTextL = estado.blkV > 0 ? `, ${estado.blkV} bloqueados` : '';
        const blkTextV = estado.blkL > 0 ? `, ${estado.blkL} bloqueados` : '';
        motivos.push(
            `En cancha (${info.estado || estado.minuto + "'"}): ` +
            `${local} ${estado.sotL} al arco (${estado.shotsL} tiros${blkTextL}, ${estado.corL} córners) ` +
            `vs ${visita} ${estado.sotV} al arco (${estado.shotsV} tiros${blkTextV}, ${estado.corV} córners).`
        );

        const hayDefensa = (estado.clrL + estado.clrV) >= 10 || (estado.ycL + estado.ycV) >= 2 || (estado.crsL + estado.crsV) >= 12;
        if (hayDefensa) {
            const cenL = estado.crsL > 0 ? `, ${estado.acrL}/${estado.crsL} centros` : '';
            const cenV = estado.crsV > 0 ? `, ${estado.acrV}/${estado.crsV} centros` : '';
            motivos.push(
                `Desgaste y área: ${local} (${estado.clrL} despejes, ${estado.ycL} amarillas${cenL}) · ` +
                `${visita} (${estado.clrV} despejes, ${estado.ycV} amarillas${cenV}).`
            );
        }

        if (delta?.disponible && (delta.deltaSotL + delta.deltaSotV + delta.deltaCorL + delta.deltaCorV) > 0) {
            motivos.push(
                `Ritmo reciente (últimos ${delta.deltaMin} min): ` +
                `${local} ${delta.deltaSotL} al arco (${delta.deltaCorL} córners) · ` +
                `${visita} ${delta.deltaSotV} al arco (${delta.deltaCorV} córners).`
            );
        }
    }

    if (estado.rojasL > 0 || estado.rojasV > 0) {
        motivos.push(`Expulsiones: ${local} ${estado.rojasL} roja(s) | ${visita} ${estado.rojasV} roja(s).`);
    }

    const c = info.cuotas;
    if (c?.live && (c.live.completo1X2 || c.live.completosTotales)) {
        const partesLive = [];
        if (c.live.completo1X2) {
            partesLive.push(`1X2 vivo ${c.live.H} / ${c.live.D} / ${c.live.A}${c.completo1X2 ? ` (cierre ${c.H} / ${c.D} / ${c.A})` : ''}`);
        }
        if (c.live.completosTotales) {
            partesLive.push(`línea ${c.live.lineaTotales} goles (Over ${c.live.Over} / Under ${c.live.Under})`);
        }
        if (partesLive.length) {
            motivos.push(`Mercado en vivo (${c.live.proveedor}): ${partesLive.join(' · ')}.`);
        }
    } else if (c?.completo1X2) {
        motivos.push(`Referencia pre-partido (${c.proveedor}): 1X2 ${c.H} / ${c.D} / ${c.A}.`);
    }

    const tL = info.tabla?.local;
    const tV = info.tabla?.visita;
    if (tL?.rank || tV?.rank) {
        const txtL = tL?.rank ? `${local} puesto ${tL.rank} (${tL.points ?? '-'} pts)` : `${local} s/d`;
        const txtV = tV?.rank ? `${visita} puesto ${tV.rank} (${tV.points ?? '-'} pts)` : `${visita} s/d`;
        motivos.push(`Tabla: ${txtL} vs ${txtV}.`);
    }

    const uL = info.ultimos5?.local;
    const uV = info.ultimos5?.visita;
    if (uL?.lista?.length || uV?.lista?.length) {
        const fmtU = (u, nom) => u?.lista?.length
            ? `${nom} [${u.racha}: ${u.lista.slice(0, 3).map(x => `${x.res} ${x.score} vs ${x.rival}`).join(', ')}]`
            : `${nom} s/d`;
        motivos.push(`Últimos juegos: ${fmtU(uL, local)} · ${fmtU(uV, visita)}.`);
    } else if (formaL?.pj || formaV?.pj) {
        const pct = (v) => Number.isFinite(v) ? `, ${Math.round(v * 100)} pct O2.5` : '';
        const fL = formaL?.pj ? `${local} (${formaL.pj} PJ: ${formaL.gfMedio} GF / ${formaL.gcMedio} GC${pct(formaL.tasaOver25)})` : `${local} sin historial reciente`;
        const fV = formaV?.pj ? `${visita} (${formaV.pj} PJ: ${formaV.gfMedio} GF / ${formaV.gcMedio} GC${pct(formaV.tasaOver25)})` : `${visita} sin historial reciente`;
        motivos.push(`Forma real: ${fL} · ${fV}.`);
    }

    if (Array.isArray(info.eventosClave) && info.eventosClave.length) {
        const resumenEv = info.eventosClave.slice(-3)
            .map(e => `${e.min} ${e.tipo}${e.equipo ? ` (${e.equipo})` : ''}`)
            .join(' · ');
        motivos.push(`Eventos recientes: ${resumenEv}.`);
    }

    if (casosSimilares?.resumenTexto) {
        motivos.push(String(casosSimilares.resumenTexto).replace(/%/g, ' pct'));
    }
    if (bloqueos.length) motivos.push(`Lectura filtrada: ${bloqueos[0]}`);
    return motivos;
}


/**
 * Verifica si una jugada oficial fijada anteriormente ya se resolvió con el marcador/minuto actual
 * (ej: Más de 1.5 Goles cuando ya van 3-0, o Más de 0.5 1T cuando ya están en HT 2-0).
 */
function estadoJugadaBloqueadaEnVivo(clave, mercado, info, estado) {
    const c = String(clave || '').toUpperCase();
    const m = String(mercado || '').toLowerCase();
    const gL = Number(info?.local?.goles) || 0;
    const gV = Number(info?.visitante?.goles) || 0;
    const gAct = gL + gV;
    const min = Number(estado?.minuto ?? info?.minuto) || 0;
    const esHT = /HT|Halftime|Descanso|Entretiempo/i.test(String(info?.estado || '')) || min >= 45;

    const es1T = c.startsWith('HT_') || /1\.?er\s*tiempo|\(1t\)|primer\s*tiempo/i.test(m);
    const mOver = c.match(/^(?:HT_)?OVER_(\d+(?:\.\d+)?)$/) || m.match(/m[aá]s\s+de\s+(\d+(?:\.\d+)?)/i);
    if (mOver) {
        const linea = Number(mOver[1]);
        if (gAct > linea) return 'YA_GANADA';
        if (es1T && esHT) return 'YA_CERRADA_1T';
        return 'ACTIVA';
    }
    const mUnder = c.match(/^(?:HT_)?UNDER_(\d+(?:\.\d+)?)$/) || m.match(/menos\s+de\s+(\d+(?:\.\d+)?)/i);
    if (mUnder) {
        const linea = Number(mUnder[1]);
        if (gAct > linea) return 'YA_PERDIDA';
        if (es1T && esHT) return 'YA_GANADA';
        return 'ACTIVA';
    }
    if (c === 'BTTS_SI' || /ambos.*anotan.*s[ií]/i.test(m)) {
        return (gL >= 1 && gV >= 1) ? 'YA_GANADA' : 'ACTIVA';
    }
    if (es1T && esHT) return 'YA_CERRADA_1T';
    return 'ACTIVA';
}

function registrarJugadaOficialAnalisis(analisis, { origen = 'USUARIO' } = {}) {
    if (!AA || process.env.NODE_TEST_CONTEXT || !analisis?.info?.partidoId || !analisis?.info?.esEnVivo) return false;
    const { info, base, estado, seleccion } = analisis;
    if (!seleccion?.operar || !seleccion?.jugada) return false;
    try {
        const oficial = typeof AA.obtenerJugadaOficialPartido === 'function'
            ? AA.obtenerJugadaOficialPartido(info.partidoId)
            : null;
        if (oficial && oficial.mercado) {
            if (origen !== 'CENTINELA' && typeof AA.marcarJugadaMostradaAlUsuario === 'function') {
                AA.marcarJugadaMostradaAlUsuario(info.partidoId, origen);
            }
            return true;
        }
        const p = [estado.probs.L, estado.probs.E, estado.probs.V];
        const c = info.cuotas || null;
        const esUsuario = origen !== 'CENTINELA';
        AA.guardarPrediccion({
            partidoId: info.partidoId,
            ligaId: info.ligaId,
            local: info.local.nombre,
            visita: info.visitante.nombre,
            p, pDC: p, pML: p, pQ: p,
            cuotas: c ? { H: c.H, D: c.D, A: c.A, Over: c.Over, Under: c.Under } : null,
            mercado: seleccion.jugada.mercado || seleccion.jugada.jugadaLimpia,
            cuota: seleccion.jugada.cuotaMercado ?? resolverCuotaRealParaMercado(seleccion.jugada, info.cuotas, { minuto: info.minuto, golesActuales: estado.golesActuales }),
            aprobado: 1,
            motivo: seleccion.decision,
            minuto: info.minuto,
            metadata: {
                tipo: 'ANALISIS_VIVO_GLOBAL',
                versionMotor: 'v2_puro',
                origen,
                mostradoAlUsuario: esUsuario,
                origenUsuario: esUsuario ? origen : null,
                mostradoAlUsuarioEn: esUsuario ? new Date().toISOString() : null,
                origenFuerza: base?.origenFuerza || null,
                lambdaBaseL: base?.lambdaBaseL ?? null,
                lambdaBaseV: base?.lambdaBaseV ?? null,
                telemetriaDisponible: info.telemetriaDisponible,
                calidadDatos: info.calidadDatos || null,
                eliminatoria: info.eliminatoria?.esVuelta || info.eliminatoria?.esAmistoso ? info.eliminatoria : null,
                claveJugada: seleccion.jugada.clave || null,
                cuotaMinima: seleccion.jugada.cuotaMinima ?? null,
                evEstimado: seleccion.jugada.ev ?? null,
                cuotaEsLive: Boolean(seleccion.jugada.cuotaEsLive),
                timestampCuota: seleccion.jugada.cuotaEsLive ? new Date().toISOString() : null,
                marcador: { local: info.local.goles, visitante: info.visitante.goles },
                golesAlMomento: { local: info.local.goles, visita: info.visitante.goles },
                statsL: info.statsL,
                statsV: info.statsV,
                contextoVivo: info.contextoVivo?.disponible ? {
                    lesiones: (info.contextoVivo.lesiones || []).slice(0, 4).map(x => `${x.jugador || x.equipo} (${x.min})`),
                    porteroSalioL: info.contextoVivo.porteroSalioL,
                    porteroSalioV: info.contextoVivo.porteroSalioV,
                    palosL: info.contextoVivo.palosL,
                    palosV: info.contextoVivo.palosV,
                    ocasionClaraL: info.contextoVivo.ocasionClaraL,
                    ocasionClaraV: info.contextoVivo.ocasionClaraV
                } : null
            }
        });
        return true;
    } catch (e) {
        return false;
    }
}

async function analizarPartidoEnVivo(partidoSeed, { guardarSnapshot = true, origen = 'USUARIO', registrarOficial = true } = {}) {
    const pid = partidoSeed?.id || partidoSeed?.partidoId;
    const info = await obtenerResumenEnVivoESPN(pid);
    if (!info.ligaId || info.ligaId === 'soccer') {
        info.ligaId = partidoSeed.ligaId || info.ligaId;
        info.ligaNombre = partidoSeed.ligaNombre || info.ligaNombre;
    }

    const idL = info.local.id || partidoSeed.local?.id;
    const idV = info.visitante.id || partidoSeed.visitante?.id;
    const puedeCruzarXI = Boolean(info.alineaciones?.disponible && info.ligaId && info.ligaId !== 'soccer' && (info.minuto || 0) <= 65);
    const [formaL, formaV, plantillaL, plantillaV] = await Promise.all([
        obtenerFormaEquipoESPN(idL),
        obtenerFormaEquipoESPN(idV),
        puedeCruzarXI && idL ? PLANTILLA_XG.obtenerPlantillaXGESPN(info.ligaId, idL).catch(() => null) : Promise.resolve(null),
        puedeCruzarXI && idV ? PLANTILLA_XG.obtenerPlantillaXGESPN(info.ligaId, idV).catch(() => null) : Promise.resolve(null)
    ]);

    const baseCruda = estimarFuerzaBase({
        ligaId: info.ligaId,
        local: info.local.nombre,
        visita: info.visitante.nombre,
        formaL,
        formaV,
        cuotas: info.cuotas,
        tabla: info.tabla || null,
        xgL: plantillaL || null,
        xgV: plantillaV || null
    });
    const base = calibrarLambdasPreviaConTotales(baseCruda, info.cuotas, {
        ligaId: info.ligaId,
        ligaNombre: info.ligaNombre
    });
    if (puedeCruzarXI && (plantillaL || plantillaV)) {
        const impactoXI = PLANTILLA_XG.detectarAusenciasClaveEnXI(info.alineaciones, plantillaL, plantillaV);
        if (impactoXI) {
            info.impactoLesiones = impactoXI;
            const multL = (impactoXI.L?.factorAtaque || 1) * (impactoXI.V?.factorDefensaRival || 1);
            const multV = (impactoXI.V?.factorAtaque || 1) * (impactoXI.L?.factorDefensaRival || 1);
            base.lambdaBaseL = +U.clamp(base.lambdaBaseL * multL, 0.35, 3.4).toFixed(3);
            base.lambdaBaseV = +U.clamp(base.lambdaBaseV * multV, 0.35, 3.4).toFixed(3);
        }
    }

    const delta = (MEMORIA_CASOS && info.esEnVivo && info.telemetriaDisponible)
        ? MEMORIA_CASOS.calcularDeltaReciente(info.partidoId, info.minuto, info.statsL, info.statsV)
        : null;

    const estado = calcularEstadoEnVivo({
        ligaId: info.ligaId || null,
        minuto: info.minuto,
        esTiempoAnadido: info.esTiempoAnadido,
        golesLocal: info.local.goles,
        golesVisita: info.visitante.goles,
        statsL: info.statsL,
        statsV: info.statsV,
        rojasLocal: info.local.rojas,
        rojasVisita: info.visitante.rojas,
        telemetriaDisponible: info.telemetriaDisponible,
        lambdaBaseL: base.lambdaBaseL,
        lambdaBaseV: base.lambdaBaseV,
        rho: base.rho,
        delta,
        cuotasLive: info.cuotas?.live || null,
        cuotasPre: info.cuotas || null,
        tabla: info.tabla || null,
        alineaciones: info.alineaciones || null,
        contextoVivo: info.contextoVivo || null,
        eliminatoria: info.eliminatoria || null,
        formaL,
        formaV
    });

    // Materia prima para medir el impacto real de penales, rojas, cambios y
    // lesiones. No altera la selección ni la calibración: solo registra.
    if (!process.env.NODE_TEST_CONTEXT && info.esEnVivo) {
        try { EVENTOS_VIVO.guardarDesdeInfo(info, estado); } catch (_) {}
    }

    const casosSimilares = (MEMORIA_CASOS && info.esEnVivo && info.telemetriaDisponible)
        ? MEMORIA_CASOS.buscarCasosSimilares({
            minuto: info.minuto,
            gL: info.local.goles,
            gV: info.visitante.goles,
            sotL: estado.sotL,
            sotV: estado.sotV,
            corL: estado.corL,
            corV: estado.corV,
            rojasL: estado.rojasL,
            rojasV: estado.rojasV,
            deltaSotL: delta?.deltaSotL || 0,
            deltaSotV: delta?.deltaSotV || 0
        })
        : null;

    const seleccion = seleccionarJugadaEnVivo({ info, estado, formaL, formaV, delta, casosSimilares });

    // REGLA INMUTABLE: 1 PARTIDO = 1 SOLA JUGADA OFICIAL (la primera emitida).
    // Si este partido ya tiene una jugada oficial guardada en BD, se mantiene esa misma jugada
    // y jamás se sugiere ni se guarda una segunda apuesta distinta para el mismo partido.
    if (AA && info.esEnVivo && info.partidoId && !process.env.NODE_TEST_CONTEXT) {
        try {
            const oficial = typeof AA.obtenerJugadaOficialPartido === 'function'
                ? AA.obtenerJugadaOficialPartido(info.partidoId)
                : null;
            if (oficial && oficial.mercado) {
                let metaOf = {};
                try { metaOf = JSON.parse(oficial.metadata_json || '{}') || {}; } catch (_) {}
                const claveOf = metaOf.claveJugada || null;
                const marcOf = metaOf.marcador
                    ? `${metaOf.marcador.local}-${metaOf.marcador.visitante ?? metaOf.marcador.visita ?? 0}`
                    : null;
                const cuotaOf = (oficial.cuota !== null && oficial.cuota !== undefined && Number(oficial.cuota) > 1.01)
                    ? Number(oficial.cuota)
                    : null;
                const estOf = estadoJugadaBloqueadaEnVivo(claveOf, oficial.mercado, info, estado);
                const yaFueMostradaAlUsuario = Boolean(metaOf.mostradoAlUsuario);

                if (estOf === 'ACTIVA' && (yaFueMostradaAlUsuario || seleccion.operar)) {
                    seleccion.operar = true;
                    seleccion.decision = 'JUGADA OFICIAL EN CURSO';
                    seleccion.jugada = {
                        clave: claveOf,
                        tipo: seleccion.jugada?.tipo || 'OFICIAL',
                        mercado: oficial.mercado,
                        jugadaLimpia: oficial.mercado.replace(/1\.er/gi, '1er'),
                        cuotaMercado: cuotaOf,
                        cuotaEsLive: Boolean(metaOf.cuotaEsLive && cuotaOf),
                        esJugadaBloqueada: true,
                        estadoOficial: estOf,
                        minutoOriginal: oficial.minuto,
                        marcadorOriginal: marcOf,
                        explicacion: `Jugada oficial única fijada en el min ${oficial.minuto ?? '-'}'.`
                    };
                    seleccion.alternativa = null;
                    if (registrarOficial && origen !== 'CENTINELA' && typeof AA.marcarJugadaMostradaAlUsuario === 'function') {
                        AA.marcarJugadaMostradaAlUsuario(info.partidoId, origen);
                    }
                } else if (estOf !== 'ACTIVA') {
                    // La jugada oficial fijada ya se resolvió (ej: Más de 1.5 cuando ya van 3-0, o 1T ya terminó):
                    // NO volver a ofrecerla como apuesta activa en /radar ni inventar una 2.ª apuesta.
                    const etiqRes = estOf === 'YA_GANADA' ? 'YA ACERTADA' : (estOf === 'YA_PERDIDA' ? 'YA FALLADA' : '1T FINALIZADO');
                    seleccion.operar = false;
                    seleccion.decision = `JUGADA OFICIAL (min ${oficial.minuto ?? '-'}'): ${oficial.mercado.replace(/1\.er/gi, '1er')} — ${etiqRes}`;
                    seleccion.jugada = null;
                    seleccion.inclinacion = null;
                    seleccion.alternativa = null;
                    seleccion.estadoOficial = estOf;
                }
            } else if (registrarOficial && seleccion.operar && seleccion.jugada && (info.telemetriaDisponible || guardarSnapshot || seleccion.jugada.clave)) {
                registrarJugadaOficialAnalisis({ info, base, estado, seleccion }, { origen });
            }
        } catch (e) {}
    }

    if (guardarSnapshot && AA && info.esEnVivo && (info.telemetriaDisponible || !seleccion.operar)) {
        try {
            let omitirPredDuplicada = false;
            try {
                const dbQuant = require('../../base_datos_quant').obtenerDB();
                if (dbQuant && info.partidoId) {
                    const pidStr = String(info.partidoId);
                    // Solo las jugadas oficiales son inmutables (1 por partido).
                    // Los pronósticos vetados se guardan por minuto para poder
                    // medir después si el modelo acertaba aunque no se apostara.
                    const yaExiste = seleccion.operar
                        ? dbQuant.prepare(`SELECT 1 FROM predicciones_ia WHERE partido_id = ? AND aprobado = 1 LIMIT 1`).get(pidStr)
                        : null;
                    if (yaExiste) omitirPredDuplicada = true;
                }
            } catch (e) {}

            if (!omitirPredDuplicada) {
                const p = [estado.probs.L, estado.probs.E, estado.probs.V];
                const c = info.cuotas || null;
                const esUsuarioSnap = origen !== 'CENTINELA';
                // Si la IA vetó, `seleccion.jugada` es null pero `jugadaVetada`
                // conserva el mercado que el modelo habría elegido. Se guarda
                // con aprobado=0 para el historial, nunca como apuesta.
                const jHist = seleccion.operar ? seleccion.jugada : (seleccion.jugadaVetada || null);
                const esVetada = !seleccion.operar && Boolean(jHist?.mercado);
                AA.guardarPrediccion({
                    partidoId: info.partidoId,
                    ligaId: info.ligaId,
                    local: info.local.nombre,
                    visita: info.visitante.nombre,
                    p, pDC: p, pML: p, pQ: p,
                    cuotas: c ? { H: c.H, D: c.D, A: c.A, Over: c.Over, Under: c.Under } : null,
                    mercado: jHist?.mercado || null,
                    cuota: jHist?.cuotaMercado ?? resolverCuotaRealParaMercado(jHist, info.cuotas, { minuto: info.minuto, golesActuales: estado.golesActuales }),
                    aprobado: seleccion.operar ? 1 : 0,
                    prediccionVetada: esVetada,
                    motivo: seleccion.decision,
                    minuto: info.minuto,
                    metadata: {
                        tipo: 'ANALISIS_VIVO_GLOBAL',
                        origen,
                        mostradoAlUsuario: esUsuarioSnap,
                        origenUsuario: esUsuarioSnap ? origen : null,
                        origenFuerza: base.origenFuerza,
                        telemetriaDisponible: info.telemetriaDisponible,
                        claveJugada: jHist?.clave || null,
                        evEstimado: jHist?.ev ?? null,
                        probabilidadModelo: jHist?.prob ?? jHist?.probBruta ?? jHist?.probModelo ?? null,
                        cuotaEsLive: Boolean(jHist?.cuotaEsLive),
                        timestampCuota: jHist?.cuotaEsLive ? new Date().toISOString() : null,
                        prediccionVetada: esVetada,
                        origenVeto: esVetada ? (seleccion.iaAplicada ? 'IA' : 'MODELO') : null,
                        razonVeto: esVetada ? (seleccion.razonIA || seleccion.decision || null) : null,
                        marcador: { local: info.local.goles, visitante: info.visitante.goles },
                        golesAlMomento: { local: info.local.goles, visita: info.visitante.goles },
                        statsL: info.statsL,
                        statsV: info.statsV
                    }
                });
            }
            if (CONOCIMIENTO) CONOCIMIENTO.registrarSnapshotVivo();
            if (MEMORIA_CASOS && info.telemetriaDisponible) {
                MEMORIA_CASOS.guardarObservacionVivo({
                    partidoId: info.partidoId,
                    ligaId: info.ligaId,
                    ligaNombre: info.ligaNombre,
                    local: info.local.nombre,
                    visita: info.visitante.nombre,
                    minuto: info.minuto,
                    golesL: info.local.goles,
                    golesV: info.visitante.goles,
                    statsL: info.statsL,
                    statsV: info.statsV,
                    rojasL: info.local.rojas,
                    rojasV: info.visitante.rojas,
                    delta,
                    cambiosOfL: estado.balanceCambiosL || 0,
                    cambiosOfV: estado.balanceCambiosV || 0,
                    presionRec10L: estado.presionRec10L || 0,
                    presionRec10V: estado.presionRec10V || 0,
                    xgRealL: estado.usaXGReal ? estado.xgRealL : null,
                    xgRealV: estado.usaXGReal ? estado.xgRealV : null,
                    xgL: estado.xgVivoL,
                    xgV: estado.xgVivoV,
                    insideBoxL: Number.isFinite(estado.shotsInsideBoxL) ? estado.shotsInsideBoxL : (info.contextoVivo?.tirosAreaL || 0),
                    insideBoxV: Number.isFinite(estado.shotsInsideBoxV) ? estado.shotsInsideBoxV : (info.contextoVivo?.tirosAreaV || 0),
                    esXgReal: Boolean(estado.usaXGReal),
                    lambdaBaseL: base.lambdaBaseL,
                    lambdaBaseV: base.lambdaBaseV,
                    lambdaVivoL: estado.lambdaVivoL,
                    lambdaVivoV: estado.lambdaVivoV,
                    jugadaClave: seleccion.jugada?.clave || null,
                    jugadaMercado: seleccion.jugada?.mercado || null,
                    cuotas: info.cuotas || null,
                    tabla: info.tabla || null,
                    formaL,
                    formaV
                });
            }
        } catch (e) {}
    } else if (!process.env.NODE_TEST_CONTEXT && MEMORIA_CASOS && info.esEnVivo && info.telemetriaDisponible && estado.usaXGComentario) {
        // Aunque /radar corra con guardarSnapshot:false (para no duplicar predicciones_ia),
        // aprovechamos y guardamos el snapshot con xG tiro-a-tiro y tiros en área de ESPN ($0)
        // en observaciones_vivo para entrenar el ML.
        try {
            MEMORIA_CASOS.guardarObservacionVivo({
                partidoId: info.partidoId,
                ligaId: info.ligaId,
                ligaNombre: info.ligaNombre,
                local: info.local.nombre,
                visita: info.visitante.nombre,
                minuto: info.minuto,
                golesL: info.local.goles,
                golesV: info.visitante.goles,
                statsL: info.statsL,
                statsV: info.statsV,
                rojasL: info.local.rojas,
                rojasV: info.visitante.rojas,
                delta,
                cambiosOfL: estado.balanceCambiosL || 0,
                cambiosOfV: estado.balanceCambiosV || 0,
                presionRec10L: estado.presionRec10L || 0,
                presionRec10V: estado.presionRec10V || 0,
                xgRealL: estado.usaXGReal ? estado.xgRealL : null,
                xgRealV: estado.usaXGReal ? estado.xgRealV : null,
                xgL: estado.xgVivoL,
                xgV: estado.xgVivoV,
                insideBoxL: Number.isFinite(estado.shotsInsideBoxL) ? estado.shotsInsideBoxL : (info.contextoVivo?.tirosAreaL || 0),
                insideBoxV: Number.isFinite(estado.shotsInsideBoxV) ? estado.shotsInsideBoxV : (info.contextoVivo?.tirosAreaV || 0),
                esXgReal: Boolean(estado.usaXGReal),
                lambdaBaseL: base.lambdaBaseL,
                lambdaBaseV: base.lambdaBaseV,
                lambdaVivoL: estado.lambdaVivoL,
                lambdaVivoV: estado.lambdaVivoV,
                jugadaClave: seleccion.jugada?.clave || null,
                jugadaMercado: seleccion.jugada?.mercado || null,
                cuotas: info.cuotas || null,
                tabla: info.tabla || null,
                formaL,
                formaV
            });
        } catch (e) {}
    }

    const analisis = { info, base, formaL, formaV, delta, casosSimilares, estado, seleccion };
    try { analisis.candidatosGuardados = RANKING.guardarCandidatos(analisis, { fase: 'VIVO' }); } catch (_) { analisis.candidatosGuardados = 0; }
    return analisis;
}

const partidosEntregadosRadar = new Set();
function limpiarRadarEntregados() {
    partidosEntregadosRadar.clear();
}

function obtenerPartidosOmitidosRadar(opts = {}) {
    const omitidos = new Set(partidosEntregadosRadar);
    if (Array.isArray(opts.omitirIds)) {
        for (const id of opts.omitirIds) if (id) omitidos.add(String(id));
    }
    if (!process.env.NODE_TEST_CONTEXT && AA && typeof AA.obtenerPartidosMostradosAlUsuario === 'function') {
        for (const id of AA.obtenerPartidosMostradosAlUsuario()) {
            omitidos.add(String(id));
        }
    }
    return omitidos;
}

function clasificarNivelJugada(op) {
    const info = op?.info || {};
    const estado = op?.estado || {};
    const sel = op?.seleccion || {};
    const min = Number(estado.minuto ?? info.minuto) || 0;
    const score = Number(sel.scoreInterno ?? sel.jugada?.probModelo ?? sel.jugada?.score) || 0;
    const tieneDatosPro = Boolean(
        estado.usaXGReal ||
        estado.usaXGComentario ||
        (estado.shotsInsideBoxL !== null && estado.shotsInsideBoxL !== undefined)
    );
    const franjaFuerte = min >= 15 && min <= 58;
    const esOro = Boolean(sel.operar && sel.jugada && tieneDatosPro && franjaFuerte && score >= 0.78);
    return {
        esOro,
        codigo: esOro ? 'ORO' : 'ESTANDAR',
        etiqueta: esOro ? '🥇 NIVEL ORO' : '🥈 ESTÁNDAR'
    };
}

function construirTablaCanchaVivo(estado) {
    if (!estado) return '';
    const f = (lbl, l, v) => `${lbl.padEnd(8)}|${String(l).padStart(6)} |${String(v).padStart(6)}`;
    const filas = [
        'Metrica | Local | Visita',
        '--------+-------+-------',
        f('Al arco', estado.sotL ?? 0, estado.sotV ?? 0),
        f('Tiros', estado.shotsL ?? 0, estado.shotsV ?? 0)
    ];
    if (estado.shotsInsideBoxL !== null && estado.shotsInsideBoxL !== undefined &&
        estado.shotsInsideBoxV !== null && estado.shotsInsideBoxV !== undefined) {
        filas.push(f('En area', estado.shotsInsideBoxL, estado.shotsInsideBoxV));
    }
    if (estado.usaXGReal && Number.isFinite(estado.xgRealL) && Number.isFinite(estado.xgRealV)) {
        filas.push(f('xG real', Number(estado.xgRealL).toFixed(2), Number(estado.xgRealV).toFixed(2)));
    } else if (estado.usaXGComentario && Number.isFinite(estado.xgShotL) && Number.isFinite(estado.xgShotV)) {
        filas.push(f('xG zona', Number(estado.xgShotL).toFixed(2), Number(estado.xgShotV).toFixed(2)));
    }
    return `<pre>\n${filas.join('\n')}\n</pre>`;
}

function formatearTarjetaAlertaOro(op) {
    const { info, estado, seleccion } = op;
    const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
    const j = seleccion.jugada;
    const riesgo = evaluarRiesgoYSugerencia(op).nivel;
    const inc = resumirIncidenciasVivas(info);
    const tabla = info.telemetriaDisponible ? `\n${construirTablaCanchaVivo(estado)}` : '';
    const incLinea = inc ? `\n⚠️ ${inc}` : '';
    return (
        `🚨 <b>ALERTA · 🥇 NIVEL ORO</b>\n` +
        `<b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> · ${info.estado || info.minuto + "'"} · ${ligaVis}\n` +
        `🎯 <b>Jugada:</b> ${j.jugadaLimpia} · Riesgo ${riesgo}` +
        `${tabla}${incLinea}`
    ).replace(/%/g, ' pct').replace(/@(\d)/g, '$1').replace(/1\.er/gi, '1er');
}

async function revalidarCuotasPostThinkingVivo(oportunidades, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return [];
    if (process.env.NODE_TEST_CONTEXT && typeof opts.resumenRevalidacionFn !== 'function') {
        return oportunidades;
    }

    // Fase 6: se revalidan TODAS las jugadas finales (se eliminó el slice(0,4) y el requisito de cuotaEsLive).
    const registrarAnulada = (op, decision) => {
        if (!op?.seleccion) return;
        op.seleccion.operar = false;
        op.seleccion.decision = decision;
        op.seleccion.revalidacionAnulada = true;
        op.seleccion.motivos = [decision, ...(op.seleccion.motivos || [])];
        op.seleccion.jugada = null;
        if (Array.isArray(opts.anuladasRevalidacion)) {
            opts.anuladasRevalidacion.push({ partidoId: op.info?.partidoId, nombre: `${op.info?.local?.nombre || ''} vs ${op.info?.visitante?.nombre || ''}`, motivo: decision });
        }
    };
    const hora = (ms) => { try { return new Date(ms).toISOString().slice(11, 16); } catch (_) { return ''; } };
    const datosHora = hora(Date.now());

    await Promise.all(oportunidades.map(async (op) => {
        const j = op?.seleccion?.jugada;
        if (!op?.seleccion?.operar || !j) return;
        const pid = op.info?.partidoId;
        if (!pid) return;

        try {
            const resFresco = typeof opts.resumenRevalidacionFn === 'function'
                ? await opts.resumenRevalidacionFn(pid, op)
                : await obtenerResumenEnVivoESPN(pid, {
                    usarFiveDollar: true,
                    usarFotMob: false,
                    omitirExtrasLentos: true
                }).catch(() => null);
            if (!resFresco) return; // sin dato fresco no se anula en silencio; se conserva con aviso

            const golesL = Number(resFresco.local?.goles ?? 0);
            const golesV = Number(resFresco.visitante?.goles ?? 0);
            const golesAntesL = Number(op.info?.local?.goles) || 0;
            const golesAntesV = Number(op.info?.visitante?.goles) || 0;
            const minAntes = Number(op.estado?.minuto) || 0;
            const minAhora = Number(resFresco.minuto ?? minAntes);
            const rojasAntesL = Number(op.info?.local?.rojas) || 0;
            const rojasAntesV = Number(op.info?.visitante?.rojas) || 0;
            const rojasAhoraL = Number(resFresco.local?.rojas ?? rojasAntesL);
            const rojasAhoraV = Number(resFresco.visitante?.rojas ?? rojasAntesV);

            if (!resFresco.esEnVivo || resFresco.esFinal) {
                registrarAnulada(op, 'PARTIDO FINALIZADO TRAS ANÁLISIS IA');
                return;
            }
            // Gol, roja o cambio de periodo relevante -> anular SIEMPRE con texto visible.
            if (golesL !== golesAntesL || golesV !== golesAntesV) {
                registrarAnulada(op, `Anulada: marcador cambió mientras MiMo analizaba (${golesAntesL}-${golesAntesV} → ${golesL}-${golesV}).`);
                return;
            }
            if (rojasAhoraL !== rojasAntesL || rojasAhoraV !== rojasAntesV) {
                registrarAnulada(op, `Anulada: roja mientras MiMo analizaba (${rojasAntesL}-${rojasAntesV} → ${rojasAhoraL}-${rojasAhoraV}).`);
                return;
            }
            const periodoAntes = minAntes < 45 ? '1T' : (minAntes === 45 ? 'HT' : '2T');
            const periodoAhora = minAhora < 45 ? '1T' : (minAhora === 45 ? 'HT' : '2T');
            if (periodoAntes !== periodoAhora) {
                registrarAnulada(op, `Anulada: cambió el periodo mientras MiMo analizaba (${periodoAntes} → ${periodoAhora}, ${minAntes}' → ${minAhora}').`);
                return;
            }

            const cuotaAntes = Number(j.cuotaMercado);
            if (Number.isFinite(cuotaAntes) && cuotaAntes > 1.01) {
                const det = resolverCuotaDetalleParaMercado(j, resFresco.cuotas, {
                    minuto: minAhora,
                    golesActuales: golesL + golesV,
                    marcadorEmpatado: golesL === golesV
                });
                if (!det || !det.esLive || !(det.cuota >= 1.45)) {
                    registrarAnulada(op, `Anulada: precio movido en vivo (<1.45 o cerrado) mientras MiMo analizaba (antes ${cuotaAntes.toFixed(2)}).`);
                    return;
                }
                const deltaProb = (1 / det.cuota) - (1 / cuotaAntes);
                if (deltaProb >= 0.08 || det.cuota < cuotaAntes * 0.90) {
                    registrarAnulada(op, `Anulada: precio movido mientras MiMo analizaba (${cuotaAntes.toFixed(2)} → ${det.cuota.toFixed(2)}).`);
                    return;
                }
                if (det.cuota !== cuotaAntes) {
                    const evEval = evaluarEVJugada(j, op.estado, resFresco.cuotas);
                    const probRef = j.probBruta ?? j.probModelo ?? evEval?.probModelo ?? null;
                    const evNuevo = evEval && Number.isFinite(evEval.ev)
                        ? evEval.ev
                        : (Number.isFinite(probRef) ? +(probRef * det.cuota - 1).toFixed(4) : j.ev);
                    if (Number.isFinite(evNuevo) && evNuevo < 0.02) {
                        registrarAnulada(op, `Anulada: cuota bajó (${cuotaAntes.toFixed(2)} → ${det.cuota.toFixed(2)}) y perdió EV mientras MiMo analizaba.`);
                        return;
                    }
                    j.cuotaMercado = det.cuota;
                    if (Number.isFinite(evNuevo)) j.ev = evNuevo;
                }
            }

            // Fase 6: hora del dato en cada jugada sobreviviente.
            op.seleccion.datosRevalidacion = `Datos de las ${datosHora} · revalidado ${hora(Date.now())}`;
        } catch (_) {}
    }));

    return oportunidades.filter(op => op?.seleccion?.operar && op?.seleccion?.jugada);
}

/**
 * Escanea partidos EN VIVO en todas las ligas ESPN y entrega una tanda limpia de
 * hasta 3 pronósticos claros (1 solo pronóstico oficial por partido, sin "Otros en juego"
 * ni "Sin señal"). En cada nueva llamada a `/radar`, omite los partidos ya entregados
 * al usuario y busca otros partidos nuevos en juego.
 */
async function escanearRadarEnVivo(maxCandidatos = 60, opts = {}) {
    const tanda = Math.max(1, Number(opts.tanda) || 3);
    const omitirYaMostrados = opts.omitirYaMostrados !== false;
    let vivos = [];
    let errorApiRadar = null;
    if (Array.isArray(opts.vivosOverride)) {
        vivos = opts.vivosOverride;
    } else {
        try {
            vivos = await obtenerPartidosGlobal({ soloEnVivo: true });
        } catch (e) {
            errorApiRadar = e?.message || 'Error consultando ESPN en vivo';
        }
    }

    if (errorApiRadar) {
        return {
            totalEnVivo: 0,
            oportunidades: [],
            omitidosCount: 0,
            errorApi: errorApiRadar,
            texto: `⚠️ <b>RADAR EN VIVO · FALLO TEMPORAL DE API</b>\nNo se pudo leer el marcador global de ESPN (${errorApiRadar}).\nReintenta en unos segundos; no invento partidos ni pronósticos sin datos verificados.`
        };
    }

    if (!vivos.length) {
        return {
            totalEnVivo: 0,
            oportunidades: [],
            omitidosCount: 0,
            texto: '<b>RADAR EN VIVO</b>\nSin partidos en juego en ESPN.'
        };
    }

    // Bloquear ligas universitarias (NCAA) y categorías juveniles/reservas (U17, U19, U20, U21, U23, Reservas) en /radar
    const vivosRadar = vivos.filter(p =>
        !esLigaUniversitaria(p.ligaId, p.ligaNombre) &&
        !esCategoriaJuvenilOReserva(p.ligaId, p.ligaNombre, p.local, p.visitante)
    );
    if (!vivosRadar.length) {
        return {
            totalEnVivo: vivos.length,
            oportunidades: [],
            omitidosCount: 0,
            texto: `<b>RADAR EN VIVO (${vivos.length} en juego)</b>\nSolo hay partidos juveniles o universitarios en curso ahora mismo (bloqueados por seguridad). Cuando haya partidos profesionales claros aparecerán aquí.`
        };
    }
    const poolBase = vivosRadar;

    const omitidos = omitirYaMostrados ? obtenerPartidosOmitidosRadar(opts) : new Set();
    const poolNuevo = poolBase.filter(p => !omitidos.has(String(p.id || p.partidoId)));
    const omitidosCount = poolBase.length - poolNuevo.length;

    if (!poolNuevo.length) {
        return {
            totalEnVivo: vivos.length,
            oportunidades: [],
            omitidosCount,
            texto: `<b>RADAR EN VIVO (${vivos.length} en juego)</b>\nYa te entregué los pronósticos de los partidos en juego disponibles (${omitidosCount} omitidos). Cuando arranque otro partido claro aparecerá aquí.`
        };
    }

    const ordenados = poolNuevo.slice().sort((a, b) => {
        const ma = parsearMinuto(a.estado).minuto;
        const mb = parsearMinuto(b.estado).minuto;
        const prio = m => (m >= 12 && m <= 80) ? 2 : ((m >= 1 && m < 12) ? 1 : 0);
        return prio(mb) - prio(ma);
    }).slice(0, Math.max(tanda, Number(maxCandidatos) || 40));

    const analizarFn = typeof opts.analizarOverride === 'function'
        ? opts.analizarOverride
        : (async (p) => {
            const resV = await analizarPartidoEnVivo(p, { guardarSnapshot: false, origen: 'RADAR', registrarOficial: false });
            if (resV?.info?.telemetriaDisponible && !process.env.NODE_TEST_CONTEXT && opts.registrarOficial !== false) {
                try {
                    require('../recolector_ml').guardarObservacionTelemetria(resV.info, resV.estado, null);
                } catch (_) {}
            }
            return resV;
        });

    // Escaneo por lotes paralelos de 8 para cubrir todo el tablero sin saturar ESPN; con 1 reintento si alguno falla
    const resultados = [];
    const fallidos = [];
    const batchSize = 8;
    for (let i = 0; i < ordenados.length; i += batchSize) {
        const lote = ordenados.slice(i, i + batchSize);
        const resLote = await Promise.all(lote.map(async (p) => {
            let errUlt = null;
            for (let t = 0; t < 2; t++) {
                try {
                    const r = await Promise.resolve(analizarFn(p));
                    if (r) return r;
                    errUlt = new Error('respuesta vacía del motor');
                } catch (e) {
                    errUlt = e;
                    if (!process.env.NODE_TEST_CONTEXT) {
                        console.error(`[RADAR] Error analizando ${p?.local?.nombre || p?.id} (intento ${t + 1}):`, e?.stack || e?.message || e);
                    }
                }
            }
            fallidos.push({
                partido: p,
                motivo: String(errUlt?.message || 'sin respuesta').replace(/<[^>]+>/g, '').slice(0, 90)
            });
            return null;
        }));
        resultados.push(...resLote.filter(Boolean));
    }

    const scoreOrden = r => {
        const margen = Math.abs((r.info.local?.goles || 0) - (r.info.visitante?.goles || 0));
        const bonoCalidad = r.info?.calidadDatos === 'ALTA' ? 0.03 : 0;
        const bonoXG = r.estado?.usaXGReal ? 0.02 : (r.estado?.usaXGComentario ? 0.015 : 0);
        return (r.seleccion?.scoreInterno || 0) + bonoCalidad + bonoXG - (margen >= 2 ? 0.25 : 0);
    };

    // Fase 3: MiMo recibe TODOS los partidos analizados (incluidos los que el modelo descartó), no solo operar && jugada.
    const oportunidadesBase = resultados
        .filter(r => r?.seleccion && r?.info && !omitidos.has(String(r.info?.partidoId)))
        .sort((a, b) => scoreOrden(b) - scoreOrden(a));
    const inicioIA = Date.now();
    const oportunidadesAuditadas = await IA_TR.auditarBatchVivo(oportunidadesBase, opts);
    const tiempoIA = Math.round((Date.now() - inicioIA) / 1000);
    const anuladasRevalidacion = [];
    const revalidadas = await revalidarCuotasPostThinkingVivo(oportunidadesAuditadas, { ...opts, anuladasRevalidacion });
    // Solo partidos con jugada operativa llegan al radar; el resto se analizó pero no se emite.
    const oportunidades = revalidadas.filter(op => op?.seleccion?.operar && op?.seleccion?.jugada);

    // Fase 7: métricas de cobertura de MiMo sobre TODOS los partidos analizados.
    const auditados = resultados.filter(r => r?.info && !omitidos.has(String(r.info?.partidoId)));
    const nAnalizados = auditados.length;
    const nConVeredicto = auditados.filter(r => r?.seleccion?.thinkingActivo || r?.seleccion?.iaAplicada).length;
    const nVetados = auditados.filter(r => r?.seleccion?.operar === false && (r?.seleccion?.iaAplicada || /VETADO|DESCARTADA/.test(r?.seleccion?.decision || ''))).length;
    const nCambios = auditados.filter(r => r?.seleccion?.jugadaOriginal &&
        String(r.seleccion.jugadaOriginal.clave || '').toUpperCase() !== String(r?.seleccion?.jugada?.clave || '').toUpperCase()).length;
    const nRescatados = auditados.filter(r => r?.seleccion?.origen === 'RESCATE_IA').length;
    const resumenIA = `🤖 <b>MiMo analizó ${nConVeredicto} de ${nAnalizados} partidos</b> · vetó ${nVetados} · cambió ${nCambios} · rescató ${nRescatados} · ${tiempoIA}s de análisis.`;

    if (!oportunidades.length) {
        const omitTxt = omitidosCount > 0 ? ` · ${omitidosCount} ya entregados` : '';
        const revisados = resultados
            .filter(r => r?.info && !omitidos.has(String(r.info?.partidoId || '')))
            .slice(0, 4)
            .map(r => {
                const inf = r.info;
                const ligaVis = etiquetaLigaVisible(inf.ligaId, inf.ligaNombre);
                const estTxt = inf.estado || `${inf.minuto || 0}'`;
                const marc = `${inf.local?.goles ?? 0}-${inf.visitante?.goles ?? 0}`;
                const motivos = Array.isArray(r.seleccion?.motivos) ? r.seleccion.motivos : [];
                const razon = motivos.find(m => m && !/^En cancha/i.test(m)) || r.seleccion?.decision || 'Sin ventaja estadística clara';
                const incTxt = r.seleccion?.inclinacion?.jugadaLimpia
                    ? ` · lectura: ${r.seleccion.inclinacion.jugadaLimpia}`
                    : '';
                return `• <b>${inf.local?.nombre || 'Local'} ${marc} ${inf.visitante?.nombre || 'Visita'}</b> (${estTxt} · ${ligaVis}): ${String(razon).replace(/%/g, ' pct')}${incTxt}`;
            });
        const bloqueRev = revisados.length
            ? `\n\n<b>En juego revisados:</b>\n${revisados.join('\n')}`
            : '';
        const analizarFnSeguro = typeof opts.analizarOverride === 'function';
        const detFallos = fallidos.slice(0, 2)
            .map(f => `${f.partido?.local?.nombre || 'Partido'} vs ${f.partido?.visitante?.nombre || '-'}: ${f.motivo}`)
            .join(' | ');
        const notaFallos = fallidos.length > 0
            ? `\n\n⚠️ <i>${fallidos.length} partido(s) en vivo sin telemetría estable en este instante (reintentados sin éxito${detFallos ? ` · ${detFallos}` : ''}).</i>`
            : '';
        const falloIA = resultados.find(r => r?.seleccion?.iaFallo);
        const notaSinIA = falloIA
            ? `\n\n⚠️ <i>Respondido sin auditoría IA MiMo (${falloIA.seleccion.iaFalloMotivo || 'no disponible'}).</i>`
            : '';
        const notaAnuladas = anuladasRevalidacion.length
            ? `\n\n⚠️ <i>${anuladasRevalidacion.map(a => `Anulada: ${a.motivo}`).join(' · ')}</i>`
            : '';
        if (analizarFnSeguro) { /* noop */ }
        return {
            totalEnVivo: vivos.length,
            oportunidades: [],
            omitidosCount,
            fallidosCount: fallidos.length,
            texto: `<b>RADAR EN VIVO (${vivos.length} en juego${omitTxt})</b>\nNo hay partidos nuevos con pronóstico claro en este momento.${bloqueRev}${notaFallos}${notaSinIA}${notaAnuladas}\n\n${resumenIA}\n\n<i>Cuando otro partido cumpla el criterio aparecerá aquí o en la próxima tanda.</i>`
        };
    }

    const top = oportunidades.slice(0, tanda);
    const gateRadar = MODO_OP.apuestasPermitidas();
    // Registrar / marcar como entregados SOLO los partidos de esta tanda (máx. 3)
    for (const op of top) {
        if (omitirYaMostrados) {
            if (op.info?.partidoId) partidosEntregadosRadar.add(String(op.info.partidoId));
            // Sin gate aprobado no se registra una jugada oficial: solo análisis.
            if (gateRadar.permitido) registrarJugadaOficialAnalisis(op, { origen: 'RADAR' });
        }
    }

    const restantes = Math.max(0, oportunidades.length - top.length);
    const infoExtra = [
        omitidosCount > 0 ? `${omitidosCount} ya dados` : null,
        restantes > 0 ? `${restantes} en cola` : null
    ].filter(Boolean).join(' · ');
    const subHeader = infoExtra ? ` · ${infoExtra}` : '';

    const sinIA = top.filter(r => r?.seleccion?.iaFallo);
    const etiquetaRadar = gateRadar.permitido
        ? `${top.length} jugada${top.length === 1 ? '' : 's'} clara${top.length === 1 ? '' : 's'}`
        : `${top.length} análisis`;
    let msg = `📡 <b>RADAR EN VIVO</b> · ${etiquetaRadar}${subHeader}\n\n`;
    if (!gateRadar.permitido) {
        msg += `⚠️ <b>Modo análisis:</b> ${gateRadar.motivo} No se recomienda apostar.\n\n`;
    }
    if (sinIA.length) {
        msg += `⚠️ <b>MiMo NO respondió</b> en ${sinIA.length} de ${top.length} jugada${top.length === 1 ? '' : 's'} (${sinIA[0].seleccion.iaFalloMotivo || 'no disponible'}). Esas van filtradas solo por modelo matemático.\n\n`;
    }
    top.forEach((op, idx) => {
        const { info, estado, seleccion } = op;
        const ligaVis = etiquetaLigaVisible(info.ligaId, info.ligaNombre);
        const jR = seleccion.jugada;
        const nivel = clasificarNivelJugada(op);
        const riesgoR = evaluarRiesgoYSugerencia(op).nivel;
        const incRadar = resumirIncidenciasVivas(info);
        const incLinea = incRadar ? `\n⚠️ ${incRadar}` : '';
        const tabla = info.telemetriaDisponible ? `\n${construirTablaCanchaVivo(estado)}` : '';
        const cfgBanca = BANCA.obtenerBancaUsuario();
        const stakeRadar = (gateRadar.permitido && jR.cuotaEsLive && jR.cuotaMercado >= 1.45 && Number(jR.ev) >= 0)
            ? BANCA.calcularKellyStake(jR.probBruta ?? jR.probModelo ?? seleccion.scoreInterno, jR.cuotaMercado, {
                evMin: 0, evOverride: Number(jR.ev), banca: cfgBanca.monto, moneda: cfgBanca.moneda, maxPct: cfgBanca.maxPctSimple
            })
            : null;
        const stakeLinea = stakeRadar?.apto
            ? `\n${BANCA.formatearStakeTexto({ ...stakeRadar, cuotaTotal: jR.cuotaMercado })}`
            : '';
        const analisisIA = [
            seleccion.lecturaIA ? `\n🤖 <b>MiMo:</b> ${seleccion.lecturaIA}` : '',
            seleccion.razonIA ? `\n<b>Por qué:</b> ${seleccion.razonIA}` : '',
            seleccion.riesgosIA ? `\n<b>Riesgo:</b> ${seleccion.riesgosIA}${seleccion.confianzaIA ? ` · Confianza ${seleccion.confianzaIA}` : ''}` : ''
        ].filter(Boolean).join('');
        const etiquetaRescate = seleccion.origen === 'RESCATE_IA'
            ? `\n🤖 <b>Propuesta por MiMo (el modelo no la aprobaba)</b>`
            : '';
        const horaDato = seleccion.datosRevalidacion ? `\n🕐 <i>${seleccion.datosRevalidacion}</i>` : '';
        msg += `<b>${idx + 1}. ${nivel.etiqueta}</b>\n` +
            `<b>${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre}</b> · ${info.estado || info.minuto + "'"} · ${ligaVis}\n` +
            `🎯 <b>${gateRadar.permitido ? 'Jugada' : 'Análisis'}:</b> ${jR.jugadaLimpia} · Riesgo ${riesgoR}${stakeLinea}${tabla}${incLinea}` +
            (seleccion.iaFallo ? `\n⚠️ <i>Sin revisión de MiMo</i>` : '') +
            etiquetaRescate + analisisIA + horaDato + `\n\n`;
    });

    // Fase 7: una línea por partido sin jugada SOLO si MiMo emitió veredicto (lectura/razón), para no ensuciar
    // el radar con partidos que el modelo descartó sin auditoría (tests y respuestas sin IA).
    const sinJugada = auditados.filter(r =>
        (!r?.seleccion?.operar || !r?.seleccion?.jugada) &&
        (r?.seleccion?.lecturaIA || r?.seleccion?.razonIA)
    );
    if (sinJugada.length) {
        const lineasSin = sinJugada.slice(0, 6).map(r => {
            const inf = r.info;
            const marc = `${inf?.local?.goles ?? 0}-${inf?.visitante?.goles ?? 0}`;
            const lectura = r.seleccion?.lecturaIA || r.seleccion?.razonIA || r.seleccion?.decision || 'Sin ventaja clara';
            return `• ${inf?.local?.nombre || 'Local'} ${marc} ${inf?.visitante?.nombre || 'Visita'}: ${String(lectura).replace(/%/g, ' pct')}`;
        });
        msg += `<b>Sin apuesta (${sinJugada.length}):</b>\n${lineasSin.join('\n')}\n\n`;
    }
    if (anuladasRevalidacion.length) {
        msg += `⚠️ <i>${anuladasRevalidacion.map(a => `Anulada: ${a.motivo}`).join(' · ')}</i>\n\n`;
    }
    msg += `${resumenIA}\n`;

    return {
        totalEnVivo: vivos.length,
        oportunidades: top,
        totalDisponibles: oportunidades.length,
        omitidosCount,
        texto: msg.trim().replace(/%/g, ' pct').replace(/@(\d)/g, '$1')
    };
}

const tesisActivaPorPartido = new Map();
function limpiarTesisActivas() {
    tesisActivaPorPartido.clear();
}

function grupoMercadoTesis(clave) {
    const c = String(clave || '').toUpperCase();
    if (/^(OVER|PROX_GOL|HT_OVER|BTTS_SI)/.test(c)) return 'PRO_GOL';
    if (/^(UNDER|HT_UNDER)/.test(c) || c === 'E' || c === 'HT_E') return 'ANTI_GOL';
    if (c === 'L' || c === '1X' || c === 'DNB_L' || c === 'HT_L') return 'LADO_L';
    if (c === 'V' || c === 'X2' || c === 'DNB_V' || c === 'HT_V') return 'LADO_V';
    return c;
}

function esMercadoOpuestoTesis(claveA, claveB) {
    const gA = grupoMercadoTesis(claveA);
    const gB = grupoMercadoTesis(claveB);
    return (gA === 'PRO_GOL' && gB === 'ANTI_GOL') ||
        (gA === 'ANTI_GOL' && gB === 'PRO_GOL') ||
        (gA === 'LADO_L' && gB === 'LADO_V') ||
        (gA === 'LADO_V' && gB === 'LADO_L');
}


function aplicarCoherenciaTesisActiva(analisis) {
    if (!analisis?.info?.partidoId || !analisis?.seleccion) return analisis;
    const pid = String(analisis.info.partidoId);
    const { info, estado, delta, seleccion } = analisis;
    const marcadorActual = `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`;
    const min = estado?.minuto || 0;
    const rojasL = estado?.rojasL || 0;
    const rojasV = estado?.rojasV || 0;
    const sotTotal = (estado?.sotL || 0) + (estado?.sotV || 0);
    const deltaSot = delta?.disponible ? ((delta.deltaSotL || 0) + (delta.deltaSotV || 0)) : 0;
    const sequiaReciente = Boolean(delta?.disponible && delta.deltaMin >= 10 && deltaSot === 0);
    const prev = tesisActivaPorPartido.get(pid);

    if (prev && (Date.now() - prev.ts) < 25 * 60 * 1000 && prev.marcador === marcadorActual && prev.rojasL === rojasL && prev.rojasV === rojasV) {
        const sequiaSinTiro = sequiaReciente || ((min - prev.minuto) >= 15 && sotTotal === prev.sotTotal);
        if (!seleccion.operar) {
            const probPrev = obtenerProbTesis(prev.clave, estado);
            const umbral = (prev.clave === '1X' || prev.clave === 'X2') ? 0.72 : 0.58;
            if (!sequiaSinTiro && !(estado?.muroDefensivoContraL && estado?.muroDefensivoContraV) && Number.isFinite(probPrev) && probPrev >= umbral && min <= 82) {
                seleccion.operar = true;
                seleccion.decision = 'JUGADA DETECTADA';
                seleccion.jugada = prev.jugada;
                seleccion.motivos = [`📌 Se mantiene la jugada activa detectada en el min ${prev.minuto}' (${prev.jugada.jugadaLimpia}).`, ...(seleccion.motivos || [])];
            } else {
                const nota = `⚠️ Cambio respecto al min ${prev.minuto}' (${prev.jugada.jugadaLimpia}): el ritmo cayó en los últimos minutos; si ya entraste mantén sin sumar más, y si no entraste mejor esperar.`;
                seleccion.motivos = [nota, ...(seleccion.motivos || [])];
                seleccion.cambioTesisNota = nota;
            }
        } else if (seleccion.jugada && seleccion.jugada.clave !== prev.clave) {
            // Regla estricta: 1 partido = 1 solo pronóstico oficial. Jamás se cambia ni se inventa otro para "cubrir" el primero.
            const claveNueva = seleccion.jugada.clave;
            const cambioJustificado = (min - prev.minuto >= 15) && sequiaSinTiro;
            const eraOpuesto = esMercadoOpuestoTesis(prev.clave, claveNueva);
            seleccion.jugada = prev.jugada;
            if (cambioJustificado || eraOpuesto) {
                const nota = `⚠️ Alerta sobre el pronóstico oficial del min ${prev.minuto}' (${prev.jugada.jugadaLimpia}): el ritmo cambió (${min - prev.minuto} min); no se emite otro pronóstico para cubrir este partido.`;
                seleccion.motivos = [nota, ...(seleccion.motivos || [])];
                seleccion.cambioTesisNota = nota;
            } else {
                seleccion.motivos = [`📌 Se mantiene el pronóstico oficial del min ${prev.minuto}' (${prev.jugada.jugadaLimpia}).`, ...(seleccion.motivos || [])];
            }
        }
    }

    if (seleccion.operar && seleccion.jugada) {
        tesisActivaPorPartido.set(pid, {
            clave: seleccion.jugada.clave,
            tipo: seleccion.jugada.tipo,
            jugada: seleccion.jugada,
            marcador: marcadorActual,
            minuto: min,
            rojasL,
            rojasV,
            sotTotal,
            ts: Date.now()
        });
    }
    return analisis;
}

module.exports = {
    seleccionarJugadaEnVivo,
    calcularMejorInclinacion,
    construirMotivosTacticos,
    estadoJugadaBloqueadaEnVivo,
    registrarJugadaOficialAnalisis,
    analizarPartidoEnVivo,
    limpiarRadarEntregados,
    obtenerPartidosOmitidosRadar,
    clasificarNivelJugada,
    construirTablaCanchaVivo,
    formatearTarjetaAlertaOro,
    escanearRadarEnVivo,
    revalidarCuotasPostThinkingVivo,
    limpiarTesisActivas,
    grupoMercadoTesis,
    esMercadoOpuestoTesis,
    aplicarCoherenciaTesisActiva
};
