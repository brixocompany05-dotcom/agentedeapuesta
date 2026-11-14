/**
 * CONOCIMIENTO VIVO Y RETROALIMENTACIÓN CONTINUA
 * ==============================================
 * Recopila snapshots de partidos EN VIVO (tanto en consultas como en escaneo
 * silencioso), verifica los resultados reales al finalizar cada partido
 * (incluyendo Próximo Gol mediante eventos de ESPN), recalibra los pesos
 * tácticos del motor en vivo y enriquece el vocabulario futbolístico según lo
 * aprendido.
 *
 * Cero tickets, cero montos, cero bankroll, cero sermones.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');

const RUTA_CONOCIMIENTO = path.join(__dirname, 'conocimiento_vivo.json');

const DEFAULTS = {
    version: '1.0.0',
    actualizadoEn: null,
    totalSnapshots: 0,
    partidosCerrados: 0,
    partidosCerradosIds: [],
    estadisticasPorMercado: {
        PROX_GOL: { total: 0, aciertos: 0, push: 0 },
        GANADOR: { total: 0, aciertos: 0, push: 0 },
        DOBLE_OPORTUNIDAD: { total: 0, aciertos: 0, push: 0 },
        DNB: { total: 0, aciertos: 0, push: 0 },
        OVER: { total: 0, aciertos: 0, push: 0 },
        UNDER: { total: 0, aciertos: 0, push: 0 },
        EMPATE: { total: 0, aciertos: 0, push: 0 }
    },
    estadisticasPorSenal: {
        presionArcoFuerte: { total: 0, aciertos: 0 },
        dominanciaCorners: { total: 0, aciertos: 0 },
        tramoTemprano: { total: 0, aciertos: 0 },
        tramoMedio: { total: 0, aciertos: 0 },
        tramoTardio: { total: 0, aciertos: 0 },
        ventajaRoja: { total: 0, aciertos: 0 }
    },
    pesosAprendidos: {
        pesoSot: 4.0,
        pesoShots: 1.6,
        pesoCorners: 2.2,
        bonoMercado: {
            PROX_GOL: 0,
            GANADOR: 0,
            DOBLE_OPORTUNIDAD: 0,
            DNB: 0,
            OVER: 0,
            UNDER: 0,
            EMPATE: 0
        }
    },
    leccionesTacticas: [],
    vocabularioUsadoReciente: []
};

function clonarDefaults() {
    return JSON.parse(JSON.stringify(DEFAULTS));
}

function cargarConocimiento() {
    try {
        if (!fs.existsSync(RUTA_CONOCIMIENTO)) return clonarDefaults();
        const raw = JSON.parse(fs.readFileSync(RUTA_CONOCIMIENTO, 'utf8').replace(/^\uFEFF/, ''));
        const base = clonarDefaults();
        return {
            ...base,
            ...raw,
            estadisticasPorMercado: { ...base.estadisticasPorMercado, ...(raw.estadisticasPorMercado || {}) },
            estadisticasPorSenal: { ...base.estadisticasPorSenal, ...(raw.estadisticasPorSenal || {}) },
            pesosAprendidos: {
                ...base.pesosAprendidos,
                ...(raw.pesosAprendidos || {}),
                bonoMercado: {
                    ...base.pesosAprendidos.bonoMercado,
                    ...(raw.pesosAprendidos?.bonoMercado || {})
                }
            }
        };
    } catch (e) {
        return clonarDefaults();
    }
}

let FB_SYNC = null;
function fbSync() {
    if (!FB_SYNC) { try { FB_SYNC = require('./firebase_sync'); } catch (e) {} }
    return FB_SYNC;
}

function guardarConocimiento(c) {
    try {
        c.actualizadoEn = new Date().toISOString();
        if (Array.isArray(c.partidosCerradosIds) && c.partidosCerradosIds.length > 2000) {
            c.partidosCerradosIds = c.partidosCerradosIds.slice(-1500);
        }
        fs.writeFileSync(RUTA_CONOCIMIENTO, JSON.stringify(c, null, 2), 'utf8');
        fbSync()?.syncSistema('conocimiento_vivo', c);
    } catch (e) {}
}

function bucketMercado(clave, mercadoTexto) {
    const c = String(clave || '').toUpperCase();
    const m = String(mercadoTexto || '').toLowerCase();
    if (c.startsWith('PROX_GOL') || m.includes('próximo gol') || m.includes('proximo gol')) return 'PROX_GOL';
    if (c === 'DNB_L' || c === 'DNB_V' || m.includes('sin empate') || m.includes('dnb')) return 'DNB';
    if (c === '1X' || c === 'X2' || m.includes('doble oportunidad') || m.includes('o empate')) return 'DOBLE_OPORTUNIDAD';
    if (c.startsWith('OVER') || m.includes('más de') || m.includes('mas de')) return 'OVER';
    if (c.startsWith('UNDER') || m.includes('menos de')) return 'UNDER';
    if (c === 'E' || m === 'empate') return 'EMPATE';
    if (c === 'L' || c === 'V' || m.startsWith('gana ')) return 'GANADOR';
    return null;
}

/**
 * Evalúa puramente desde el resultado real si la jugada recomendada acertó.
 * Retorna 'GANADA' | 'PERDIDA' | 'PUSH' | null.
 */
function evaluarJugadaReal({ clave, mercado, local, visita, gL, gV, golesAlMomento, proximoGolScorer }) {
    const gl = Number(gL);
    const gv = Number(gV);
    if (!Number.isFinite(gl) || !Number.isFinite(gv)) return null;

    const c = String(clave || '').toUpperCase();
    const m = String(mercado || '').toLowerCase();
    const nLoc = String(local || '').toLowerCase();
    const nVis = String(visita || '').toLowerCase();
    const locGana = gl > gv;
    const visGana = gv > gl;
    const empate = gl === gv;

    // 1. Próximo gol
    if (c.startsWith('PROX_GOL') || m.includes('próximo gol') || m.includes('proximo gol')) {
        if (!golesAlMomento || !Number.isFinite(Number(golesAlMomento.local)) || !Number.isFinite(Number(golesAlMomento.visita))) {
            return 'PUSH';
        }
        const dL = gl - Number(golesAlMomento.local);
        const dV = gv - Number(golesAlMomento.visita);
        if (dL <= 0 && dV <= 0) return 'PERDIDA';
        const pideL = c === 'PROX_GOL_L' || (nLoc && m.includes(nLoc));
        const pideV = c === 'PROX_GOL_V' || (nVis && m.includes(nVis));
        if (dL > 0 && dV === 0) return pideL ? 'GANADA' : (pideV ? 'PERDIDA' : 'PUSH');
        if (dV > 0 && dL === 0) return pideV ? 'GANADA' : (pideL ? 'PERDIDA' : 'PUSH');
        if (proximoGolScorer === 'local') return pideL ? 'GANADA' : 'PERDIDA';
        if (proximoGolScorer === 'visitante') return pideV ? 'GANADA' : 'PERDIDA';
        return 'PUSH';
    }

    // 2. Over / Under líneas dinámicas
    const matchMas = m.match(/(?:más de|mas de|over)\s+(\d+(?:\.\d+)?)/i) || c.match(/^OVER_([\d.]+)$/);
    if (matchMas) {
        return (gl + gv) > parseFloat(matchMas[1]) ? 'GANADA' : 'PERDIDA';
    }
    const matchMenos = m.match(/(?:menos de|under)\s+(\d+(?:\.\d+)?)/i) || c.match(/^UNDER_([\d.]+)$/);
    if (matchMenos) {
        return (gl + gv) < parseFloat(matchMenos[1]) ? 'GANADA' : 'PERDIDA';
    }

    // 3. DNB
    if (c === 'DNB_L' || c === 'DNB_V' || m.includes('sin empate') || m.includes('dnb')) {
        if (empate) return 'PUSH';
        const pideV = c === 'DNB_V' || (nVis && m.includes(nVis));
        return pideV ? (visGana ? 'GANADA' : 'PERDIDA') : (locGana ? 'GANADA' : 'PERDIDA');
    }

    // 4. Doble oportunidad
    if (c === '1X' || c === 'X2' || m.includes('doble oportunidad') || m.includes('o empate')) {
        const pideV = c === 'X2' || (nVis && m.includes(nVis));
        return pideV ? ((visGana || empate) ? 'GANADA' : 'PERDIDA') : ((locGana || empate) ? 'GANADA' : 'PERDIDA');
    }

    // 5. Empate
    if (c === 'E' || m === 'empate' || m.startsWith('empate')) {
        return empate ? 'GANADA' : 'PERDIDA';
    }

    // 6. Ganador directo
    if (c === 'L') return locGana ? 'GANADA' : 'PERDIDA';
    if (c === 'V') return visGana ? 'GANADA' : 'PERDIDA';
    if (nVis && m.includes(nVis)) return visGana ? 'GANADA' : 'PERDIDA';
    if (nLoc && m.includes(nLoc)) return locGana ? 'GANADA' : 'PERDIDA';
    return null;
}

/**
 * Extrae del summary de ESPN qué equipo anotó el primer gol después del snapshot.
 */
function extraerProximoGolScorerDeSummary(summaryJson, localId, visitaId, golesAlMomento) {
    try {
        if (!summaryJson || !golesAlMomento) return null;
        const objetivoIdx = Number(golesAlMomento.local || 0) + Number(golesAlMomento.visita || 0);
        const comp = summaryJson?.header?.competitions?.[0];
        const details = Array.isArray(comp?.details) ? comp.details : (Array.isArray(summaryJson?.keyEvents) ? summaryJson.keyEvents : []);
        const golesEventos = details
            .filter(d => {
                const txt = String(d?.type?.text || d?.text || '').toLowerCase();
                return d?.scoringPlay === true || txt.includes('goal');
            })
            .sort((a, b) => Number(a?.clock?.value || 0) - Number(b?.clock?.value || 0));

        const siguiente = golesEventos[objetivoIdx];
        if (!siguiente) return null;
        const tid = String(siguiente?.team?.id || '');
        if (localId && tid === String(localId)) return 'local';
        if (visitaId && tid === String(visitaId)) return 'visitante';
        return null;
    } catch (e) {
        return null;
    }
}

function recalibrarPesosYLecciones(c) {
    // 1. Ajuste bayesiano suave de bono por mercado según tasa real
    const mercados = Object.keys(c.estadisticasPorMercado);
    for (const k of mercados) {
        const st = c.estadisticasPorMercado[k];
        const decisivos = (st.total || 0) - (st.push || 0);
        if (decisivos < 5) {
            c.pesosAprendidos.bonoMercado[k] = 0;
            continue;
        }
        const tasa = st.aciertos / decisivos;
        const fuerza = Math.min(decisivos / 25, 1.0);
        // Referencia neutra 0.56: si rinde mejor sube hasta +0.10, si peor baja hasta -0.10
        c.pesosAprendidos.bonoMercado[k] = +U.clamp((tasa - 0.56) * 0.25 * fuerza, -0.10, 0.10).toFixed(4);
    }

    // 2. Ajuste de peso de tiros al arco vs córners desde señales ganadoras
    const sArco = c.estadisticasPorSenal.presionArcoFuerte;
    const sCor = c.estadisticasPorSenal.dominanciaCorners;
    if (sArco && sArco.total >= 8) {
        const tArco = sArco.aciertos / sArco.total;
        const f = Math.min(sArco.total / 30, 1.0);
        c.pesosAprendidos.pesoSot = +U.clamp(4.0 + (tArco - 0.55) * 2.5 * f, 3.0, 5.5).toFixed(2);
    }
    if (sCor && sCor.total >= 8) {
        const tCor = sCor.aciertos / sCor.total;
        const f = Math.min(sCor.total / 30, 1.0);
        c.pesosAprendidos.pesoCorners = +U.clamp(2.2 + (tCor - 0.55) * 1.8 * f, 1.4, 3.4).toFixed(2);
    }

    // 3. Síntesis de lecciones tácticas reales para retroalimentación y vocabulario
    const lecciones = [];
    for (const k of mercados) {
        const st = c.estadisticasPorMercado[k];
        const decisivos = (st.total || 0) - (st.push || 0);
        if (decisivos >= 6) {
            const ratio = st.aciertos / decisivos;
            if (ratio >= 0.62) {
                lecciones.push(`Alta fiabilidad reciente en ${k} (${st.aciertos} aciertos de ${decisivos}).`);
            } else if (ratio <= 0.44) {
                lecciones.push(`Mayor exigencia necesaria al seleccionar ${k} (${st.aciertos} aciertos de ${decisivos}).`);
            }
        }
    }
    for (const [senal, st] of Object.entries(c.estadisticasPorSenal)) {
        if (st.total >= 8) {
            const ratio = st.aciertos / st.total;
            if (ratio >= 0.62) {
                lecciones.push(`La señal ${senal} muestra fuerte correlación positiva (${st.aciertos}/${st.total}).`);
            }
        }
    }
    c.leccionesTacticas = lecciones.slice(0, 8);
}

function registrarSnapshotVivo() {
    const c = cargarConocimiento();
    c.totalSnapshots = (c.totalSnapshots || 0) + 1;
    guardarConocimiento(c);
}

/**
 * Cierra los snapshots guardados de un partido finalizado y alimenta
 * conocimiento_vivo.json con el desempeño real de la jugada y señales.
 */
function registrarCierrePartidoVivo({ partidoId, local, visita, gL, gV, proximoGolScorer = null }) {
    const pid = String(partidoId || '');
    if (!pid) return { ok: false, motivo: 'Sin partidoId' };

    const c = cargarConocimiento();
    if (c.partidosCerradosIds.includes(pid)) {
        return { ok: true, yaProcesado: true };
    }

    let filas = [];
    try {
        const db = require('../base_datos_quant').obtenerDB();
        filas = db.prepare(`
            SELECT id, mercado, aprobado, minuto, metadata_json
            FROM predicciones_ia
            WHERE partido_id = ? AND aprobado = 1 AND mercado IS NOT NULL
            ORDER BY minuto ASC
        `).all(pid);
    } catch (e) {
        return { ok: false, motivo: e.message };
    }

    if (!filas.length) {
        return { ok: true, sinJugadaOperable: true };
    }

    // Seleccionar la PRIMERA señal competitiva real (no el flip tardío después de un gol,
    // ni goleadas >=2-0 donde es trivial acertar): así evitamos el sesgo de retrospectiva.
    const parseMeta = fila => {
        try { return JSON.parse(fila.metadata_json || '{}'); } catch (e) { return {}; }
    };
    const conMargen = filas.map(fila => {
        const m = parseMeta(fila);
        const mg = m.golesAlMomento || m.marcador || {};
        const diff = (Number.isFinite(Number(mg.local)) && Number.isFinite(Number(mg.visitante)))
            ? Math.abs(Number(mg.local) - Number(mg.visitante))
            : 0;
        return { fila, meta: m, diff };
    });
    const competitiva = conMargen.find(x => x.diff <= 1) || conMargen[0];
    const f = competitiva.fila;
    const meta = competitiva.meta;

    // Si la única señal emitida ocurrió cuando ya iban >=2 goles de diferencia, no inflar
    // las estadísticas de aprendizaje del mercado con victorias triviales (ej: 3-0 al 70').
    if (competitiva.diff >= 2) {
        c.partidosCerrados = (c.partidosCerrados || 0) + 1;
        c.partidosCerradosIds.push(pid);
        guardarConocimiento(c);
        return { ok: true, omitidoPorGoleada: true, partidosCerrados: c.partidosCerrados };
    }

    const clave = meta.claveJugada || null;
    const golesAlMomento = meta.golesAlMomento || meta.marcador || null;
    const res = evaluarJugadaReal({
        clave,
        mercado: f.mercado,
        local,
        visita,
        gL,
        gV,
        golesAlMomento,
        proximoGolScorer
    });

    if (!res) return { ok: true, evaluacion: null };

    const bucket = bucketMercado(clave, f.mercado);
    if (bucket && c.estadisticasPorMercado[bucket]) {
        c.estadisticasPorMercado[bucket].total += 1;
        if (res === 'GANADA') c.estadisticasPorMercado[bucket].aciertos += 1;
        if (res === 'PUSH') c.estadisticasPorMercado[bucket].push += 1;
    }

    if (res === 'GANADA' || res === 'PERDIDA') {
        const gano = res === 'GANADA' ? 1 : 0;
        const sL = meta.statsL || {};
        const sV = meta.statsV || {};
        const sotDiff = Math.abs((Number(sL.shotsOnTarget) || 0) - (Number(sV.shotsOnTarget) || 0));
        const corDiff = Math.abs((Number(sL.wonCorners ?? sL.corners) || 0) - (Number(sV.wonCorners ?? sV.corners) || 0));
        const rL = Number(sL.redCards) || 0;
        const rV = Number(sV.redCards) || 0;
        const min = Number(f.minuto) || 0;

        if (sotDiff >= 3) {
            c.estadisticasPorSenal.presionArcoFuerte.total += 1;
            c.estadisticasPorSenal.presionArcoFuerte.aciertos += gano;
        }
        if (corDiff >= 3) {
            c.estadisticasPorSenal.dominanciaCorners.total += 1;
            c.estadisticasPorSenal.dominanciaCorners.aciertos += gano;
        }
        if (min >= 12 && min <= 35) {
            c.estadisticasPorSenal.tramoTemprano.total += 1;
            c.estadisticasPorSenal.tramoTemprano.aciertos += gano;
        } else if (min > 35 && min <= 65) {
            c.estadisticasPorSenal.tramoMedio.total += 1;
            c.estadisticasPorSenal.tramoMedio.aciertos += gano;
        } else if (min > 65) {
            c.estadisticasPorSenal.tramoTardio.total += 1;
            c.estadisticasPorSenal.tramoTardio.aciertos += gano;
        }
        if (rL !== rV) {
            c.estadisticasPorSenal.ventajaRoja.total += 1;
            c.estadisticasPorSenal.ventajaRoja.aciertos += gano;
        }
    }

    c.partidosCerrados = (c.partidosCerrados || 0) + 1;
    c.partidosCerradosIds.push(pid);
    recalibrarPesosYLecciones(c);
    guardarConocimiento(c);

    return { ok: true, bucket, resultado: res, partidosCerrados: c.partidosCerrados };
}

/**
 * Léxico táctico variado local (no repetitivo) + lecciones aprendidas.
 */
const FRASES_ASEDIO = [
    'está inclinando la cancha con llegadas limpias y remates entre los tres palos',
    'sostiene un asedio constante sobre el área rival generando ocasiones de alto peligro',
    'acumula volumen ofensivo real y obliga al arquero contrario a intervenir repetidamente',
    'impone ritmo vertical y pisa zona de definición con mucha mayor frecuencia'
];

const FRASES_RITMO_ABIERTO = [
    'El trámite está partido de ida y vuelta, con transiciones rápidas y defensas exigidas',
    'Ambos equipos dejan espacios entre líneas y generan llegadas claras en las dos áreas',
    'El ritmo del partido favorece el intercambio constante de golpes y jugadas de peligro'
];

const FRASES_CERRADO = [
    'El ritmo es espeso y las defensas neutralizan los espacios antes de pisar el área',
    'Partido trabado en mediocampo, sin profundidad ni remates francos al arco',
    'Escasa fluidez ofensiva en ambos frentes; predomina la contención táctica'
];

function elegirFraseSinRepetir(lista, infoId) {
    const c = cargarConocimiento();
    const seed = String(infoId || Date.now()).split('').reduce((s, ch) => s + ch.charCodeAt(0), 0);
    for (let i = 0; i < lista.length; i++) {
        const cand = lista[(seed + i) % lista.length];
        if (!c.vocabularioUsadoReciente.includes(cand)) {
            c.vocabularioUsadoReciente = [cand, ...c.vocabularioUsadoReciente].slice(0, 6);
            guardarConocimiento(c);
            return cand;
        }
    }
    return lista[seed % lista.length];
}

/**
 * Enriquecimiento de vocabulario y redacción con NVIDIA NIM (opcional y seguro):
 * Solo redacta sobre el dictamen YA calculado; nunca inventa picks, cuotas ni %.
 */
async function redactarConVocabularioInteligente(analisis, textoBaseLocal) {
    if (!analisis || !analisis.seleccion) return textoBaseLocal;
    try {
        const LLM = require('./llm_cliente');
        const cfg = LLM.cargarConfig ? LLM.cargarConfig() : null;
        if (!cfg || !cfg.activo || !cfg.apiKey) return textoBaseLocal;

        const { info, estado, formaL, formaV, delta, casosSimilares, seleccion } = analisis;
        const c = cargarConocimiento();
        const lecciones = c.leccionesTacticas.length
            ? `Aprendizajes acumulados del motor:\n- ${c.leccionesTacticas.join('\n- ')}`
            : 'Motor recopilando muestra inicial en vivo.';
        const ritmoReciente = delta?.disponible
            ? `Ritmo últimos ${delta.deltaMin} min: ${info.local.nombre} [${delta.deltaSotL} al arco, ${delta.deltaCorL} córners] vs ${info.visitante.nombre} [${delta.deltaSotV} al arco, ${delta.deltaCorV} córners].\n`
            : '';
        const expPrevia = casosSimilares?.resumenTexto ? `${casosSimilares.resumenTexto}\n` : '';

        const veredicto = seleccion.operar
            ? `Jugada elegida: ${seleccion.jugada.jugadaLimpia} (${seleccion.jugada.explicacion})`
            : `Sin entrada recomendada: ${seleccion.decision} — ${(seleccion.motivos || []).join(' ')}`;

        const systemHumano =
            `Eres un amigo experto en apuestas de fútbol en vivo hablando por Telegram en español natural. ` +
            `Habla directo, cercano y humano (como si le escribieras a un pana que está viendo el partido), ` +
            `SIN frases robóticas ni académicas (prohibido decir "geometría ofensiva", "eficacia contrastada", ` +
            `"estructura defensiva", "muestra inicial en recopilación", "Jugada motor:", ni usar listas acartonadas). ` +
            `Usa SOLO los datos reales entregados. NUNCA uses el símbolo %, NUNCA inventes estadísticas generales, cuotas, montos de dinero ni sermones. ` +
            `Para resaltar en Telegram usa SOLO <b>negritas</b> en HTML, nunca **asteriscos**.`;

        const prompt =
            `Explícame en 2 a 4 líneas corridas y naturales qué ves en este partido y qué jugar (o por qué no entrar). ` +
            `Puedes usar <b>negritas</b> suaves solo en la jugada final para que se lea rápido en Telegram.\n\n` +
            `Partido: ${info.local.nombre} ${info.local.goles}-${info.visitante.goles} ${info.visitante.nombre} (${info.ligaNombre}, ${info.estado || estado.minuto + "'"})\n` +
            `En cancha: ${info.local.nombre} lleva ${estado.sotL} al arco, ${estado.shotsL} remates totales, ${estado.corL} córners y ${estado.rojasL} rojas; ` +
            `${info.visitante.nombre} lleva ${estado.sotV} al arco, ${estado.shotsV} remates, ${estado.corV} córners y ${estado.rojasV} rojas.\n` +
            `${ritmoReciente}` +
            `Últimos partidos: ${info.local.nombre} (${formaL?.pj || 0} PJ: ${formaL?.gfMedio ?? '-'} goles a favor / ${formaL?.gcMedio ?? '-'} en contra) vs ` +
            `${info.visitante.nombre} (${formaV?.pj || 0} PJ: ${formaV?.gfMedio ?? '-'} a favor / ${formaV?.gcMedio ?? '-'} en contra).\n` +
            `${expPrevia}` +
            `${veredicto}\n` +
            `${c.leccionesTacticas.length ? lecciones : ''}`;

        const resp = await Promise.race([
            LLM.responder(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                esfuerzo: 'medium',
                systemPrompt: systemHumano
            }),
            new Promise(resolve => setTimeout(() => resolve({ ok: false, motivo: 'timeout_rapido' }), 25000))
        ]);

        if (!resp || !resp.ok || !resp.texto) return textoBaseLocal;
        // Guardrail: rechazar si el LLM coló porcentajes o sermones
        if (/%/.test(resp.texto) || /bankroll|capital|presupuesto|apuesta responsable/i.test(resp.texto)) {
            return textoBaseLocal;
        }
        return resp.texto.trim();
    } catch (e) {
        return textoBaseLocal;
    }
}

/**
 * Respuesta humana conversacional con razonamiento real sobre partidos en vivo,
 * historial reciente del chat y aprendizaje acumulado (para preguntas abiertas o
 * seguimiento donde el usuario no pide un cruce "Equipo A vs Equipo B").
 */
async function responderConversacionHumana(textoUsuario, { vivos = [] } = {}) {
    const listaTexto = vivos.length
        ? vivos.slice(0, 15).map(p => `- ${p.local?.nombre} ${p.local?.goles}-${p.visitante?.goles} ${p.visitante?.nombre} (${p.estado}, ${p.ligaNombre})`).join('\n')
        : 'Ahora mismo no hay partidos jugándose en vivo en ESPN.';

    try {
        const LLM = require('./llm_cliente');
        const cfg = LLM.cargarConfig ? LLM.cargarConfig() : null;
        if (!cfg || !cfg.activo || !cfg.apiKey) {
            return vivos.length
                ? `Ahora mismo hay ${vivos.length} partido(s) en vivo:\n${listaTexto}\n\nDime cuál quieres que revise a detalle o escríbeme /radar para ver dónde hay ventaja.`
                : 'Ahorita no hay partidos jugándose en vivo en ESPN. Apenas arranque alguno te lo analizo.';
        }

        let historial = '';
        try {
            const ult = require('../base_datos_quant').obtenerUltimasConversaciones(4) || [];
            if (ult.length) {
                historial = ult.reverse()
                    .map(u => `Usuario: ${u.pregunta}\nTú respondiste: ${String(u.respuesta || '').replace(/<[^>]+>/g, '').slice(0, 260)}`)
                    .join('\n---\n');
            }
        } catch (e) {}

        let aprendizajeTxt = '';
        try {
            const mc = require('./memoria_casos').resumenObservaciones();
            const c = cargarConocimiento();
            aprendizajeTxt = `Aprendizaje actual: ${mc.totalObservaciones || 0} observaciones en vivo, ${mc.partidosCerrados || c.partidosCerrados || 0} partidos cerrados, pesos (tiros al arco ${c.pesosAprendidos.pesoSot}, tiros ${c.pesosAprendidos.pesoShots}, córners ${c.pesosAprendidos.pesoCorners}).`;
        } catch (e) {}

        const systemHumano =
            `Eres un analista y amigo experto en apuestas de fútbol en vivo hablando por Telegram en español natural. ` +
            `Responde en 2 a 5 líneas corridas y humanas razonando de verdad con el usuario, sin frases robóticas. ` +
            `Usa SOLO los partidos reales en vivo, el historial de chat y el aprendizaje entregados aquí. ` +
            `Si preguntan qué partidos hay en vivo, dáselos directo; si preguntan por qué o piden opinión, razona con naturalidad. ` +
            `REGLAS DURAS: PROHIBIDO escribir el símbolo %, inventar porcentajes de memoria, inventar partidos o cuotas, o hablar de dinero/bankroll. ` +
            `Usa SOLO <b>negritas</b> en HTML de Telegram, nunca **asteriscos**.`;

        const prompt =
            `Mensaje del usuario: "${textoUsuario}"\n\n` +
            `Partidos EN VIVO en ESPN ahora mismo:\n${listaTexto}\n\n` +
            (historial ? `Conversación reciente:\n${historial}\n\n` : '') +
            (aprendizajeTxt ? `${aprendizajeTxt}\n\n` : '') +
            `Responde de forma humana, directa y útil en Telegram HTML (puedes usar <b>negritas</b> suaves si ayuda a leer).`;

        const resp = await Promise.race([
            LLM.responder(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                esfuerzo: 'medium',
                systemPrompt: systemHumano
            }),
            new Promise(resolve => setTimeout(() => resolve({ ok: false, motivo: 'timeout_rapido' }), 25000))
        ]);

        if (resp && resp.ok && resp.texto && !/%/.test(resp.texto)) {
            return resp.texto.trim();
        }
    } catch (e) {}

    return vivos.length
        ? `Ahora mismo se están jugando ${vivos.length} partido(s) en vivo:\n${listaTexto}\n\nDime el nombre del que quieras revisar o pon <b>/radar</b> para buscar la mejor jugada.`
        : 'Ahora mismo no veo partidos jugándose en vivo en ESPN. Si quieres reviso /radar apenas empiece alguno.';
}

function formatearResumenAprendizaje() {
    const c = cargarConocimiento();
    let aa = null;
    try { aa = require('./auto_alimentacion').resumen(); } catch (e) {}
    let mc = null;
    try { mc = require('./memoria_casos').resumenObservaciones(); } catch (e) {}

    const lineasMercados = Object.entries(c.estadisticasPorMercado)
        .filter(([, s]) => s.total > 0)
        .map(([k, s]) => `• <b>${k}:</b> ${s.aciertos} aciertos / ${s.total - s.push} resueltas${s.push ? ` (${s.push} nulas)` : ''}`);

    const textoMercados = lineasMercados.length
        ? lineasMercados.join('\n')
        : '• Aún acumulando partidos cerrados en esta nueva arquitectura en vivo.';

    const textoLecciones = c.leccionesTacticas.length
        ? c.leccionesTacticas.map(l => `• ${l}`).join('\n')
        : '• El motor irá sintetizando reglas tácticas conforme finalicen los partidos observados.';

    let estadoLLM = 'Léxico táctico local evolutivo';
    try {
        const cfg = require('./llm_cliente').cargarConfig();
        if (cfg.activo && cfg.apiKey) estadoLLM = `Léxico evolutivo + NVIDIA (${cfg.model})`;
    } catch (e) {}

    const estadoML = mc?.modeloWalkForward
        ? `Activo y validado (log-loss ${mc.modeloWalkForward.logLossOutOfSample} vs base ${mc.modeloWalkForward.logLossBaseline}, n=${mc.modeloWalkForward.partidosDistintos} partidos)`
        : `Recopilando muestra (${mc?.cerradas || 0}/60 observaciones cerradas y ${mc?.partidosCerrados || 0}/25 partidos para validar walk-forward)`;

    return `🧠 <b>ESTADO DE APRENDIZAJE Y RETROALIMENTACIÓN</b>\n\n` +
        `📡 <b>Observaciones minuto a minuto:</b> ${mc?.totalObservaciones ?? c.totalSnapshots ?? 0} (${mc?.partidosUnicos ?? 0} partidos distintos)\n` +
        `🏁 <b>Partidos cerrados con resultado real:</b> ${Math.max(c.partidosCerrados || 0, mc?.partidosCerrados || 0)} (BD global: ${aa?.predicciones ?? 0})\n` +
        `🤖 <b>Modelo ML Walk-Forward:</b> ${estadoML}\n` +
        `⚙️ <b>Pesos calibrados en cancha:</b> Tiros al arco ${c.pesosAprendidos.pesoSot} · Tiros ${c.pesosAprendidos.pesoShots} · Córners ${c.pesosAprendidos.pesoCorners}\n` +
        `🗣️ <b>Vocabulario y redacción:</b> ${estadoLLM}\n\n` +
        `📊 <b>Rendimiento por tipo de jugada:</b>\n${textoMercados}\n\n` +
        `💡 <b>Patrones aprendidos:</b>\n${textoLecciones}`;
}

module.exports = {
    RUTA_CONOCIMIENTO,
    cargarConocimiento,
    guardarConocimiento,
    bucketMercado,
    evaluarJugadaReal,
    extraerProximoGolScorerDeSummary,
    registrarSnapshotVivo,
    registrarCierrePartidoVivo,
    elegirFraseSinRepetir,
    FRASES_ASEDIO,
    FRASES_RITMO_ABIERTO,
    FRASES_CERRADO,
    redactarConVocabularioInteligente,
    responderConversacionHumana,
    formatearResumenAprendizaje
};
