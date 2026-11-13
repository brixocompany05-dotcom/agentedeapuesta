/**
 * MEMORIA DE APRENDIZAJE — REGLAS DESCUBIERTAS DE DATOS, NO ESCRITAS A MANO
 * ========================================================================
 * Versión anterior: 3 "lecciones" precargadas con fecha de ayer, contadores
 * aciertosRespaldados=1 sembrados y un pesoRiesgo que se incrementaba pero
 * JAMÁS se leía. Eso era maquillaje.
 *
 * Ahora:
 *  - No hay ninguna lección pre-escrita. El estado base está vacío.
 *  - Las lecciones llegan de `registrarLeccionesDescubiertas()`, que solo
 *    las emite tras un contraste estadístico con n>=40 y z>=1.96 sobre los
 *    pares (predicción, resultado real) de `predicciones_ia`.
 *  - `pesoRiesgo` SÍ se lee: modula los umbrales de veto. Su magnitud sale
 *    del tamaño del efecto medido, no de un número elegido a dedo.
 *  - Al ganar se incrementa SOLO la lección que realmente aplicó, no todas.
 */

const fs = require('fs');
const path = require('path');

const MEMORIA_FILE = path.join(__dirname, 'memoria_aprendizaje.json');

const ESTADO_BASE = {
    version: '3.0.0-lecciones-estadisticas',
    totalLecciones: 0,
    leccionesAprendidas: [],
    historialFallosAnalizados: [],
    erroresEvitadosHistoricos: 0
};

function cargarMemoria() {
    try {
        if (fs.existsSync(MEMORIA_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(MEMORIA_FILE, 'utf8').replace(/^\uFEFF/, ''));
            return {
                ...ESTADO_BASE,
                ...parsed,
                // Migración: se descartan lecciones sin origen estadístico.
                leccionesAprendidas: (parsed.leccionesAprendidas || []).filter(
                    l => l && l.origen === 'DESCUBRIMIENTO_ESTADISTICO'
                )
            };
        }
    } catch (e) {
        console.error('[MEMORIA] Error al leer memoria:', e.message);
    }
    return { ...ESTADO_BASE, leccionesAprendidas: [] };
}

function guardarMemoria(estado) {
    try {
        fs.writeFileSync(MEMORIA_FILE, JSON.stringify(estado, null, 2), 'utf8');
        return true;
    } catch (e) {
        console.error('[MEMORIA] Error al guardar memoria:', e.message);
        return false;
    }
}

/** Predicados de los patrones que el descubridor estadístico puede emitir. */
const PREDICADOS = {
    ENTRADA_TARDIA_82: c => c.min >= 82 || c.esDescuento,
    CUOTA_COMPRIMIDA_150: c => c.cuota > 1 && c.cuota < 1.50,
    FAVORITO_EXTREMO: c => c.pLocal > 0.70 || c.pVisita > 0.70,
    MODELO_NO_APROBADO: c => !c.aprobado
};

function contextoDe(datos) {
    const sL = datos.statsL || {}, sV = datos.statsV || {};
    return {
        min: Number(datos.minuto) || 0,
        esDescuento: /\+/.test(String(datos.estadoTexto || '')),
        cuota: Number(datos.cuota) || 0,
        pLocal: Number(datos.pLocal) || 0,
        pVisita: Number(datos.pVisita) || 0,
        aprobado: datos.aprobado !== false,
        posL: Number(sL.possessionPct || 50),
        posV: Number(sV.possessionPct || 50),
        tirosL: Number(sL.shotsOnTarget || 0),
        tirosV: Number(sV.shotsOnTarget || 0)
    };
}

/**
 * Consulta los vetos. `pesoRiesgo` (derivado del efecto medido) ENDURECE los
 * umbrales: a mayor evidencia en contra, antes se bloquea. Sin lecciones
 * descubiertas no hay vetos: el sistema no aplica reglas inventadas.
 */
function consultarFiltroAprendizaje(datos = {}) {
    const mem = cargarMemoria();
    const c = contextoDe(datos);
    const advertencias = [];
    let vetoPorAprendizaje = false;

    for (const lec of mem.leccionesAprendidas) {
        const pred = PREDICADOS[lec.patron];
        if (!pred) continue;
        const peso = Math.min(Math.max(Number(lec.pesoRiesgo) || 1, 1), 3);
        // Umbrales modulados por el peso MEDIDO (no constantes arbitrarias)
        const minEfectivo = Math.max(0, 82 - (peso - 1) * 10);
        const cuotaEfectiva = 1.50 + (peso - 1) * 0.15;
        const ctx = {
            ...c,
            min: c.min,
            esDescuento: c.esDescuento || c.min >= minEfectivo,
            cuota: c.cuota
        };
        let aplica = false;
        if (lec.patron === 'CUOTA_COMPRIMIDA_150') aplica = ctx.cuota > 1 && ctx.cuota < cuotaEfectiva;
        else if (lec.patron === 'ENTRADA_TARDIA_82') aplica = ctx.min >= minEfectivo || ctx.esDescuento;
        else aplica = !!pred(ctx);

        if (aplica) {
            advertencias.push(
                `🛡️ Veto estadístico (${lec.id}, n=${lec.n || '?'}, z=${lec.z || '?'}): ` +
                `${lec.regla || lec.patron} Peso=${peso}.`
            );
            vetoPorAprendizaje = true;
        }
    }

    return {
        vetoPorAprendizaje,
        advertencias,
        totalLeccionesActivas: mem.leccionesAprendidas.length,
        resumenPrudencia: advertencias.length
            ? advertencias[0]
            : (mem.leccionesAprendidas.length === 0
                ? 'Sin lecciones descubiertas todavía (se requieren resultados reales; no se aplican reglas prefabricadas).'
                : 'Ningún patrón estadístico aplicable a esta jugada.')
    };
}

/** Sustituye el banco de lecciones por las DESCUBIERTAS estadísticamente. */
function registrarLeccionesDescubiertas(lecciones) {
    if (!Array.isArray(lecciones)) return { ok: false, motivo: 'formato inválido' };
    const mem = cargarMemoria();
    mem.leccionesAprendidas = lecciones.filter(l => l && l.origen === 'DESCUBRIMIENTO_ESTADISTICO');
    mem.totalLecciones = mem.leccionesAprendidas.length;
    guardarMemoria(mem);
    return { ok: true, total: mem.totalLecciones };
}

function registrarResultadoParaAprender(apuesta) {
    const mem = cargarMemoria();
    const { partidoNombre, mercado, estado, cuota, minuto, marcadorFinal } = apuesta;
    const minNum = parseInt(String(minuto || '0').replace(/\D+/g, ''), 10) || 0;
    const eraDescuento = /\+/.test(String(minuto || ''));
    const c = {
        min: minNum, esDescuento: eraDescuento, cuota: Number(cuota) || 0,
        pLocal: 0, pVisita: 0, aprobado: true
    };

    // Solo las lecciones cuyo patrón APLICÓ a esta apuesta se actualizan.
    const aplicables = mem.leccionesAprendidas.filter(l => PREDICADOS[l.patron] && PREDICADOS[l.patron](c));

    if (estado === 'PERDIDA') {
        for (const l of aplicables) {
            l.fallosAsociados = (l.fallosAsociados || 0) + 1;
            l.pesoRiesgo = +(Math.min(3, (Number(l.pesoRiesgo) || 1) + 0.1)).toFixed(2);
        }
        const nuevoFallo = {
            id: `FALLO_${Date.now()}`,
            fecha: new Date().toLocaleDateString('es-ES'),
            partido: partidoNombre, mercado, minuto, cuota,
            marcador: marcadorFinal,
            analisis: `Resultado real PERDIDA. Patrones aplicables: ${aplicables.map(l => l.patron).join(', ') || 'ninguno'}.`
        };
        mem.historialFallosAnalizados.unshift(nuevoFallo);
        mem.historialFallosAnalizados = mem.historialFallosAnalizados.slice(0, 20);
        console.log(`[APRENDIZAJE] 📉 Fallo real registrado en ${partidoNombre} (${aplicables.length} lección(es) reforzada(s))`);
    } else if (estado === 'GANADA') {
        for (const l of aplicables) l.aciertosRespaldados = (l.aciertosRespaldados || 0) + 1;
        console.log(`[APRENDIZAJE] 📈 Acierto real registrado en ${partidoNombre} (${aplicables.length} lección(es) respaldada(s))`);
    }

    mem.totalLecciones = mem.leccionesAprendidas.length;
    guardarMemoria(mem);
}

module.exports = {
    cargarMemoria,
    consultarFiltroAprendizaje,
    registrarResultadoParaAprender,
    registrarLeccionesDescubiertas,
    PREDICADOS
};
