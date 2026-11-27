'use strict';

/**
 * FEATURE STORE — construcción HONESTA de features PRE-PARTIDO.
 *
 * Datos: backtest/datos/LIGA_TEMP.csv (football-data.co.uk).
 * Node puro, cero dependencias externas (fs, path, node:sqlite).
 *
 * REGLAS DE HONESTIDAD (no violar):
 *  1) SIN LOOKAHEAD. HS/AS/HST/AST/HC/AC son estadísticas del partido COMPLETO.
 *     NUNCA se usan para el partido que las genera: solo alimentan el historial
 *     rolling de partidos YA FINALIZADOS, en orden cronológico estricto. Además
 *     el cálculo se hace POR DÍA: ningún partido ve las stats de otro partido
 *     de su misma jornada (ni siquiera si se disputó antes esa misma fecha).
 *  2) Las cuotas de CIERRE son SOLO benchmark. Ninguna columna *C* / PC / AvgC /
 *     MaxC / B365C entra en `features`. Solo PSCH/PSCD/PSCA se copian a
 *     `cierrePinnacle` para que el validador las use como referencia.
 *  3) Cuotas de APERTURA como feature: B365H/D/A -> AvgH/D/A -> PSH/D/A y
 *     B365>2.5,<2.5 -> Avg>2.5,<2.5 -> P>2.5,<2.5. Se normaliza 1X2 quitando
 *     el overround. Si faltan todas: p = 1/3, overround = 1, tieneCuotas = 0.
 *
 * Convenciones documentadas:
 *  - xg (proxy, solo para el historial) = 0.19*HST + 0.05*max(HS-HST,0) + 0.035*HC.
 *    Si HST/AST falta, xg = null y no entra en la media (no se inventa un 0).
 *  - sotContraL = media de tiros a puerta RECIBIDOS por el local (los AST/HST
 *    del rival en sus partidos previos). Idéntico criterio para el visitante.
 *  - diffGf = gfL - gaV : ataque del local MENOS goles que concede el visitante
 *    (expectativa de goles del local). diffXg/diffSot/diffCor = L - V en llaves
 *    equivalentes, tal como indica el contrato.
 *  - descansoL/V = días (redondeados, inmunes a DST) desde el último partido
 *    anterior del equipo; 0 si no tiene historial.
 *  - Valores neutros sin historial: gf/ga=1.25, sot/sotContra=4, cor=5, xg=1.2.
 *  - `tieneCuotas` se refiere a las cuotas 1X2 de APERTURA (las que generan
 *    pL/pE/pV). O25/U25 pueden faltar de forma independiente (quedan null).
 *  - `calentamiento` = nL<3 || nV<3 || el partido pertenece a la primera
 *    temporada disponible de esa liga.
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

// ÚNICAMENTE las exportaciones garantizadas por el contrato de ./util.
// No se depende de helpers extra (iso, normalizar, implied1X2, ...) para que
// este módulo siga funcionando con cualquier implementación compatible de util.
const {
    leerCSV, num, fecha, escribirJSON, leerJSON, media, logGamma
} = require('./util');

const DIR_DATOS = path.join(__dirname, '..', 'backtest', 'datos');
const DB_POR_DEFECTO = path.join(__dirname, '..', 'base_datos_quant.sqlite');
const CONFIG_OPCIONAL = path.join(__dirname, 'feature_store_config.json');
const MS_DIA = 86400000;

/** Valores neutros cuando un equipo todavía no tiene historial. */
const NEUTRO = Object.freeze({
    gf: 1.25, ga: 1.25, sot: 4, sotContra: 4, cor: 5, xg: 1.2
});

/** Columnas que el store intenta usar; las que falten se reportan y se toleran. */
const COLS_ESPERADAS = Object.freeze([
    'Date', 'HomeTeam', 'AwayTeam', 'FTHG', 'FTAG', 'FTR',
    'HS', 'AS', 'HST', 'AST', 'HC', 'AC',
    'B365H', 'B365D', 'B365A',
    'AvgH', 'AvgD', 'AvgA',
    'PSH', 'PSD', 'PSA',
    'B365>2.5', 'B365<2.5',
    'Avg>2.5', 'Avg<2.5',
    'P>2.5', 'P<2.5',
    'PSCH', 'PSCD', 'PSCA'
]);

/** Fuentes de cuotas de APERTURA, en orden de preferencia. */
const FUENTES_1X2 = [
    ['B365H', 'B365D', 'B365A'],
    ['AvgH', 'AvgD', 'AvgA'],
    ['PSH', 'PSD', 'PSA']
];
const FUENTES_OU = [
    ['B365>2.5', 'B365<2.5'],
    ['Avg>2.5', 'Avg<2.5'],
    ['P>2.5', 'P<2.5']
];

function _cmp(a, b) { return a < b ? -1 : (a > b ? 1 : 0); }

/** 'YYYY-MM-DD' en hora local (coherente con fecha() de util, que crea Dates locales). */
function _iso(d) {
    if (!(d instanceof Date) || Number.isNaN(d.getTime())) return null;
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Año de inicio de una temporada ('1920' -> 19, '2021' -> 20, '2627' -> 26). */
function _anioTemp(t) {
    const n = Number(String(t).slice(0, 2));
    return Number.isFinite(n) ? n : 9999;
}

/** Primer grupo de columnas con cuotas válidas (finitas y > 1), o null. */
function _elegirCuotas(fila, fuentes) {
    for (const grupo of fuentes) {
        const vals = grupo.map(c => num(fila[c]));
        if (vals.every(v => v !== null && v > 1)) return vals;
    }
    return null;
}

/** Normaliza 1X2 de APERTURA eliminando el overround. */
function _normalizar1X2(h, d, a) {
    const neutro = { pL: 1 / 3, pE: 1 / 3, pV: 1 / 3, overround: 1, tieneCuotas: 0 };
    if (h === null || d === null || a === null) return neutro;
    const inv = [1 / h, 1 / d, 1 / a];
    const s = inv[0] + inv[1] + inv[2];
    if (!Number.isFinite(s) || s <= 0) return neutro;
    return {
        pL: inv[0] / s, pE: inv[1] / s, pV: inv[2] / s,
        overround: s, tieneCuotas: 1
    };
}

/**
 * Log-probabilidad Poisson. Se usa como red de cordura: descarta filas con
 * marcadores estadísticamente imposibles (filas corruptas), sin abortar.
 * Emplea logGamma(n) = log(n!) de util.
 */
function _logPoisson(k, lambda) {
    return -lambda + k * Math.log(lambda) - logGamma(k);
}

/** xG proxy del contrato. Devuelve null si falta el componente esencial (HST/AST). */
function _xgProxy(sot, tiros, cor) {
    if (sot === null) return null;
    const fuera = tiros === null ? 0 : Math.max(tiros - sot, 0);
    const c = cor === null ? 0 : cor;
    return 0.19 * sot + 0.05 * fuera + 0.035 * c;
}

/** Parsea UNA fila. Devuelve null (sin lanzar) si la fila no es aprovechable. */
function _parsearFila(fila, liga, temp, indice) {
    try {
        const local = String(fila.HomeTeam || '').trim();
        const visita = String(fila.AwayTeam || '').trim();
        if (!local || !visita) return null;

        let hg = num(fila.FTHG);
        let ag = num(fila.FTAG);
        if (hg === null || ag === null) return null;      // partido sin resultado
        hg = Math.round(hg);
        ag = Math.round(ag);
        if (hg < 0 || ag < 0 || hg > 25 || ag > 25) return null; // límite duro antes de logGamma
        if (_logPoisson(hg, 1.25) < -30 || _logPoisson(ag, 1.25) < -30) return null;

        const fechaObj = fecha(fila.Date);
        if (!(fechaObj instanceof Date) || Number.isNaN(fechaObj.getTime())) return null;
        const fechaISO = _iso(fechaObj);
        if (!fechaISO) return null;

        // Estadísticas del partido COMPLETO: solo para el historial, jamás para
        // el `features` de este mismo partido (regla anti-lookahead).
        const hs = num(fila.HS), as = num(fila.AS);
        const hst = num(fila.HST), ast = num(fila.AST);
        const hc = num(fila.HC), ac = num(fila.AC);

        const unoXdos = _elegirCuotas(fila, FUENTES_1X2);
        const ou = _elegirCuotas(fila, FUENTES_OU);
        const cuotasApertura = {
            H: unoXdos ? unoXdos[0] : null,
            D: unoXdos ? unoXdos[1] : null,
            A: unoXdos ? unoXdos[2] : null,
            O25: ou ? ou[0] : null,
            U25: ou ? ou[1] : null
        };

        // CIERRE: SOLO Pinnacle, SOLO benchmark. Nunca entra en features.
        // Las temporadas nuevas usan PPCH/PPCD/PPCA; las viejas PSCH/PSCD/PSCA.
        const cierrePinnacle = {
            H: num(fila.PSCH) ?? num(fila.PPCH),
            D: num(fila.PSCD) ?? num(fila.PPCD),
            A: num(fila.PSCA) ?? num(fila.PPCA)
        };

        return {
            liga, temp, indice,
            fechaObj, t: fechaObj.getTime(), fechaISO,
            local, visita,
            hg, ag,
            y: hg > ag ? 0 : (hg < ag ? 2 : 1),
            over25: (hg + ag) > 2.5 ? 1 : 0,
            btts: (hg > 0 && ag > 0) ? 1 : 0,
            hs, as, hst, ast, hc, ac,
            xgLocal: _xgProxy(hst, hs, hc),
            xgVisita: _xgProxy(ast, as, ac),
            cuotasApertura,
            cierrePinnacle
        };
    } catch (e) {
        // Una fila corrupta nunca aborta la carga completa.
        return null;
    }
}

/** Firma de los CSV (nombre + mtime + tamaño) para invalidar la caché en memoria. */
function _firma(datosDir, archivos) {
    return archivos.map(a => {
        try {
            const st = fs.statSync(path.join(datosDir, a));
            return `${a}:${st.mtimeMs}:${st.size}`;
        } catch (e) { return `${a}:?`; }
    }).join('|');
}

/** Lee y ordena TODOS los CSV. Devuelve filas crudas + diagnóstico de columnas. */
function _leerDatos(datosDir, archivos) {
    const crudas = [];
    const porLiga = Object.create(null);
    const faltanPorColumna = new Map(); // columna -> Set(nombres de archivo)

    if (archivos.length === 0) {
        console.warn(`[feature_store] No se encontraron CSV en ${datosDir}`);
    }

    for (const archivo of archivos) {
        const base = path.basename(archivo, '.csv');
        const partes = base.split('_');
        const liga = partes[0] || base;
        const temp = partes[1] || '';
        const ruta = path.join(datosDir, archivo);

        let filas;
        try {
            filas = leerCSV(ruta);
        } catch (e) {
            console.warn(`[feature_store] No se pudo leer ${archivo}: ${e.message}`);
            continue;
        }
        if (!Array.isArray(filas)) continue;

        // Cabecera para diagnóstico de columnas ausentes (los DATOS vienen de leerCSV).
        let presentes;
        try {
            const primera = fs.readFileSync(ruta, 'utf8').split(/\r?\n/)[0].replace(/^\uFEFF/, '');
            presentes = new Set(primera.split(',').map(s => s.trim()));
        } catch (e) {
            presentes = new Set();
        }
        if (presentes.size === 0 && filas.length) presentes = new Set(Object.keys(filas[0]));
        for (const c of COLS_ESPERADAS) {
            if (!presentes.has(c)) {
                if (!faltanPorColumna.has(c)) faltanPorColumna.set(c, new Set());
                faltanPorColumna.get(c).add(archivo);
            }
        }

        for (let i = 0; i < filas.length; i++) {
            const cruda = _parsearFila(filas[i], liga, temp, i);
            if (!cruda) continue;
            crudas.push(cruda);
            porLiga[liga] = (porLiga[liga] || 0) + 1;
        }
    }

    // Orden cronológico estricto; desempates deterministas.
    crudas.sort((a, b) =>
        a.t - b.t ||
        _cmp(a.liga, b.liga) ||
        _cmp(a.temp, b.temp) ||
        a.indice - b.indice
    );

    const columnasAusentes = Array.from(faltanPorColumna.keys()).sort(_cmp);
    return { crudas, porLiga, columnasAusentes, faltanPorColumna };
}

let _cache = null;
function _datos(datosDir) {
    const archivos = fs.existsSync(datosDir)
        ? fs.readdirSync(datosDir).filter(f => f.toLowerCase().endsWith('.csv')).sort()
        : [];
    const firma = _firma(datosDir, archivos);
    if (_cache && _cache.datosDir === datosDir && _cache.firma === firma) return _cache.valor;
    const valor = _leerDatos(datosDir, archivos);
    _cache = { datosDir, firma, valor };
    return valor;
}

/** Entrada del historial desde la perspectiva de un equipo. */
function _entrada(c, esLocal) {
    return {
        gf: esLocal ? c.hg : c.ag,
        ga: esLocal ? c.ag : c.hg,
        sot: esLocal ? c.hst : c.ast,
        sotContra: esLocal ? c.ast : c.hst,
        cor: esLocal ? c.hc : c.ac,
        xg: esLocal ? c.xgLocal : c.xgVisita,
        t: c.t
    };
}

/**
 * Estado rolling de un equipo JUSTO ANTES del partido (fecha t).
 * Doble defensa anti-lookahead: el historial solo contiene días ya cerrados y
 * además se filtra e.t < t explícitamente.
 */
function _estado(hLiga, equipo, ventana, t) {
    const arr = hLiga.get(equipo) || [];
    const previos = arr.filter(e => e.t < t).slice(-ventana);
    const n = previos.length;
    const m = (campo, neutro) => {
        const vals = previos.map(e => e[campo]);
        // media() de util ya ignora no-finitos; si no queda ninguno, usamos neutro.
        return vals.some(Number.isFinite) ? media(vals) : neutro;
    };
    return {
        gf: m('gf', NEUTRO.gf),
        ga: m('ga', NEUTRO.ga),
        sot: m('sot', NEUTRO.sot),
        sotContra: m('sotContra', NEUTRO.sotContra),
        cor: m('cor', NEUTRO.cor),
        xg: m('xg', NEUTRO.xg),
        n,
        ultimoT: n ? previos[n - 1].t : null
    };
}

function _combinar(L, V) {
    return {
        gfL: L.gf, gaL: L.ga, gfV: V.gf, gaV: V.ga,
        sotL: L.sot, sotV: V.sot,
        sotContraL: L.sotContra, sotContraV: V.sotContra,
        corL: L.cor, corV: V.cor,
        xgL: L.xg, xgV: V.xg,
        nL: L.n, nV: V.n
    };
}

function _construirFeatures(c, prev, L, V) {
    const norm = _normalizar1X2(
        c.cuotasApertura.H, c.cuotasApertura.D, c.cuotasApertura.A
    );
    const descanso = ultimoT =>
        ultimoT === null ? 0 : Math.max(0, Math.round((c.t - ultimoT) / MS_DIA));

    return {
        gfL: prev.gfL, gaL: prev.gaL, gfV: prev.gfV, gaV: prev.gaV,
        sotL: prev.sotL, sotV: prev.sotV,
        sotContraL: prev.sotContraL, sotContraV: prev.sotContraV,
        corL: prev.corL, corV: prev.corV,
        xgL: prev.xgL, xgV: prev.xgV,
        nL: prev.nL, nV: prev.nV,
        pL: norm.pL, pE: norm.pE, pV: norm.pV,
        overround: norm.overround, tieneCuotas: norm.tieneCuotas,
        diffGf: prev.gfL - prev.gaV,   // ataque local - goles concedidos por la visita
        diffXg: prev.xgL - prev.xgV,
        diffSot: prev.sotL - prev.sotV,
        diffCor: prev.corL - prev.corV,
        descansoL: descanso(L.ultimoT),
        descansoV: descanso(V.ultimoT)
    };
}

const SQL_CREAR = `
CREATE TABLE IF NOT EXISTS partidos_entrenamiento (
    id TEXT PRIMARY KEY,
    liga TEXT,
    temp TEXT,
    fecha TEXT,
    local TEXT,
    visita TEXT,
    hg INTEGER,
    ag INTEGER,
    y INTEGER,
    over25 INTEGER,
    btts INTEGER,
    cuota_h REAL,
    cuota_d REAL,
    cuota_a REAL,
    cierre_h REAL,
    cierre_d REAL,
    cierre_a REAL,
    calentamiento INTEGER,
    features_json TEXT
);`;

const SQL_INSERT = `
INSERT OR REPLACE INTO partidos_entrenamiento
    (id, liga, temp, fecha, local, visita, hg, ag, y, over25, btts,
     cuota_h, cuota_d, cuota_a, cierre_h, cierre_d, cierre_a,
     calentamiento, features_json)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`;

function _sqlNum(v) { return Number.isFinite(v) ? v : null; }

/** Persiste en la MISMA base quant. Cierra la BD siempre (finally). */
function _persistir(partidos, rutaDB, forzar) {
    let db = null;
    try {
        db = new DatabaseSync(rutaDB);
        db.exec(SQL_CREAR);

        if (!forzar) {
            const row = db.prepare('SELECT COUNT(*) AS n FROM partidos_entrenamiento').get();
            if (row && Number(row.n) === partidos.length) {
                console.log(`[feature_store] BD ya sincronizada (${partidos.length} filas); se omite reescritura.`);
                return;
            }
        }

        const ins = db.prepare(SQL_INSERT);
        db.exec('BEGIN');
        try {
            for (const p of partidos) {
                ins.run(
                    p.id, p.liga, p.temp, p.fechaISO, p.local, p.visita,
                    p.hg, p.ag, p.y, p.over25, p.btts,
                    _sqlNum(p.cuotasApertura.H),
                    _sqlNum(p.cuotasApertura.D),
                    _sqlNum(p.cuotasApertura.A),
                    _sqlNum(p.cierrePinnacle.H),
                    _sqlNum(p.cierrePinnacle.D),
                    _sqlNum(p.cierrePinnacle.A),
                    p.calentamiento ? 1 : 0,
                    JSON.stringify(p.features)
                );
            }
            db.exec('COMMIT');
        } catch (e) {
            try { db.exec('ROLLBACK'); } catch (_) { /* noop */ }
            throw e;
        }
        console.log(`[feature_store] Persistidos ${partidos.length} partidos en ${rutaDB}`);
    } finally {
        if (db) {
            try { db.close(); } catch (_) { /* noop */ }
        }
    }
}

/**
 * Construye el feature store completo.
 * @param {{forzar?:boolean, ventana?:number, dbPath?:string|null}} opts
 * @returns {{partidos: Array, stats: object}}
 */
function construirFeatureStore({ forzar = false, ventana = 8, dbPath = null } = {}) {
    // Config opcional (NO se crea ningún archivo; si no existe, fallback {}).
    const cfg = leerJSON(CONFIG_OPCIONAL, {});
    const config = (cfg && typeof cfg === 'object') ? cfg : {};
    const datosDir = typeof config.datosDir === 'string' ? config.datosDir : DIR_DATOS;
    const rutaDB = dbPath ||
        (typeof config.dbPath === 'string' ? config.dbPath : null) ||
        DB_POR_DEFECTO;
    const V = Math.max(1, Math.floor(Number(ventana) || 8));

    const { crudas, porLiga, columnasAusentes, faltanPorColumna } = _datos(datosDir);

    // Primera temporada de cada liga (orden cronológico real, no alfabético).
    const primeraTemp = Object.create(null);
    for (const c of crudas) {
        const actual = primeraTemp[c.liga];
        if (actual === undefined ||
            _anioTemp(c.temp) < _anioTemp(actual) ||
            (_anioTemp(c.temp) === _anioTemp(actual) && Number(c.temp) < Number(actual))) {
            primeraTemp[c.liga] = c.temp;
        }
    }

    // historial[liga] = Map(equipo -> últimas V entradas ya finalizadas)
    const historial = Object.create(null);
    const partidos = [];

    // Procesamiento POR DÍA: primero se calculan TODOS los features de la
    // jornada con el historial anterior y SOLO DESPUÉS se incorporan las stats
    // de esos partidos (ya finalizados). Cero lookahead intra-jornada.
    let i = 0;
    while (i < crudas.length) {
        const tDia = crudas[i].t;
        let j = i;
        while (j < crudas.length && crudas[j].t === tDia) j++;
        const grupo = crudas.slice(i, j);
        const nuevasEntradas = [];

        for (const c of grupo) {
            const hLiga = historial[c.liga] || (historial[c.liga] = new Map());
            const estadoL = _estado(hLiga, c.local, V, c.t);
            const estadoV = _estado(hLiga, c.visita, V, c.t);
            const prev = _combinar(estadoL, estadoV);
            const features = _construirFeatures(c, prev, estadoL, estadoV);
            const esPrimeraTemp = primeraTemp[c.liga] === c.temp;
            const calentamiento = prev.nL < 3 || prev.nV < 3 || esPrimeraTemp;

            partidos.push({
                id: `${c.liga}_${c.temp}_${c.indice}`,
                liga: c.liga,
                temp: c.temp,
                fecha: c.fechaObj,
                fechaISO: c.fechaISO,
                orden: partidos.length,
                local: c.local,
                visita: c.visita,
                hg: c.hg,
                ag: c.ag,
                y: c.y,
                over25: c.over25,
                btts: c.btts,
                cuotasApertura: Object.assign({}, c.cuotasApertura),
                cierrePinnacle: Object.assign({}, c.cierrePinnacle),
                calentamiento: !!calentamiento,
                prev: Object.assign({}, prev),
                features
            });

            nuevasEntradas.push({ liga: c.liga, equipo: c.local, entrada: _entrada(c, true) });
            nuevasEntradas.push({ liga: c.liga, equipo: c.visita, entrada: _entrada(c, false) });
        }

        for (const n of nuevasEntradas) {
            const hLiga = historial[n.liga] || (historial[n.liga] = new Map());
            let arr = hLiga.get(n.equipo);
            if (!arr) { arr = []; hLiga.set(n.equipo, arr); }
            arr.push(n.entrada);
            if (arr.length > V) arr.splice(0, arr.length - V);
        }

        i = j;
    }

    const nCalentamiento = partidos.reduce((s, p) => s + (p.calentamiento ? 1 : 0), 0);
    // Copias planas: el consumidor nunca muta los objetos de la caché interna.
    const stats = {
        total: partidos.length,
        porLiga: Object.assign({}, porLiga),
        columnasAusentes: columnasAusentes.slice(),
        calentamiento: nCalentamiento,
        ventana: V
    };

    console.log(`[feature_store] Total de partidos: ${stats.total}`);
    console.log(`[feature_store] Partidos en calentamiento: ${nCalentamiento}`);
    console.log(`[feature_store] Columnas ausentes detectadas: ${columnasAusentes.length}` +
        (columnasAusentes.length ? ` -> ${columnasAusentes.join(', ')}` : ''));
    for (const col of columnasAusentes) {
        const set = faltanPorColumna.get(col);
        console.log(`[feature_store]   · ${col}: falta en ${set ? set.size : 0} archivo(s)`);
    }

    // La persistencia nunca debe impedir devolver el array en memoria.
    try {
        _persistir(partidos, rutaDB, !!forzar);
    } catch (e) {
        console.warn(`[feature_store] Persistencia SQLite omitida (se devuelve el array en memoria): ${e.message}`);
        try {
            escribirJSON(path.join(__dirname, 'feature_store_error.json'), {
                cuando: new Date().toISOString(),
                rutaDB,
                error: String((e && e.message) || e)
            });
        } catch (_) { /* noop */ }
    }

    return { partidos, stats };
}

/**
 * Filas crudas ya parseadas, en el MISMO orden cronológico que `partidos`.
 * Incluye goles reales y stats completas para el fit MLE (Dixon-Coles).
 * `fechaISO` se añade por comodidad; no altera los campos del contrato.
 */
function cargarPartidosCrudos() {
    const cfg = leerJSON(CONFIG_OPCIONAL, {});
    const config = (cfg && typeof cfg === 'object') ? cfg : {};
    const datosDir = typeof config.datosDir === 'string' ? config.datosDir : DIR_DATOS;
    const { crudas } = _datos(datosDir);

    return crudas.map(c => ({
        liga: c.liga,
        temp: c.temp,
        fecha: c.fechaObj,
        fechaISO: c.fechaISO,
        local: c.local,
        visita: c.visita,
        hg: c.hg,
        ag: c.ag,
        hst: c.hst,
        ast: c.ast,
        hs: c.hs,
        as: c.as,
        hc: c.hc,
        ac: c.ac,
        cuotasApertura: Object.assign({}, c.cuotasApertura),
        cierrePinnacle: Object.assign({}, c.cierrePinnacle)
    }));
}

module.exports = { construirFeatureStore, cargarPartidosCrudos };
