'use strict';

/**
 * AUTOANÁLISIS DE PARTIDOS ($0 IA)
 * =================================
 * Analiza un lote de partidos próximos y en vivo usando SOLO el modelo
 * matemático. No llama a MiMo ni gasta tokens.
 *
 * Su único objetivo es llenar `candidatos_jugadas` para que, con los días,
 * `/paper stats` y `/paper mercados` tengan muestra real.
 */

let enCurso = false;
let ultimoResumen = null;

function esPartidoApto(p, ESPN) {
    if (!p?.id) return false;
    if (ESPN.esLigaUniversitaria?.(p.ligaId, p.ligaNombre)) return false;
    if (ESPN.esCategoriaJuvenilOReserva?.(p.ligaId, p.ligaNombre, p.local, p.visitante)) return false;
    return true;
}

function deduplicar(lista) {
    const vistos = new Set();
    const out = [];
    for (const p of lista || []) {
        const id = String(p?.id || p?.partidoId || '');
        if (!id || vistos.has(id)) continue;
        vistos.add(id);
        out.push(p);
    }
    return out;
}

async function ejecutarAutoanalisis({
    maxPrevia = 6,
    maxVivo = 4,
    deps = {}
} = {}) {
    if (enCurso) return { ok: false, motivo: 'autoanalisis_en_curso', ultimoResumen };
    enCurso = true;
    const inicio = new Date().toISOString();
    const resumen = {
        ok: true,
        inicio,
        fin: null,
        previa: [],
        vivo: [],
        totalPartidos: 0,
        totalCandidatos: 0,
        errores: []
    };

    try {
        const ESPN = deps.ESPN || require('./vivo/espn_cliente');
        const PREVIA = deps.PREVIA || require('./vivo/selector_previa');
        const VIVO = deps.VIVO || require('./vivo/selector_vivo');

        const [vivosRaw, proximosRaw] = await Promise.all([
            ESPN.obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []),
            ESPN.obtenerPartidosGlobal({ incluirProximas24h: true }).catch(() => [])
        ]);

        const vivos = deduplicar(vivosRaw)
            .filter(p => esPartidoApto(p, ESPN) && p.esEnVivo && !p.esFinal)
            .slice(0, Math.max(0, Number(maxVivo) || 0));
        const proximos = deduplicar(proximosRaw)
            .filter(p => esPartidoApto(p, ESPN) && !p.esEnVivo && !p.esFinal)
            .slice(0, Math.max(0, Number(maxPrevia) || 0));

        // 1) Próximos: solo modelo, sin IA, sin registrar jugada oficial.
        for (const p of proximos) {
            try {
                const analisis = await PREVIA.analizarPartidoPrevia({
                    id: p.id,
                    ligaId: p.ligaId,
                    ligaNombre: p.ligaNombre,
                    local: p.local,
                    visitante: p.visitante,
                    fecha: p.fecha,
                    estado: p.estado
                }, {
                    silencioso: false,
                    usarFiveDollar: true,
                    usarFotMob: false,
                    registrarOficial: false,
                    omitirPlantillaEnPool: true
                });
                const guardados = Number(analisis?.candidatosGuardados) || 0;
                resumen.previa.push({
                    partidoId: String(p.id),
                    partido: `${p.local?.nombre || 'Local'} vs ${p.visitante?.nombre || 'Visita'}`,
                    liga: p.ligaNombre || p.ligaId || null,
                    candidatos: guardados,
                    decision: analisis?.seleccion?.decision || null
                });
                resumen.totalCandidatos += guardados;
            } catch (e) {
                resumen.errores.push({ partidoId: String(p.id), fase: 'PREVIA', error: e?.message || 'error' });
            }
        }

        // 2) En vivo: solo modelo, sin IA, sin snapshot oficial.
        for (const p of vivos) {
            try {
                const analisis = await VIVO.analizarPartidoEnVivo(p, {
                    guardarSnapshot: false,
                    origen: 'AUTO',
                    registrarOficial: false
                });
                const guardados = Number(analisis?.candidatosGuardados) || 0;
                resumen.vivo.push({
                    partidoId: String(p.id),
                    partido: `${p.local?.nombre || 'Local'} vs ${p.visitante?.nombre || 'Visita'}`,
                    liga: p.ligaNombre || p.ligaId || null,
                    minuto: analisis?.info?.minuto ?? null,
                    candidatos: guardados,
                    decision: analisis?.seleccion?.decision || null
                });
                resumen.totalCandidatos += guardados;
            } catch (e) {
                resumen.errores.push({ partidoId: String(p.id), fase: 'VIVO', error: e?.message || 'error' });
            }
        }

        resumen.totalPartidos = resumen.previa.length + resumen.vivo.length;
        resumen.fin = new Date().toISOString();
        ultimoResumen = resumen;
        return resumen;
    } catch (e) {
        resumen.ok = false;
        resumen.fin = new Date().toISOString();
        resumen.errores.push({ fase: 'GENERAL', error: e?.message || 'error' });
        ultimoResumen = resumen;
        return resumen;
    } finally {
        enCurso = false;
    }
}

function estadoAutoanalisis() {
    return { enCurso, ultimoResumen };
}

module.exports = {
    ejecutarAutoanalisis,
    estadoAutoanalisis
};
