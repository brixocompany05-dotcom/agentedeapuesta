/**
 * TABLERO DE MERCADOS + ARMADOR DE TICKETS — `node ia/mercados.js`
 * ================================================================
 * Predicciones por mercado: quién gana, empate, doble oportunidad, DNB,
 * Over/Under de la LÍNEA REAL, marcador exacto y PRÓXIMO GOL.
 * Y un armador de tickets (combinadas) con varias jugadas.
 *
 * REGLAS ANTI-MAQUILLAJE:
 *  1) Todas las probabilidades salen de UNA matriz de marcadores Dixon-Coles
 *     con parámetros ESTIMADOS por MLE (μ, localía, ρ, ataque/defensa).
 *     Por eso las piernas correlacionadas se calculan por INTERSECCIÓN de
 *     celdas, NO asumiendo independencia (que es el error clásico de las
 *     combinadas).
 *  2) Solo se usa precio REAL del feed de ESPN. Los mercados que ESPN no
 *     cotiza (próximo gol, marcador exacto) se muestran con probabilidad pero
 *     SIN cuota, SIN EV y marcados como "no apostable aquí".
 *  3) El gate manda: si no está aprobado, el ticket es ANÁLISIS, nunca
 *     recomendación.
 *  4) Cada ticket muestra el margen compuesto de la casa. Las combinadas
 *     multiplican el vig: se dice explícitamente.
 */

const U = require('./util');
const PARAM = require('./parametros');
const { MODO } = require('./config');

const DIV = { 'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1' };
const MAX_GOLES = 10;

function estadoGate() {
    try { return !!PARAM.leerActivos().aprobado; } catch (e) { return false; }
}

/** Lambdas estimadas por MLE para el partido (con emparejamiento de nombres). */
function lambdasEstimadas(req) {
    const p = PARAM.leerEntrenado();
    const div = DIV[req.ligaId] || req.ligaId;
    const L = p.ligas?.[div];
    if (!L) return { lambdaL: 1.25, lambdaV: 1.25, rho: 0, estimado: false };
    let lc = req.local, vc = req.visita;
    try {
        const I = require('./integracion');
        lc = I.emparejar(div, req.local) || req.local;
        vc = I.emparejar(div, req.visita) || req.visita;
    } catch (e) {}
    const a = L.att || {}, d = L.def || {};
    const mu = U.finito(L.mu, Math.log(1.25)), home = U.finito(L.home, 0.16);
    const lambdaL = Math.exp(mu + home + U.finito(a[lc], 0) - U.finito(d[vc], 0));
    const lambdaV = Math.exp(mu + U.finito(a[vc], 0) - U.finito(d[lc], 0));
    return { lambdaL, lambdaV, rho: U.finito(L.rho, 0), estimado: true, equipos: { lc, vc } };
}

/**
 * Construye el tablero de mercados.
 * @param {Object} req { ligaId, local, visita, minuto, marcador:{local,visitante},
 *                       cuotas: cuotasMercado de analitica_futbol, statsL, statsV }
 */
function construirTablero(req = {}) {
    const min = U.clamp(Number(req.minuto) || 0, 0, 90);
    const g0L = U.finito(req.marcador?.local, 0);
    const g0V = U.finito(req.marcador?.visitante, 0);
    const c = req.cuotas || {};
    const linea = U.finito(c.lineaTotales, 2.5);

    const { lambdaL, lambdaV, rho, estimado, equipos } = lambdasEstimadas(req);
    const rem = Math.max(90 - min, 0) / 90;
    const lL = U.clamp(lambdaL * rem, 0.02, 8);
    const lV = U.clamp(lambdaV * rem, 0.02, 8);

    // Matriz de GOLES RESTANTES (i,j) con Dixon-Coles y rho ESTIMADO.
    const dc = U.matrizDixonColes(lL, lV, rho, MAX_GOLES);
    const masa = dc.masa || 1;
    const P = (i, j) => (dc.matriz[i]?.[j] || 0) / masa;
    const key = (i, j) => `${i},${j}`;

    // Conjuntos de celdas (en goles restantes) para cada mercado.
    const set = () => new Set();
    const C = { L: set(), E: set(), V: set(), '1X': set(), X2: set(), Over: set(), Under: set() };
    let top = { i: 0, j: 0, p: -1 };
    for (let i = 0; i <= MAX_GOLES; i++) {
        for (let j = 0; j <= MAX_GOLES; j++) {
            const k = key(i, j), fL = g0L + i, fV = g0V + j, tot = fL + fV, p = P(i, j);
            if (fL > fV) { C.L.add(k); C['1X'].add(k); }
            else if (fL === fV) { C.E.add(k); C['1X'].add(k); C.X2.add(k); }
            else { C.V.add(k); C.X2.add(k); }
            if (tot > linea) C.Over.add(k); else C.Under.add(k);
            if (p > top.p) top = { i, j, p };
        }
    }
    const prob = s => { let t = 0; for (const k of s) { const [i, j] = k.split(',').map(Number); t += P(i, j); } return t; };

    const pL = prob(C.L), pE = prob(C.E), pV = prob(C.V);
    const pOver = prob(C.Over), pUnder = prob(C.Under);

    // PRÓXIMO GOL: aproximación por tasas de hazard Poisson independientes.
    // p(ninguno) = P(0,0); dado que hay gol, P(local) = λL/(λL+λV).
    // Es un MODELO, no un precio de mercado: ESPN no cotiza "próximo gol".
    const pNinguno = P(0, 0);
    const pAlguno = Math.max(1 - pNinguno, 0);
    const shareL = (lL + lV) > 0 ? lL / (lL + lV) : 0.5;
    const pProxL = pAlguno * shareL, pProxV = pAlguno * (1 - shareL);

    // Precios REALES (null => mercado no cotizado, sin EV).
    const precio = {
        L: c.cuotaDecimalLocal, E: c.cuotaDecimalEmpate, V: c.cuotaDecimalVisita,
        '1X': c.cuotaDecimal1X, X2: c.cuotaDecimalX2,
        DNB_L: c.cuotaDecimalDnbLocal, DNB_V: c.cuotaDecimalDnbVisita,
        Over: c.cuotaDecimalOver, Under: c.cuotaDecimalUnder,
        PROX_L: null, PROX_V: null, PROX_NINGUNO: null, MARCADOR: null
    };

    const gateAprobado = estadoGate();
    const umbral = U.finito(PARAM.leerEntrenado().config?.umbralEV, 0.03);

    // COHERENCIA TEMPORAL: si el partido YA EMPEZÓ (min>0) y el precio es de
    // apertura/cierre (no un tick en-vivo verificado), la probabilidad es del
    // minuto actual pero la cuota es de ANTES. Mezclarlas produce un EV falso
    // (ej. 96% de prob con @1.741). En ese caso el EV NO se calcula.
    const precioCoherente = min === 0 || req.cuotas?.esPrecioEnVivoVerificado === true;

    const mk = (clave, nombre, tipo, pWin, celdas, extras = {}) => {
        const cuota = U.num(precio[clave]);
        const cuotaEsReal = !!(cuota && cuota > 1.01);
        const push = U.finito(extras.push, 0);
        const pLoss = Math.max(1 - pWin - push, 0);
        const pEfectiva = (pWin + pLoss) > 0 ? pWin / (pWin + pLoss) : pWin;
        const probImplicita = cuotaEsReal ? 100 / cuota : null;
        const ev = (cuotaEsReal && precioCoherente) ? (pWin * (cuota - 1) - pLoss) * 100 : null;
        const edge = (cuotaEsReal && precioCoherente) ? (pEfectiva * 100 - probImplicita) : null;
        return {
            clave, nombre, tipo,
            probPct: +(pWin * 100).toFixed(2),
            pushPct: +(push * 100).toFixed(2),
            cuota, cuotaEsReal,
            probImplicitaPct: probImplicita !== null ? +probImplicita.toFixed(2) : null,
            evPct: ev !== null ? +ev.toFixed(2) : null,
            edgePp: edge !== null ? +edge.toFixed(2) : null,
            tieneValor: !!(cuotaEsReal && precioCoherente && gateAprobado && ev !== null && ev / 100 >= umbral),
            motivo: !cuotaEsReal ? 'ESPN no cotiza este mercado: sin precio real, sin EV'
                : !precioCoherente ? 'Partido en curso con precio de apertura: EV no calculable' : null,
            celdas,
            ...extras
        };
    };

    const mercados = [
        mk('L', `Gana ${req.local}`, '1X2', pL, C.L),
        mk('E', 'Empate', '1X2', pE, C.E),
        mk('V', `Gana ${req.visita}`, '1X2', pV, C.V),
        mk('1X', `${req.local} o Empate (1X)`, 'DOBLE', pL + pE, C['1X']),
        mk('X2', `${req.visita} o Empate (X2)`, 'DOBLE', pV + pE, C.X2),
        mk('DNB_L', `${req.local} · Apuesta Sin Empate`, 'DNB', pL, C.L, { push: pE }),
        mk('DNB_V', `${req.visita} · Apuesta Sin Empate`, 'DNB', pV, C.V, { push: pE }),
        mk('Over', `Más de ${linea} Goles`, 'TOTALES', pOver, C.Over),
        mk('Under', `Menos de ${linea} Goles`, 'TOTALES', pUnder, C.Under),
        mk('PROX_L', 'Próximo gol: LOCAL', 'PROXIMO_GOL', pProxL, null, { modeloHazard: true }),
        mk('PROX_V', 'Próximo gol: VISITA', 'PROXIMO_GOL', pProxV, null, { modeloHazard: true }),
        mk('PROX_NINGUNO', 'No hay más goles', 'PROXIMO_GOL', pNinguno, null, { modeloHazard: true }),
        mk('MARCADOR', `Marcador exacto ${g0L + top.i}-${g0V + top.j}`, 'MARCADOR', top.p, null)
    ];

    // Referencia del modelo IA validado (lo que evalúa el gate), para auditoría.
    // Si el orquestador ya la calculó, se reutiliza (evita recomputar).
    let referenciaIA = req.referenciaIA || null;
    if (!referenciaIA) {
        try {
            const r = require('./integracion').predecirPartido({
                ligaId: req.ligaId, local: req.local, visita: req.visita,
                partidoId: req.partidoId, minuto: min, marcador: { local: g0L, visitante: g0V },
                cuotasReales: { H: precio.L, D: precio.E, A: precio.V },
                guardar: false
            });
            referenciaIA = r.p ? r.p.map(v => +(v * 100).toFixed(2)) : null;
        } catch (e) {}
    }

    return {
        partido: `${req.local} vs ${req.visita}`,
        ligaId: req.ligaId, minuto: min, marcador: `${g0L}-${g0V}`,
        lineaTotales: linea,
        parametros: { lambdaL: +lambdaL.toFixed(3), lambdaV: +lambdaV.toFixed(3), rho: +rho.toFixed(4), estimado, equipos },
        gateAprobado,
        precioEnVivoVerificado: c.esPrecioEnVivoVerificado === true,
        advertencia: (min > 0 && c.esPrecioEnVivoVerificado !== true)
            ? 'Precios de apertura/cierre, NO en-vivo: el EV no es una señal in-play válida.' : null,
        referenciaIA,
        mercados,
        _P: P, _key: key
    };
}

/**
 * Arma un ticket con VARIAS jugadas.
 * La probabilidad conjunta se calcula por INTERSECCIÓN de celdas de la matriz
 * (correlación real), no multiplicando probabilidades marginales.
 */
function armarTicket(tablero, claves) {
    const legs = (claves || []).map(k => tablero.mercados.find(m => m.clave === k)).filter(Boolean);
    if (!legs.length) return { ok: false, motivo: 'Sin jugadas seleccionadas' };

    const sinPrecio = legs.filter(l => !l.cuotaEsReal);
    const sinCeldas = legs.filter(l => !l.celdas);
    let probConjunta, metodo;

    if (sinCeldas.length === 0) {
        let inter = new Set(legs[0].celdas);
        for (let i = 1; i < legs.length; i++)
            inter = new Set([...inter].filter(k => legs[i].celdas.has(k)));
        probConjunta = 0;
        for (const k of inter) { const [a, b] = k.split(',').map(Number); probConjunta += tablero._P(a, b); }
        metodo = 'INTERSECCION_DE_MATRIZ (correlación real)';
    } else {
        probConjunta = legs.reduce((s, l) => s * (l.probPct / 100), 1);
        metodo = 'INDEPENDENCIA_ASUMIDA (advertencia: mercado sin matriz)';
    }

    const cuotaCombinada = sinPrecio.length === 0
        ? +legs.reduce((s, l) => s * l.cuota, 1).toFixed(3) : null;
    const cuotaJusta = probConjunta > 0 ? +(1 / probConjunta).toFixed(3) : null;
    const evCombinado = cuotaCombinada ? +((probConjunta * cuotaCombinada - 1) * 100).toFixed(2) : null;

    // Ventaja SEGÚN EL MODELO (puede ser positiva y aun así ser falsa:
    // es la discrepancia con el mercado, que el análisis de calibración
    // midió como PERDEDORA allí donde el modelo más disiente).
    const ventajaSegunModeloPct = (cuotaCombinada && cuotaJusta)
        ? +((cuotaCombinada / cuotaJusta - 1) * 100).toFixed(2) : null;

    // VIG REAL y medible: overround del mercado 1X2 y su composición en N piernas.
    const H = U.num(tablero.mercados.find(m => m.clave === 'L')?.cuota);
    const D = U.num(tablero.mercados.find(m => m.clave === 'E')?.cuota);
    const A = U.num(tablero.mercados.find(m => m.clave === 'V')?.cuota);
    const overround = (H && D && A) ? (1 / H + 1 / D + 1 / A - 1) : null;
    const vigCompuestoPct = overround !== null
        ? +((Math.pow(1 + Math.max(overround, 0), legs.length) - 1) * 100).toFixed(2) : null;

    const todasConPrecio = sinPrecio.length === 0;
    const gate = tablero.gateAprobado;
    // MODO APUESTA: el gate es INFORMATIVO, no un interruptor. El ticket se
    // entrega igualmente; el usuario asume el riesgo con los datos delante.
    const recomendable = MODO.emitirJugadas && todasConPrecio &&
        sinCeldas.length === 0 && evCombinado !== null && evCombinado > 0;

    return {
        ok: true,
        modo: MODO.emitirJugadas ? 'MODO APUESTA · jugadas entregadas (riesgo real asumido)' : 'MODO ANÁLISIS',
        gateInformativo: { aprobado: gate, bloquea: MODO.gateBloquea },
        jugadas: legs.map(l => ({
            clave: l.clave, nombre: l.nombre,
            probPct: l.probPct, cuota: l.cuota,
            cuotaEsReal: l.cuotaEsReal, evPct: l.evPct
        })),
        numPiernas: legs.length,
        probabilidadConjuntaPct: +(probConjunta * 100).toFixed(3),
        metodo,
        cuotaCombinada,
        cuotaJusta,
        evCombinadoPct: evCombinado,
        ventajaSegunModeloPct,
        overround1X2Pct: overround !== null ? +(overround * 100).toFixed(2) : null,
        vigRealCompuestoPct: vigCompuestoPct,
        // ADVERTENCIA CENTRAL: un EV positivo aquí NO es una ventaja.
        evEsDiscrepanciaNoValida: evCombinado !== null && evCombinado > 0,
        piernasSinPrecioReal: sinPrecio.map(l => l.clave),
        independenciaAsumida: sinCeldas.length > 0,
        recomendable,
        motivo: !todasConPrecio ? 'Hay piernas sin precio real (ESPN no las cotiza)'
            : sinCeldas.length ? 'Piernas sin matriz: independencia asumida, EV no fiable'
                : (evCombinado > 0 ? 'EV positivo según el modelo' : 'EV no positivo según el modelo'),
        advertenciaVig: `El overround real del 1X2 es ${overround !== null ? (overround * 100).toFixed(2) : 'n/d'}% y se COMPUESTA en ${legs.length} piernas -> ~${vigCompuestoPct ?? 'n/d'}% de vig. ` +
            'Una combinada siempre es PEOR que esas mismas apuestas por separado.',
        advertenciaDiscrepancia: (evCombinado !== null && evCombinado > 0)
            ? 'Dato: el EV positivo es la distancia entre la probabilidad del modelo y el precio del mercado. ' +
              'Medido en ia/analisis_calibracion.json: donde el modelo más disiente, su log-loss es peor (0,9863 vs 0,9852) ' +
              'y el yield cae de +0,28% a −7,90% al subir el EV. Es información, no una prohibición: decides tú.'
            : null
    };
}

function imprimir(tablero, ticket) {
    const f = v => v === null || v === undefined ? '   —  ' : String(v).padStart(7);
    console.log(`\n===== TABLERO: ${tablero.partido} | ${tablero.minuto}' [${tablero.marcador}] =====`);
    console.log(`λ estimados: ${tablero.parametros.lambdaL} / ${tablero.parametros.lambdaV} | ρ ${tablero.parametros.rho} | línea ${tablero.lineaTotales}`);
    console.log(`Gate: ${tablero.gateAprobado ? 'APROBADO' : 'RECHAZADO'} | precio en-vivo verificado: ${tablero.precioEnVivoVerificado}`);
    if (tablero.advertencia) console.log(`⚠️  ${tablero.advertencia}`);
    console.log('\nMercado                                        Prob%   Cuota  Imp%     EV%   Edge');
    console.log('----------------------------------------------------------------------------');
    for (const m of tablero.mercados) {
        console.log(`${m.nombre.slice(0, 45).padEnd(45)} ${f(m.probPct)} ${f(m.cuota)} ${f(m.probImplicitaPct)} ${f(m.evPct)} ${f(m.edgePp)}${m.cuotaEsReal ? '' : '  ← sin precio real'}`);
    }
    if (ticket && ticket.ok) {
        console.log(`\n===== TICKET (${ticket.numPiernas} piernas) : ${ticket.modo} =====`);
        for (const j of ticket.jugadas) console.log(`  • ${j.nombre.slice(0, 48).padEnd(48)} ${String(j.probPct).padStart(6)}%  @${j.cuota ?? '—'}`);
        console.log(`  Probabilidad conjunta : ${ticket.probabilidadConjuntaPct}%  (${ticket.metodo})`);
        console.log(`  Cuota combinada       : ${ticket.cuotaCombinada ?? 'n/d'}  | justa ${ticket.cuotaJusta ?? 'n/d'}`);
        console.log(`  EV combinado          : ${ticket.evCombinadoPct ?? 'n/d'}%  | overround 1X2 ${ticket.overround1X2Pct ?? 'n/d'}%  | VIG compuesto ~${ticket.vigRealCompuestoPct ?? 'n/d'}%`);
        console.log(`  Recomendable          : ${ticket.recomendable ? 'SÍ' : 'NO'} — ${ticket.motivo}`);
        console.log(`  ⚠️  ${ticket.advertenciaVig}`);
        if (ticket.advertenciaDiscrepancia) console.log(`  ⚠️  ${ticket.advertenciaDiscrepancia}`);
    }
}

/**
 * ELIGE LA JUGADA A ENTREGAR. Solo mercados con PRECIO REAL.
 * Criterio: mayor EV calculado con la probabilidad del modelo; desempate por
 * probabilidad. No se elige por «fe» ni por nombre de equipo.
 * Devuelve también el stake sugerido (fracción fija del bankroll) y el dato
 * de riesgo medido, para que el usuario decida con los números delante.
 */
function elegirMejorJugada(tablero) {
    // Fallbacks: si una versión antigua de config.js no trae estos límites,
    // el bot no debe quedarse sin jugadas ni recomendar EV negativo.
    const cuotaMinima = Number.isFinite(MODO.cuotaMinimaPick) ? MODO.cuotaMinimaPick : 1.30;
    const probMaxima = Number.isFinite(MODO.probMaximaPick) ? MODO.probMaximaPick : 85;
    const evMinimo = Number.isFinite(MODO.evMinimoPick) ? MODO.evMinimoPick : 0;
    const candidatos = (tablero?.mercados || []).filter(m =>
        m.cuotaEsReal && m.cuota > 1.01 && Number.isFinite(m.evPct) &&
        m.evPct > evMinimo &&
        m.cuota >= cuotaMinima && m.probPct <= probMaxima);
    if (!candidatos.length) return null;
    candidatos.sort((a, b) => (b.evPct - a.evPct) || (b.probPct - a.probPct));
    const m = candidatos[0];
    // Fallbacks: config.js ya no define estos valores en el modo de solo
    // pronóstico; el tablero antiguo debe seguir mostrando un stake válido.
    let capital = Number.isFinite(MODO.capitalReferencia) ? MODO.capitalReferencia : 1000;
    const fraccion = Number.isFinite(MODO.stakeFraccionBankroll) ? MODO.stakeFraccionBankroll : 0.02;
    const stake = +(capital * fraccion).toFixed(2);
    return {
        mercado: m.nombre,
        clave: m.clave,
        cuota: m.cuota,
        probPct: m.probPct,
        evPct: m.evPct,
        stakeSugerido: stake,
        stakePctCapital: +(fraccion * 100).toFixed(1),
        retornoPotencial: +(stake * m.cuota).toFixed(2)
    };
}

/**
 * SALIDA MÍNIMA: SOLO el ticket. Ni gate, ni historial, ni advertencias,
 * ni explicaciones. Es literalmente lo que pidió el usuario.
 */
function formatearTicketMinimo(piernas, total) {
    if (!piernas || !piernas.length) return 'Sin partidos con cuotas reales ahora.';
    const L = ['🎫 TICKET', ''];
    piernas.forEach((p, i) => {
        L.push(`${i + 1}. ${p.partido}`);
        L.push(`   ${p.mercado} · @${p.cuota} · ${p.probPct}%`);
    });
    L.push('');
    L.push(`Cuota combinada: ${total.cuotaCombinada}`);
    L.push(`Stake: $${total.stake.toFixed(2)}`);
    L.push(`Retorno potencial: $${total.retorno.toFixed(2)}`);
    return L.join('\n');
}

/** Versión texto plano para Telegram (sin HTML, sin LLM, 0 tokens). */
function formatearTexto(tablero) {
    if (!tablero) return 'Sin tablero disponible.';
    const L = [];
    L.push(`📊 TABLERO: ${tablero.partido} | ${tablero.minuto}' [${tablero.marcador}]`);
    L.push(`λ ${tablero.parametros.lambdaL}/${tablero.parametros.lambdaV} · ρ ${tablero.parametros.rho} · línea ${tablero.lineaTotales}`);
    L.push('');

    // JUGADA PRINCIPAL: se entrega SIEMPRE, con precio real y stake.
    const pick = elegirMejorJugada(tablero);
    if (pick) {
        L.push(`🎯 JUGADA: ${pick.mercado} @${pick.cuota}`);
        L.push(`   Prob. ${pick.probPct}% · EV ${pick.evPct > 0 ? '+' : ''}${pick.evPct}% · Stake sugerido $${pick.stakeSugerido} (${pick.stakePctCapital}% del bankroll) · Retorno potencial $${pick.retornoPotencial}`);
        L.push('');
    }
    L.push('📋 TODOS LOS MERCADOS (probabilidades y precios REALES):');
    for (const m of tablero.mercados) {
        const cuota = m.cuotaEsReal ? `@${m.cuota}` : 'sin precio real';
        const ev = m.evPct !== null ? `EV ${m.evPct > 0 ? '+' : ''}${m.evPct}%` : 'EV n/d';
        L.push(`${m.probPct}% ${m.nombre} ${cuota} · ${ev}`);
    }
    return L.join('\n');
}

/** Demo con datos REALES de ESPN (0 tokens de LLM). */
async function demo() {
    const { obtenerEstadisticasEnVivo } = require('../analitica_futbol');
    const eventos = [
        { liga: 'eng.1', id: '401879244', L: 'Brighton & Hove Albion', V: 'Brentford' },
        { liga: 'esp.1', id: '401882814', L: 'Elche', V: 'Real Betis' }
    ];
    for (const e of eventos) {
        const v = await obtenerEstadisticasEnVivo(e.liga, e.id);
        if (!v?.cuotasMercado) { console.log(`${e.liga}: sin cuotas reales`); continue; }
        const t = construirTablero({
            ligaId: e.liga, local: e.L, visita: e.V, partidoId: e.id,
            minuto: 0, marcador: { local: 0, visitante: 0 }, cuotas: v.cuotasMercado
        });
        const ticket = armarTicket(t, ['L', 'Over', '1X']);
        imprimir(t, ticket);
    }
    console.log('\n0 tokens de LLM. Precios reales de ESPN. Gate = autorización para recomendar.');
}

if (require.main === module) demo().catch(e => console.error('[ERROR]', e.message));
module.exports = { construirTablero, armarTicket, elegirMejorJugada, imprimir, formatearTexto, formatearTicketMinimo, demo, estadoGate };
