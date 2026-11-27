'use strict';

/**
 * PILOTO XI · LaLiga 2025-26 (50 partidos)
 * =======================================
 * Pregunta: ¿el XI confirmado aporta información por encima del mercado de cierre?
 *
 * - Toma los últimos 50 partidos de LaLiga 2025-26 del feature store.
 * - Baja el XI confirmado de SportsAPIPro (valor de mercado por jugador y bajas).
 * - Construye 3 features: valor del XI, valor del top-5 y valor de las bajas.
 * - Compara, con validación por jornada, mercado de cierre vs mercado + XI.
 *
 * LIMITACIÓN: con datos históricos no se puede medir CLV real, porque no hay
 * cuota T-1h posterior al anuncio del XI. Esta fase mide log-loss. Si mejora,
 * la fase forward mide CLV con snapshots reales.
 *
 * Uso: node ia/piloto_xi.js [--n=50] [--delay=250]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('./util');
const FS = require('./feature_store');
const ENTRENAR = require('./entrenar');
const ML = require('./modelo_ml');
const SPORTS = require('./sportsapipro_cliente');
const { coincideNombre } = require('./vivo/espn_cliente');

const RUTA_DATOS = path.join(__dirname, 'piloto_xi_datos.json');
const RUTA_RESUMEN = path.join(__dirname, 'piloto_xi_resumen.json');
const MS_DIA = 86400000;

function arg(nombre, def) {
    const p = process.argv.find(a => a.startsWith(`--${nombre}=`));
    return p ? p.split('=').slice(1).join('=') : def;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function pCierre(p) {
    const c = p?.cierrePinnacle;
    if (!c || !(c.H > 1 && c.D > 1 && c.A > 1)) return null;
    return U.implied1X2(c.H, c.D, c.A)?.p || null;
}

function pApertura(p) {
    const f = p?.features;
    if (!f || !Number.isFinite(f.pL) || !Number.isFinite(f.pE) || !Number.isFinite(f.pV)) return null;
    return [f.pL, f.pE, f.pV];
}

const ALIAS = {
    'ath bilbao': 'athletic club',
    'athletic bilbao': 'athletic club',
    'ath madrid': 'atletico madrid',
    'atletico de madrid': 'atletico madrid',
    'atletico': 'atletico madrid',
    'real betis': 'betis',
    'real sociedad': 'sociedad',
    'rayo vallecano': 'vallecano',
    'deportivo alaves': 'alaves',
    'celta de vigo': 'celta',
    'espanyol barcelona': 'espanyol'
};

function normEq(s) {
    const n = String(s || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return ALIAS[n] || n;
}

function mismoEquipo(a, b) {
    const na = normEq(a);
    const nb = normEq(b);
    if (!na || !nb) return false;
    if (na === nb || na.includes(nb) || nb.includes(na)) return true;
    return coincideNombre(na, nb) || coincideNombre(nb, na);
}

function valorJugador(entry) {
    const v = entry?.player?.proposedMarketValueRaw?.value
        ?? entry?.proposedMarketValueRaw?.value
        ?? entry?.player?.marketValue
        ?? entry?.marketValue
        ?? 0;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function extraerLado(data, lado) {
    const side = data?.data?.[lado];
    const jugadores = Array.isArray(side?.players) ? side.players : [];
    const titulares = jugadores.filter(j => j && j.substitute === false);
    const valores = titulares.map(valorJugador).filter(v => v > 0).sort((a, b) => b - a);
    const missing = Array.isArray(side?.missingPlayers) ? side.missingPlayers : [];
    const valoresMissing = missing.map(valorJugador).filter(v => v > 0);

    return {
        formation: side?.formation || '',
        starters: titulares.length,
        startersConValor: valores.length,
        xiValueMillones: +(valores.reduce((a, b) => a + b, 0) / 1e6).toFixed(3),
        xiTop5Millones: +(valores.slice(0, 5).reduce((a, b) => a + b, 0) / 1e6).toFixed(3),
        missingCount: missing.length,
        missingValueMillones: +(valoresMissing.reduce((a, b) => a + b, 0) / 1e6).toFixed(3)
    };
}

function featuresXI(luL, luV) {
    return [
        +(Math.log1p(luL.xiValueMillones) - Math.log1p(luV.xiValueMillones)).toFixed(5),
        +(Math.log1p(luL.xiTop5Millones) - Math.log1p(luV.xiTop5Millones)).toFixed(5),
        +(Math.log1p(luL.missingValueMillones) - Math.log1p(luV.missingValueMillones)).toFixed(5)
    ];
}

function logit(p) {
    const q = Math.max(0.01, Math.min(0.99, Number(p) || 1 / 3));
    return Math.log(q / (1 - q));
}

function vectorBase(f) {
    return [1, logit(f.pCierre[0]), logit(f.pCierre[1]), logit(f.pCierre[2])];
}

function vectorTratamiento(f) {
    return [...vectorBase(f), ...f.xi];
}

function evaluarCV(filas, getX) {
    const fechas = [...new Set(filas.map(f => f.fecha))].sort();
    const P = [], Y = [];
    for (const fecha of fechas) {
        const train = filas.filter(f => f.fecha !== fecha);
        const test = filas.filter(f => f.fecha === fecha);
        if (train.length < 20 || !test.length) continue;
        const modelo = ML.entrenar(
            train.map(f => ({ x: getX(f), y: f.y })),
            { lr: 0.12, epocas: 300, l2: 0.01 }
        );
        for (const f of test) {
            P.push(ML.predecir(modelo, getX(f)));
            Y.push(f.y);
        }
    }
    return {
        n: P.length,
        logLoss: P.length ? +U.logLoss(P, Y).toFixed(5) : null,
        brier: P.length ? +U.brier(P, Y).toFixed(5) : null
    };
}

function bootstrapDelta(filas, getA, getB, iteraciones = 2000) {
    const diffs = filas.map(f => {
        const a = Math.max(getA(f)[f.y], 1e-12);
        const b = Math.max(getB(f)[f.y], 1e-12);
        return -Math.log(a) + Math.log(b); // logLoss(A) - logLoss(B)
    });
    if (!diffs.length) return null;
    const medias = [];
    for (let i = 0; i < iteraciones; i++) {
        let s = 0;
        for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(Math.random() * diffs.length)];
        medias.push(s / diffs.length);
    }
    medias.sort((a, b) => a - b);
    return {
        delta: +(diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(5),
        ic95: [
            +medias[Math.floor(iteraciones * 0.025)].toFixed(5),
            +medias[Math.floor(iteraciones * 0.975)].toFixed(5)
        ]
    };
}

function correlacion(xs, ys) {
    const n = Math.min(xs.length, ys.length);
    if (n < 3) return null;
    const mx = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
    const my = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < n; i++) {
        const a = xs[i] - mx, b = ys[i] - my;
        num += a * b; dx += a * a; dy += b * b;
    }
    return dx > 0 && dy > 0 ? +(num / Math.sqrt(dx * dy)).toFixed(4) : null;
}

async function main() {
    const N = Math.max(10, Math.min(200, Number(arg('n', 50)) || 50));
    const DELAY = Math.max(100, Number(arg('delay', 250)) || 250);

    console.log(`[piloto] construyendo feature store...`);
    const dbTemp = path.join(os.tmpdir(), `feature_store_xi_${process.pid}.sqlite`);
    const { partidos } = FS.construirFeatureStore({ forzar: false, dbPath: dbTemp });
    const ps = partidos.filter(p => p.liga === 'SP1');

    const cfg = { halflifeDias: 730, l2: 0.02, iteraciones: 260 };
    const { preds } = ENTRENAR.oosDC(ps, cfg);

    const trainML = [];
    for (const p of ps) {
        if (String(p.temp) >= '2526') continue;
        const pred = preds.get(ENTRENAR.clave(p));
        if (!pred) continue;
        trainML.push({ x: ML.vector(p, pred), y: p.y });
    }
    const modeloActual = ML.entrenar(trainML, { lr: 0.15, epocas: 160, l2: 0.0005 });

    const candidatos = ps
        .filter(p => String(p.temp) === '2526' && preds.has(ENTRENAR.clave(p)) && pCierre(p) && pApertura(p))
        .sort((a, b) => (a.t || 0) - (b.t || 0))
        .slice(-N);

    const porFecha = new Map();
    for (const p of candidatos) {
        if (!porFecha.has(p.fechaISO)) porFecha.set(p.fechaISO, []);
        porFecha.get(p.fechaISO).push(p);
    }

    console.log(`[piloto] muestra: ${candidatos.length} partidos en ${porFecha.size} fechas`);

    const datos = [];
    const errores = [];
    let sinEvento = 0;
    let sinLineup = 0;
    let requests = 0;

    for (const [fecha, grupo] of [...porFecha.entries()].sort()) {
        let dia = null;
        try {
            dia = await SPORTS.obtenerPartidosDia(fecha);
            requests++;
        } catch (e) {
            errores.push(`${fecha}: ${e.message}`);
            continue;
        }
        await sleep(DELAY);

        const eventos = (dia?.events || []).filter(e => String(e.tournament?.name || '').trim() === 'LaLiga');

        for (const p of grupo) {
            const ev = eventos.find(e =>
                mismoEquipo(e.homeTeam?.name, p.local) && mismoEquipo(e.awayTeam?.name, p.visita)
            );
            if (!ev?.id) {
                sinEvento++;
                errores.push(`${fecha} ${p.local}-${p.visita}: sin evento SportsAPIPro`);
                continue;
            }

            try {
                const lineups = await SPORTS.obtenerAlineaciones(ev.id);
                requests++;
                const luL = extraerLado(lineups, 'home');
                const luV = extraerLado(lineups, 'away');
                if (luL.starters !== 11 || luV.starters !== 11 || luL.startersConValor < 8 || luV.startersConValor < 8) {
                    sinLineup++;
                    errores.push(`${fecha} ${p.local}-${p.visita}: XI incompleto (${luL.starters}/${luV.starters}, valores ${luL.startersConValor}/${luV.startersConValor})`);
                    continue;
                }

                const pred = preds.get(ENTRENAR.clave(p));
                datos.push({
                    fecha,
                    local: p.local,
                    visita: p.visita,
                    matchId: String(ev.id),
                    hg: p.hg,
                    ag: p.ag,
                    y: p.y,
                    pApertura: pApertura(p),
                    pCierre: pCierre(p),
                    pModelo: ML.predecir(modeloActual, ML.vector(p, pred)),
                    luL,
                    luV,
                    xi: featuresXI(luL, luV)
                });
            } catch (e) {
                sinLineup++;
                errores.push(`${fecha} ${p.local}-${p.visita}: ${e.message}`);
                if (e.status === 429 || e.status === 401 || e.status === 403) {
                    console.error(`[piloto] ${e.message}. Corto para no gastar más requests.`);
                    break;
                }
            }
            await sleep(DELAY);
        }
        fs.writeFileSync(RUTA_DATOS, JSON.stringify({
            generadoEn: new Date().toISOString(),
            liga: 'SP1',
            temp: '2526',
            requests,
            partidos: datos,
            errores
        }, null, 2), 'utf8');
    }

    const filas = datos.filter(f => f.pCierre && f.xi && f.luL.starters === 11 && f.luV.starters === 11);
    if (filas.length < 20) {
        throw new Error(`Muestra insuficiente: ${filas.length} partidos con XI y cuotas`);
    }

    const marketClose = { n: filas.length, logLoss: +U.logLoss(filas.map(f => f.pCierre), filas.map(f => f.y)).toFixed(5), brier: +U.brier(filas.map(f => f.pCierre), filas.map(f => f.y)).toFixed(5) };
    const marketOpen = { n: filas.length, logLoss: +U.logLoss(filas.map(f => f.pApertura), filas.map(f => f.y)).toFixed(5) };
    const modelo = { n: filas.length, logLoss: +U.logLoss(filas.map(f => f.pModelo), filas.map(f => f.y)).toFixed(5) };
    const cvMercado = evaluarCV(filas, vectorBase);
    const cvXI = evaluarCV(filas, vectorTratamiento);

    // Para el bootstrap usamos las predicciones CV del modelo con XI contra el cierre.
    const predsXI = new Map();
    for (const fecha of [...new Set(filas.map(f => f.fecha))].sort()) {
        const train = filas.filter(f => f.fecha !== fecha);
        const test = filas.filter(f => f.fecha === fecha);
        if (train.length < 20 || !test.length) continue;
        const m = ML.entrenar(train.map(f => ({ x: vectorTratamiento(f), y: f.y })), { lr: 0.12, epocas: 300, l2: 0.01 });
        for (const f of test) predsXI.set(f.matchId || `${f.fecha}|${f.local}|${f.visita}`, ML.predecir(m, vectorTratamiento(f)));
    }
    const getXI = f => predsXI.get(f.matchId || `${f.fecha}|${f.local}|${f.visita}`) || f.pCierre;
    const delta = bootstrapDelta(filas, getXI, f => f.pCierre);

    const corr = correlacion(
        filas.map(f => f.xi[0]),
        filas.map(f => logit(f.pCierre[0]) - logit(f.pCierre[2]))
    );

    const resumen = {
        generadoEn: new Date().toISOString(),
        liga: 'SP1',
        temp: '2526',
        muestra: candidatos.length,
        conXI: filas.length,
        requests,
        sinEvento,
        sinLineup,
        coberturaPct: +((filas.length / candidatos.length) * 100).toFixed(1),
        promedioXI: {
            localMillones: +(filas.reduce((s, f) => s + f.luL.xiValueMillones, 0) / filas.length).toFixed(2),
            visitaMillones: +(filas.reduce((s, f) => s + f.luV.xiValueMillones, 0) / filas.length).toFixed(2),
            bajasLocalMillones: +(filas.reduce((s, f) => s + f.luL.missingValueMillones, 0) / filas.length).toFixed(2),
            bajasVisitaMillones: +(filas.reduce((s, f) => s + f.luV.missingValueMillones, 0) / filas.length).toFixed(2)
        },
        correlacionXIMercado: corr,
        logLoss: {
            mercadoCierre: marketClose.logLoss,
            mercadoApertura: marketOpen.logLoss,
            modeloActual: modelo.logLoss,
            cvMercado,
            cvMercadoMasXI: cvXI
        },
        deltaXIVsCierre: delta,
        errores: errores.slice(0, 30)
    };

    fs.writeFileSync(RUTA_RESUMEN, JSON.stringify(resumen, null, 2), 'utf8');
    console.log(JSON.stringify(resumen, null, 2));

    try { fs.unlinkSync(dbTemp); } catch (_) {}
    return resumen;
}

if (require.main === module) {
    main().catch(e => {
        console.error('[ERROR]', e?.stack || e);
        process.exitCode = 1;
    });
}

module.exports = { main, extraerLado, featuresXI, mismoEquipo, normEq };
