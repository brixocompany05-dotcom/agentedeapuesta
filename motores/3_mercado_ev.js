/**
 * MOTOR 3: AUDITORÍA REAL MULTI-MERCADO, VALOR ESPERADO (+EV) & ALTA TASA DE ACIERTO
 * Compara la probabilidad real en cancha (Motor 1 + Motor 2) contra la línea de la casa de apuestas
 * (cuotas reales ESPN / DraftKings o línea teórica pre-partido con margen de casa).
 * Solo aprueba tickets no resueltos con alta probabilidad de acierto y cuota rentable (>= 1.45).
 */

const EQUIPOS_PRESTIGIO = new Set([
    "barcelona", "real madrid", "manchester city", "manchester united", "liverpool",
    "arsenal", "chelsea", "bayern", "psg", "paris saint-germain",
    "juventus", "inter", "milan", "atletico madrid", "borussia dortmund"
]);

function tienePrestigioPublico(nombre) {
    const n = (nombre || '').toLowerCase();
    return Array.from(EQUIPOS_PRESTIGIO).some(eq => n.includes(eq));
}

/**
 * Estima la cuota que ofrece la casa de apuestas cuando el feed solo entrega 1X2 principal:
 * La casa cotiza en base al modelo base (pre-partido + marcador + minuto) y comprime la cuota
 * de los equipos de prestigio público un 4%-6% adicional, aplicando su margen (overround ~5.5%).
 */
function estimarCuotaCasa(probMercadoBasePct, sesgoPublico = 1.0, cuotaExplicita = null) {
    if (cuotaExplicita && isFinite(cuotaExplicita) && cuotaExplicita > 1.04) {
        return +Number(cuotaExplicita).toFixed(2);
    }
    const pBase = Math.min(Math.max((Number(probMercadoBasePct) || 50) / 100, 0.03), 0.96);
    const margenCasa = 0.945; // 5.5% vig estándar
    const cuota = (1 / pBase) * margenCasa * sesgoPublico;
    return +Math.min(Math.max(cuota, 1.05), 25.0).toFixed(2);
}

function calcularMetricasMercado({ nombre, tipo, probRealPct, probBaseMercadoPct, cuotaRealCasa = null, sesgoPublico = 1.0, probPushPct = 0, esPreMatch = false }) {
    const pWin = Math.min(Math.max((Number(probRealPct) || 0) / 100, 0.01), 0.99);
    const pPush = Math.min(Math.max((Number(probPushPct) || 0) / 100, 0.0), 0.98 - pWin);
    const pLoss = Math.max(1 - pWin - pPush, 0.01);

    // ANTIMAQUILLAJE: solo una cuota REAL de casa permite calcular EV.
    // La cuota sintética (1/p)*0.945 se conserva únicamente como referencia
    // inerte para no romper el contrato de datos, pero JAMÁS genera valor,
    // edge, Kelly ni recomendación.
    const cuotaReal = cuotaRealCasa !== null && cuotaRealCasa !== undefined &&
        isFinite(Number(cuotaRealCasa)) && Number(cuotaRealCasa) > 1.04;
    const cuota = estimarCuotaCasa(probBaseMercadoPct, sesgoPublico, cuotaRealCasa);

    // Cuota justa real (considerando reembolso en caso de Push/DNB)
    const cuotaJusta = +(1 + (pLoss / Math.max(pWin, 0.01))).toFixed(2);

    // Valor Esperado exacto: EV = P(Ganar)*(Cuota - 1) - P(Perder)
    let ev = cuotaReal ? +(((pWin * (cuota - 1)) - pLoss) * 100).toFixed(2) : 0;
    if (!isFinite(ev)) ev = 0;

    // HONESTIDAD: "probabilidad de acierto" es P(ganar) sobre TODOS los
    // resultados, incluido el empate/push. Antes se excluía el push del
    // denominador, inflando p.ej. un 79,6% que en realidad era un empate.
    const probAciertoReal = +(pWin * 100).toFixed(1);
    const probNoPerder = +((pWin + pPush) * 100).toFixed(1);
    const probEfectivaAcierto = probAciertoReal;

    if (!cuotaReal) {
        return {
            nombre, tipo,
            probPct: probAciertoReal,
            probBrutaWinPct: probAciertoReal,
            probNoPerderPct: probNoPerder,
            probPushPct: +(pPush * 100).toFixed(1),
            cuotaJusta, cuotaEstimada: cuota, cuotaEsReal: false, esCuotaSintetica: true,
            evPct: 0, tieneValor: false, stakeKelly: 0,
            esCuotaMiseria: true, esRiesgoCalculado: false, scoreCalidad: -999,
            motivo: 'SIN CUOTA REAL: el EV no es calculable (antes se fabricaba la cuota con (1/p)*0.945)'
        };
    }

    // Criterio de Kelly con ajuste por Push
    const b = Math.max(cuota - 1, 0.01);
    let kelly = ((b * pWin) - pLoss) / b;
    if (kelly < 0 || !isFinite(kelly)) kelly = 0;
    const stakeKelly = +(kelly * 0.25 * 10).toFixed(1);

    const esCuotaMiseria = cuota < 1.25;
    let tieneValor = false;
    let scoreCalidad = -999;

    if (esPreMatch) {
        // En Pre-Partido: Maximizamos probabilidad de acierto y consistencia (1X, X2, DNB, Over/Under)
        const probAceptable = probEfectivaAcierto >= 54.0 && cuota >= 1.28 && cuota <= 3.80;
        if (!esCuotaMiseria && probAceptable) {
            tieneValor = true;
            // Puntuación asertiva: favorece la alta probabilidad de acertar el boleto
            scoreCalidad = +((probEfectivaAcierto * 1.5) + (cuota * 10) + (ev * 0.5)).toFixed(2);
        }
    } else {
        // En Vivo: Exige ineficiencia de mercado o probabilidad contundente
        const altaProbabilidad = probEfectivaAcierto >= 54.0 && cuota >= 1.28 && cuota <= 4.0;
        tieneValor = !esCuotaMiseria && altaProbabilidad && (ev >= 0.0 || probEfectivaAcierto >= 60.0);
        scoreCalidad = tieneValor ? +((probEfectivaAcierto * 0.8) + (ev * 1.2) + (cuota * 6)).toFixed(2) : -999;
    }

    return {
        nombre,
        tipo,
        probPct: probEfectivaAcierto,
        probBrutaWinPct: +(pWin * 100).toFixed(1),
        probPushPct: +(pPush * 100).toFixed(1),
        cuotaJusta,
        cuotaEstimada: cuota,
        cuotaEsReal: true,
        esCuotaSintetica: false,
        probNoPerderPct: probNoPerder,
        evPct: ev,
        tieneValor,
        stakeKelly: tieneValor ? Math.min(Math.max(stakeKelly, 0.5), 4.0) : 0,
        esCuotaMiseria,
        esRiesgoCalculado: tieneValor && probEfectivaAcierto >= 60,
        scoreCalidad
    };
}

function auditarMatrizCompleta({
    prediccion,
    fisica,
    cuotaMercadoLocal,
    cuotasMercado = null,
    minutoActual,
    marcadorActual,
    nombreLocal,
    nombreVisita
}) {
    const min = Number(minutoActual) || 0;
    const esPreMatch = min === 0;
    const marc = marcadorActual || { local: 0, visitante: 0 };
    const golesActuales = (Number(marc.local) || 0) + (Number(marc.visitante) || 0);
    const base = prediccion.mercadoBase || prediccion;

    // Sesgo público de casa de apuestas: los clubes gigantes pagan ~4% menos en el mercado
    const sesgoL = tienePrestigioPublico(nombreLocal) ? 0.96 : 1.02;
    const sesgoV = tienePrestigioPublico(nombreVisita) ? 0.96 : 1.02;

    // PRECIO REAL en CUALQUIER minuto (antes solo se usaba si min<=10 y 0-0).
    // Los mercados SIN precio real NO se evalúan: nunca se fabrica una cuota
    // sintética ni se usa la LÍNEA de goles como si fuera un precio.
    const num = v => (Number.isFinite(Number(v)) && Number(v) > 1.01) ? Number(v) : null;
    const cExpL = num(cuotasMercado?.cuotaDecimalLocal) || num(cuotaMercadoLocal);
    const cExpV = num(cuotasMercado?.cuotaDecimalVisita);
    const cExpE = num(cuotasMercado?.cuotaDecimalEmpate);
    const cO25  = num(cuotasMercado?.cuotaDecimalOver25);
    const cU25  = num(cuotasMercado?.cuotaDecimalUnder25);
    const cO35  = num(cuotasMercado?.cuotaDecimalOver35);
    const cU35  = num(cuotasMercado?.cuotaDecimalUnder35);
    const lineaTotales = cuotasMercado?.lineaTotales ?? null;
    const c1X   = num(cuotasMercado?.cuotaDecimal1X);
    const cX2   = num(cuotasMercado?.cuotaDecimalX2);
    const cDNBL = num(cuotasMercado?.cuotaDecimalDnbLocal);
    const cDNBV = num(cuotasMercado?.cuotaDecimalDnbVisita);

    const mercados = [
        // 1. Ganador Directo 1X2
        calcularMetricasMercado({
            nombre: `${nombreLocal} (Ganador Directo 1X2)`,
            tipo: "1X2",
            probRealPct: prediccion.probLocal,
            probBaseMercadoPct: base.probLocal,
            cuotaRealCasa: cExpL,
            sesgoPublico: sesgoL,
            esPreMatch
        }),
        calcularMetricasMercado({
            nombre: `${nombreVisita} (Ganador Directo 1X2)`,
            tipo: "1X2",
            probRealPct: prediccion.probVisita,
            probBaseMercadoPct: base.probVisita,
            cuotaRealCasa: cExpV,
            sesgoPublico: sesgoV,
            esPreMatch
        }),
        calcularMetricasMercado({
            nombre: `Empate (1X2)`,
            tipo: "1X2",
            probRealPct: prediccion.probEmpate,
            probBaseMercadoPct: base.probEmpate,
            cuotaRealCasa: cExpE,
            sesgoPublico: 1.0,
            esPreMatch
        }),

        // 2. Doble Oportunidad (Gana con Victoria o Empate)
        calcularMetricasMercado({
            nombre: `${nombreLocal} o Empate (Doble Oportunidad 1X)`,
            tipo: "DOBLE_OPORTUNIDAD",
            probRealPct: prediccion.prob1X,
            probBaseMercadoPct: base.prob1X,
            cuotaRealCasa: c1X,
            sesgoPublico: sesgoL,
            esPreMatch
        }),
        calcularMetricasMercado({
            nombre: `${nombreVisita} o Empate (Doble Oportunidad X2)`,
            tipo: "DOBLE_OPORTUNIDAD",
            probRealPct: prediccion.probX2,
            probBaseMercadoPct: base.probX2,
            cuotaRealCasa: cX2,
            sesgoPublico: sesgoV,
            esPreMatch
        }),

        // 3. Empate No Apuesta (DNB - Reembolso en caso de empate)
        calcularMetricasMercado({
            nombre: `${nombreLocal} (Apuesta Sin Empate - DNB)`,
            tipo: "DNB",
            probRealPct: prediccion.probLocal,
            probBaseMercadoPct: base.probDnbLocal,
            probPushPct: prediccion.probEmpate,
            cuotaRealCasa: cDNBL,
            sesgoPublico: sesgoL,
            esPreMatch
        }),
        calcularMetricasMercado({
            nombre: `${nombreVisita} (Apuesta Sin Empate - DNB)`,
            tipo: "DNB",
            probRealPct: prediccion.probVisita,
            probBaseMercadoPct: base.probDnbVisita,
            probPushPct: prediccion.probEmpate,
            cuotaRealCasa: cDNBV,
            sesgoPublico: sesgoV,
            esPreMatch
        })
    ];

    // 4. Mercados de Goles Dinámicos
    // El precio de Over/Under viene con su LÍNEA REAL (2.5 o 3.5 segun el
    // evento). Solo se evalúa el mercado cuya probabilidad corresponde a ESA
    // línea. Nunca se etiqueta un precio de 3.5 como "Over 2.5".
    if (esPreMatch) {
        const push = (nombre, prob, probBase, cuota, sesgo = 1.0) => mercados.push(
            calcularMetricasMercado({
                nombre, tipo: "TOTALES",
                probRealPct: prob, probBaseMercadoPct: probBase,
                cuotaRealCasa: cuota, sesgoPublico: sesgo, esPreMatch
            })
        );
        if (cO25) push(`Más de 2.5 Goles`, prediccion.probOver25, base.probOver25, cO25);
        if (cU25) push(`Menos de 2.5 Goles`, prediccion.probUnder25 ?? (100 - prediccion.probOver25), base.probUnder25 ?? (100 - base.probOver25), cU25);
        if (cO35) push(`Más de 3.5 Goles`, prediccion.probOver35, base.probOver35, cO35);
        if (cU35) push(`Menos de 3.5 Goles`, prediccion.probUnder35 ?? (100 - prediccion.probOver35), base.probUnder35 ?? (100 - base.probOver35), cU35);
        mercados.push(
            calcularMetricasMercado({
                nombre: `Más de 1.5 Goles`, tipo: "TOTALES",
                probRealPct: prediccion.probOver15, probBaseMercadoPct: base.probOver15,
                cuotaRealCasa: null,   // ESPN no cotiza esta línea
                sesgoPublico: 0.99, esPreMatch
            }),
            calcularMetricasMercado({
                nombre: `Ambos Equipos Anotan (BTTS - Sí)`, tipo: "BTTS",
                probRealPct: prediccion.probBtts, probBaseMercadoPct: base.probBtts,
                cuotaRealCasa: null,   // ESPN no cotiza BTTS
                sesgoPublico: 0.99, esPreMatch
            })
        );
        if (!cO25 && !cO35 && !cU25 && !cU35) {
            mercados.push(calcularMetricasMercado({
                nombre: `Totales (línea ${lineaTotales ?? 'desconocida'}) sin precio real`,
                tipo: "TOTALES", probRealPct: prediccion.probOver25,
                probBaseMercadoPct: base.probOver25, cuotaRealCasa: null, esPreMatch
            }));
        }
    } else {
        const lineaGolInmediata = golesActuales + 0.5;
        const lineaGolSiguiente = golesActuales + 1.5;
        mercados.push(
            calcularMetricasMercado({
                nombre: `Más de ${lineaGolInmediata} Goles`,
                tipo: "TOTALES",
                probRealPct: prediccion.probAlMenosUnGolMas,
                probBaseMercadoPct: base.probAlMenosUnGolMas,
                cuotaRealCasa: null,   // línea dinámica sin precio real
                sesgoPublico: 0.99,
                esPreMatch
            }),
            calcularMetricasMercado({
                nombre: `Menos de ${lineaGolInmediata} Goles`,
                tipo: "TOTALES",
                probRealPct: prediccion.probSinMasGoles,
                probBaseMercadoPct: base.probSinMasGoles,
                cuotaRealCasa: null,
                sesgoPublico: 1.01,
                esPreMatch
            }),
            calcularMetricasMercado({
                nombre: `Más de ${lineaGolSiguiente} Goles`,
                tipo: "TOTALES",
                probRealPct: prediccion.probAlMenosDosGolesMas,
                probBaseMercadoPct: base.probAlMenosDosGolesMas,
                cuotaRealCasa: null,
                sesgoPublico: 1.0,
                esPreMatch
            })
        );
        if (Number(marc.local || 0) === 0 || Number(marc.visitante || 0) === 0) {
            mercados.push(
                calcularMetricasMercado({
                    nombre: `Ambos Equipos Anotan (BTTS - Sí)`,
                    tipo: "BTTS",
                    probRealPct: prediccion.probBtts,
                    probBaseMercadoPct: base.probBtts,
                    cuotaRealCasa: null,   // ESPN no cotiza BTTS
                    sesgoPublico: 0.99,
                    esPreMatch
                })
            );
        }
    }

    // HONESTIDAD CRÍTICA: ESPN entrega la línea apertura/cierre/actual, NO un
    // tick in-play por minuto. Comparar una probabilidad EN VIVO (min>0) contra
    // un precio PRE-PARTIDO produce un EV artificialmente enorme (ej. +54%).
    // Se etiqueta cada mercado y se bloquea cualquier señal in-play con precio
    // no verificado hasta que se MIDA un cambio de precio entre snapshots.
    const precioEnVivoVerificado = cuotasMercado?.esPrecioEnVivoVerificado === true;
    const advertenciaPrecio = (min > 0 && !precioEnVivoVerificado)
        ? 'EV calculado con precio de apertura/cierre (NO en-vivo). No es una señal in-play válida.'
        : null;
    if (min > 0 && !precioEnVivoVerificado) {
        for (const m of mercados) { m.precioEsPreMatch = true; m.evNoValidoInPlay = true; }
    }

    // Ordenar TODOS los mercados por calidad compuesta: máxima probabilidad de ganar y mejor balance de cuota
    mercados.sort((a, b) => b.scoreCalidad - a.scoreCalidad);

    // Solo mercados con valor real (EV >= 0 y cumpliendo los filtros de probabilidad/cuota)
    const mercadosConValor = mercados.filter(m =>
        m.tieneValor === true && m.evPct >= 0 && !m.evNoValidoInPlay);
    const mejorJugada = mercadosConValor.length > 0 ? mercadosConValor[0] : null;

    return {
        mercados,
        mercadosConValor,
        mejorJugada,
        ventanaCondicional: null,
        tieneAlternativaViable: !!mejorJugada,
        probAciertoMejorJugada: mejorJugada ? mejorJugada.probPct : 0.0,
        evPct: mejorJugada ? mejorJugada.evPct : 0.0,
        tieneValor: !!mejorJugada,
        stakeKelly: mejorJugada ? mejorJugada.stakeKelly : 0.0,
        precioEnVivoVerificado,
        advertenciaPrecio,
        proveedorPrecios: cuotasMercado?.proveedor || null,
        capturadoEnPrecios: cuotasMercado?.capturadoEn || null,
        cuotaMercado: mejorJugada ? mejorJugada.cuotaEstimada : 0.0,
        cuotaJusta: mejorJugada ? mejorJugada.cuotaJusta : 0.0,
        esCuotaMiseria: mejorJugada ? !!mejorJugada.esCuotaMiseria : true,
        esRiesgoCalculado: !!mejorJugada,
        diagnostico: mejorJugada
            ? `🎯 JUGADA ÓPTIMA: ${mejorJugada.nombre} (Acierto: ${mejorJugada.probPct}% | Cuota: @${mejorJugada.cuotaEstimada})`
            : "SIN VALOR: No hay jugada con ventaja matemática real."
    };
}

module.exports = {
    auditarMatrizCompleta
};
