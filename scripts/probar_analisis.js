'use strict';

/**
 * PRUEBA DE ANÁLISIS REAL: 1 pre-partido + 1 en vivo.
 * Usa el MISMO flujo que Telegram: analizarPartidoSeleccionado()
 * (modelo Dixon-Coles + auditoría MiMo + formateo final).
 *
 * Uso: node scripts/probar_analisis.js [indicePrevia] [indiceVivo]
 * Sin argumentos toma el primer partido de cada lista.
 */

const PATH = require('path');
process.env.SHOW_TIMESTAMPS = process.env.SHOW_TIMESTAMPS || '1';

const ESPN = require('../ia/vivo/espn_cliente');
const FT = require('../ia/vivo/formato_telegram');

function quitarHTML(t) {
    return String(t || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?(b|i|code|pre|u)>/gi, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

function imprimirSeparador(titulo) {
    console.log(`\n${'='.repeat(70)}\n  ${titulo}\n${'='.repeat(70)}`);
}

function apto(p) {
    if (!p?.id) return false;
    if (ESPN.esLigaUniversitaria?.(p.ligaId, p.ligaNombre)) return false;
    if (ESPN.esCategoriaJuvenilOReserva?.(p.ligaId, p.ligaNombre, p.local, p.visitante)) return false;
    return true;
}

function listar(titulo, lista) {
    imprimirSeparador(titulo);
    if (!lista.length) { console.log('(vacío)'); return; }
    lista.slice(0, 10).forEach((p, i) => {
        const marc = p.esEnVivo ? ` ${p.local?.goles ?? 0}-${p.visitante?.goles ?? 0} (${p.estado || ''})` : '';
        const fecha = p.fecha ? new Date(p.fecha).toISOString().slice(0, 16).replace('T', ' ') : '-';
        console.log(`  [${i}] ${p.local?.nombre} vs ${p.visitante?.nombre}${marc} | ${p.ligaNombre || p.ligaId || '?'} | ${fecha}`);
    });
}

async function main() {
    const idxPrevia = Number(process.argv[2]);
    const idxVivo = Number(process.argv[3]);

    console.log('Consultando ESPN (próximos 24h + en vivo)...');
    const [vivos, proximos] = await Promise.all([
        ESPN.obtenerPartidosGlobal({ soloEnVivo: true }).catch(() => []),
        ESPN.obtenerPartidosGlobal({ incluirProximas24h: true }).catch(() => [])
    ]);

    const listaVivo = (vivos || []).filter(p => apto(p) && p.esEnVivo && !p.esFinal);
    const listaPrevia = (proximos || []).filter(p => apto(p) && !p.esEnVivo && !p.esFinal)
        .sort((a, b) => new Date(a.fecha || 0) - new Date(b.fecha || 0));

    listar('PARTIDOS EN VIVO (candidatos)', listaVivo);
    listar('PARTIDOS PRÓXIMOS 24H (candidatos)', listaPrevia);

    const selVivo = listaVivo[Number.isInteger(idxVivo) && idxVivo >= 0 ? idxVivo : 0] || null;
    const selPrevia = listaPrevia[Number.isInteger(idxPrevia) && idxPrevia >= 0 ? idxPrevia : 0] || null;

    const resultados = [];

    if (selPrevia) {
        imprimirSeparador(`ANÁLISIS PRE-PARTIDO: ${selPrevia.local?.nombre} vs ${selPrevia.visitante?.nombre}`);
        const t0 = Date.now();
        try {
            const r = await FT.analizarPartidoSeleccionado(selPrevia, { esEnVivo: false });
            console.log(`(tardó ${Math.round((Date.now() - t0) / 1000)}s)\n`);
            console.log(quitarHTML(r.texto));
            resultados.push({ tipo: 'PREVIA', ok: true });
        } catch (e) {
            console.error(`ERROR previa: ${e?.message || e}`);
            resultados.push({ tipo: 'PREVIA', ok: false, error: e?.message });
        }
    } else {
        imprimirSeparador('SIN PARTIDOS PRÓXIMOS DISPONIBLES');
    }

    if (selVivo) {
        imprimirSeparador(`ANÁLISIS EN VIVO: ${selVivo.local?.nombre} vs ${selVivo.visitante?.nombre} (${selVivo.estado || ''})`);
        const t0 = Date.now();
        try {
            const r = await FT.analizarPartidoSeleccionado(selVivo, { esEnVivo: true });
            console.log(`(tardó ${Math.round((Date.now() - t0) / 1000)}s)\n`);
            console.log(quitarHTML(r.texto));
            resultados.push({ tipo: 'VIVO', ok: true });
        } catch (e) {
            console.error(`ERROR vivo: ${e?.message || e}`);
            resultados.push({ tipo: 'VIVO', ok: false, error: e?.message });
        }
    } else {
        imprimirSeparador('SIN PARTIDOS EN VIVO AHORA MISMO');
    }

    imprimirSeparador('RESUMEN');
    for (const r of resultados) {
        console.log(`  ${r.tipo}: ${r.ok ? 'OK' : `FALLO (${r.error})`}`);
    }
    console.log('');
}

main().catch(e => { console.error(e); process.exit(1); });
