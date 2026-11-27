'use strict';

/**
 * EXPANSIÓN HISTÓRICA MLE DIXON-COLES ($0)
 * ========================================
 * Descarga CSVs oficiales gratuitos de football-data.co.uk para ligas fuera del
 * Top 5 europeo (Liga MX, Brasileirão, Argentina, MLS, Eredivisie, Liga Portugal,
 * Championship, Bélgica, Turquía y Escocia), ajusta parámetros Dixon-Coles (mu,
 * home, rho, att, def) con `ia/fit_dixon_coles.js` y actualiza `parametros_candidato.json`
 * + `ratings.json` sin tocar ni alterar las 5 ligas ya entrenadas.
 */

const fs = require('fs');
const path = require('path');
const U = require('./util');
const DC = require('./fit_dixon_coles');
const { RUTAS } = require('./config');

const LIGAS_EXTRA = [
    { div: 'MEX', espn: 'mex.1', urls: ['https://www.football-data.co.uk/new/MEX.csv'], desdeAnio: 2021 },
    { div: 'BRA', espn: 'bra.1', urls: ['https://www.football-data.co.uk/new/BRA.csv'], desdeAnio: 2021 },
    { div: 'ARG', espn: 'arg.1', urls: ['https://www.football-data.co.uk/new/ARG.csv'], desdeAnio: 2021 },
    { div: 'USA', espn: 'usa.1', urls: ['https://www.football-data.co.uk/new/USA.csv'], desdeAnio: 2021 },
    {
        div: 'N1', espn: 'ned.1',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/N1.csv',
            'https://www.football-data.co.uk/mmz4281/2324/N1.csv',
            'https://www.football-data.co.uk/mmz4281/2425/N1.csv',
            'https://www.football-data.co.uk/mmz4281/2526/N1.csv'
        ]
    },
    {
        div: 'P1', espn: 'por.1',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/P1.csv',
            'https://www.football-data.co.uk/mmz4281/2324/P1.csv',
            'https://www.football-data.co.uk/mmz4281/2425/P1.csv',
            'https://www.football-data.co.uk/mmz4281/2526/P1.csv'
        ]
    },
    {
        div: 'E1', espn: 'eng.2',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/E1.csv',
            'https://www.football-data.co.uk/mmz4281/2324/E1.csv',
            'https://www.football-data.co.uk/mmz4281/2425/E1.csv',
            'https://www.football-data.co.uk/mmz4281/2526/E1.csv'
        ]
    },
    {
        div: 'B1', espn: 'bel.1',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/B1.csv',
            'https://www.football-data.co.uk/mmz4281/2324/B1.csv',
            'https://www.football-data.co.uk/mmz4281/2425/B1.csv',
            'https://www.football-data.co.uk/mmz4281/2526/B1.csv'
        ]
    },
    {
        div: 'T1', espn: 'tur.1',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/T1.csv',
            'https://www.football-data.co.uk/mmz4281/2324/T1.csv',
            'https://www.football-data.co.uk/mmz4281/2425/T1.csv',
            'https://www.football-data.co.uk/mmz4281/2526/T1.csv'
        ]
    },
    {
        div: 'SC0', espn: 'sco.1',
        urls: [
            'https://www.football-data.co.uk/mmz4281/2223/SC0.csv',
            'https://www.football-data.co.uk/mmz4281/2324/SC0.csv',
            'https://www.football-data.co.uk/mmz4281/2425/SC0.csv',
            'https://www.football-data.co.uk/mmz4281/2526/SC0.csv'
        ]
    }
];

function parsearLineaCSV(line) {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') {
            inQ = !inQ;
        } else if (c === ',' && !inQ) {
            out.push(cur.trim());
            cur = '';
        } else {
            cur += c;
        }
    }
    out.push(cur.trim());
    return out;
}

function parsearCSVCrudo(texto, desdeAnio = 2000) {
    const lineas = String(texto || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    if (lineas.length < 2) return [];
    const headers = parsearLineaCSV(lineas[0]);
    const idx = col => headers.indexOf(col);
    const iDate = idx('Date');
    const iHome = idx('HomeTeam') >= 0 ? idx('HomeTeam') : idx('Home');
    const iAway = idx('AwayTeam') >= 0 ? idx('AwayTeam') : idx('Away');
    const iHG = idx('FTHG') >= 0 ? idx('FTHG') : idx('HG');
    const iAG = idx('FTAG') >= 0 ? idx('FTAG') : idx('AG');
    if (iDate < 0 || iHome < 0 || iAway < 0 || iHG < 0 || iAG < 0) return [];

    const filas = [];
    for (let k = 1; k < lineas.length; k++) {
        const cols = parsearLineaCSV(lineas[k]);
        const local = cols[iHome];
        const visita = cols[iAway];
        const hg = Number(cols[iHG]);
        const ag = Number(cols[iAG]);
        const f = U.fecha(cols[iDate]);
        if (!local || !visita || !Number.isFinite(hg) || !Number.isFinite(ag) || !(f instanceof Date) || Number.isNaN(f.getTime())) continue;
        if (f.getFullYear() < desdeAnio) continue;
        filas.push({ fecha: f, local, visita, hg: Math.round(hg), ag: Math.round(ag) });
    }
    return filas;
}

async function ampliarMLE() {
    const cand = U.leerJSON(RUTAS.candidato, { version: '3.0.0-ia-real', ligas: {} });
    cand.ligas = cand.ligas || {};
    const ratings = U.leerJSON(RUTAS.ratings, { version: '3.0.0-bootstrap-MLE', ligas: {} });
    ratings.ligas = ratings.ligas || {};

    const resumen = [];
    for (const item of LIGAS_EXTRA) {
        const todas = [];
        const conteo = {};
        // Colapsa variantes que solo difieren en mayúsculas/acentos/puntuación
        // (ej. "Colon Santa FE" y "Colon Santa Fe") antes de ajustar el modelo.
        const canon = new Map();
        const canonizarEquipo = (nombre) => {
            const raw = String(nombre || '').trim();
            const k = raw.normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
                .replace(/[^a-z0-9 ]/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            if (!k) return raw;
            if (!canon.has(k)) canon.set(k, raw);
            return canon.get(k);
        };
        for (const u of item.urls) {
            try {
                const resp = await fetch(u, { signal: AbortSignal.timeout(12000) });
                if (!resp.ok) continue;
                const txt = await resp.text();
                const parsed = parsearCSVCrudo(txt, item.desdeAnio || 2021);
                for (const f of parsed) {
                    f.local = canonizarEquipo(f.local);
                    f.visita = canonizarEquipo(f.visita);
                    todas.push(f);
                    conteo[f.local] = (conteo[f.local] || 0) + 1;
                    conteo[f.visita] = (conteo[f.visita] || 0) + 1;
                }
            } catch (_) {}
        }
        if (todas.length < 40) {
            resumen.push({ div: item.div, espn: item.espn, ok: false, n: todas.length });
            continue;
        }
        const fit = DC.ajustarLiga(todas, { halflifeDias: 540, l2: 0.02, iteraciones: 240 });
        if (!fit) continue;

        cand.ligas[item.div] = {
            mu: fit.mu,
            home: fit.home,
            rho: fit.rho,
            att: fit.att,
            def: fit.def
        };

        const equipos = {};
        for (const nom of Object.keys(fit.att || {})) {
            equipos[nom] = { att: fit.att[nom], def: fit.def[nom] || 0, n: Math.max(5, conteo[nom] || 5) };
        }
        ratings.ligas[item.div] = { mu: fit.mu, home: fit.home, equipos };
        ratings.ligas[item.espn] = { mu: fit.mu, home: fit.home, equipos };

        resumen.push({
            div: item.div,
            espn: item.espn,
            ok: true,
            partidos: fit.n,
            equipos: fit.equipos,
            mu: +fit.mu.toFixed(3),
            home: +fit.home.toFixed(3)
        });
    }

    cand.generadoEn = new Date().toISOString();
    ratings.generadoEn = new Date().toISOString();
    U.escribirJSON(RUTAS.candidato, cand);
    U.escribirJSON(RUTAS.ratings, ratings);
    console.log('MLE_EXPANDED:', JSON.stringify(resumen, null, 2));
}

if (require.main === module) {
    ampliarMLE().catch(e => {
        console.error(e);
        process.exit(1);
    });
}

module.exports = { LIGAS_EXTRA, parsearCSVCrudo, ampliarMLE };
