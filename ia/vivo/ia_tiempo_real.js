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

function pctTxt(v) {
    return Number.isFinite(Number(v)) ? `${Math.round(Number(v) * 100)}pct` : null;
}

function sanitizarRazonIA(txt) {
    return String(txt || '')
        .replace(/<[^>]+>/g, '')
        .replace(/%/g, ' pct')
        .replace(/@(\d)/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
}

/**
 * Construye un dossier estructurado y compacto con TODA la evidencia real del partido.
 */
function construirDossierTiempoReal(analisis, esEnVivo = false) {
    const { info, base, formaL, formaV, estado, seleccion, delta } = analisis || {};
    if (!info || !estado) return null;

    const splitL = formaL?.splitCasa?.pj >= 4 ? formaL.splitCasa : null;
    const splitV = formaV?.splitFuera?.pj >= 4 ? formaV.splitFuera : null;
    const c = info.cuotas || null;

    const cands = [];
    const vistos = new Set();
    const agregarCand = (j) => {
        if (!j?.clave || vistos.has(j.clave)) return;
        vistos.add(j.clave);
        cands.push({
            clave: j.clave,
            jugada: j.jugadaLimpia || j.mercado,
            prob: Number((j.prob ?? j.probBruta ?? j.probModelo ?? j.score)?.toFixed?.(3) ?? 0),
            cuota: Number.isFinite(Number(j.cuotaMercado)) ? Number(j.cuotaMercado) : null,
            ev: Number.isFinite(Number(j.ev)) ? Number(j.ev) : null,
            nota: j.razonEstudio || null
        });
    };
    if (seleccion?.jugada) agregarCand(seleccion.jugada);
    if (Array.isArray(seleccion?.candidatosTop)) {
        for (const x of seleccion.candidatosTop) agregarCand(x);
    }

    const dossier = {
        id: String(info.partidoId || ''),
        partido: `${info.local?.nombre || 'Local'} vs ${info.visitante?.nombre || 'Visita'}`,
        liga: info.ligaNombre || info.ligaId || 'Fútbol',
        fase: esEnVivo ? `EN VIVO ${info.estado || `${estado.minuto}'`} (${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0})` : `PREVIA (${info.estado || 'Programado'})`,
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
        candidatos: cands.slice(0, 4)
    };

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
    if (info.impactoLesiones || info.bajasFotMob) {
        dossier.bajas = {
            estrellasFueraL: info.impactoLesiones?.L?.estrellasFuera || [],
            estrellasFueraV: info.impactoLesiones?.V?.estrellasFuera || [],
            arqFueraL: info.impactoLesiones?.L?.arqueroTitularFuera || null,
            arqFueraV: info.impactoLesiones?.V?.arqueroTitularFuera || null,
            totalBajasL: Array.isArray(info.bajasFotMob?.L) ? info.bajasFotMob.L.length : undefined,
            totalBajasV: Array.isArray(info.bajasFotMob?.V) ? info.bajasFotMob.V.length : undefined
        };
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
        dossier.enCancha = {
            sot: `${estado.sotL}-${estado.sotV}`,
            tiros: `${estado.shotsL}-${estado.shotsV}`,
            area: (estado.shotsInsideBoxL !== null && estado.shotsInsideBoxV !== null) ? `${estado.shotsInsideBoxL}-${estado.shotsInsideBoxV}` : null,
            corners: `${estado.corL}-${estado.corV}`,
            despejes: `${estado.clrL}-${estado.clrV}`,
            rojas: `${estado.rojasL}-${estado.rojasV}`,
            ataquesPeligrosos: (estado.dAttL || estado.dAttV) ? `${estado.dAttL || 0}-${estado.dAttV || 0}` : null,
            guion: estado.guionMarkov || null,
            hawkes: estado.hawkesTotal ?? null,
            deltaReciente: delta?.disponible ? `${delta.deltaMin}m sot ${delta.deltaSotL}-${delta.deltaSotV}` : null
        };
    }
    return dossier;
}

function parsearJsonDecisiones(raw) {
    const txt = String(raw || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
    if (!txt) return null;
    const candidatos = [txt];
    const mObj = txt.match(/\{[\s\S]*\}/);
    if (mObj && mObj[0] !== txt) candidatos.push(mObj[0]);
    for (const c of candidatos) {
        try {
            const parsed = JSON.parse(c);
            if (Array.isArray(parsed?.decisiones)) return parsed.decisiones;
            if (parsed && typeof parsed === 'object' && parsed.id) return [parsed];
        } catch (_) {}
    }
    return null;
}

function diagnosticarDisponibilidadIA(opts = {}) {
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
    const disp = diagnosticarDisponibilidadIA({ responderOverride, forzarDisponibilidadEnTest, configOverride, circuitoOverride });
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
        .filter(d => d && d.id && Array.isArray(d.candidatos) && d.candidatos.length > 0);
    if (!dossiers.length) return { usado: false, iaIntentada: false, decisiones: new Map(), thinkingActivo: !sinThinking };

    const memoriaPropia = memoriaOverride !== undefined
        ? memoriaOverride
        : AUD_IA.generarMemoriaParaPrompt();

    const maxPalabras = 28;
    const systemPrompt =
        `Eres el motor analítico en tiempo real de apuestas cuantitativas de fútbol. ` +
        `Recibes dossieres completos con estadísticas por sede (casa/visita), goles reales, xG, bajas, fatiga, clima, flujo en vivo y movimiento de cuotas. ` +
        `Tu trabajo NO es copiar cuotas bajas ni buscar emoción: debes evaluar para CADA partido si alguna jugada candidata es REALMENTE alcanzable en cancha y si su cuota es coherente con la historia real del partido. ` +
        (memoriaPropia ? `También recibes "memoriaIA" con tu rendimiento real cerrado previo: úsala solo como calibración prudente cuando haya muestra suficiente. ` : '') +
        `Reglas estrictas: ` +
        `1) En "claveElegida" SOLO puedes elegir una "clave" exacta presente en "candidatos" de ese partido (o null si operar=false). ` +
        `2) Si ves inconsistencia seria (equipos sin gol en Over, visitante nulo fuera, cuota inflada/trampa, muro defensivo o baja clave), pon "operar": false o cambia a un candidato más sólido del mismo partido. ` +
        `3) Responde EXCLUSIVAMENTE JSON válido con forma {"decisiones":[{"id":"...","operar":true,"claveElegida":"...","razon":"frase concreta en español"}]}. ` +
        `4) En "razon": máximo ${maxPalabras} palabras, español claro, PROHIBIDO usar el símbolo % o @.`;

    const payloadDatos = { partidos: dossiers };
    if (memoriaPropia) payloadDatos.memoriaIA = memoriaPropia;
    const prompt = `Analiza en tiempo real estos partidos y devuelve solo el JSON de decisiones:\n${JSON.stringify(payloadDatos)}`;
    const llamarFn = typeof responderOverride === 'function' ? responderOverride : LLM.responder;

    const toMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 75000;
    const tok = Number(maxTokens) > 0 ? Number(maxTokens) : 8192;

    let ultimoMotivo = 'sin respuesta IA';
    const inicioBatch = Date.now();
    const esErrorNoReintentable = (msg, err = null) => Boolean(
        err?.name === 'AbortError' ||
        err?.name === 'TimeoutError' ||
        /401|402|429|rate.?limit|circuito|abort|timeout|timed.?out|tiempo de espera/i.test(String(msg || ''))
    );

    for (let intento = 1; intento <= 2; intento++) {
        try {
            const resp = await llamarFn(prompt, {
                forzarTema: true,
                soloContextoDado: true,
                sinThinking: Boolean(sinThinking),
                maxTokens: tok,
                temperatura: 0.2,
                timeoutMs: toMs,
                systemPrompt
            });
            if (!resp || !resp.ok || !resp.texto) {
                ultimoMotivo = resp?.motivo || 'sin respuesta IA';
                if (esErrorNoReintentable(ultimoMotivo)) break;
            } else {
                const arr = parsearJsonDecisiones(resp.texto);
                if (arr && arr.length) {
                    const mapa = new Map();
                    for (const item of arr) {
                        if (!item?.id) continue;
                        mapa.set(String(item.id), {
                            id: String(item.id),
                            operar: item.operar !== false,
                            claveElegida: item.claveElegida ? String(item.claveElegida).toUpperCase() : null,
                            razon: sanitizarRazonIA(item.razon)
                        });
                    }
                    if (mapa.size > 0) return { usado: true, iaIntentada: true, decisiones: mapa, thinkingActivo: !sinThinking };
                }
                ultimoMotivo = 'JSON IA inválido';
            }
        } catch (e) {
            ultimoMotivo = e?.message || 'error IA';
            if (esErrorNoReintentable(ultimoMotivo, e)) break;
        }
        if (intento === 1) {
            if ((Date.now() - inicioBatch) > toMs * 0.6) break;
            if (!process.env.NODE_TEST_CONTEXT) {
                await new Promise(r => setTimeout(r, 600));
            }
        }
    }
    return { usado: false, iaIntentada: true, decisiones: new Map(), thinkingActivo: !sinThinking, motivo: ultimoMotivo };
}

/**
 * Aplica el veredicto de Xiaomi MiMo sobre el objeto `analisis.seleccion` manteniendo invariantes duros.
 */
function aplicarDecisionIA(analisis, dec, esEnVivo = false) {
    if (!analisis?.seleccion || !dec) return false;
    const sel = analisis.seleccion;
    const pool = [];
    if (sel.jugada) pool.push(sel.jugada);
    if (Array.isArray(sel.candidatosTop)) {
        for (const c of sel.candidatosTop) {
            if (c?.clave && !pool.some(x => x.clave === c.clave)) pool.push(c);
        }
    }
    if (sel.alternativa && !pool.some(x => x.clave === sel.alternativa.clave)) {
        pool.push(sel.alternativa);
    }

    if (dec.operar === false) {
        sel.operar = false;
        sel.decision = esEnVivo ? 'VETADO POR IA EN TIEMPO REAL' : 'PREVIA DESCARTADA POR IA';
        sel.jugada = null;
        sel.alternativa = null;
        sel.iaAplicada = true;
        if (dec.razon) {
            sel.razonIA = dec.razon;
            sel.motivos = [`IA en tiempo real: ${dec.razon}`, ...(sel.motivos || [])];
        }
        return true;
    }

    if (dec.claveElegida && sel.jugada && String(sel.jugada.clave || '').toUpperCase() !== dec.claveElegida) {
        const elegida = pool.find(c => String(c.clave || '').toUpperCase() === dec.claveElegida);
        if (elegida && (!Number.isFinite(Number(elegida.cuotaMercado)) || Number(elegida.cuotaMercado) >= 1.45)) {
            const previaA = sel.jugada;
            sel.jugada = elegida;
            if (!sel.alternativa || sel.alternativa.clave === elegida.clave) {
                if (previaA.tipo !== elegida.tipo) sel.alternativa = previaA;
            }
            if (Number.isFinite(Number(elegida.score))) sel.scoreInterno = +Number(elegida.score).toFixed(3);
        }
    }

    sel.iaAplicada = true;
    if (dec.razon) {
        sel.razonIA = dec.razon;
        sel.motivos = [`IA en tiempo real: ${dec.razon}`, ...(sel.motivos || [])];
    }
    return true;
}

async function ejecutarAuditoriaBatch(oportunidades, {
    esEnVivo = false,
    subLista = null,
    maxPorSublote = 4,
    timeoutDefecto = 75000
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

    const resultadosChunks = await Promise.all(chunks.map(c => consultarVeredictoBatchIA(c, {
        esEnVivo,
        sinThinking: false,
        maxTokens: opts.maxTokens || 8192,
        responderOverride: opts.responderOverride,
        memoriaOverride: opts.memoriaOverride,
        timeoutMs: opts.timeoutMs || timeoutDefecto,
        forzarDisponibilidadEnTest: opts.forzarDisponibilidadEnTest,
        configOverride: opts.configOverride,
        circuitoOverride: opts.circuitoOverride
    })));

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

    const filtradas = [];
    for (const op of oportunidades) {
        const pid = String(op?.info?.partidoId || '');
        const dec = decisionesTotales.get(pid);
        if (dec) {
            const jOrig = origMap.get(pid);
            aplicarDecisionIA(op, dec, esEnVivo);
            if (op.seleccion) op.seleccion.thinkingActivo = true;
            AUD_IA.registrarDecisionIA(op, jOrig, dec, {
                esEnVivo,
                thinkingActivo: true,
                registrarOficial: opts.registrarOficial,
                dbOverride: opts.dbOverride
            });
            if (!op.seleccion?.operar || !op.seleccion?.jugada) continue;
        } else if (huboIntentada && motivoFallo && origMap.has(pid) && op?.seleccion) {
            op.seleccion.iaFallo = true;
            op.seleccion.iaFalloMotivo = motivoFallo;
        }
        filtradas.push(op);
    }
    return filtradas;
}

async function auditarBatchPrevia(oportunidades, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return oportunidades || [];
    const ordenadasIA = oportunidades.slice().sort((a, b) => {
        const cA = Number(a?.seleccion?.jugada?.cuotaMercado) >= 1.45 ? 1 : 0;
        const cB = Number(b?.seleccion?.jugada?.cuotaMercado) >= 1.45 ? 1 : 0;
        if (cA !== cB) return cB - cA;
        return (Number(b?.seleccion?.jugada?.ev) || 0) - (Number(a?.seleccion?.jugada?.ev) || 0);
    });
    const sub = ordenadasIA.slice(0, Math.min(ordenadasIA.length, 8));
    return ejecutarAuditoriaBatch(oportunidades, {
        esEnVivo: false,
        subLista: sub,
        maxPorSublote: 4,
        timeoutDefecto: 75000
    }, opts);
}

async function auditarBatchVivo(oportunidades, opts = {}) {
    if (!Array.isArray(oportunidades) || !oportunidades.length) return oportunidades || [];
    const sub = oportunidades.slice(0, Math.min(oportunidades.length, 6));
    return ejecutarAuditoriaBatch(oportunidades, {
        esEnVivo: true,
        subLista: sub,
        maxPorSublote: 3,
        timeoutDefecto: 70000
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
    if (!analisis?.seleccion?.operar || !analisis?.seleccion?.jugada) return analisis;
    const jOrig = { ...analisis.seleccion.jugada };
    const res = await consultarVeredictoBatchIA([analisis], {
        esEnVivo,
        sinThinking: false,
        maxTokens: maxTokens || 8192,
        responderOverride,
        memoriaOverride,
        timeoutMs: timeoutMs || 75000,
        forzarDisponibilidadEnTest,
        configOverride,
        circuitoOverride
    });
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
        AUD_IA.registrarDecisionIA(analisis, jOrig, dec, {
            esEnVivo,
            thinkingActivo: true,
            registrarOficial,
            dbOverride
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
        maxTokens: opts.maxTokens || 8192,
        timeoutMs: opts.timeoutMs || 75000,
        responderOverride: opts.responderOverride,
        memoriaOverride: opts.memoriaOverride,
        forzarDisponibilidadEnTest: opts.forzarDisponibilidadEnTest,
        configOverride: opts.configOverride,
        circuitoOverride: opts.circuitoOverride
    });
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
        if (!dec) continue;
        const jOrig = origMap.get(pid);
        aplicarDecisionIA(e.analisis, dec, Boolean(e.esVivoPata));
        if (e.analisis.seleccion) e.analisis.seleccion.thinkingActivo = true;
        if (jOrig) {
            AUD_IA.registrarDecisionIA(e.analisis, jOrig, dec, {
                esEnVivo: Boolean(e.esVivoPata),
                thinkingActivo: true,
                registrarOficial: opts.registrarOficial,
                dbOverride: opts.dbOverride
            });
        }
    }
    return true;
}

module.exports = {
    construirDossierTiempoReal,
    parsearJsonDecisiones,
    consultarVeredictoBatchIA,
    aplicarDecisionIA,
    auditarBatchPrevia,
    auditarBatchVivo,
    evaluarPartidoIndividualIA,
    auditarTicketManual
};
