'use strict';

/**
 * BACKFILL FOTMOB (GRATIS) — TOP 5 LIGAS
 * ======================================
 * Recorre fechas y guarda, por partido:
 *  - xG, tiros, tiros al arco, grandes ocasiones, toques en área
 *  - bajas/lesionados/suspendidos (FotMob)
 *  - árbitro y tendencia de tarjetas
 *
 * Uso:
 *   node ia/backfill_fotmob.js --desde=2026-08-01 --hasta=2026-11-27 --delay=350
 *
 * Guarda en backtest/datos/fotmob_top5.json (ignorado por git).
 * Es una API no oficial: usar con throttle y solo para investigación.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');
const F = require('./vivo/fotmob_cliente');

const RUTA = path.join(__dirname, '..', 'backtest', 'datos', 'fotmob_top5.json');
const TOP5 = {
    ENG: 'Premier League',
    ESP: 'LaLiga',
    GER: 'Bundesliga',
    ITA: 'Serie A',
    FRA: 'Ligue 1'
};

function arg(nombre, def) {
    const p = process.argv.find(a => a.startsWith(`--${nombre}=`));
    return p ? p.split('=').slice(1).join('=') : def;
}

const PAIS_FILTRO = String(arg('pais', '')).toUpperCase() || null;

function esTop5(m) {
    const pais = String(m.country || '').toUpperCase();
    if (PAIS_FILTRO && pais !== PAIS_FILTRO) return false;
    const liga = String(m.liga || '').trim();
    return TOP5[pais] === liga;
}

function iso(d) {
    return d.toISOString().slice(0, 10);
}

async function main() {
    const desde = new Date(`${arg('desde', '2026-08-01')}T12:00:00Z`);
    const hasta = new Date(`${arg('hasta', iso(new Date()))}T12:00:00Z`);
    const delay = Math.max(100, Number(arg('delay', 350)) || 350);
    const max = Number(arg('max', 0)) || 0;
    if (!(desde instanceof Date) || Number.isNaN(desde.getTime())) throw new Error('desde inválido');
    if (!(hasta instanceof Date) || Number.isNaN(hasta.getTime())) throw new Error('hasta inválido');

    if (PAIS_FILTRO) console.log(`[backfill] solo pais=${PAIS_FILTRO}`);
    const prev = U.leerJSON(RUTA, []);
    const vistos = new Set((Array.isArray(prev) ? prev : []).map(x => String(x.matchId)));
    const salida = Array.isArray(prev) ? prev.slice() : [];
    let capturados = 0, fallidos = 0, dias = 0;

    for (let d = new Date(desde); d <= hasta; d.setUTCDate(d.getUTCDate() + 1)) {
        const fecha = new Date(d);
        const fechaISO = iso(fecha);
        const lista = await F.obtenerPartidosDiaFotMob(fecha);
        const top = lista.filter(esTop5);
        dias++;
        if (top.length) console.log(`[${fechaISO}] ${top.length} partidos top5`);

        for (const m of top) {
            if (max && capturados >= max) break;
            if (vistos.has(String(m.id))) continue;
            const det = await F.obtenerDatosPartidoFotMob(m.home, m.away, { fecha, esEnVivo: false });
            if (!det) {
                fallidos++;
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            const st = det.liveStats || {};
            salida.push({
                matchId: String(m.id),
                fechaISO,
                liga: m.liga,
                pais: m.country,
                local: m.home,
                visitante: m.away,
                xgL: st.xgL ?? null,
                xgV: st.xgV ?? null,
                sotL: st.sotL ?? null,
                sotV: st.sotV ?? null,
                shotsL: st.shotsL ?? null,
                shotsV: st.shotsV ?? null,
                bigChancesL: st.bigChancesL ?? null,
                bigChancesV: st.bigChancesV ?? null,
                touchesBoxL: st.touchesBoxL ?? null,
                touchesBoxV: st.touchesBoxV ?? null,
                disponibles: {
                    L: det.unavailableL || [],
                    V: det.unavailableV || []
                },
                arbitro: det.arbitro || null,
                lineupType: det.lineupType || null,
                capturadoEl: new Date().toISOString()
            });
            vistos.add(String(m.id));
            capturados++;
            if (capturados % 10 === 0) {
                U.escribirJSON(RUTA, salida);
                console.log(`[backfill] ${capturados} capturados, ${fallidos} fallidos`);
            }
            await new Promise(r => setTimeout(r, delay));
        }
        if (max && capturados >= max) break;
        // Guardado incremental por día.
        if (top.length) U.escribirJSON(RUTA, salida);
    }

    U.escribirJSON(RUTA, salida);
    const resumen = {
        ok: true,
        ruta: RUTA,
        dias,
        capturados,
        fallidos,
        total: salida.length,
        conXg: salida.filter(x => x.xgL !== null && x.xgV !== null).length
    };
    console.log(JSON.stringify(resumen, null, 2));
    return resumen;
}

if (require.main === module) {
    main().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { main, esTop5, RUTA };
