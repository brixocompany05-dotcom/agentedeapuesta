'use strict';

/**
 * VERIFICACIÓN REAL DEL FLUJO IA EN VIVO (Fase 10)
 * =================================================
 * Ejecuta /radar contra datos reales de ESPN + MiMo (mimo-v2.6-flash, thinking)
 * y guarda `resultado_vivo.json` con la evidencia de cobertura y análisis.
 *
 * Uso:  node verificar_ia_vivo.js
 * El archivo generado es de solo lectura para diagnóstico; no modifica la BD.
 */

const fs = require('fs');
const path = require('path');
const VIVO = require('./ia/vivo_global');

async function main() {
    const inicio = Date.now();
    console.log('[verificar] Escaneando partidos en vivo reales y consultando a MiMo (thinking, sin timeout)…');

    const radar = await VIVO.escanearRadarEnVivo(20, {
        tanda: 3,
        omitirYaMostrados: false,
        registrarOficial: false
    });

    const oportunidades = radar.oportunidades || [];
    const dossierMuestra = oportunidades.slice(0, 1).map(op => ({
        id: op?.info?.partidoId,
        jugada: op?.seleccion?.jugada?.clave || null,
        origen: op?.seleccion?.origen || null,
        lecturaIA: op?.seleccion?.lecturaIA || null,
        razonIA: op?.seleccion?.razonIA || null,
        riesgosIA: op?.seleccion?.riesgosIA || null,
        confianzaIA: op?.seleccion?.confianzaIA || null,
        datosRevalidacion: op?.seleccion?.datosRevalidacion || null,
        iaFallo: Boolean(op?.seleccion?.iaFallo)
    }));

    const salida = {
        verificadoEn: new Date().toISOString(),
        duracionMs: Date.now() - inicio,
        totalEnVivo: radar.totalEnVivo || 0,
        oportunidadesFinales: oportunidades.length,
        textoRadar: radar.texto || '',
        cobertura: {
            mencionaMiMo: /MiMo analizó \d+ de \d+ partidos/.test(radar.texto || ''),
            muestraLectura: /🤖 <b>MiMo:<\/b>/.test(radar.texto || ''),
            muestraPorQue: /<b>Por qué:<\/b>/.test(radar.texto || ''),
            muestraRiesgo: /<b>Riesgo:<\/b>/.test(radar.texto || ''),
            avisoSinIA: /NO respondió|Sin revisión de MiMo|sin auditoría IA/i.test(radar.texto || ''),
            sinPorcentajes: !/%/.test(radar.texto || ''),
            sinArrobas: !/@\d/.test(radar.texto || '')
        },
        muestra: dossierMuestra
    };

    const destino = path.join(__dirname, 'resultado_vivo.json');
    fs.writeFileSync(destino, JSON.stringify(salida, null, 2), 'utf8');
    console.log(`[verificar] Escrito ${destino}`);
    console.log(JSON.stringify({ totalEnVivo: salida.totalEnVivo, oportunidadesFinales: salida.oportunidadesFinales, cobertura: salida.cobertura, duracionMs: salida.duracionMs }, null, 2));
}

main().catch(e => {
    console.error('[verificar] Error:', e?.stack || e);
    process.exitCode = 1;
});
