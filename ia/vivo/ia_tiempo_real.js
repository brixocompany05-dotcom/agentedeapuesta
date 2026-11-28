'use strict';

/**
 * MOTOR DE DECISIÓN IA EN TIEMPO REAL (`ia_tiempo_real.js`)
 * =========================================================
 * Integra todas las variables reales del partido (splits por sede, goles reales,
 * xG histórico, bajas/rotación, clima, telemetría en vivo y movimiento de cuotas)
 * y consulta a Xiaomi MiMo (`mimo-v2.6-flash`) en tiempo real antes de emitir jugadas.
 *
 * Reglas estrictas:
 *  - Jamás inventa partidos, cuotas ni claves de apuesta: la IA solo elige entre
 *    candidatos reales ya verificados (`candidatosTop`) o decide NO operar (`operar: false`).
 *  - En pruebas unitarias (`NODE_TEST_CONTEXT`) no llama APIs externas salvo que se
 *    inyecte `opts.responderOverride`.
 *  - Si el endpoint IA falla o tarda más de `timeoutMs`, degrada limpiamente sin
 *    bloquear ni inventar respuestas.
 */

const LLM = require('../llm_cliente');
const AUD_IA = require('../auditoria_ia');
const { resolverCuotaDetalleParaMercado } = require('./modelo_estado');

function pctTxt(v) {
    return Number.isFinite(Number(v)) ? `${Math.round(Number(v) * 100)}pct` : null;
}

/** Empareja dos métricas solo si AMBAS existen; evita "undefined-undefined". */
function parTexto(a, b) {
    return (a !== null && a !== undefined && b !== null && b !== undefined) ? `${a}-${b}` : null;
}

/**
 * Elimina recursivamente cualquier campo null, undefined, cadena vacía o "-"
 * para que MiMo reciba un dossier limpio (sin ruido ni ceros sin significado).
 * Un 0 numérico SÍ se conserva (p. ej. 0 goles, 0 córners es un dato real).
 */
function limpiarVacios(obj) {
    if (Array.isArray(obj)) {
        const arr = obj.map(limpiarVacios).filter(v => v !== undefined && v !== null && v !== '' && v !== '-');
        return arr;
    }
    if (obj && typeof obj === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
            const lv = limpiarVacios(v);
            if (lv === undefined || lv === null || lv === '' || lv === '-') continue;
            if (lv && typeof lv === 'object' && !Array.isArray(lv) && Object.keys(lv).length === 0) continue;
            out[k] = lv;
        }
        return out;
    }
    return obj;
}

/** Normaliza el texto libre de la IA: quita HTML/asteriscos, prohibe % y @, sube el límite a ~600. */
function sanitizarRazonIA(txt) {
    return String(txt || '')
        .replace(/<[^>]+>/g, '')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);
}

/** Deriva el periodo de juego (1T / HT / 2T) a partir del minuto y flags de tiempo añadido. */
function periodoDeJuego(estado) {
    const min = Number(estado?.minuto);
    if (!Number.isFinite(min)) return null;
    if (estado?.esTiempoAnadido || min === 45) return 'HT (descanso)';
    if (min < 45) return '1T';
    return '2T';
}

/**
 * Traduce las claves de `estado.probs` a claves de mercado reconocidas por
 * `resolverCuotaDetalleParaMercado` para poder adjuntar cuota real y EV.
 */
function claveMercadoDesdeProb(clave, golesActuales) {
    const mapa = {
        L: 'L', E: 'E', V: 'V', '1X': '1X', X2: 'X2',
        dnbL: 'DNB_L', dnbV: 'DNB_V',
        over15: 'OVER_1.5', under15: 'UNDER_1.5',
        over25: 'OVER_2.5', under25: 'UNDER_2.5',
        over35: 'OVER_3.5', under35: 'UNDER_3.5',
        btts: 'BTTS_SI'
    };
    if (mapa[clave]) return mapa[clave];
    const lineaInm = (Number(golesActuales) || 0) + 0.5;
    if (clave === 'alMenosUnGolMas') return `OVER_${lineaInm}`;
    if (clave === 'sinMasGoles') return `UNDER_${lineaInm}`;
    return null; // proxGolL/proxGolV no tienen cuota directa resoluble
}

/**
 * Construye probsModelo: todas las probabilidades del estado con su cuota real (si existe) y EV.
 * `golesLocal`/`golesVisita` vienen de `info` (el `estado` no los expone) y son necesarios para
 * resolver DNB con hándicap 0: sin ellos `marcadorEmpatado` sería siempre true.
 */
function construirProbsModelo(estado, cuotas, golesLocal = null, golesVisita = null) {
    const probs = estado?.probs;
    if (!probs || typeof probs !== 'object') return null;
    const golesActuales = Number(estado?.golesActuales) || 0;
    const minuto = Number(estado?.minuto) || 0;
    const gL = Number.isFinite(Number(golesLocal)) ? Number(golesLocal)
        : (Number.isFinite(Number(estado?.golesLocal)) ? Number(estado.golesLocal) : null);
    const gV = Number.isFinite(Number(golesVisita)) ? Number(golesVisita)
        : (Number.isFinite(Number(estado?.golesVisita)) ? Number(estado.golesVisita) : null);
    const marcadorEmpatado = (gL !== null && gV !== null) ? (gL === gV) : null;
    const salida = [];
    for (const [clave, probRaw] of Object.entries(probs)) {
        const prob = Number(probRaw);
        if (!Number.isFinite(prob)) continue;
        const claveMkt = claveMercadoDesdeProb(clave, golesActuales);
        let cuota = null;
        let ev = null;
        if (claveMkt && cuotas) {
            const ctxResol = { minuto, golesActuales };
            if (marcadorEmpatado !== null) ctxResol.marcadorEmpatado = marcadorEmpatado;
            const det = resolverCuotaDetalleParaMercado({ clave: claveMkt }, cuotas, ctxResol);
            if (det && Number.isFinite(Number(det.cuota)) && Number(det.cuota) > 1.01) {
                cuota = +Number(det.cuota).toFixed(3);
                ev = +(prob * cuota - 1).toFixed(4);
            }
        }
        const item = { mercado: clave, prob: +prob.toFixed(4) };
        if (claveMkt) item.clave = claveMkt; // clave de mercado para el pool de la IA
        if (cuota !== null) item.cuota = cuota;
        if (ev !== null) item.ev = ev;
        salida.push(item);
    }
    return salida.length ? salida : null;
}

/**
 * Gap-fix del dossier: promueve al pool oficial de la IA los mercados que el
 * modelo ya evalúa con cuota real (live o pre temprana) y EV positivo, aunque
 * el selector no los haya aprobado. Sin esto, MiMo veía un EV +26 pct en
 * probsModelo pero respondía "sin candidatos en la lista": juzgaba sin toda
 * la información y el veredicto sobre esa jugada no quedaba medido en
 * decisiones_ia (ni como veto con jugadaVetada ni como aprobación bloqueada).
 * Mismos invariantes que validarCandidatoIA: cuota >= CUOTA_MIN_IA,
 * EV >= mínimo de la fase y probabilidad válida.
 */
function promoverCandidatosRanking(analisis, esEnVivo = false) {
    const seleccion = analisis?.seleccion;
    const estado = analisis?.estado;
    const info = analisis?.info;
    if (!seleccion || !estado?.probs || !info?.cuotas) return 0;
    const evMin = esEnVivo ? EV_MIN_IA_VIVO : EV_MIN_IA_PREVIA;
    const presentes = new Set();
    const colectar = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const c of arr) {
            const k = String(c?.clave || '').toUpperCase();
            if (k) presentes.add(k);
        }
    };
    colectar(seleccion.candidatosTodos);
    colectar(seleccion.candidatosTop);
    if (seleccion.jugada?.clave) presentes.add(String(seleccion.jugada.clave).toUpperCase());
    if (seleccion.alternativa?.clave) presentes.add(String(seleccion.alternativa.clave).toUpperCase());
    if (!Array.isArray(seleccion.candidatosTodos)) seleccion.candidatosTodos = [];

    const probs = construirProbsModelo(estado, info.cuotas, info.local?.goles, info.visitante?.goles) || [];
    let agregados = 0;
    for (const p of probs) {
        const clave = String(p.clave || '').toUpperCase();
        if (!clave || presentes.has(clave)) continue;
        const cuota = Number(p.cuota);
        const prob = Number(p.prob);
        const ev = Number(p.ev);
        if (!(cuota >= CUOTA_MIN_IA)) continue;
        if (!(ev >= evMin)) continue;
        if (!(prob > 0 && prob < 1)) continue;
        seleccion.candidatosTodos.push({
            clave,
            prob,
            cuota,
            ev,
            cuotaEsLive: Boolean(esEnVivo),
            origenRanking: true
        });
        presentes.add(clave);
        agregados++;
    }
    return agregados;
}

/**
 * Construye un dossier estructurado y compacto con TODA la evidencia real del partido.
 */
function construirDossierTiempoReal(analisis, esEnVivo = false) {
    const { info, base, formaL, formaV, estado, seleccion, delta } = analisis || {};
    if (!info || !estado) return null;
    // La IA juzga con TODA la información: los mercados EV+ con cuota real que
    // el selector no aprobó también entran al pool de candidatos.
    promoverCandidatosRanking(analisis, esEnVivo);

    const splitL = formaL?.splitCasa?.pj >= 4 ? formaL.splitCasa : null;
    const splitV = formaV?.splitFuera?.pj >= 4 ? formaV.splitFuera : null;
    const c = info.cuotas || null;
    const gL = Number(info.local?.goles) || 0;
    const gV = Number(info.visitante?.goles) || 0;

    // Fase 2: todos los candidatos evaluados (con cuota real >= 1.45), incluidos los bloqueados.
    const cands = [];
    const vistos = new Set();
    const agregarCand = (j, aprobadoModelo, bloqueo) => {
        if (!j?.clave || vistos.has(j.clave)) return;
        // Los candidatos del selector guardan el precio en `cuota`; las jugadas
        // oficiales en `cuotaMercado`. Antes solo se leía la segunda, y TODO
        // candidato evaluado por el modelo quedaba fuera del dossier de la IA.
        const cuota = Number.isFinite(Number(j.cuotaMercado)) ? Number(j.cuotaMercado)
            : (Number.isFinite(Number(j.cuota)) ? Number(j.cuota) : null);
        if (!(cuota !== null && cuota >= 1.45)) return; // invariante dura: solo cuota real >= 1.45
        vistos.add(j.clave);
        const item = {
            clave: j.clave,
            jugada: j.jugadaLimpia || j.mercado,
            prob: Number((j.prob ?? j.probBruta ?? j.probModelo ?? j.score ?? 0)) || 0,
            cuota,
            aprobadoModelo: Boolean(aprobadoModelo)
        };
        if (Number.isFinite(Number(j.ev))) item.ev = Number(j.ev);
        if (j.cuotaEsLive) item.cuotaEsLive = true;
        if (bloqueo) item.bloqueo = bloqueo;
        cands.push(item);
    };

    // candidatosTodos (Fase 2) tiene prioridad: incluye los descartados por el modelo con su bloqueo.
    if (Array.isArray(seleccion?.candidatosTodos)) {
        for (const ct of seleccion.candidatosTodos) {
            const aprob = Boolean(seleccion.operar) && (
                String(seleccion.jugada?.clave || '').toUpperCase() === String(ct.clave || '').toUpperCase() ||
                (Array.isArray(seleccion.candidatosTop) && seleccion.candidatosTop.some(x => String(x.clave || '').toUpperCase() === String(ct.clave || '').toUpperCase()))
            );
            agregarCand(ct, aprob, ct.bloqueo || null);
        }
    }
    if (seleccion?.jugada) agregarCand(seleccion.jugada, true, null);
    if (Array.isArray(seleccion?.candidatosTop)) {
        for (const x of seleccion.candidatosTop) agregarCand(x, true, null);
    }

    const dossier = {
        id: String(info.partidoId || ''),
        partido: `${info.local?.nombre || 'Local'} vs ${info.visitante?.nombre || 'Visita'}`,
        liga: info.ligaNombre || info.ligaId || 'Fútbol',
        fase: esEnVivo ? `EN VIVO ${info.estado || `${estado.minuto}'`} (${gL}-${gV})` : `PREVIA (${info.estado || 'Programado'})`,
        lambdas: {
            L: Number(esEnVivo ? estado.lambdaVivoL : (estado.lambdaBaseL ?? base?.lambdaBaseL)),
            V: Number(esEnVivo ? estado.lambdaVivoV : (estado.lambdaBaseV ?? base?.lambdaBaseV)),
            origen: base?.origenFuerza || null
        },
        local: {
            pj: formaL?.pj || 0,
            gf: formaL?.gfMedio ?? null,
            gc: formaL?.gcMedio ?? null,
            o25: pctTxt(formaL?.tasaOver25),
            o35: pctTxt(formaL?.tasaOver35),
            anota: pctTxt(formaL?.tasaAnote),
            descansoDias: formaL?.diasDescanso ?? null,
            fatigado: Boolean(formaL?.fatigado),
            enCasa: splitL ? {
                pj: splitL.pj, gf: splitL.gf, gc: splitL.gc, ppg: splitL.ppg,
                o25: pctTxt(splitL.tasaOver25), o35: pctTxt(splitL.tasaOver35),
                btts: pctTxt(splitL.tasaBtts), anota: pctTxt(splitL.tasaAnote)
            } : null
        },
        visita: {
            pj: formaV?.pj || 0,
            gf: formaV?.gfMedio ?? null,
            gc: formaV?.gcMedio ?? null,
            o25: pctTxt(formaV?.tasaOver25),
            o35: pctTxt(formaV?.tasaOver35),
            anota: pctTxt(formaV?.tasaAnote),
            descansoDias: formaV?.diasDescanso ?? null,
            fatigado: Boolean(formaV?.fatigado),
            deVisita: splitV ? {
                pj: splitV.pj, gf: splitV.gf, gc: splitV.gc, ppg: splitV.ppg,
                o25: pctTxt(splitV.tasaOver25), o35: pctTxt(splitV.tasaOver35),
                btts: pctTxt(splitV.tasaBtts), anota: pctTxt(splitV.tasaAnote)
            } : null
        },
        candidatos: cands
    };

    // Fase 1 (vivo): minuto exacto, periodo, marcador, xG, posesión real, xG últimos 10', tiros en área, tarjetas, despejes.
    if (esEnVivo) {
        const enVivo = {
            minuto: Number.isFinite(Number(estado.minuto)) ? Number(estado.minuto) : null,
            periodo: periodoDeJuego(estado),
            marcador: `${gL}-${gV}`,
            golesActuales: (gL + gV) || null
        };
        if (Array.isArray(info.eventosClave) && info.eventosClave.length) {
            enVivo.eventos = info.eventosClave.slice(-6).map(e => ({
                min: e?.min || null,
                tipo: e?.tipo || null,
                equipo: e?.equipo || null,
                texto: String(e?.texto || '').slice(0, 100) || null,
                gol: Boolean(e?.gol)
            }));
        }
        if (estado.esTiempoAnadido) enVivo.tiempoAnadido = true;
        if (Number.isFinite(Number(estado.xgVivoL)) && Number.isFinite(Number(estado.xgVivoV))) {
            enVivo.xgVivo = parTexto(+Number(estado.xgVivoL).toFixed(2), +Number(estado.xgVivoV).toFixed(2));
        }
        // Posesión solo si es real: five_dollar_cliente pone 50 por defecto cuando no hay dato.
        const posL = Number(estado.posL), posV = Number(estado.posV);
        const posReal = Number.isFinite(posL) && Number.isFinite(posV) && (posL !== 50 || posV !== 50) && (posL + posV) > 0;
        if (posReal) enVivo.posesion = parTexto(posL, posV);
        if (Number.isFinite(Number(estado.peligroRec10XGL)) && Number.isFinite(Number(estado.peligroRec10XGV))) {
            enVivo.xgUltimos10 = parTexto(+Number(estado.peligroRec10XGL).toFixed(2), +Number(estado.peligroRec10XGV).toFixed(2));
        }
        if (estado.posesionEsterilL) enVivo.posesionEsterilL = true;
        if (estado.posesionEsterilV) enVivo.posesionEsterilV = true;
        if (estado.muroDefensivoContraL) enVivo.muroDefensivoContraL = true;
        if (estado.muroDefensivoContraV) enVivo.muroDefensivoContraV = true;
        if (estado.guionMarkov && estado.guionMarkov !== 'NEUTRO') enVivo.guionMarkov = estado.guionMarkov;
        dossier.enVivo = enVivo;
    }

    // Fase 1: veredicto del modelo matemático (por qué descartó o aprobó).
    if (seleccion) {
        const vm = {
            operar: seleccion.operar !== false,
            decision: seleccion.decision || null
        };
        const bloq = [];
        if (Array.isArray(seleccion.bloqueosModelo)) bloq.push(...seleccion.bloqueosModelo);
        if (vm.operar === false && Array.isArray(seleccion.motivos)) {
            for (const m of seleccion.motivos) if (m) bloq.push(String(m));
        }
        if (bloq.length) vm.bloqueos = bloq.slice(0, 8);
        dossier.veredictoModelo = vm;
    }

    // Fase 1: probsModelo con cuota real y EV.
    const probsModelo = construirProbsModelo(estado, c, info.local?.goles, info.visitante?.goles);
    if (probsModelo) dossier.probsModelo = probsModelo;

    if (info.tabla?.local?.rank || info.tabla?.visita?.rank) {
        dossier.tabla = {
            L: info.tabla.local ? `#${info.tabla.local.rank} (${info.tabla.local.points ?? '-'} pts)` : null,
            V: info.tabla.visita ? `#${info.tabla.visita.rank} (${info.tabla.visita.points ?? '-'} pts)` : null,
            motivacion: info.tabla.motivacion || null
        };
    }
    if (info.arbitro) dossier.arbitro = info.arbitro;
    if (info.arbitroStats) dossier.arbitroStats = info.arbitroStats;
    if (info.h2h?.resumen) dossier.h2h = info.h2h.resumen;
    if (info.xgHistorico) dossier.xgPlantilla = info.xgHistorico;
    if (info.clima?.resumen) dossier.clima = info.clima.resumen;
    if (Array.isArray(info.fotmobInsights) && info.fotmobInsights.length) {
        dossier.insights = info.fotmobInsights.slice(0, 4);
    }
    // Fase 1 (previa): alineaciones probables y bajas con nombres completos.
    if (!esEnVivo && info.alineaciones?.disponible) {
        const al = {};
        if (Array.isArray(info.alineaciones.nombresTitularesL) && info.alineaciones.nombresTitularesL.length) al.titularesL = info.alineaciones.nombresTitularesL.slice(0, 11);
        if (Array.isArray(info.alineaciones.nombresTitularesV) && info.alineaciones.nombresTitularesV.length) al.titularesV = info.alineaciones.nombresTitularesV.slice(0, 11);
        if (info.alineaciones.rotacionFuerteL) al.rotacionFuerteL = true;
        if (info.alineaciones.rotacionFuerteV) al.rotacionFuerteV = true;
        if (Object.keys(al).length) dossier.alineaciones = al;
    }
    if (info.impactoLesiones || info.bajasFotMob) {
        const nombres = (arr) => Array.isArray(arr)
            ? arr.map(x => (typeof x === 'string' ? x : (x?.nombre || x?.name || null))).filter(Boolean)
            : [];
        const bajas = {
            estrellasFueraL: info.impactoLesiones?.L?.estrellasFuera || [],
            estrellasFueraV: info.impactoLesiones?.V?.estrellasFuera || [],
            arqFueraL: info.impactoLesiones?.L?.arqueroTitularFuera || null,
            arqFueraV: info.impactoLesiones?.V?.arqueroTitularFuera || null
        };
        if (Array.isArray(info.bajasFotMob?.L)) bajas.totalBajasL = info.bajasFotMob.L.length;
        if (Array.isArray(info.bajasFotMob?.V)) bajas.totalBajasV = info.bajasFotMob.V.length;
        const nombresL = nombres(info.bajasFotMob?.L);
        const nombresV = nombres(info.bajasFotMob?.V);
        if (nombresL.length) bajas.bajasL = nombresL;
        if (nombresV.length) bajas.bajasV = nombresV;
        dossier.bajas = bajas;
    }
    if (c) {
        dossier.cuotas = {
            H: c.H ?? null, D: c.D ?? null, A: c.A ?? null,
            linea: c.lineaTotales ?? null, Over: c.Over ?? null, Under: c.Under ?? null,
            bttsSi: c.bttsSi ?? null, bttsNo: c.bttsNo ?? null,
            ahLinea: c.spreadLinea ?? null, ahL: c.spreadLocal ?? null, ahV: c.spreadVisita ?? null,
            aperturaH: c.apertura?.H ?? null, aperturaA: c.apertura?.A ?? null,
            aperturaOver: c.apertura?.Over ?? null
        };
        if (esEnVivo && c.live) {
            dossier.cuotasLive = {
                H: c.live.H ?? null, D: c.live.D ?? null, A: c.live.A ?? null,
                linea: c.live.lineaTotales ?? null, Over: c.live.Over ?? null, Under: c.live.Under ?? null
            };
        }
    }
    if (esEnVivo && info.telemetriaDisponible) {
        const enCancha = {
            sot: parTexto(estado.sotL, estado.sotV),
            tiros: parTexto(estado.shotsL, estado.shotsV),
            area: parTexto(estado.shotsInsideBoxL, estado.shotsInsideBoxV),
            corners: parTexto(estado.corL, estado.corV),
            despejes: parTexto(estado.clrL, estado.clrV),
            amarillas: parTexto(estado.ycL, estado.ycV),
            rojas: parTexto(estado.rojasL, estado.rojasV),
            ataquesPeligrosos: (estado.dAttL || estado.dAttV) ? `${estado.dAttL || 0}-${estado.dAttV || 0}` : null,
            guion: (estado.guionMarkov && estado.guionMarkov !== 'NEUTRO') ? estado.guionMarkov : null
        };
        if (delta?.disponible) {
            enCancha.deltaReciente = `ultimos ${delta.deltaMin}m: sot ${delta.deltaSotL}-${delta.deltaSotV}`;
        }
        dossier.enCancha = enCancha;
    }
    return limpiarVacios(dossier);
}

/** Extrae el primer objeto/array JSON balanceado, ignorando texto alrededor. */
function extraerPrimerJson(texto) {
    const s = String(texto || '');
    const iObj = s.indexOf('{');
    const iArr = s.indexOf('[');
    let inicio = -1;
    if (iObj >= 0 && (iArr < 0 || iObj < iArr)) inicio = iObj;
    else if (iArr >= 0) inicio = iArr;
    if (inicio < 0) return null;
    const abre = s[inicio];
    const cierra = abre === '{' ? '}' : ']';
    let profundidad = 0;
    let enString = false;
    let escape = false;
    for (let i = inicio; i < s.length; i++) {
        const ch = s[i];
        if (enString) {
            if (escape) escape = false;
            else if (ch === '\\') escape = true;
            else if (ch === '"') enString = false;
            continue;
        }
        if (ch === '"') { enString = true; continue; }
        if (ch === abre) profundidad++;
        else if (ch === cierra) {
            profundidad--;
            if (profundidad === 0) return s.slice(inicio, i + 1);
        }
    }
    return null;
}

function parsearJsonDecisiones(raw) {
    const txt = String(raw || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
    if (!txt) return null;
    const candidatos = [txt];
    const extraido = extraerPrimerJson(txt);
    if (extraido && extraido !== txt) candidatos.push(extraido);
    for (const c of candidatos) {
        try {
            const parsed = JSON.parse(c);
            if (Array.isArray(parsed?.decisiones)) return parsed.decisiones;
            if (Array.isArray(parsed?.decision)) return parsed.decision;
            if (Array.isArray(parsed)) return parsed;
            if (parsed && typeof parsed === 'object' && parsed.id) return [parsed];
        } catch (_) {}
    }
    return null;
}

/** Acepta booleanos y sus representaciones explícitas, nunca la ausencia. */
function parsearOperarIA(v) {
    if (v === true || v === 1 || v === '1') return true;
    if (v === false || v === 0 || v === '0') return false;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (['true', 'si', 'sí', 'yes', 'y'].includes(s)) return true;
        if (['false', 'no', 'n'].includes(s)) return false;
    }
    return null;
}

// ---------------------------------------------------------------------------
// INVARIANTES DE LA CAPA IA
// La IA puede vetar o proponer un cambio, pero NUNCA puede convertir una jugada
// en algo que el modelo no aprobaría: cuota real, EV calculado y sin bloqueo.
// ---------------------------------------------------------------------------
const CUOTA_MIN_IA = 1.45;
const EV_MIN_IA_PREVIA = 0.02;
const EV_MIN_IA_VIVO = 0.01;
const IA_HARD_TIMEOUT_MS_DEF = 240000;

function numFinitoIA(v) {
    return (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
}

function normalizarCandidatoIA(c) {
    if (!c || !c.clave) return null;
    const cuotaMercado = numFinitoIA(c.cuotaMercado) ?? numFinitoIA(c.cuota);
    const ev = numFinitoIA(c.ev);
    const prob = numFinitoIA(c.prob ?? c.probBruta ?? c.probModelo ?? c.score);
    const clave = String(c.clave).toUpperCase();
    const mercado = c.mercado || c.jugadaLimpia || clave;
    return {
        ...c,
        clave,
        cuotaMercado,
        cuota: numFinitoIA(c.cuota) ?? cuotaMercado,
        ev,
        prob,
        mercado,
        jugadaLimpia: c.jugadaLimpia || c.mercado || clave,
        tipo: c.tipo || 'IA',
        bloqueo: c.bloqueo || null
    };
}

function validarCandidatoIA(c, { esEnVivo = false } = {}) {
    const cand = normalizarCandidatoIA(c);
    if (!cand) return { ok: false, motivo: 'candidato inexistente o sin clave' };
    if (cand.bloqueo) return { ok: false, motivo: `candidato bloqueado por el modelo (${cand.bloqueo})` };
    if (!(cand.cuotaMercado >= CUOTA_MIN_IA)) {
        return { ok: false, motivo: `cuota real ${cand.cuotaMercado ?? 'n/d'} < ${CUOTA_MIN_IA}` };
    }
    if (cand.ev === null) return { ok: false, motivo: 'EV no calculado' };
    const evMin = esEnVivo ? EV_MIN_IA_VIVO : EV_MIN_IA_PREVIA;
    if (cand.ev < evMin) {
        return { ok: false, motivo: `EV ${(cand.ev * 100).toFixed(1)} pct < ${(evMin * 100).toFixed(1)} pct` };
    }
    if (!(cand.prob > 0 && cand.prob < 1)) return { ok: false, motivo: 'probabilidad inválida' };
    return { ok: true, candidato: cand };
}

/**
 * Normaliza y valida una decisión cruda de MiMo. Si `operar` no es booleano,
 * la decisión se descarta: un JSON incompleto nunca debe aprobar una jugada.
 */
function normalizarDecisionIA(item) {
    if (!item || typeof item !== 'object') return null;
    if (item.id === undefined || item.id === null || item.id === '') return null;
    const operar = parsearOperarIA(item.operar);
    if (operar === null) return null;
    const claveRaw = item.claveElegida === null || item.claveElegida === undefined
        ? null
        : String(item.claveElegida).trim();
    return {
        id: String(item.id),
        operar,
        claveElegida: claveRaw ? claveRaw.toUpperCase() : null,
        razon: sanitizarRazonIA(item.razon),
        lectura: sanitizarRazonIA(item.lectura),
        riesgos: sanitizarRazonIA(item.riesgos),
        confianza: ['ALTA', 'MEDIA', 'BAJA'].includes(String(item.confianza || '').toUpperCase())
            ? String(item.confianza).toUpperCase()
            : null
    };
}

/** Timeout duro de seguridad, adicional al timeout interno del cliente LLM. */
function conTimeoutDuro(promesa, ms) {
    const n = Number(ms);
    if (!(n > 0)) return Promise.resolve(promesa);
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout duro IA de ${Math.round(n)} ms`)), n);
    });
    return Promise.race([Promise.resolve(promesa), timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

async function diagnosticarDisponibilidadIA(opts = {}) {
    if (typeof opts.responderOverride === 'function') return { disponible: true, reportarFallo: false, motivo: null };
    const forzarCheck = Boolean(opts.forzarDisponibilidadEnTest || opts.configOverride || opts.circuitoOverride);
    if (process.env.NODE_TEST_CONTEXT && !forzarCheck) {
        return { disponible: false, reportarFallo: false, motivo: 'entorno de pruebas' };
    }
    const cfg = opts.configOverride !== undefined
        ? opts.configOverride
        : (LLM.cargarConfig ? LLM.cargarConfig() : null);
    if (!cfg || !cfg.activo) {
        return { disponible: false, reportarFallo: true, motivo: 'IA desactivada en configuración' };
    }
    if (!cfg.apiKey) {
        return { disponible: false, reportarFallo: true, motivo: 'Falta MIMO_API_KEY (sin clave configurada)' };
    }
    const circ = opts.circuitoOverride
        ? opts.circuitoOverride
        : (typeof LLM.estadoCircuito === 'function'
            ? LLM.estadoCircuito()
            : { abierto: Boolean(LLM.circuitoAbierto?.()), motivo: 'Circuito abierto en proveedor IA' });
    if (circ?.abierto) {
        // Fase 5: si es cooldown de 429 (no crédito/clave), ESPERAR a que termine en vez de degradar.
        // Solo se espera en flujo real: en tests se mantiene el aviso iaFallo inmediato (compatibilidad).
        const es429 = circ.tipo === 'RATE_LIMIT_429' || /429|rate.?limit/i.test(circ.motivo || '');
        const esFlujoReal = !process.env.NODE_TEST_CONTEXT && !opts.circuitoOverride && !opts.configOverride;
        if (es429 && esFlujoReal) {
            const esperaMs = Number(circ.retrySec) > 0 ? Number(circ.retrySec) * 1000 + 250 : 5000;
            await new Promise(r => setTimeout(r, Math.min(esperaMs, 180000)));
            const circ2 = typeof LLM.estadoCircuito === 'function' ? LLM.estadoCircuito() : { abierto: false };
            if (!circ2?.abierto) return { disponible: true, reportarFallo: false, motivo: null };
        }
        return {
            disponible: false,
            reportarFallo: true,
            motivo: circ.motivo || 'Circuito abierto en proveedor IA'
        };
    }
    return { disponible: true, reportarFallo: false, motivo: null };
}

/**
 * Consulta a Xiaomi MiMo en tiempo real sobre 1 o varios partidos (previa o en vivo)
 * y devuelve decisiones estructuradas sin jamás inventar candidatos externos.
 */
async function consultarVeredictoBatchIA(analisisLista, {
    esEnVivo = false,
    sinThinking = false,
    responderOverride = null,
    memoriaOverride = undefined,
    timeoutMs = null,
    maxTokens = null,
    forzarDisponibilidadEnTest = false,
    configOverride = undefined,
    circuitoOverride = undefined
} = {}) {
    if (!Array.isArray(analisisLista) || !analisisLista.length) return { usado: false, iaIntentada: false, decisiones: new Map(), thinkingActivo: !sinThinking };
    const disp = await diagnosticarDisponibilidadIA({ responderOverride, forzarDisponibilidadEnTest, configOverride, circuitoOverride });
    if (!disp.disponible) {
        return {
            usado: false,
            iaIntentada: Boolean(disp.reportarFallo),
            decisiones: new Map(),
            thinkingActivo: !sinThinking,
            motivo: disp.motivo
        };
    }

    const dossiers = analisisLista
        .map(a => construirDossierTiempoReal(a, esEnVivo))
        .filter(d => d && d.id);
    if (!dossiers.length) return { usado: false, iaIntentada: false, decisiones: new Map(), thinkingActivo: !sinThinking };

    const memoriaPropia = memoriaOverride !== undefined
        ? memoriaOverride
        : AUD_IA.generarMemoriaParaPrompt();

    const maxPalabras = 60;
    const systemPrompt =
        `Eres el motor analítico en tiempo real de apuestas cuantitativas de fútbol. ` +
        `Recibes dossieres completos con estadísticas por sede (casa/visita), goles reales, xG (incluido xG de los últimos 10 minutos), posesión real, minuto exacto, periodo, tarjetas, despejes, eventos clave recientes (penales, rojas, cambios, lesiones, VAR), bajas, fatiga, clima, flujo en vivo, TODAS las probabilidades del modelo (probsModelo) y movimiento de cuotas. ` +
        `Tu trabajo NO es copiar cuotas bajas ni buscar emoción: debes evaluar para CADA partido si alguna jugada candidata es REALMENTE alcanzable en cancha y si su cuota es coherente con la historia real del partido. ` +
        (memoriaPropia ? `También recibes "memoriaIA" con tu rendimiento real cerrado previo: úsala solo como calibración prudente cuando haya muestra suficiente. ` : '') +
        `Para CADA partido razona explícitamente: (a) estado del partido: quién necesita el gol, quién domina y si ese dominio es real (xG, tiros dentro del área) o estéril (posesión sin remates); (b) minuto y tiempo restante; (c) coherencia entre cuota live, probabilidad del modelo (probsModelo) y lo que pasa en cancha; (d) riesgos: rojas, fatiga, bajas; (e) la mejor de todas las claves candidatas. ` +
        `Reglas estrictas: ` +
        `1) En "claveElegida" SOLO puedes elegir una "clave" exacta presente en "candidatos" de ese partido (o null si operar=false). ` +
        `2) Si ves inconsistencia seria (equipos sin gol en Over, visitante nulo fuera, cuota inflada/trampa, muro defensivo o baja clave), pon "operar": false o cambia a un candidato más sólido del mismo partido. ` +
        `3) Un penal, roja, cambio o lesión reciente NO es una señal automática de apuesta: el mercado también lo ve. Úsalo solo si el precio live todavía no lo descuenta y el evento cambia el flujo real del partido. ` +
        `4) Responde EXCLUSIVAMENTE JSON válido con forma {"decisiones":[{"id":"...","operar":true,"claveElegida":"...","confianza":"ALTA|MEDIA|BAJA","lectura":"2-3 frases de lo que pasa en cancha","razon":"por qué esta jugada","riesgos":"qué podría hacerla perder"}]}. ` +
        `5) En "razon": máximo ${maxPalabras} palabras, español claro. En "lectura" y "riesgos": frases concretas. PROHIBIDO usar el símbolo % o @ en cualquier campo.`;

    const payloadDatos = { partidos: dossiers };
    if (memoriaPropia) payloadDatos.memoriaIA = memoriaPropia;
    const prompt = `Analiza en tiempo real TODOS estos partidos y devuelve solo el JSON de decisiones:\n${JSON.stringify(payloadDatos)}`;
    const llamarFn = typeof responderOverride === 'function' ? responderOverride : LLM.responder;

    // null/0 = sin timeout interno; igual aplicamos un timeout duro de seguridad
    // para que un proveedor colgado no bloquee el handler de Telegram indefinidamente.
    const toMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : null;
    const hardMs = toMs || (Number(process.env.IA_HARD_TIMEOUT_MS) > 0
        ? Number(process.env.IA_HARD_TIMEOUT_MS)
        : IA_HARD_TIMEOUT_MS_DEF);
    // Fase 4: 16384 tokens por defecto en batch (el modelo lo admite); si da HTTP 400 se cae a 8192.
    let tok = Number(maxTokens) > 0 ? Number(maxTokens) : 16384;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const esErrorRedTransitorio = (msg) => /fetch failed|econnreset|econnrefused|enotfound|network|socket hang up|http 5\d\d|502|503|504|service unavailable|gateway/i.test(String(msg || ''));
    const es429 = (msg, resp) => resp?.status === 429 || /429|rate.?limit/i.test(String(msg || ''));

    let ultimoMotivo = 'sin respuesta IA';
    const MAX_INTENTOS = 6; // 429/red: hasta 5 reintentos con espera; errores de auth no reintentan.
    for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
        try {
            const resp = await conTimeoutDuro(llamarFn(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                sinThinking: Boolean(sinThinking),
                maxTokens: tok,
                temperatura: 0.2,
                timeoutMs: toMs,
                sinTimeout: !toMs,
                maxReintentos: 0, // los reintentos de 429/red los gestiona este bucle (con la espera debida)
                systemPrompt
            }), hardMs);
            if (!resp || !resp.ok || !resp.texto) {
                ultimoMotivo = resp?.motivo || 'sin respuesta IA';
                // HTTP 400 por maxTokens demasiado alto: bajar a 8192 y reintentar una vez.
                if (/http 400/i.test(ultimoMotivo) && tok > 8192) {
                    tok = 8192;
                    continue;
                }
                // 429: esperar retry-after (mín. 5s) y reintentar; NO abrir circuito aquí.
                if (es429(ultimoMotivo, resp)) {
                    if (intento < MAX_INTENTOS) {
                        const espera = Math.max(5000, Number(resp?.retryAfterMs) || 5000);
                        if (!process.env.NODE_TEST_CONTEXT) await sleep(espera);
                        continue;
                    }
                    break;
                }
                // Error de red transitorio: reintentar con espera 2s/5s/10s.
                if (esErrorRedTransitorio(ultimoMotivo)) {
                    if (intento < 4) {
                        const espera = [2000, 5000, 10000][intento - 1] || 10000;
                        if (!process.env.NODE_TEST_CONTEXT) await sleep(espera);
                        continue;
                    }
                    break;
                }
                // 401/402 u otros no reintentables.
                break;
            }
            const arr = parsearJsonDecisiones(resp.texto);
            if (arr && arr.length) {
                const mapa = new Map();
                let invalidas = 0;
                for (const item of arr) {
                    const norm = normalizarDecisionIA(item);
                    if (!norm) { invalidas++; continue; }
                    mapa.set(norm.id, norm);
                }
                if (mapa.size > 0) return { usado: true, iaIntentada: true, decisiones: mapa, thinkingActivo: !sinThinking };
                if (invalidas > 0) ultimoMotivo = 'JSON IA inválido (decisiones sin operar booleano o sin id)';
            } else {
                ultimoMotivo = 'JSON IA inválido';
            }
            if (intento < 2) { if (!process.env.NODE_TEST_CONTEXT) await sleep(600); continue; }
            break;
        } catch (e) {
            ultimoMotivo = e?.message || 'error IA';
            if (esErrorRedTransitorio(ultimoMotivo)) {
                if (intento < 4) {
                    const espera = [2000, 5000, 10000][intento - 1] || 10000;
                    if (!process.env.NODE_TEST_CONTEXT) await sleep(espera);
                    continue;
                }
                break;
            }
            // Cualquier otro error (abort/timeout/auth): no reintentar en bucle.
            break;
        }
    }
    return { usado: false, iaIntentada: true, decisiones: new Map(), thinkingActivo: !sinThinking, motivo: ultimoMotivo };
}

/**
 * Aplica el veredicto de Xiaomi MiMo sobre `analisis.seleccion` con invariantes duros.
 * La IA puede vetar o proponer un cambio, pero nunca puede:
 *  - elegir un candidato bloqueado por el modelo,
 *  - usar un precio que no sea una cuota real >= 1.45,
 *  - usar una jugada sin EV calculado o con EV por debajo del mínimo,
 *  - inventar probabilidad.
 * Si algo no cumple, se mantiene la decisión del modelo y se deja constancia.
 */
function aplicarDecisionIA(analisis, dec, esEnVivo = false) {
    if (!analisis?.seleccion || !dec) return false;
    const decNorm = normalizarDecisionIA(dec);
    if (!decNorm) return false; // JSON incompleto: no aprueba ni veta nada.

    const sel = analisis.seleccion;
    const modeloDescarto = sel.operar === false || !sel.jugada;
    // Por defecto la IA solo puede VETAR. Cambiar o rescatar jugadas requiere
    // un override explícito y no debe usarse hasta que haya valor incremental
    // demostrado contra el baseline sin IA.
    const permitirCambiosIA = String(process.env.IA_PERMITIR_CAMBIOS || '').trim() === '1';

    const pool = [];
    const scoreCand = x => (x.cuotaMercado != null ? 4 : 0) + (x.ev != null ? 2 : 0)
        + (!x.bloqueo ? 1 : 0) + (x.mercado ? 1 : 0);
    const agregarPool = (j) => {
        const n = normalizarCandidatoIA(j);
        if (!n) return;
        const idx = pool.findIndex(x => x.clave === n.clave);
        if (idx === -1) { pool.push(n); return; }
        if (scoreCand(n) > scoreCand(pool[idx])) pool[idx] = n;
    };
    if (sel.jugada) agregarPool(sel.jugada);
    if (Array.isArray(sel.candidatosTop)) for (const c of sel.candidatosTop) agregarPool(c);
    if (sel.alternativa) agregarPool(sel.alternativa);
    // Para rescate necesitamos también los candidatos que el modelo descartó (candidatosTodos).
    if (Array.isArray(sel.candidatosTodos)) for (const c of sel.candidatosTodos) agregarPool(c);

    const guardarLectura = () => {
        sel.iaAplicada = true;
        if (decNorm.lectura) sel.lecturaIA = decNorm.lectura;
        if (decNorm.riesgos) sel.riesgosIA = decNorm.riesgos;
        if (decNorm.confianza) sel.confianzaIA = decNorm.confianza;
        if (decNorm.razon) sel.razonIA = decNorm.razon;
    };
    const limpiarLectura = () => {
        sel.lecturaIA = null;
        sel.riesgosIA = null;
        sel.confianzaIA = null;
    };
    const agregarMotivo = (txt) => { sel.motivos = [txt, ...(sel.motivos || [])]; };

    if (decNorm.operar === false) {
        // Guardamos la mejor jugada del modelo ANTES de borrar `sel.jugada`.
        // Aunque la IA vete la apuesta, el pronóstico queda para el historial y
        // luego se evalúa con el resultado real.
        const oficial = normalizarCandidatoIA(sel.jugada);
        const candidatoVetado = (oficial && oficial.mercado && Number(oficial.cuotaMercado) > 1.01)
            ? oficial
            : (pool
                .filter(c => c.mercado && Number(c.cuotaMercado) > 1.01 && !c.bloqueo)
                .sort((a, b) => (Number(b.ev) || 0) - (Number(a.ev) || 0))[0] || null);

        sel.operar = false;
        sel.decision = esEnVivo ? 'VETADO POR IA EN TIEMPO REAL' : 'PREVIA DESCARTADA POR IA';
        sel.jugadaVetada = candidatoVetado;
        sel.jugada = null;
        sel.alternativa = null;
        sel.iaAplicada = true;
        guardarLectura();
        if (decNorm.razon) agregarMotivo(`IA en tiempo real: ${decNorm.razon}`);
        return true;
    }

    const elegida = decNorm.claveElegida
        ? pool.find(c => c.clave === decNorm.claveElegida)
        : null;

    // MiMo pide operar. Si el modelo había descartado -> RESCATE_IA.
    if (modeloDescarto) {
        if (!permitirCambiosIA) {
            sel.operar = false;
            sel.decision = esEnVivo ? 'MANTENIDO FUERA POR MODELO (RESCATE IA DESHABILITADO)' : 'PREVIA MANTENIDA FUERA (RESCATE IA DESHABILITADO)';
            sel.jugada = null;
            sel.alternativa = null;
            sel.iaAplicada = true;
            sel.iaRechazoCambio = 'rescate deshabilitado: la IA está en modo veto (IA_PERMITIR_CAMBIOS=1 para habilitar)';
            limpiarLectura();
            sel.razonIA = `MiMo propuso ${decNorm.claveElegida || '(sin clave)'} pero el rescate está deshabilitado en modo veto.`;
            agregarMotivo('Modo veto: la IA solo puede vetar; no puede rescatar jugadas descartadas.');
            return true;
        }
        const val = validarCandidatoIA(elegida, { esEnVivo });
        if (!val.ok) {
            sel.operar = false;
            sel.decision = esEnVivo ? 'MANTENIDO FUERA POR MODELO (RESCATE IA RECHAZADO)' : 'PREVIA MANTENIDA FUERA (RESCATE IA RECHAZADO)';
            sel.jugada = null;
            sel.alternativa = null;
            sel.iaAplicada = true;
            sel.iaRechazoCambio = `rescate rechazado: ${val.motivo}`;
            limpiarLectura();
            sel.razonIA = `MiMo propuso ${decNorm.claveElegida || '(sin clave)'} pero se rechazó: ${val.motivo}.`;
            agregarMotivo(`MiMo propuso ${decNorm.claveElegida || '(sin clave)'} pero no cumple los invariantes (${val.motivo}); se respeta el descarte del modelo.`);
            return true;
        }
        // Rescate aceptado: la probabilidad es la del MODELO (no se inventa).
        const jugadaRescate = {
            ...val.candidato,
            probBruta: val.candidato.prob,
            ev: val.candidato.ev
        };
        sel.operar = true;
        sel.jugada = jugadaRescate;
        sel.origen = 'RESCATE_IA';
        sel.decision = esEnVivo ? 'RESCATE IA EN TIEMPO REAL' : 'RESCATE IA PREVIA';
        if (Number.isFinite(Number(val.candidato.score))) sel.scoreInterno = +Number(val.candidato.score).toFixed(3);
        guardarLectura();
        agregarMotivo(`🤖 Propuesta por MiMo (el modelo no la aprobaba): ${decNorm.razon || val.candidato.jugadaLimpia || val.candidato.clave}`);
        return true;
    }

    // Caso normal: el modelo aprobó. MiMo puede mantener o cambiar a otro candidato válido.
    if (decNorm.claveElegida && sel.jugada && String(sel.jugada.clave || '').toUpperCase() !== decNorm.claveElegida) {
        if (!permitirCambiosIA) {
            sel.iaAplicada = true;
            sel.iaRechazoCambio = 'cambio deshabilitado: la IA está en modo veto (IA_PERMITIR_CAMBIOS=1 para habilitar)';
            limpiarLectura();
            sel.razonIA = `MiMo propuso ${decNorm.claveElegida} pero el cambio está deshabilitado en modo veto.`;
            agregarMotivo('Modo veto: la IA solo puede vetar; no puede cambiar la jugada del modelo.');
            return true;
        }
        const val = validarCandidatoIA(elegida, { esEnVivo });
        if (!val.ok) {
            sel.iaAplicada = true;
            sel.iaRechazoCambio = `cambio rechazado: ${val.motivo}`;
            limpiarLectura();
            sel.razonIA = `MiMo propuso ${decNorm.claveElegida} pero se mantiene la jugada del modelo: ${val.motivo}.`;
            agregarMotivo(`MiMo propuso ${decNorm.claveElegida} pero no cumple los invariantes (${val.motivo}); se mantiene la jugada del modelo.`);
            return true;
        }
        const previaA = sel.jugada;
        const previaNorm = normalizarCandidatoIA(previaA);
        if (!sel.jugadaOriginal) sel.jugadaOriginal = { ...previaA };
        sel.jugada = val.candidato;
        if (sel.origen === 'RESCATE_IA') delete sel.origen;
        if (!sel.alternativa || sel.alternativa.clave === val.candidato.clave) {
            if (previaNorm && previaNorm.tipo !== val.candidato.tipo) sel.alternativa = previaNorm;
        }
        if (Number.isFinite(Number(val.candidato.score))) sel.scoreInterno = +Number(val.candidato.score).toFixed(3);
    }

    sel.iaAplicada = true;
    guardarLectura();
    if (decNorm.razon) agregarMotivo(`IA en tiempo real: ${decNorm.razon}`);
    return true;
}

async function ejecutarAuditoriaBatch(oportunidades, {
    esEnVivo = false,
    subLista = null,
    maxPorSublote = 3,
    timeoutDefecto = null
} = {}, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return oportunidades || [];
    const sub = Array.isArray(subLista) ? subLista : oportunidades;
    const origMap = new Map();
    for (const op of sub) {
        const pid = String(op?.info?.partidoId || '');
        if (pid && op?.seleccion?.jugada) origMap.set(pid, { ...op.seleccion.jugada });
    }

    const chunks = [];
    for (let i = 0; i < sub.length; i += maxPorSublote) {
        chunks.push(sub.slice(i, i + maxPorSublote));
    }

    // Fase 3: pool de concurrencia máxima 3 para no provocar 429. Sin timeout.
    const MAX_CONCUR = 3;
    const resultadosChunks = new Array(chunks.length);
    let nextIdx = 0;
    const worker = async () => {
        while (true) {
            const i = nextIdx++;
            if (i >= chunks.length) return;
            const c = chunks[i];
            resultadosChunks[i] = await consultarVeredictoBatchIA(c, {
                esEnVivo,
                // Cirugía de latencia (2026-11-28): en vivo sin thinking extendido y
                // tope compacto; previa conserva 16384 con thinking completo.
                sinThinking: esEnVivo,
                maxTokens: opts.maxTokens || (esEnVivo ? 4096 : 16384),
                responderOverride: opts.responderOverride,
                memoriaOverride: opts.memoriaOverride,
                timeoutMs: opts.timeoutMs || timeoutDefecto,
                forzarDisponibilidadEnTest: opts.forzarDisponibilidadEnTest,
                configOverride: opts.configOverride,
                circuitoOverride: opts.circuitoOverride
            }).catch(e => ({
                usado: false, iaIntentada: true, decisiones: new Map(),
                motivo: `error interno consultando MiMo: ${e?.message || e}`
            }));
        }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCUR, chunks.length) }, () => worker()));

    const decisionesTotales = new Map();
    let huboUsado = false;
    let huboIntentada = false;
    let motivoFallo = null;
    for (const r of resultadosChunks) {
        if (r?.iaIntentada) huboIntentada = true;
        if (r?.usado) {
            huboUsado = true;
            for (const [k, v] of r.decisiones.entries()) decisionesTotales.set(k, v);
        } else if (r?.motivo && !motivoFallo) {
            motivoFallo = r.motivo;
        }
    }

    if (!huboUsado) {
        if (huboIntentada) {
            for (const op of oportunidades) {
                if (op?.seleccion) {
                    op.seleccion.iaFallo = true;
                    op.seleccion.iaFalloMotivo = motivoFallo || 'IA no disponible';
                }
            }
        }
        return oportunidades;
    }

    // Fase 3: se procesan TODOS los partidos (aprobados y descartados por el modelo).
    const procesadas = [];
    for (const op of oportunidades) {
        const pid = String(op?.info?.partidoId || '');
        const dec = decisionesTotales.get(pid);
        if (dec) {
            const jOrigReal = origMap.get(pid);
            const modeloAprobaba = !(op.seleccion?.operar === false || !op.seleccion?.jugada);
            aplicarDecisionIA(op, dec, esEnVivo);
            if (op.seleccion) {
                op.seleccion.thinkingActivo = true;
                op.seleccion.modeloAprobaba = modeloAprobaba;
            }
            const origenIA = op.seleccion?.origen || null;
            // Hueco 3: los RESCATE_IA no tenían jugada original (el modelo descartó), así que
            // registrarDecisionIA los rechazaba. Se sintetiza desde la jugada final rescatada.
            const jOrig = jOrigReal || (origenIA === 'RESCATE_IA' && op.seleccion?.jugada
                ? { ...op.seleccion.jugada }
                : null);
            AUD_IA.registrarDecisionIA(op, jOrig, dec, {
                esEnVivo,
                thinkingActivo: true,
                registrarOficial: opts.registrarOficial,
                dbOverride: opts.dbOverride,
                origen: origenIA
            });
            if (op.seleccion?.operar && op.seleccion?.jugada) procesadas.push(op);
        } else if (op?.seleccion?.jugada) {
            // Jugada que MiMo NO revisó: siempre se avisa al usuario.
            op.seleccion.iaFallo = true;
            op.seleccion.iaFalloMotivo = origMap.has(pid)
                ? (motivoFallo || 'MiMo no devolvió veredicto para este partido')
                : 'MiMo no revisó esta jugada (fuera del lote auditado)';
            procesadas.push(op);
        }
    }

    // Fase 3: primero las jugadas con aprobación del modelo Y de MiMo; luego el resto (rescates incluidos).
    procesadas.sort((a, b) => {
        const prioA = (a.seleccion?.modeloAprobaba && a.seleccion?.origen !== 'RESCATE_IA') ? 1 : 0;
        const prioB = (b.seleccion?.modeloAprobaba && b.seleccion?.origen !== 'RESCATE_IA') ? 1 : 0;
        if (prioA !== prioB) return prioB - prioA;
        return (Number(b.seleccion?.scoreInterno) || 0) - (Number(a.seleccion?.scoreInterno) || 0);
    });
    return procesadas;
}

async function auditarBatchPrevia(oportunidades, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return oportunidades || [];
    // Fase 3: sin tope de 8; se envían TODOS los partidos a MiMo, en sublotes de 3.
    const ordenadasIA = oportunidades.slice().sort((a, b) => {
        const cA = Number(a?.seleccion?.jugada?.cuotaMercado) >= 1.45 ? 1 : 0;
        const cB = Number(b?.seleccion?.jugada?.cuotaMercado) >= 1.45 ? 1 : 0;
        if (cA !== cB) return cB - cA;
        return (Number(b?.seleccion?.jugada?.ev) || 0) - (Number(a?.seleccion?.jugada?.ev) || 0);
    });
    return ejecutarAuditoriaBatch(oportunidades, {
        esEnVivo: false,
        subLista: ordenadasIA,
        maxPorSublote: 3,
        timeoutDefecto: null
    }, opts);
}

async function auditarBatchVivo(oportunidades, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return oportunidades || [];
    // Fase 3: sin tope de 6; se envían TODOS los partidos en vivo a MiMo, en sublotes de 3.
    return ejecutarAuditoriaBatch(oportunidades, {
        esEnVivo: true,
        subLista: oportunidades,
        maxPorSublote: 3,
        timeoutDefecto: null
    }, opts);
}

async function evaluarPartidoIndividualIA(analisis, {
    esEnVivo = false,
    responderOverride = null,
    memoriaOverride = undefined,
    timeoutMs = null,
    maxTokens = null,
    registrarOficial = true,
    dbOverride = null,
    forzarDisponibilidadEnTest = false,
    configOverride = undefined,
    circuitoOverride = undefined
} = {}) {
    // Fase 8: la consulta individual también permite rescate IA (no se salta partidos descartados por el modelo).
    const jOrig = analisis?.seleccion?.jugada ? { ...analisis.seleccion.jugada } : null;
    if (!analisis?.info || !analisis?.seleccion) return analisis;
    const res = await consultarVeredictoBatchIA([analisis], {
        esEnVivo,
        // Cirugía de latencia (2026-11-28): el thinking extendido en vivo demoraba el
        // Guard de cuota 40-80s. En vivo se responde sin razonamiento extendido y con
        // tope compacto; previa y ticket manual conservan thinking completo.
        sinThinking: esEnVivo,
        maxTokens: maxTokens || (esEnVivo ? 4096 : 16384),
        responderOverride,
        memoriaOverride,
        timeoutMs: timeoutMs || null,
        forzarDisponibilidadEnTest,
        configOverride,
        circuitoOverride
    }).catch(e => ({
        usado: false, iaIntentada: true, decisiones: new Map(),
        motivo: `error interno consultando MiMo: ${e?.message || e}`
    }));
    if (!res.usado) {
        if (res.iaIntentada && analisis.seleccion) {
            analisis.seleccion.iaFallo = true;
            analisis.seleccion.iaFalloMotivo = res.motivo || 'IA no disponible';
        }
        return analisis;
    }
    const dec = res.decisiones.get(String(analisis.info?.partidoId || ''));
    if (dec) {
        aplicarDecisionIA(analisis, dec, esEnVivo);
        if (analisis.seleccion) analisis.seleccion.thinkingActivo = true;
        const origenIA = analisis?.seleccion?.origen || null;
        const jOrigEfectivo = jOrig
            || (origenIA === 'RESCATE_IA' && analisis?.seleccion?.jugada
                ? { ...analisis.seleccion.jugada }
                : null)
            || (analisis?.seleccion?.jugadaVetada
                ? { ...analisis.seleccion.jugadaVetada }
                : null);
        if (dec.operar === false && analisis?.seleccion?.jugadaVetada) {
            try {
                require('../auto_alimentacion').marcarPrediccionVetada({
                    partidoId: analisis.info?.partidoId,
                    minuto: analisis.estado?.minuto ?? analisis.info?.minuto,
                    jugada: analisis.seleccion.jugadaVetada,
                    razon: dec.razon || null,
                    dbOverride
                });
            } catch (_) {}
        }
        AUD_IA.registrarDecisionIA(analisis, jOrigEfectivo, dec, {
            esEnVivo,
            thinkingActivo: true,
            registrarOficial,
            dbOverride,
            origen: origenIA
        });
    }
    return analisis;
}

async function auditarTicketManual(entradas = [], opts = {}) {
    if (!Array.isArray(entradas) || !entradas.length) return false;
    const lista = entradas.map(e => e.analisis).filter(Boolean);
    if (!lista.length) return false;

    const origMap = new Map();
    for (const e of entradas) {
        const pid = String(e.analisis?.info?.partidoId || '');
        if (pid && e.analisis?.seleccion?.jugada) {
            origMap.set(pid, { ...e.analisis.seleccion.jugada });
        }
    }

    const resBatch = await consultarVeredictoBatchIA(lista, {
        esEnVivo: entradas.some(e => e.esVivoPata),
        sinThinking: false,
        maxTokens: opts.maxTokens || 16384,
        timeoutMs: opts.timeoutMs || null,
        responderOverride: opts.responderOverride,
        memoriaOverride: opts.memoriaOverride,
        forzarDisponibilidadEnTest: opts.forzarDisponibilidadEnTest,
        configOverride: opts.configOverride,
        circuitoOverride: opts.circuitoOverride
    }).catch(e => ({
        usado: false, iaIntentada: true, decisiones: new Map(),
        motivo: `error interno consultando MiMo: ${e?.message || e}`
    }));
    if (!resBatch?.usado) {
        if (resBatch?.iaIntentada) {
            for (const e of entradas) {
                if (e?.analisis?.seleccion) {
                    e.analisis.seleccion.iaFallo = true;
                    e.analisis.seleccion.iaFalloMotivo = resBatch.motivo || 'IA no disponible';
                }
            }
        }
        return false;
    }

    for (const e of entradas) {
        const pid = String(e.analisis?.info?.partidoId || '');
        const dec = resBatch.decisiones.get(pid);
        if (!dec) {
            if (e?.analisis?.seleccion) {
                e.analisis.seleccion.iaFallo = true;
                e.analisis.seleccion.iaFalloMotivo = 'MiMo no devolvió veredicto para esta pata';
            }
            continue;
        }
        const jOrigReal = origMap.get(pid);
        aplicarDecisionIA(e.analisis, dec, Boolean(e.esVivoPata));
        if (e.analisis.seleccion) e.analisis.seleccion.thinkingActivo = true;
        const origenIA = e.analisis?.seleccion?.origen || null;
        const jOrig = jOrigReal
            || (origenIA === 'RESCATE_IA' && e.analisis?.seleccion?.jugada
                ? { ...e.analisis.seleccion.jugada }
                : null)
            || (e.analisis?.seleccion?.jugadaVetada
                ? { ...e.analisis.seleccion.jugadaVetada }
                : null);
        if (dec.operar === false && e.analisis?.seleccion?.jugadaVetada) {
            try {
                require('../auto_alimentacion').marcarPrediccionVetada({
                    partidoId: e.analisis.info?.partidoId,
                    minuto: e.analisis.estado?.minuto ?? e.analisis.info?.minuto,
                    jugada: e.analisis.seleccion.jugadaVetada,
                    razon: dec.razon || null,
                    dbOverride: opts.dbOverride || null
                });
            } catch (_) {}
        }
        if (jOrig) {
            AUD_IA.registrarDecisionIA(e.analisis, jOrig, dec, {
                esEnVivo: Boolean(e.esVivoPata),
                thinkingActivo: true,
                registrarOficial: opts.registrarOficial,
                dbOverride: opts.dbOverride,
                origen: origenIA
            });
        }
    }
    return true;
}

module.exports = {
    construirDossierTiempoReal,
    construirProbsModelo,
    promoverCandidatosRanking,
    limpiarVacios,
    parsearJsonDecisiones,
    extraerPrimerJson,
    parsearOperarIA,
    normalizarDecisionIA,
    normalizarCandidatoIA,
    validarCandidatoIA,
    conTimeoutDuro,
    consultarVeredictoBatchIA,
    aplicarDecisionIA,
    auditarBatchPrevia,
    auditarBatchVivo,
    evaluarPartidoIndividualIA,
    auditarTicketManual
};
