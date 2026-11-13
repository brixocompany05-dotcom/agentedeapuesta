/**
 * PREDICCIÓN PURA — el agente NO mira cuotas.
 * ==========================================
 * Su único trabajo: dado un partido, estimar P(local), P(empate), P(visita)
 * con el modelo Dixon-Coles cuyos parámetros (μ, localía, ρ, ataque/defensa)
 * fueron ESTIMADOS por MLE sobre 12.911 partidos reales.
 *
 * NO calcula: cuotas, EV, edge, overround, vig, stake, retorno ni tickets de
 * apuesta. Eso es trabajo de la casa de apuestas, no de un predictor.
 * Al no usar cuotas desaparece el error de mezclar una probabilidad en-vivo
 * (96% porque ya va 2-0) con un precio de apertura (@1.741).
 *
 * Modo: PRE-PARTIDO. Se predice el resultado final antes de que el marcador
 * lo haga obvio, que es donde el algoritmo aporta información.
 */

const U = require('./util');
const PARAM = require('./parametros');
const { MODO } = require('./config');

const DIV = { 'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1' };
const MAX_GOLES = 10;

function norm(s) {
    return String(s || '').toLowerCase().normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, ' ')
        .replace(/\b(fc|cf|sc|ac|club|de|del|la|el|real|sd|ud|cd)\b/g, ' ')
        .replace(/\s+/g, ' ').trim();
}

function emparejar(div, nombre, att, def) {
    const objetivo = norm(nombre);
    const nombres = new Set([...Object.keys(att || {}), ...Object.keys(def || {})]);
    for (const n of nombres) if (norm(n) === objetivo) return n;
    const tokO = new Set(objetivo.split(' ').filter(Boolean));
    let mejor = null, scoreMejor = 0;
    for (const n of nombres) {
        const tokN = new Set(norm(n).split(' ').filter(Boolean));
        let inter = 0;
        for (const t of tokO) if (tokN.has(t)) inter++;
        const s = inter / Math.max(1, Math.min(tokO.size, tokN.size));
        if (s > scoreMejor) { scoreMejor = s; mejor = n; }
    }
    return scoreMejor >= 0.5 ? mejor : null;
}

/**
 * Predice UN partido. Devuelve solo probabilidades y el ganador estimado.
 * `sinModelo: true` si la liga no tiene parámetros estimados (no se inventa).
 */
function predecirPartido({ ligaId, local, visita, forma = null, mediaGolesLiga = null }) {
    const entrenado = PARAM.leerEntrenado();
    const div = DIV[ligaId] || ligaId;
    const L = entrenado.ligas?.[div];

    // Si la liga no está entre las 5 entrenadas, usar el PRIOR GLOBAL:
    // promedio de los parámetros ESTIMADOS por MLE (no constantes a dedo).
    // Así siempre hay pronóstico, con ataque/defensa neutros (0) para equipos
    // desconocidos. Se declara el origen para que no parezca un dato inventado.
    let att = {}, def = {}, mu, home, rho, priorGlobal = false;
    if (L) {
        att = L.att || {}; def = L.def || {};
        mu = U.finito(L.mu, Math.log(1.3));
        home = U.finito(L.home, 0.16);
        rho = U.finito(L.rho, 0);
    } else {
        const ligas = Object.values(entrenado.ligas || {}).filter(Boolean);
        if (!ligas.length) return { sinModelo: true, partido: `${local} vs ${visita}`, ligaId };
        home = U.media(ligas.map(l => U.finito(l.home, 0.16)));
        rho = U.media(ligas.map(l => U.finito(l.rho, 0)));
        // Media de goles REAL de esa liga (marcadores finalizados de ESPN).
        // Si no hay, se usa la media de las 5 ligas entrenadas.
        mu = Number.isFinite(mediaGolesLiga) && mediaGolesLiga > 0
            ? Math.log(Math.max(mediaGolesLiga / 2, 0.5))
            : U.media(ligas.map(l => U.finito(l.mu, Math.log(1.3))));
        priorGlobal = true;
    }
    const lc = emparejar(div, local, att, def) || local;
    const vc = emparejar(div, visita, att, def) || visita;

    // Si la liga no tiene ratings MLE, derivar ataque/defensa de los GOLES
    // REALES de partidos finalizados de esa liga (con shrinkage hacia el prior
    // para no sobre-reaccionar a muestras pequeñas). Sigue sin usar cuotas.
    let formaAplicada = false;
    if (priorGlobal && forma && forma.local && forma.visita) {
        const L = forma.local, V = forma.visita;
        const pjL = Math.max(L.pj || 0, 1), pjV = Math.max(V.pj || 0, 1);
        const gfL = (L.gf || 0) / pjL, gcL = (L.gc || 0) / pjL;
        const gfV = (V.gf || 0) / pjV, gcV = (V.gc || 0) / pjV;
        const media = Math.max((gfL + gcL + gfV + gcV) / 4, 0.25);
        const k = 0.35;                 // shrinkage: 35% de la señal observada
        const r = (x, m) => k * Math.log(Math.max(x, 0.15) / m);
        att = { [lc]: r(gfL, media), [vc]: r(gfV, media) };
        def = { [lc]: r(gcL, media), [vc]: r(gcV, media) };
        formaAplicada = true;
    }

    const lambdaL = Math.exp(mu + home + U.finito(att[lc], 0) - U.finito(def[vc], 0));
    const lambdaV = Math.exp(mu + U.finito(att[vc], 0) - U.finito(def[lc], 0));

    const dc = U.matrizDixonColes(lambdaL, lambdaV, rho, MAX_GOLES);
    const p = dc.p.map(v => +(v * 100).toFixed(1));

    // Marcador exacto más probable (también es predicción, no cuota).
    let topI = 0, topJ = 0, topP = -1;
    for (let i = 0; i <= MAX_GOLES; i++) {
        for (let j = 0; j <= MAX_GOLES; j++) {
            if (dc.matriz[i][j] > topP) { topP = dc.matriz[i][j]; topI = i; topJ = j; }
        }
    }

    const idx = p.indexOf(Math.max(...p));
    return {
        partido: `${local} vs ${visita}`,
        ligaId, div,
        p,                                   // [L%, E%, V%]
        ganador: idx === 0 ? local : idx === 1 ? 'Empate' : visita,
        probGanadorPct: p[idx],
        marcadorMasProbable: `${topI}-${topJ}`,
        lambdaL: +lambdaL.toFixed(3), lambdaV: +lambdaV.toFixed(3), rho: +rho.toFixed(4),
        equiposEstimados: { local: lc, visita: vc },
        sinModelo: false,
        priorGlobal,
        formaAplicada,
        origen: priorGlobal
            ? 'PRIOR_GLOBAL_MLE (promedio de 5 ligas entrenadas; att/def neutros)'
            : 'DIXON_COLES_MLE_12911_PARTIDOS'
    };
}

/** Persiste el pronóstico para auto-alimentación (par predicción -> resultado). */
function guardarPronostico(r, partidoId) {
    if (!r || r.sinModelo) return;
    try {
        const AA = require('./auto_alimentacion');
        const p = r.p.map(v => v / 100);
        AA.guardarPrediccion({
            partidoId: partidoId || `${r.ligaId}_${Date.now()}`,
            ligaId: r.ligaId,
            local: r.partido.split(' vs ')[0],
            visita: r.partido.split(' vs ')[1],
            p, pDC: p, pML: p, pQ: p,
            minuto: 0,
            cuotas: null,                    // sin cuotas: no es casa de apuestas
            aprobado: !MODO.gateBloquea,
            metadata: {
                tipo: 'PRONOSTICO_PURO_SIN_CUOTAS',
                marcadorMasProbable: r.marcadorMasProbable,
                lambdaL: r.lambdaL, lambdaV: r.lambdaV, rho: r.rho,
                origen: r.origen
            }
        });
    } catch (e) { /* no bloquea la respuesta */ }
}

/** SALIDA MÍNIMA: solo los pronósticos. Nada de cuotas ni dinero. */
function formatearPronosticos(lista) {
    if (!lista || !lista.length) return 'Sin partidos con modelo estimado.';
    const L = ['🎫 PRONÓSTICO', ''];
    lista.forEach((r, i) => {
        L.push(`${i + 1}. ${r.partido}`);
        L.push(`   Gana ${r.ganador} · ${r.probGanadorPct}%  (L ${r.p[0]}% · E ${r.p[1]}% · V ${r.p[2]}%)`);
    });
    return L.join('\n');
}

module.exports = { predecirPartido, formatearPronosticos, guardarPronostico, emparejar };
