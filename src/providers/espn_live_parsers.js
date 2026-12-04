'use strict';

/**
 * Parsers puros de contexto en vivo, eliminatorias y combinación de cuotas
 * ESPN + FiveDollarFootballAPI.
 */

const { norm, coincideNombre, parsearMinuto } = require('./espn_matching');

/**
 * Extrae contexto vivo desde summary de ESPN:
 * - Lesiones y salidas de portero/atacante
 * - Sustituciones y balance táctico (ofensivo vs defensivo)
 * - Calidad de remates desde `commentary` (ocasiones claras / palos / xG por texto) y presión últimos 10 min
 */
function extraerContextoVivoESPN(data, nombreLocal = 'Local', nombreVisita = 'Visitante', minutoActual = 0) {
    const out = {
        disponible: false,
        tieneComentario: false,
        lesiones: [],
        lesionesL: 0,
        lesionesV: 0,
        lesionPorteroL: false,
        lesionPorteroV: false,
        lesionAtacanteL: false,
        lesionAtacanteV: false,
        porteroSalioL: false,
        porteroSalioV: false,
        lesionTempranaL: false,
        lesionTempranaV: false,
        cambiosL: 0,
        cambiosV: 0,
        cambiosOfensivosL: 0,
        cambiosOfensivosV: 0,
        cambiosDefensivosL: 0,
        cambiosDefensivosV: 0,
        balanceCambiosL: 0,
        balanceCambiosV: 0,
        ocasionClaraL: 0,
        ocasionClaraV: 0,
        tirosAreaL: 0,
        tirosAreaV: 0,
        tirosFueraAreaL: 0,
        tirosFueraAreaV: 0,
        rematesParsedL: 0,
        rematesParsedV: 0,
        sotParsedL: 0,
        sotParsedV: 0,
        xgShotL: 0,
        xgShotV: 0,
        peligroRec10XGL: 0,
        peligroRec10XGV: 0,
        contraataquesL: 0,
        contraataquesV: 0,
        palosL: 0,
        palosV: 0,
        penalErradoL: 0,
        penalErradoV: 0,
        presionRec10L: 0,
        presionRec10V: 0,
        eventosRec10Total: 0,
        sharePresionRec10L: 0.5
    };
    if (!data || typeof data !== 'object') return out;

    const esPosPortero = pos => /^(G|GK|POR)$/i.test(String(pos || '').trim());
    const esPosAtacante = pos => /^(F|FW|CF|ST|LW|RW|AM|AM-L|AM-R|AM-C|SS|LF|RF)$/i.test(String(pos || '').trim());
    const rolTacticoPos = (pos) => {
        const p = String(pos || '').trim().toUpperCase();
        if (!p) return null;
        if (/^(G|GK|POR)$/.test(p)) return 0;
        if (/^(D|DF|CB|LB|RB|WB|LWB|RWB|SW|CD|CD-L|CD-R|DL|DR|DC)$/.test(p)) return 1;
        if (/^(M|MF|CM|CDM|DM|LM|RM|MC|CM-L|CM-R|DM-L|DM-R)$/.test(p)) return 2;
        if (/^(AM|AM-L|AM-R|AM-C|LW|RW|F|FW|CF|ST|SS|LF|RF|CF-L|CF-R)$/.test(p)) return 3;
        return null;
    };

    const ladoDeEquipo = (equipoTxt) => {
        const s = String(equipoTxt || '').trim();
        if (!s) return null;
        if (coincideNombre(s, nombreLocal)) return 'L';
        if (coincideNombre(s, nombreVisita)) return 'V';
        return null;
    };

    // 1. Mapa de posiciones de jugadores y salidas desde rosters
    const posPorJugador = new Map();
    const rosters = Array.isArray(data.rosters) ? data.rosters : [];
    for (const r of rosters) {
        const lado = r?.homeAway === 'home' ? 'L' : (r?.homeAway === 'away' ? 'V' : null);
        if (!lado || !Array.isArray(r.roster)) continue;
        for (const p of r.roster) {
            const nom = p?.athlete?.displayName || '';
            const pos = p?.position?.abbreviation || '';
            if (nom) posPorJugador.set(norm(nom), { pos, lado, starter: Boolean(p.starter) });
            if (p.subbedOut && p.starter && esPosPortero(pos)) {
                if (lado === 'L') out.porteroSalioL = true;
                else out.porteroSalioV = true;
            }
        }
    }

    const registrarLesion = ({ min, lado, jugador, texto }) => {
        if (!lado) return;
        const jNorm = norm(jugador || '');
        const infoJ = jNorm ? posPorJugador.get(jNorm) : null;
        const pos = infoJ?.pos || '';
        const esPortero = esPosPortero(pos);
        const esAtacante = esPosAtacante(pos);
        const minNum = parsearMinuto(min).minuto;
        const dup = out.lesiones.some(x => x.lado === lado && (
            (jugador && x.jugador && norm(x.jugador) === jNorm) ||
            (Math.abs((x.minNum || 0) - minNum) <= 2 && !jugador)
        ));
        if (dup) return;
        out.lesiones.push({
            min: String(min || ''),
            minNum,
            lado,
            equipo: lado === 'L' ? nombreLocal : nombreVisita,
            jugador: jugador || null,
            posicion: pos || null,
            esPortero,
            esAtacante,
            texto: String(texto || '').slice(0, 140)
        });
        if (lado === 'L') {
            out.lesionesL++;
            if (esPortero) out.lesionPorteroL = true;
            if (esAtacante) out.lesionAtacanteL = true;
            if (minNum > 0 && minNum <= 42) out.lesionTempranaL = true;
        } else {
            out.lesionesV++;
            if (esPortero) out.lesionPorteroV = true;
            if (esAtacante) out.lesionAtacanteV = true;
            if (minNum > 0 && minNum <= 42) out.lesionTempranaV = true;
        }
    };

    // 2. Eventos clave: lesiones, sustituciones y cambios forzados tempranos
    const keyEvents = Array.isArray(data.keyEvents) ? data.keyEvents : [];
    for (const ev of keyEvents) {
        const tipo = String(ev?.type?.text || '');
        const txt = String(ev?.text || '');
        const min = ev?.clock?.displayValue || '';
        const minNum = parsearMinuto(min).minuto;
        const lado = ladoDeEquipo(ev?.team?.displayName) ||
            (txt.includes(`(${nombreLocal})`) ? 'L' : (txt.includes(`(${nombreVisita})`) ? 'V' : null));

        if (/substitution/i.test(tipo)) {
            if (lado === 'L') out.cambiosL++;
            else if (lado === 'V') out.cambiosV++;

            const mSubFull = txt.match(/\.\s*([^.]+?)\s+replaces\s+([^.(]+?)(?:\s+because of an injury|\.)/i) ||
                txt.match(/([^.,]+?)\s+replaces\s+([^.(]+?)(?:\s+because of an injury|\.)/i);
            const entro = mSubFull ? mSubFull[1].trim() : null;
            const salio = mSubFull ? mSubFull[2].trim() : null;
            if (entro && salio && lado) {
                const rIn = rolTacticoPos(posPorJugador.get(norm(entro))?.pos);
                const rOut = rolTacticoPos(posPorJugador.get(norm(salio))?.pos);
                if (rIn !== null && rOut !== null && rIn > 0 && rOut > 0) {
                    if (rIn > rOut) {
                        if (lado === 'L') out.cambiosOfensivosL++;
                        else out.cambiosOfensivosV++;
                    } else if (rIn < rOut) {
                        if (lado === 'L') out.cambiosDefensivosL++;
                        else out.cambiosDefensivosV++;
                    }
                }
            }
            if (/injur|lesion/i.test(txt)) {
                registrarLesion({ min, lado, jugador: salio, texto: txt });
            } else if (minNum > 0 && minNum <= 38 && salio && lado) {
                const infoSal = posPorJugador.get(norm(salio));
                if (infoSal?.starter) {
                    if (lado === 'L') out.lesionTempranaL = true;
                    else out.lesionTempranaV = true;
                    if (esPosPortero(infoSal.pos)) {
                        if (lado === 'L') out.porteroSalioL = true;
                        else out.porteroSalioV = true;
                    }
                }
            }
        } else if (/injur|lesion/i.test(txt)) {
            const mInj = txt.match(/because of an injury\s+([^.(]+?)\s*\(/i) ||
                txt.match(/injury\s+to\s+([^.(]+?)\s*\(/i);
            const jug = mInj ? mInj[1].trim() : null;
            registrarLesion({ min, lado, jugador: jug, texto: txt });
        }
    }
    out.balanceCambiosL = out.cambiosOfensivosL - out.cambiosDefensivosL;
    out.balanceCambiosV = out.cambiosOfensivosV - out.cambiosDefensivosV;

    // 3. Comentario jugada a jugada: calidad real de remates + presión relativa de los últimos 10 minutos
    const commentary = Array.isArray(data.commentary) ? data.commentary : [];
    if (commentary.length > 0) {
        out.tieneComentario = true;
        let maxMinCom = Number(minutoActual) || 0;
        for (const c of commentary) {
            const mC = parsearMinuto(c?.time?.displayValue || '').minuto;
            if (mC > maxMinCom) maxMinCom = mC;
        }
        const ventanaDesde = Math.max(1, maxMinCom - 10);

        for (const c of commentary) {
            const txt = String(c?.text || '');
            if (!txt) continue;
            const min = c?.time?.displayValue || '';
            const mEv = parsearMinuto(min).minuto;
            const esReciente10 = maxMinCom >= 10 && mEv >= ventanaDesde && mEv <= maxMinCom + 2;

            let lado = null;
            const mPar = txt.match(/\(([^()]{2,50})\)/);
            if (mPar) lado = ladoDeEquipo(mPar[1]);
            if (!lado) {
                if (txt.includes(nombreLocal) && !txt.includes(nombreVisita)) lado = 'L';
                else if (txt.includes(nombreVisita) && !txt.includes(nombreLocal)) lado = 'V';
            }

            if (/because of an injury/i.test(txt) && lado) {
                const mInj = txt.match(/because of an injury\s+([^.(]+?)\s*\(/i);
                registrarLesion({ min, lado, jugador: mInj ? mInj[1].trim() : null, texto: txt });
                continue;
            }

            if (!lado) continue;

            if (esReciente10) {
                if (/\bcorner\b/i.test(txt)) {
                    if (lado === 'L') out.presionRec10L += 1.2;
                    else out.presionRec10V += 1.2;
                    out.eventosRec10Total++;
                } else if (/wins a free kick in the attacking half|wins a free kick on the (left|right) wing/i.test(txt)) {
                    if (lado === 'L') out.presionRec10L += 0.9;
                    else out.presionRec10V += 0.9;
                    out.eventosRec10Total++;
                }
            }

            const esRemate = /\b(attempt|goal!|hits the|woodwork|penalty saved|penalty missed|shot\b|header\b)\b/i.test(txt);
            if (!esRemate) continue;

            const esPalo = /\b(hits the (bar|left post|right post|crossbar)|woodwork|al palo|travesa[ñn]o)\b/i.test(txt);
            const esPenalErr = /\b(penalty saved|penalty missed|penal fallado|penal atajado)\b/i.test(txt);
            const esPenalGol = /\b(converts the penalty|penalty scored|from the penalty spot)\b/i.test(txt) && /\bgoal!\b/i.test(txt);
            const esPenal = esPenalErr || esPenalGol;
            const esMuyClara = /\b(very close range|six yard box|six-yard box|close range)\b/i.test(txt);
            const esCentroArea = /\b(centre of the box|center of the box|penalty spot)\b/i.test(txt);
            const esLadoArea = /\b(left side of the box|right side of the box|inside the box)\b/i.test(txt);
            const esArea = esCentroArea || esLadoArea;
            const esFuera = /\b(outside the box|more than 35 yards|more than 40 yards|long range)\b/i.test(txt);
            const esAnguloDificil = /\b(difficult angle)\b/i.test(txt);
            const esCabeza = /\b(header|headed)\b/i.test(txt);
            const esBloqueado = /\b(attempt blocked|shot blocked|is blocked)\b/i.test(txt);
            const esTiroLibre = /\b(from a free kick|direct free kick)\b/i.test(txt);
            const esContra = /\b(fast break|through ball|counter)\b/i.test(txt);
            const esAlArcoCom = /\b(attempt saved|goal!|penalty saved)\b/i.test(txt) || /shot on target/i.test(String(c?.play?.type?.text || ''));

            let shotXg = 0.08;
            if (esPenal) {
                shotXg = 0.76;
            } else {
                if (esMuyClara) shotXg = 0.40;
                else if (esCentroArea) shotXg = 0.17;
                else if (esLadoArea) shotXg = 0.10;
                else if (esFuera) shotXg = esTiroLibre ? 0.055 : 0.032;
                if (esAnguloDificil) shotXg *= 0.55;
                if (esCabeza) shotXg *= 0.65;
                if (esBloqueado) shotXg *= 0.55;
                if (esContra) shotXg *= 1.25;
                if (esPalo) shotXg *= 1.20;
                shotXg = Math.max(0.015, Math.min(0.72, shotXg));
            }

            if (lado === 'L') {
                out.rematesParsedL++;
                out.xgShotL += shotXg;
                if (esAlArcoCom) out.sotParsedL++;
                if (esContra) out.contraataquesL++;
            } else {
                out.rematesParsedV++;
                out.xgShotV += shotXg;
                if (esAlArcoCom) out.sotParsedV++;
                if (esContra) out.contraataquesV++;
            }

            if (esReciente10) {
                const pesoRec = (esPalo || esPenalErr || esMuyClara) ? 3.2 : (esArea ? 2.4 : 1.4);
                if (lado === 'L') {
                    out.presionRec10L += pesoRec;
                    out.peligroRec10XGL += shotXg;
                } else {
                    out.presionRec10V += pesoRec;
                    out.peligroRec10XGV += shotXg;
                }
                out.eventosRec10Total++;
            }

            if (esPalo) {
                if (lado === 'L') { out.palosL++; out.ocasionClaraL++; }
                else { out.palosV++; out.ocasionClaraV++; }
                continue;
            }
            if (esPenalErr) {
                if (lado === 'L') { out.penalErradoL++; out.ocasionClaraL++; }
                else { out.penalErradoV++; out.ocasionClaraV++; }
                continue;
            }
            if (esPenalGol || esMuyClara) {
                if (lado === 'L') out.ocasionClaraL++;
                else out.ocasionClaraV++;
            } else if (esArea) {
                if (lado === 'L') out.tirosAreaL++;
                else out.tirosAreaV++;
            } else if (esFuera) {
                if (lado === 'L') out.tirosFueraAreaL++;
                else out.tirosFueraAreaV++;
            }
        }
        out.xgShotL = +out.xgShotL.toFixed(2);
        out.xgShotV = +out.xgShotV.toFixed(2);
        out.peligroRec10XGL = +out.peligroRec10XGL.toFixed(2);
        out.peligroRec10XGV = +out.peligroRec10XGV.toFixed(2);
        out.presionRec10L = +out.presionRec10L.toFixed(2);
        out.presionRec10V = +out.presionRec10V.toFixed(2);
        out.sharePresionRec10L = +((out.presionRec10L + 1.5) / (out.presionRec10L + out.presionRec10V + 3.0)).toFixed(4);
    }

    out.disponible = out.tieneComentario || out.lesiones.length > 0 || out.cambiosL > 0 || out.cambiosV > 0 || out.porteroSalioL || out.porteroSalioV;
    return out;
}

/**
 * Extrae contexto de eliminatoria ida/vuelta y marcador global (o amistoso)
 * desde `header.competitions[0].notes`, `leg`, `series` y nombre de liga.
 */
function extraerContextoEliminatoriaESPN(data, nombreLocal = 'Local', nombreVisita = 'Visitante', minuto = 0) {
    const out = {
        esVuelta: false,
        globalLocal: null,
        globalVisita: null,
        ventajaGlobalDecidida: false,
        esAmistoso: false,
        notaTexto: null
    };
    if (!data || typeof data !== 'object') return out;

    const comp = data.header?.competitions?.[0] || {};
    const ligaNombre = String(data.header?.league?.name || '');
    const ligaSlug = String(data.header?.league?.slug || '');
    const seasonNombre = String(data.header?.season?.name || '');
    const notas = Array.isArray(comp.notes) ? comp.notes.map(n => String(n?.headline || n?.text || '')).filter(Boolean) : [];
    const textoNotas = notas.join(' | ');
    const textoTodo = `${ligaNombre} ${ligaSlug} ${seasonNombre} ${textoNotas}`;

    out.esAmistoso = /\b(friendly|friendlies|amistoso|amistosos|club friendl)\b/i.test(textoTodo);
    out.esVuelta = Number(comp.leg) === 2 || /\b(2nd leg|second leg|leg 2|vuelta)\b/i.test(textoNotas);

    const seriesComps = Array.isArray(comp.series?.competitors) ? comp.series.competitors : [];
    if (seriesComps.length >= 2) {
        for (const sc of seriesComps) {
            const scNom = sc?.team?.displayName || sc?.displayName || '';
            const scoreNum = Number(sc?.aggregateScore ?? sc?.score);
            if (!Number.isFinite(scoreNum)) continue;
            if (coincideNombre(scNom, nombreLocal)) out.globalLocal = scoreNum;
            else if (coincideNombre(scNom, nombreVisita)) out.globalVisita = scoreNum;
        }
    }

    if ((out.globalLocal === null || out.globalVisita === null) && /aggregate|global/i.test(textoNotas)) {
        const mAgg = textoNotas.match(/([^|]+?)\s+(leads|wins|won|trails|tied|level)\s+(\d+)\s*[-–]\s*(\d+)\s+on\s+aggregate/i) ||
            textoNotas.match(/(\d+)\s*[-–]\s*(\d+)\s+(?:on\s+aggregate|en\s+el\s+global)/i);
        if (mAgg) {
            if (mAgg.length >= 5) {
                const eqMencionado = mAgg[1].trim();
                const verbo = mAgg[2].toLowerCase();
                const a = Number(mAgg[3]);
                const b = Number(mAgg[4]);
                const high = Math.max(a, b);
                const low = Math.min(a, b);
                if (verbo === 'tied' || verbo === 'level') {
                    out.globalLocal = a;
                    out.globalVisita = b;
                } else if (coincideNombre(eqMencionado, nombreLocal)) {
                    out.globalLocal = verbo === 'trails' ? low : high;
                    out.globalVisita = verbo === 'trails' ? high : low;
                } else if (coincideNombre(eqMencionado, nombreVisita)) {
                    out.globalVisita = verbo === 'trails' ? low : high;
                    out.globalLocal = verbo === 'trails' ? high : low;
                }
            } else if (mAgg.length >= 3) {
                out.globalLocal = Number(mAgg[1]);
                out.globalVisita = Number(mAgg[2]);
            }
        }
    }

    if (out.globalLocal !== null && out.globalVisita !== null) {
        out.esVuelta = true;
        const diffGlob = Math.abs(out.globalLocal - out.globalVisita);
        out.ventajaGlobalDecidida = diffGlob >= 3 || (diffGlob >= 2 && Number(minuto) >= 55);
        out.notaTexto = `global ${out.globalLocal}-${out.globalVisita}`;
    } else if (out.esVuelta && textoNotas) {
        out.notaTexto = textoNotas.slice(0, 80);
    }

    return out;
}

function combinarCuotasConFiveDollar(base, c5) {
    const hasLive1X2 = (live) => !!(live && (live.completo1X2 || (live.H > 1.01 && live.D > 1.01 && live.A > 1.01)));
    if (!c5) {
        if (!base) return base;
        const fuente = base.live ? 'espn' : null;
        return { ...base, fuenteLive: fuente, live: base.live ? { ...base.live, fuenteLive: fuente } : base.live };
    }
    if (!base) {
        const fuente = c5.live ? '5dollar' : null;
        return {
            ...c5,
            fuenteLive: fuente,
            live: c5.live ? {
                ...c5.live,
                fuenteLive: fuente,
                fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
                fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null
            } : c5.live
        };
    }
    const merged = {
        ...c5,
        ...base,
        H: base.H || c5.H,
        D: base.D || c5.D,
        A: base.A || c5.A,
        Over: base.Over || c5.Over,
        Under: base.Under || c5.Under,
        lineaTotales: base.lineaTotales ?? c5.lineaTotales,
        lineaOverUnder: base.lineaOverUnder ?? c5.lineaOverUnder ?? c5.lineaTotales,
        Over15: base.Over15 || c5.Over15,
        Under15: base.Under15 || c5.Under15,
        Over25: base.Over25 || c5.Over25,
        Under25: base.Under25 || c5.Under25,
        Over35: base.Over35 || c5.Over35,
        Under35: base.Under35 || c5.Under35,
        totalesPorLinea: (base.totalesPorLinea || c5.totalesPorLinea)
            ? { ...(c5.totalesPorLinea || {}), ...(base.totalesPorLinea || {}) }
            : null,
        bttsSi: base.bttsSi || c5.bttsSi,
        bttsNo: base.bttsNo || c5.bttsNo,
        spreadLinea: base.spreadLinea ?? c5.spreadLinea,
        spreadLocal: base.spreadLocal || c5.spreadLocal,
        spreadVisita: base.spreadVisita || c5.spreadVisita,
        apertura: (base.apertura || c5.apertura)
            ? { ...(c5.apertura || {}), ...(base.apertura || {}) }
            : null,
        cierre: (base.cierre || c5.cierre)
            ? { ...(c5.cierre || {}), ...(base.cierre || {}) }
            : null,
        movimientoPp: base.movimientoPp || c5.movimientoPp
    };
    if (c5.live && hasLive1X2(c5.live)) {
        const mapaTotales = { ...(base.live?.totalesPorLinea || {}), ...(c5.live.totalesPorLinea || {}) };
        merged.live = {
            ...base.live,
            ...c5.live,
            H: c5.live.H || base.live?.H || null,
            D: c5.live.D || base.live?.D || null,
            A: c5.live.A || base.live?.A || null,
            Over: c5.live.Over || base.live?.Over || null,
            Under: c5.live.Under || base.live?.Under || null,
            lineaTotales: c5.live.lineaTotales ?? base.live?.lineaTotales ?? null,
            bttsSi: c5.live.bttsSi || base.live?.bttsSi || null,
            bttsNo: c5.live.bttsNo || base.live?.bttsNo || null,
            spreadLinea: c5.live.spreadLinea ?? base.live?.spreadLinea ?? null,
            spreadLocal: c5.live.spreadLocal || base.live?.spreadLocal || null,
            spreadVisita: c5.live.spreadVisita || base.live?.spreadVisita || null,
            totalesPorLinea: Object.keys(mapaTotales).length ? mapaTotales : null,
            htTotalesPorLinea: c5.live.htTotalesPorLinea || base.live?.htTotalesPorLinea || null,
            fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null,
            spreadEsMarcadorFinal: false,
            completo1X2: !!(c5.live.H && c5.live.D && c5.live.A),
            completosTotales: !!((c5.live.Over || base.live?.Over) && (c5.live.Under || base.live?.Under)),
            fuenteLive: '5dollar',
            proveedor: c5.live.proveedor
        };
        merged.fuenteLive = '5dollar';
    } else if (base.live) {
        const mapaTotales = { ...(c5.live?.totalesPorLinea || {}), ...(base.live.totalesPorLinea || {}) };
        merged.live = {
            ...c5.live,
            ...base.live,
            H: base.live.H || c5.live?.H || null,
            D: base.live.D || c5.live?.D || null,
            A: base.live.A || c5.live?.A || null,
            Over: base.live.Over || c5.live?.Over || null,
            Under: base.live.Under || c5.live?.Under || null,
            lineaTotales: base.live.lineaTotales ?? c5.live?.lineaTotales ?? null,
            bttsSi: base.live.bttsSi || c5.live?.bttsSi || null,
            bttsNo: base.live.bttsNo || c5.live?.bttsNo || null,
            totalesPorLinea: Object.keys(mapaTotales).length ? mapaTotales : null,
            htTotalesPorLinea: base.live.htTotalesPorLinea || c5.live?.htTotalesPorLinea || null,
            fiveDollarTotalesPorLinea: c5.live?.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live?.htTotalesPorLinea || null,
            spreadEsMarcadorFinal: base.live.spreadEsMarcadorFinal !== false,
            completo1X2: !!((base.live.H || c5.live?.H) && (base.live.D || c5.live?.D) && (base.live.A || c5.live?.A)),
            completosTotales: !!((base.live.Over || c5.live?.Over) && (base.live.Under || c5.live?.Under)),
            fuenteLive: 'espn',
            proveedor: base.live.proveedor
        };
        merged.fuenteLive = 'espn';
    } else if (c5.live) {
        merged.live = {
            ...c5.live,
            spreadEsMarcadorFinal: false,
            fuenteLive: '5dollar',
            fiveDollarTotalesPorLinea: c5.live.totalesPorLinea || null,
            fiveDollarHtTotalesPorLinea: c5.live.htTotalesPorLinea || null
        };
        merged.fuenteLive = '5dollar';
    } else {
        merged.fuenteLive = null;
    }
    if (merged.live) {
        merged.esPrecioEnVivoVerificado = Boolean(
            merged.live && (merged.live.completo1X2 || merged.live.completosTotales || merged.live.totalesPorLinea || merged.live.bttsSi)
        );
        if (!merged.fuenteLive) merged.fuenteLive = merged.live.fuenteLive || null;
    }
    return merged;
}

module.exports = {
    extraerContextoVivoESPN,
    extraerContextoEliminatoriaESPN,
    combinarCuotasConFiveDollar
};
