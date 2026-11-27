'use strict';

/**
 * PAPER RADAR EN VIVO
 * ===================
 * Corre el radar live una vez, guarda las jugadas aprobadas y las deja
 * para cierre por resultado final. No apuesta dinero real.
 *
 * No mide CLV: en vivo no hay una cuota de cierre comparable.
 * Se corre a demanda, NO cada 20 minutos (para no gastar tokens de más).
 *
 * Uso: node ia/paper_radar.js [--tanda=3]
 */

const fs = require('fs');
const path = require('path');
try { require('./validar_entorno').cargarEnvLocal(); } catch (_) {}

const { escanearRadarEnVivo } = require('./vivo/selector_vivo');

const RUTA = path.join(__dirname, 'paper_radar_decisiones.json');

function arg(nombre, def) {
    const p = process.argv.find(a => a.startsWith(`--${nombre}=`));
    return p ? p.split('=').slice(1).join('=') : def;
}

function leer() {
    try {
        if (!fs.existsSync(RUTA)) return { escaneos: [], decisiones: [] };
        const j = JSON.parse(fs.readFileSync(RUTA, 'utf8'));
        return {
            escaneos: Array.isArray(j.escaneos) ? j.escaneos : [],
            decisiones: Array.isArray(j.decisiones) ? j.decisiones : []
        };
    } catch (_) {
        return { escaneos: [], decisiones: [] };
    }
}

function guardar(data) {
    fs.writeFileSync(RUTA, JSON.stringify({
        generadoEn: new Date().toISOString(),
        paper: true,
        nota: 'Live: solo profit/yield. CLV no aplica.',
        escaneos: data.escaneos.slice(-50),
        decisiones: data.decisiones
    }, null, 2), 'utf8');
}

async function main(opts = {}) {
    const tanda = Math.max(1, Math.min(10, Number(opts.tanda ?? arg('tanda', 3)) || 3));
    const silencioso = Boolean(opts.silencioso);
    const log = silencioso ? () => {} : (...args) => console.log(...args);
    const data = leer();
    const radar = await escanearRadarEnVivo(40, { tanda, omitirYaMostrados: false });
    const oportunidades = radar.oportunidades || [];

    const ya = new Set(data.decisiones.map(d => `${d.partidoId}|${d.clave}`));
    const nuevas = [];

    for (const o of oportunidades) {
        const j = o.seleccion?.jugada;
        if (!j?.clave || !j?.cuotaMercado) continue;
        const partidoId = String(o.info?.partidoId || o.info?.id || '');
        if (!partidoId) continue;
        const k = `${partidoId}|${j.clave}`;
        if (ya.has(k)) continue;

        const fecha = o.info?.fecha instanceof Date && !Number.isNaN(o.info.fecha.getTime())
            ? o.info.fecha.toISOString()
            : new Date().toISOString();

        nuevas.push({
            partidoId,
            fecha,
            local: o.info?.local?.nombre || 'Local',
            visita: o.info?.visitante?.nombre || 'Visitante',
            liga: o.info?.ligaNombre || o.info?.ligaId || '',
            minuto: o.info?.minuto ?? null,
            golesL: o.info?.local?.goles ?? null,
            golesV: o.info?.visitante?.goles ?? null,
            clave: j.clave,
            jugada: j.jugadaLimpia || j.mercado || j.clave,
            cuota: Number(j.cuotaMercado),
            prob: Number(j.prob) || null,
            ev: Number(j.ev) || null,
            confianza: o.seleccion?.confianzaIA || null,
            lectura: o.seleccion?.lecturaIA || null,
            razon: o.seleccion?.razonIA || null,
            riesgos: o.seleccion?.riesgosIA || null,
            origen: o.seleccion?.origen || null,
            registradoEn: new Date().toISOString()
        });
        ya.add(k);
    }

    data.decisiones.push(...nuevas);
    data.escaneos.push({
        fecha: new Date().toISOString(),
        totalEnVivo: radar.totalEnVivo || 0,
        oportunidades: oportunidades.length,
        nuevas: nuevas.length
    });
    guardar(data);

    log(radar.texto || '');
    log(`\n[paper-radar] total en vivo: ${radar.totalEnVivo || 0} | jugadas: ${oportunidades.length} | nuevas: ${nuevas.length}`);
    for (const d of nuevas) {
        log(`[paper-radar] ${d.local} ${d.golesL}-${d.golesV} ${d.visita} (${d.minuto}') -> ${d.clave} @ ${d.cuota}`);
    }
    return { radar, nuevas };
}

if (require.main === module) {
    if (process.env.IA_PERMITIR_CAMBIOS === undefined) process.env.IA_PERMITIR_CAMBIOS = '1';
    main().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { main };
