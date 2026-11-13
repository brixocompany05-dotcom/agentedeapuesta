/**
 * BACKTEST HONESTO DEL AGENTE DEPORTIVO (sin trampas, sin mirar el futuro)
 *
 * - Datos reales: football-data.co.uk (5 ligas, varias temporadas) con CUOTAS REALES
 *   de Bet365 (antes del partido), mejor cuota del mercado (Max) y cierre de Pinnacle.
 * - Cada partido se predice SOLO con información anterior a ese partido (walk-forward).
 * - La primera temporada (2019/20) se usa solo para calentar los modelos; no se apuesta.
 *
 * Modelos comparados:
 *   A) AGENTE ACTUAL: fórmula de lambdas del agente (tabla de la temporada) + Poisson Dixon-Coles.
 *   B) MEJORADO-GOLES: ratings de ataque/defensa con localía, actualizados partido a partido.
 *   C) MEJORADO-TIROS: igual que B pero aprende también de tiros al arco (idea del agente).
 *
 * Mercados: 1X2, Más/Menos 2.5, Empate No Apuesta (DNB) y Doble Oportunidad (1X / X2).
 *   DNB y 1X/X2 se replican exactamente con las cuotas 1X2 reales:
 *     DNB_local = cuotaL * (1 - 1/cuotaE)      1X = 1 / (1/cuotaL + 1/cuotaE)
 *
 * Uso: node backtest.js
 */
const fs = require('fs');
const path = require('path');
const { calcularProbabilidadesDixonColes } = require('../modelo_avanzado');

const DIR = path.join(__dirname, 'datos');
const RHO = -0.11;
const FACTOR_INTENSIDAD_AGENTE = 1.036; // promedio ponderado de factorIntensidadMinuto del agente

// ---------------------------------------------------------------- CARGA DE DATOS
const cuota = x => { const v = parseFloat(x); return isFinite(v) && v > 1.0 ? v : null; };
const entero = x => { const v = parseInt(x, 10); return isFinite(v) ? v : null; };
function fecha(s) {
    const [d, m, y] = String(s || '').split('/');
    let yy = +y; if (yy < 100) yy += 2000;
    return new Date(yy, +m - 1, +d);
}

function cargarPartidos() {
    const out = [];
    for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
        const [liga, temp] = f.replace('.csv', '').split('_');
        const lineas = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/^\uFEFF/, '')
            .split(/\r?\n/).filter(l => l.trim());
        if (lineas.length < 2) continue;
        const idx = {};
        lineas[0].split(',').forEach((h, i) => { idx[h.trim()] = i; });
        for (let i = 1; i < lineas.length; i++) {
            const c = lineas[i].split(',');
            const g = k => (idx[k] !== undefined ? c[idx[k]] : undefined);
            const hg = entero(g('FTHG')), ag = entero(g('FTAG'));
            if (hg === null || ag === null || !g('HomeTeam')) continue;
            out.push({
                liga, temp,
                fecha: fecha(g('Date')),
                local: g('HomeTeam'), visita: g('AwayTeam'),
                hg, ag,
                hst: entero(g('HST')), ast: entero(g('AST')),
                // Cuotas disponibles ANTES del partido (Bet365; si falta, promedio del mercado)
                b365: {
                    H: cuota(g('B365H')) || cuota(g('AvgH')),
                    D: cuota(g('B365D')) || cuota(g('AvgD')),
                    A: cuota(g('B365A')) || cuota(g('AvgA')),
                    O25: cuota(g('B365>2.5')) || cuota(g('Avg>2.5')),
                    U25: cuota(g('B365<2.5')) || cuota(g('Avg<2.5'))
                },
                // Mejor cuota disponible en el mercado antes del partido (comparando casas)
                max: {
                    H: cuota(g('MaxH')), D: cuota(g('MaxD')), A: cuota(g('MaxA')),
                    O25: cuota(g('Max>2.5')), U25: cuota(g('Max<2.5'))
                },
                // Cierre de Pinnacle (la casa más precisa del mundo) = referencia de "probabilidad real"
                pinCierre: { H: cuota(g('PSCH')), D: cuota(g('PSCD')), A: cuota(g('PSCA')) }
            });
        }
    }
    return out.sort((a, b) => a.fecha - b.fecha);
}

// ---------------------------------------------------------------- PROBABILIDADES
function poisson(l, N = 10) {
    const a = [Math.exp(-l)];
    for (let k = 1; k <= N; k++) a.push(a[k - 1] * l / k);
    return a;
}
function probabilidades(lh, la) {
    const ph = poisson(lh), pa = poisson(la);
    let H = 0, D = 0, A = 0, O = 0, tot = 0;
    for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
        let p = ph[i] * pa[j];
        if (i === 0 && j === 0) p *= 1 - lh * la * RHO;
        else if (i === 0 && j === 1) p *= 1 + lh * RHO;
        else if (i === 1 && j === 0) p *= 1 + la * RHO;
        else if (i === 1 && j === 1) p *= 1 - RHO;
        p = Math.max(p, 0);
        tot += p;
        if (i > j) H += p; else if (i === j) D += p; else A += p;
        if (i + j > 2.5) O += p;
    }
    return { H: H / tot, D: D / tot, A: A / tot, O25: O / tot, U25: 1 - O / tot };
}

// ---------------------------------------------------------------- MODELO A (AGENTE ACTUAL)
function crearModeloAgente() {
    const tablas = {}; // `${liga}_${temp}` -> equipo -> {pj, gf, gc}
    const fila = (m, eq) => {
        const k = `${m.liga}_${m.temp}`;
        tablas[k] = tablas[k] || {};
        tablas[k][eq] = tablas[k][eq] || { pj: 0, gf: 0, gc: 0 };
        return tablas[k][eq];
    };
    return {
        nombre: 'A) Agente actual',
        listo: m => fila(m, m.local).pj >= 5 && fila(m, m.visita).pj >= 5,
        predecir(m) {
            const L = fila(m, m.local), V = fila(m, m.visita);
            const gfL = L.gf / L.pj, gcL = L.gc / L.pj, gfV = V.gf / V.pj, gcV = V.gc / V.pj;
            const lh = ((gfL * 0.55) + (gcV * 0.45) + 0.14) * FACTOR_INTENSIDAD_AGENTE;
            const la = ((gfV * 0.50) + (gcL * 0.50)) * FACTOR_INTENSIDAD_AGENTE;
            return probabilidades(Math.max(lh, 0.2), Math.max(la, 0.2));
        },
        actualizar(m) {
            const L = fila(m, m.local), V = fila(m, m.visita);
            L.pj++; L.gf += m.hg; L.gc += m.ag;
            V.pj++; V.gf += m.ag; V.gc += m.hg;
        }
    };
}

// ---------------------------------------------------------------- MODELO D (AVANZADO)
function crearModeloAvanzado() {
    const tablas = {};
    const fila = (m, eq) => {
        const k = `${m.liga}_${m.temp}`;
        tablas[k] = tablas[k] || {};
        tablas[k][eq] = tablas[k][eq] || { pj: 0, gf: 0, gc: 0 };
        return tablas[k][eq];
    };
    return {
        nombre: 'D) Modelo Avanzado (ratings + Dixon-Coles)',
        listo: m => fila(m, m.local).pj >= 5 && fila(m, m.visita).pj >= 5,
        predecir(m) {
            const L = fila(m, m.local), V = fila(m, m.visita);
            const pjL = Math.max(L.pj, 1), pjV = Math.max(V.pj, 1);
            const avgGfL = L.gf / pjL, avgGcL = L.gc / pjL;
            const avgGfV = V.gf / pjV, avgGcV = V.gc / pjV;
            const avgGolesLiga = 1.225;
            const attackL = avgGfL / avgGolesLiga;
            const defenseL = avgGcL / avgGolesLiga;
            const attackV = avgGfV / avgGolesLiga;
            const defenseV = avgGcV / avgGolesLiga;
            const lambdaL = Math.max(avgGolesLiga * attackL * defenseV * 1.15, 0.25);
            const lambdaV = Math.max(avgGolesLiga * attackV * defenseL, 0.25);
            const pred = calcularProbabilidadesDixonColes(lambdaL, lambdaV, 0, 0, 0);
            return {
                H: pred.probLocal / 100,
                D: pred.probEmpate / 100,
                A: pred.probVisita / 100,
                O25: pred.probOver25 / 100,
                U25: pred.probUnder25 / 100
            };
        },
        actualizar(m) {
            const L = fila(m, m.local), V = fila(m, m.visita);
            L.pj++; L.gf += m.hg; L.gc += m.ag;
            V.pj++; V.gf += m.ag; V.gc += m.hg;
        }
    };
}

// ---------------------------------------------------------------- MODELOS B y C (RATINGS ONLINE)
function crearModeloRatings(nombre, pesoTiros) {
    const ligas = {};
    const liga = l => (ligas[l] = ligas[l] || { mu: Math.log(1.2), home: 0.22, eq: {}, conv: 0.32, golesAcum: 0, sotAcum: 0 });
    const equipo = (L, n) => (L.eq[n] = L.eq[n] || { att: -0.12, def: -0.12, n: 0 });
    const K = 0.03, K2 = 0.002;
    return {
        nombre,
        listo: m => { const L = liga(m.liga); return equipo(L, m.local).n >= 5 && equipo(L, m.visita).n >= 5; },
        lambdas(m) {
            const L = liga(m.liga), h = equipo(L, m.local), a = equipo(L, m.visita);
            return [Math.exp(L.mu + L.home + h.att - a.def), Math.exp(L.mu + a.att - h.def)];
        },
        predecir(m) { const [lh, la] = this.lambdas(m); return probabilidades(lh, la); },
        actualizar(m) {
            const L = liga(m.liga), h = equipo(L, m.local), a = equipo(L, m.visita);
            const [lh, la] = this.lambdas(m);
            let th = m.hg, ta = m.ag;
            if (pesoTiros > 0 && m.hst !== null && m.ast !== null) {
                th = (1 - pesoTiros) * m.hg + pesoTiros * m.hst * L.conv;
                ta = (1 - pesoTiros) * m.ag + pesoTiros * m.ast * L.conv;
                L.golesAcum += m.hg + m.ag; L.sotAcum += m.hst + m.ast;
                if (L.sotAcum > 200) L.conv = L.golesAcum / L.sotAcum;
            }
            const eh = th - lh, ea = ta - la;
            h.att += K * eh; a.def -= K * eh;
            a.att += K * ea; h.def -= K * ea;
            L.mu += K2 * (eh + ea) / 2; L.home += K2 * (eh - ea) / 2;
            h.n++; a.n++;
        }
    };
}

// ---------------------------------------------------------------- MERCADOS APOSTABLES
function mercados(p, o) {
    const out = [];
    const add = (nombre, cuotaM, pWin, pPush, gana) => {
        if (!cuotaM || !isFinite(cuotaM) || cuotaM <= 1.01) return;
        const pLoss = Math.max(1 - pWin - pPush, 0);
        out.push({
            nombre, cuota: cuotaM, pWin, pPush,
            probEfectiva: pPush > 0 ? pWin / Math.max(pWin + pLoss, 1e-9) : pWin,
            ev: pWin * (cuotaM - 1) - pLoss,
            gana
        });
    };
    add('Local 1X2', o.H, p.H, 0, r => (r.hg > r.ag ? 1 : -1));
    add('Empate 1X2', o.D, p.D, 0, r => (r.hg === r.ag ? 1 : -1));
    add('Visita 1X2', o.A, p.A, 0, r => (r.ag > r.hg ? 1 : -1));
    add('Más 2.5', o.O25, p.O25, 0, r => (r.hg + r.ag > 2.5 ? 1 : -1));
    add('Menos 2.5', o.U25, p.U25, 0, r => (r.hg + r.ag < 2.5 ? 1 : -1));
    if (o.H && o.D && o.A) {
        add('Local DNB', o.H * (1 - 1 / o.D), p.H, p.D, r => (r.hg > r.ag ? 1 : r.hg === r.ag ? 0 : -1));
        add('Visita DNB', o.A * (1 - 1 / o.D), p.A, p.D, r => (r.ag > r.hg ? 1 : r.hg === r.ag ? 0 : -1));
        add('Local o Empate (1X)', 1 / (1 / o.H + 1 / o.D), p.H + p.D, 0, r => (r.hg >= r.ag ? 1 : -1));
        add('Visita o Empate (X2)', 1 / (1 / o.A + 1 / o.D), p.A + p.D, 0, r => (r.ag >= r.hg ? 1 : -1));
    }
    return out;
}

// ---------------------------------------------------------------- ESTRATEGIAS (1 apuesta máx. por partido)
const ESTRATEGIAS = {
    'Valor EV>=3%': ms => mejorPor(ms.filter(x => x.ev >= 0.03 && x.cuota <= 5), x => x.ev),
    'Valor EV>=5%': ms => mejorPor(ms.filter(x => x.ev >= 0.05 && x.cuota <= 5), x => x.ev),
    'Valor EV>=10%': ms => mejorPor(ms.filter(x => x.ev >= 0.10 && x.cuota <= 5), x => x.ev),
    // Regla exacta del agente actual (3_mercado_ev.js): prob>=56%, cuota 1.42-3.20, EV>=2.5% o (prob>=65% y EV>=-1.5%)
    'Regla "segura" del agente': ms => mejorPor(
        ms.filter(x => x.cuota >= 1.42 && x.cuota <= 3.2 && x.probEfectiva >= 0.56 &&
            (x.ev >= 0.025 || (x.probEfectiva >= 0.65 && x.ev >= -0.015))),
        x => x.probEfectiva * 65 + x.ev * 100 * 1.35),
    // Lo que pide el apostador común: "la más segura", sin mirar el precio
    'Más probable (>=65%) sin mirar cuota': ms => mejorPor(ms.filter(x => x.probEfectiva >= 0.65 && x.cuota >= 1.15), x => x.probEfectiva)
};
function mejorPor(arr, f) { return arr.length ? arr.reduce((a, b) => (f(b) > f(a) ? b : a)) : null; }

function nuevoAcum() { return { n: 0, g: 0, e: 0, p: 0, ganancia: 0, sumCuad: 0, porTemp: {}, porMercado: {} }; }
function registrar(ac, apuesta, r, temp) {
    const res = apuesta.gana(r);
    const pnl = res === 1 ? apuesta.cuota - 1 : res === 0 ? 0 : -1;
    ac.n++; ac.ganancia += pnl; ac.sumCuad += pnl * pnl;
    if (res === 1) ac.g++; else if (res === 0) ac.e++; else ac.p++;
    ac.porTemp[temp] = ac.porTemp[temp] || { n: 0, ganancia: 0 };
    ac.porTemp[temp].n++; ac.porTemp[temp].ganancia += pnl;
    ac.porMercado[apuesta.nombre] = ac.porMercado[apuesta.nombre] || { n: 0, ganancia: 0 };
    ac.porMercado[apuesta.nombre].n++; ac.porMercado[apuesta.nombre].ganancia += pnl;
}
function resumen(ac) {
    if (!ac.n) return { apuestas: 0 };
    const media = ac.ganancia / ac.n;
    const sd = Math.sqrt(Math.max(ac.sumCuad / ac.n - media * media, 0));
    const ic = 1.96 * sd / Math.sqrt(ac.n);
    return {
        apuestas: ac.n,
        aciertoPct: +(100 * ac.g / Math.max(ac.g + ac.p, 1)).toFixed(1),
        reembolsos: ac.e,
        gananciaUnidades: +ac.ganancia.toFixed(1),
        yieldPct: +(100 * media).toFixed(2),
        ic95Pct: [+(100 * (media - ic)).toFixed(1), +(100 * (media + ic)).toFixed(1)],
        porTemporada: Object.fromEntries(Object.entries(ac.porTemp).map(([t, v]) => [t, { apuestas: v.n, yieldPct: +(100 * v.ganancia / v.n).toFixed(1) }])),
        porMercado: Object.fromEntries(Object.entries(ac.porMercado).map(([t, v]) => [t, { apuestas: v.n, yieldPct: +(100 * v.ganancia / v.n).toFixed(1) }]))
    };
}

// ---------------------------------------------------------------- EJECUCIÓN
function main() {
    const partidos = cargarPartidos();
    const modelos = [crearModeloAgente(), crearModeloRatings('B) Mejorado (goles)', 0), crearModeloRatings('C) Mejorado (goles + tiros al arco)', 0.5), crearModeloAvanzado()];
    const TEMP_CALENTAMIENTO = '1920';

    const acum = {}; // modelo -> fuente -> estrategia -> acumulador
    const logLoss = { mercadoB365: { s: 0, n: 0 }, pinnacleCierre: { s: 0, n: 0 } };
    modelos.forEach(m => { logLoss[m.nombre] = { s: 0, n: 0 }; });
    const favorito = { b365: nuevoAcum() };
    let evaluados = 0;

    for (const r of partidos) {
        const listos = modelos.every(m => m.listo(r));
        const evaluar = listos && r.temp !== TEMP_CALENTAMIENTO && r.b365.H && r.b365.D && r.b365.A;

        if (evaluar) {
            evaluados++;
            const res = r.hg > r.ag ? 'H' : r.hg === r.ag ? 'D' : 'A';
            // Probabilidad implícita del mercado (sin margen)
            const imp = o => { const s = 1 / o.H + 1 / o.D + 1 / o.A; return { H: 1 / o.H / s, D: 1 / o.D / s, A: 1 / o.A / s }; };
            const pB = imp(r.b365);
            logLoss.mercadoB365.s -= Math.log(pB[res]); logLoss.mercadoB365.n++;
            if (r.pinCierre.H && r.pinCierre.D && r.pinCierre.A) {
                const pP = imp(r.pinCierre);
                logLoss.pinnacleCierre.s -= Math.log(pP[res]); logLoss.pinnacleCierre.n++;
            }
            // Línea base: apostar siempre al favorito 1X2
            const fav = mercados({ H: pB.H, D: pB.D, A: pB.A, O25: 0.5, U25: 0.5 }, r.b365)
                .filter(x => x.nombre.endsWith('1X2'))
                .reduce((a, b) => (b.cuota < a.cuota ? b : a));
            registrar(favorito.b365, fav, r, r.temp);

            for (const m of modelos) {
                const p = m.predecir(r);
                logLoss[m.nombre].s -= Math.log(Math.max(p[res], 1e-9)); logLoss[m.nombre].n++;
                for (const [fuente, odds] of [['Bet365', r.b365], ['Mejor cuota del mercado', r.max]]) {
                    if (!odds.H) continue;
                    const ms = mercados(p, odds);
                    for (const [nombreE, fE] of Object.entries(ESTRATEGIAS)) {
                        const ap = fE(ms);
                        if (!ap) continue;
                        acum[m.nombre] = acum[m.nombre] || {};
                        acum[m.nombre][fuente] = acum[m.nombre][fuente] || {};
                        acum[m.nombre][fuente][nombreE] = acum[m.nombre][fuente][nombreE] || nuevoAcum();
                        registrar(acum[m.nombre][fuente][nombreE], ap, r, r.temp);
                    }
                }
            }
        }
        modelos.forEach(m => m.actualizar(r));
    }

    const resultado = {
        partidosTotales: partidos.length,
        partidosEvaluados: evaluados,
        precisionLogLoss1X2: Object.fromEntries(Object.entries(logLoss).map(([k, v]) => [k, +(v.s / Math.max(v.n, 1)).toFixed(4)])),
        lineaBase_SiempreFavorito_Bet365: resumen(favorito.b365),
        estrategias: {}
    };
    for (const [mod, fuentes] of Object.entries(acum)) {
        resultado.estrategias[mod] = {};
        for (const [fuente, ests] of Object.entries(fuentes)) {
            resultado.estrategias[mod][fuente] = {};
            for (const [e, ac] of Object.entries(ests)) resultado.estrategias[mod][fuente][e] = resumen(ac);
        }
    }
    fs.writeFileSync(path.join(__dirname, 'resultados_backtest.json'), JSON.stringify(resultado, null, 2), 'utf8');

    // ---------- Reporte en consola
    console.log(`\nPartidos cargados: ${partidos.length} | Evaluados (sin calentamiento): ${evaluados}\n`);
    console.log('PRECISIÓN 1X2 (log-loss, MENOR = MEJOR):');
    for (const [k, v] of Object.entries(resultado.precisionLogLoss1X2)) console.log(`  ${k.padEnd(40)} ${v}`);
    const b = resultado.lineaBase_SiempreFavorito_Bet365;
    console.log(`\nLÍNEA BASE "siempre al favorito" (Bet365): ${b.apuestas} apuestas | acierto ${b.aciertoPct}% | yield ${b.yieldPct}% | IC95 ${b.ic95Pct}`);
    for (const [mod, fuentes] of Object.entries(resultado.estrategias)) {
        console.log(`\n=== ${mod} ===`);
        for (const [fuente, ests] of Object.entries(fuentes)) {
            console.log(`  -- Cuotas: ${fuente}`);
            for (const [e, s] of Object.entries(ests)) {
                console.log(`     ${e.padEnd(38)} ${String(s.apuestas).padStart(5)} apuestas | acierto ${String(s.aciertoPct).padStart(5)}% | yield ${String(s.yieldPct).padStart(6)}% | IC95 [${s.ic95Pct}] | ganancia ${s.gananciaUnidades} u`);
            }
        }
    }
}

main();
