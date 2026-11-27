'use strict';

/**
 * MODELO MATEMÁTICO EN VIVO (DIXON-COLES, TELEMETRÍA Y RIESGO)
 * ============================================================
 * Estima lambdas base (MLE + forma + cuotas + tabla/H2H), proyecta la matriz
 * Dixon-Coles de goles restantes en vivo, calibra previas y evalúa cuotas/riesgo.
 */

const U = require('../util');
const PARAM = require('../parametros');
const ODDS = require('../odds_feed');
const { norm, tokensEquipo, calcularH2HDesdeFormas } = require('./espn_cliente');

let CONOCIMIENTO = null;
try { CONOCIMIENTO = require('../conocimiento_vivo'); } catch (e) { /* opcional */ }
let MEMORIA_CASOS = null;
try { MEMORIA_CASOS = require('../memoria_casos'); } catch (e) { /* opcional */ }
let CALIBRADOR_VIVO = null;
try { CALIBRADOR_VIVO = require('../calibrador_vivo'); } catch (e) { /* opcional */ }

const DIV_POR_LIGA = {
    'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1',
    'mex.1': 'MEX', 'bra.1': 'BRA', 'arg.1': 'ARG', 'usa.1': 'USA',
    'ned.1': 'N1', 'por.1': 'P1', 'eng.2': 'E1', 'bel.1': 'B1', 'tur.1': 'T1', 'sco.1': 'SC0'
};

const ALIAS_MLE_EQUIPOS = new Map([
    ['sporting cp', 'Sp Lisbon'],
    ['sporting lisbon', 'Sp Lisbon'],
    ['sporting braga', 'Sp Braga'],
    ['braga', 'Sp Braga'],
    ['vitoria sc', 'Guimaraes'],
    ['vitoria guimaraes', 'Guimaraes'],
    ['atletico mineiro', 'Atletico-MG'],
    ['atletico mg', 'Atletico-MG'],
    ['athletico paranaense', 'Athletico-PR'],
    ['athletico pr', 'Athletico-PR'],
    ['botafogo', 'Botafogo RJ'],
    ['flamengo', 'Flamengo RJ'],
    ['vasco da gama', 'Vasco'],
    ['psv', 'PSV Eindhoven'],
    ['psv eindhoven', 'PSV Eindhoven'],
    ['az', 'AZ Alkmaar'],
    ['az alkmaar', 'AZ Alkmaar'],
    ['fortuna sittard', 'For Sittard'],
    ['union saint gilloise', 'St. Gilloise'],
    ['saint gilloise', 'St. Gilloise'],
    ['union sg', 'St. Gilloise'],
    ['sint truiden', 'St Truiden'],
    ['saint truiden', 'St Truiden'],
    ['oh leuven', 'Oud-Heverlee Leuven'],
    ['adana demirspor', 'Ad. Demirspor'],
    ['istanbul basaksehir', 'Buyuksehir'],
    ['fatih karagumruk', 'Karagumruk'],
    ['america', 'Club America'],
    ['club america', 'Club America'],
    ['guadalajara', 'Guadalajara Chivas'],
    ['chivas guadalajara', 'Guadalajara Chivas'],
    ['pumas unam', 'UNAM Pumas'],
    ['unam pumas', 'UNAM Pumas'],
    ['leon', 'Club Leon'],
    ['club leon', 'Club Leon'],
    ['tijuana', 'Club Tijuana'],
    ['atletico de san luis', 'Atl. San Luis'],
    ['atletico san luis', 'Atl. San Luis'],
    ['inter miami cf', 'Inter Miami'],
    ['new york city fc', 'New York City'],
    ['los angeles fc', 'Los Angeles FC'],
    ['atlanta united', 'Atlanta Utd'],
    ['seattle sounders fc', 'Seattle Sounders'],
    ['st johnstone', 'St Johnstone'],
    ['st mirren', 'St Mirren'],
    ['borussia monchengladbach', "M'gladbach"],
    ['borussia m gladbach', "M'gladbach"],
    ['monchengladbach', "M'gladbach"],
    ['caykur rizespor', 'Rizespor'],
    ['st pauli', 'St Pauli'],
    ['fc st pauli', 'St Pauli']
]);

const STOPWORDS_MLE = new Set(['fc', 'cf', 'sc', 'ac', 'cd', 'sd', 'ud', 'ca', 'rc', 'club', 'de', 'del', 'la', 'el', 'los', 'las']);
const TOKENS_IDENTIDAD_ESTRICTA = new Set(['city', 'united', 'utd', 'rovers', 'wanderers', 'athletic', 'albion', 'palace', 'red', 'bulls', 'mineiro', 'paranaense', 'goianiense']);

function tokensMLE(nombre) {
    return norm(nombre).split(' ').filter(w => w.length >= 2 && !STOPWORDS_MLE.has(w));
}

function emparejarMLE(nombre, att, def) {
    const objetivo = norm(nombre);
    if (!objetivo) return null;
    const nombres = new Set([...Object.keys(att || {}), ...Object.keys(def || {})]);
    for (const n of nombres) if (norm(n) === objetivo) return n;

    const aliasObjetivo = ALIAS_MLE_EQUIPOS.get(objetivo);
    if (aliasObjetivo) {
        const aliasNorm = norm(aliasObjetivo);
        for (const n of nombres) if (norm(n) === aliasNorm) return n;
    }

    const tokO = new Set(tokensMLE(nombre));
    if (!tokO.size) return null;

    let mejor = null;
    let mejorScore = 0;
    let segundoScore = 0;
    for (const n of nombres) {
        const tokN = new Set(tokensMLE(n));
        if (!tokN.size) continue;

        // Bloquear colisión de identidades opuestas (ej. New York City vs New York Red Bulls, Dundee vs Dundee United)
        let conflictoIdentidad = false;
        for (const idTok of TOKENS_IDENTIDAD_ESTRICTA) {
            if (tokO.has(idTok) !== tokN.has(idTok)) {
                conflictoIdentidad = true;
                break;
            }
        }
        if (conflictoIdentidad) continue;

        let inter = 0;
        for (const t of tokO) if (tokN.has(t)) inter++;
        const dice = (2 * inter) / (tokO.size + tokN.size);
        // Subconjunto limpio de 1 solo token distintivo (ej. Rizespor dentro de Caykur Rizespor, Twente dentro de FC Twente)
        const subconjuntoUnico = (inter === 1 && Math.min(tokO.size, tokN.size) === 1 && Math.max(tokO.size, tokN.size) === 2)
            ? 0.72
            : 0;
        const score = Math.max(dice, subconjuntoUnico);
        if (score > mejorScore) {
            segundoScore = mejorScore;
            mejorScore = score;
            mejor = n;
        } else if (score > segundoScore) {
            segundoScore = score;
        }
    }
    if (mejorScore >= 0.70 && (mejorScore - segundoScore) >= 0.05) return mejor;
    return null;
}

/**
 * Resuelve la fracción de reparto de ataque (share in [0.15, 0.85]) para que la
 * matriz Dixon-Coles reproduzca la relación P(L)/P(V) implícita del mercado real.
 */
function shareDesdeCuotasMercado(cuotas, lambdaTotal, rho) {
    if (!cuotas || !(cuotas.H > 1.01 && cuotas.D > 1.01 && cuotas.A > 1.01)) return null;
    const invH = 1 / cuotas.H, invD = 1 / cuotas.D, invA = 1 / cuotas.A;
    const sum = invH + invD + invA;
    if (!(sum > 0)) return null;
    const pHmkt = invH / sum;
    const pAmkt = invA / sum;
    const targetRatio = pHmkt / Math.max(pHmkt + pAmkt, 1e-6);

    let lo = 0.08, hi = 0.92;
    for (let it = 0; it < 14; it++) {
        const mid = (lo + hi) / 2;
        const dc = U.matrizDixonColes(lambdaTotal * mid, lambdaTotal * (1 - mid), rho, 6);
        const pL = dc.p?.[0] ?? 0;
        const pV = dc.p?.[2] ?? 0;
        const r = pL / Math.max(pL + pV, 1e-6);
        if (r < targetRatio) lo = mid;
        else hi = mid;
    }
    const share = (lo + hi) / 2;
    return {
        lambdaMktL: U.clamp(lambdaTotal * share, 0.25, 3.6),
        lambdaMktV: U.clamp(lambdaTotal * (1 - share), 0.25, 3.6)
    };
}

/**
 * Estima lambdas base pre-partido combinando:
 *  - MLE histórico (cuando la liga está entre las 5 entrenadas)
 *  - Forma real reciente en ESPN con shrinkage fuerte
 *  - Ancla de mercado real (cuotas pre-partido ESPN) cuando exista, para no inflar
 *    equipos chicos que golean rivales débiles (ej: St. Martin vs El Salvador).
 */
function estimarFuerzaBase({ ligaId, local, visita, formaL, formaV, cuotas = null, tabla = null, xgL = null, xgV = null }) {
    const entrenado = PARAM.leerEntrenado();
    const div = DIV_POR_LIGA[ligaId] || ligaId;
    const ligaMLE = entrenado?.ligas?.[div] || null;
    const ligasTodas = Object.values(entrenado?.ligas || {}).filter(Boolean);

    const muGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.mu, Math.log(1.28)))) : Math.log(1.28);
    const homeGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.home, 0.14))) : 0.14;
    const rhoGlobal = ligasTodas.length ? U.media(ligasTodas.map(l => U.finito(l.rho, -0.04))) : -0.04;

    const mu = ligaMLE ? U.finito(ligaMLE.mu, muGlobal) : muGlobal;
    const home = ligaMLE ? U.finito(ligaMLE.home, homeGlobal) : homeGlobal;
    const rho = ligaMLE ? U.finito(ligaMLE.rho, rhoGlobal) : rhoGlobal;
    const mediaBaseGol = Math.exp(mu);

    let attL = 0, defL = 0, attV = 0, defV = 0;
    let usaMLE = false;

    if (ligaMLE) {
        const lc = emparejarMLE(local, ligaMLE.att, ligaMLE.def);
        const vc = emparejarMLE(visita, ligaMLE.att, ligaMLE.def);
        if (lc && vc) {
            attL = U.finito(ligaMLE.att[lc], 0);
            defL = U.finito(ligaMLE.def[lc], 0);
            attV = U.finito(ligaMLE.att[vc], 0);
            defV = U.finito(ligaMLE.def[vc], 0);
            usaMLE = true;
        }
    }

    // Shrinkage + Winsorizing sobre forma reciente + Split específico Local (Casa) vs Visitante (Fuera)
    const ajusteForma = (f, esLocal = true) => {
        if (!f || !f.pj) return { att: 0, def: 0, peso: 0 };
        const w = f.pj / (f.pj + 8);
        let gfRaw = Number(f.gfMedio) || mediaBaseGol;
        let gcRaw = Number(f.gcMedio) || mediaBaseGol;
        if (esLocal && (f.pjCasa || 0) >= 3 && Number.isFinite(f.gfCasa) && Number.isFinite(f.gcCasa)) {
            const wSplit = (f.pjCasa || 0) >= 4 ? 0.50 : 0.35;
            gfRaw = (1 - wSplit) * gfRaw + wSplit * Number(f.gfCasa);
            gcRaw = (1 - wSplit) * gcRaw + wSplit * Number(f.gcCasa);
        } else if (!esLocal && (f.pjFuera || 0) >= 3 && Number.isFinite(f.gfFuera) && Number.isFinite(f.gcFuera)) {
            const wSplit = (f.pjFuera || 0) >= 4 ? 0.50 : 0.35;
            gfRaw = (1 - wSplit) * gfRaw + wSplit * Number(f.gfFuera);
            gcRaw = (1 - wSplit) * gcRaw + wSplit * Number(f.gcFuera);
        }
        let gfEf = (f.pj >= 4 && gfRaw > 2.6) ? 2.6 + (gfRaw - 2.6) * 0.45 : gfRaw;
        const gcEf = (f.pj >= 4 && gcRaw > 2.6) ? 2.6 + (gcRaw - 2.6) * 0.45 : gcRaw;
        // Ajuste continuo por consistencia real de anotación (evita inflar ataques que se van en blanco)
        const anoteSplit = esLocal ? f.splitCasa?.tasaAnote : f.splitFuera?.tasaAnote;
        const tasaAnoteEf = Number.isFinite(anoteSplit) ? anoteSplit : f.tasaAnote;
        if ((f.pj || 0) >= 6 && Number.isFinite(tasaAnoteEf) && tasaAnoteEf < 0.50) {
            gfEf *= U.clamp(0.84 + 0.32 * tasaAnoteEf, 0.84, 1.0);
        }
        const att = w * Math.log(Math.max(gfEf, 0.35) / mediaBaseGol);
        const def = w * Math.log(mediaBaseGol / Math.max(gcEf, 0.35));
        return { att: U.clamp(att, -0.45, 0.45), def: U.clamp(def, -0.45, 0.45), peso: w };
    };

    const fL = ajusteForma(formaL, true);
    const fV = ajusteForma(formaV, false);

    if (usaMLE) {
        attL = 0.70 * attL + 0.30 * fL.att;
        defL = 0.70 * defL + 0.30 * fL.def;
        attV = 0.70 * attV + 0.30 * fV.att;
        defV = 0.70 * defV + 0.30 * fV.def;
    } else {
        attL = fL.att;
        defL = fL.def;
        attV = fV.att;
        defV = fV.def;
    }

    // Mezcla de xG histórico real (tiros al arco/fuera + atajadas/goles GK en ESPN roster, $0):
    // corrige rachas de goles infladas por suerte o ataques reprimidos antes de que el marcador lo refleje.
    let usaXGHistorico = false;
    const aplicarXGHistorico = (xg, attActual, defActual) => {
        if (!xg || (xg.pj || 0) < 3) return { att: attActual, def: defActual };
        const wXG = (xg.pj / (xg.pj + 5)) * 0.42;
        let attOut = attActual;
        let defOut = defActual;
        if (Number.isFinite(xg.xGF) && xg.xGF > 0.25) {
            const attXG = U.clamp(Math.log(Math.max(xg.xGF, 0.35) / mediaBaseGol), -0.45, 0.45);
            attOut = (1 - wXG) * attActual + wXG * attXG;
            usaXGHistorico = true;
        }
        if (Number.isFinite(xg.xGA) && xg.xGA > 0.25) {
            const defXG = U.clamp(Math.log(mediaBaseGol / Math.max(xg.xGA, 0.35)), -0.45, 0.45);
            defOut = (1 - wXG) * defActual + wXG * defXG;
            usaXGHistorico = true;
        }
        return { att: attOut, def: defOut };
    };
    const rXgL = aplicarXGHistorico(xgL, attL, defL);
    const rXgV = aplicarXGHistorico(xgV, attV, defV);
    attL = rXgL.att; defL = rXgL.def;
    attV = rXgV.att; defV = rXgV.def;

    // Ajuste por Fuerza de Tabla / Rival (Strength of Schedule cuando hay clasificación o PPG de temporada completa)
    const rankL = Number(tabla?.local?.rank);
    const rankV = Number(tabla?.visita?.rank);
    if (Number.isFinite(rankL) && Number.isFinite(rankV) && rankL > 0 && rankV > 0) {
        const deltaTabla = U.clamp((rankV - rankL) / 30, -0.14, 0.14);
        attL += 0.55 * deltaTabla;
        defL += 0.45 * deltaTabla;
        attV -= 0.55 * deltaTabla;
        defV -= 0.45 * deltaTabla;
    } else if ((formaL?.pjTemporada || 0) >= 5 && (formaV?.pjTemporada || 0) >= 5 && Number.isFinite(formaL?.ppgTemporada) && Number.isFinite(formaV?.ppgTemporada)) {
        const deltaTemp = U.clamp(
            (formaL.ppgTemporada - formaV.ppgTemporada) / 14 +
            ((formaL.dgMedioTemporada || 0) - (formaV.dgMedioTemporada || 0)) / 24,
            -0.12, 0.12
        );
        attL += 0.55 * deltaTemp;
        defL += 0.45 * deltaTemp;
        attV -= 0.55 * deltaTemp;
        defV -= 0.45 * deltaTemp;
    }

    const h2h = calcularH2HDesdeFormas(formaL, formaV, null, null, local, visita);
    if (h2h.total >= 1 && h2h.victoriasL !== h2h.victoriasV) {
        const deltaH2H = U.clamp(((h2h.victoriasL - h2h.victoriasV) / (h2h.total + 2)) * 0.08, -0.05, 0.05);
        attL += 0.5 * deltaH2H;
        defL += 0.5 * deltaH2H;
        attV -= 0.5 * deltaH2H;
        defV -= 0.5 * deltaH2H;
    }

    let lambdaBaseL = U.clamp(Math.exp(mu + home + attL - defV), usaMLE ? 0.38 : 0.55, usaMLE ? 3.4 : 2.55);
    let lambdaBaseV = U.clamp(Math.exp(mu + attV - defL), usaMLE ? 0.38 : 0.55, usaMLE ? 3.4 : 2.55);

    const lambdaTotal = U.clamp(lambdaBaseL + lambdaBaseV, 1.85, 3.85);
    const mkt = shareDesdeCuotasMercado(cuotas, lambdaTotal, rho);
    if (mkt) {
        // Evita copiar ciegamente cuotas trampa cuando hay base fundamental real (MLE + xG histórico + forma)
        const esMegaFav = (cuotas?.H > 1.01 && cuotas.H <= 1.35) || (cuotas?.A > 1.01 && cuotas.A <= 1.35);
        const tieneForma = (formaL?.pj || 0) >= 6 && (formaV?.pj || 0) >= 6;
        let wMkt = esMegaFav ? 0.84 : 0.72;
        if (usaMLE && usaXGHistorico) wMkt = esMegaFav ? 0.48 : 0.40;
        else if (usaMLE || usaXGHistorico) wMkt = esMegaFav ? 0.56 : 0.46;
        else if (tieneForma) wMkt = esMegaFav ? 0.68 : 0.56;
        lambdaBaseL = U.clamp((1 - wMkt) * lambdaBaseL + wMkt * mkt.lambdaMktL, 0.25, 3.6);
        lambdaBaseV = U.clamp((1 - wMkt) * lambdaBaseV + wMkt * mkt.lambdaMktV, 0.25, 3.6);
    }

    const partes = [];
    if (usaMLE) partes.push('MLE histórico');
    if (usaXGHistorico) partes.push('xG histórico ESPN');
    if (mkt) partes.push('cuotas reales ESPN');
    if (formaL?.pj || formaV?.pj) partes.push(`forma ESPN (${formaL?.pj || 0} PJ vs ${formaV?.pj || 0} PJ)`);
    if (!partes.length) partes.push('prior neutral (sin histórico reciente)');

    return {
        lambdaBaseL: +lambdaBaseL.toFixed(3),
        lambdaBaseV: +lambdaBaseV.toFixed(3),
        rho: +rho.toFixed(4),
        origenFuerza: partes.join(' + ')
    };
}

/**
 * Núcleo matemático determinista EN VIVO:
 * Actualiza lambdas con telemetría real y calcula la distribución exacta
 * de goles restantes mediante matriz Dixon-Coles.
 */
function calcularEstadoEnVivo(ctx) {
    const min = U.clamp(Number(ctx.minuto) || 0, 0, 99);
    const g0L = Number(ctx.golesLocal) || 0;
    const g0V = Number(ctx.golesVisita) || 0;
    const sL = ctx.statsL || {};
    const sV = ctx.statsV || {};

    const sotL = Number(sL.shotsOnTarget) || 0;
    const sotV = Number(sV.shotsOnTarget) || 0;
    const shotsL = Number(sL.totalShots) || 0;
    const shotsV = Number(sV.totalShots) || 0;
    const corL = Number(sL.wonCorners) || 0;
    const corV = Number(sV.wonCorners) || 0;
    const posL = U.finito(sL.possessionPct, 50);
    const posV = U.finito(sV.possessionPct, 50);
    const savesL = Number(sL.saves) || 0;
    const savesV = Number(sV.saves) || 0;
    const rojasL = Number(ctx.rojasLocal ?? sL.redCards) || 0;
    const rojasV = Number(ctx.rojasVisita ?? sV.redCards) || 0;
    const ycL = Number(sL.yellowCards) || 0;
    const ycV = Number(sV.yellowCards) || 0;
    const blkL = Number(sL.blockedShots) || 0;
    const blkV = Number(sV.blockedShots) || 0;
    const clrL = Number(sL.effectiveClearance) || 0;
    const clrV = Number(sV.effectiveClearance) || 0;
    const acrL = Number(sL.accurateCrosses) || 0;
    const crsL = Number(sL.totalCrosses) || 0;
    const acrV = Number(sV.accurateCrosses) || 0;
    const crsV = Number(sV.totalCrosses) || 0;
    const pasAccL = Number(sL.accuratePasses) || 0;
    const pasTotL = Number(sL.totalPasses) || 0;
    const pasAccV = Number(sV.accuratePasses) || 0;
    const pasTotV = Number(sV.totalPasses) || 0;

    // Pesos calibrados walk-forward (si validadoWalkForward === true; si no, defaults base seguros)
    const pesosCal = (!process.env.NODE_TEST_CONTEXT && CALIBRADOR_VIVO && typeof CALIBRADOR_VIVO.obtenerPesosActivos === 'function')
        ? CALIBRADOR_VIVO.obtenerPesosActivos()
        : { pesoSot: 0.19, pesoNoArco: 0.05, pesoCorner: 0.035, kPrior: 0.45, factorRitmoGlobal: 1.0, factoresLiga: {} };
    const wSot = Number(pesosCal.pesoSot) || 0.19;
    const wNoArco = Number(pesosCal.pesoNoArco) || 0.05;
    const wCor = Number(pesosCal.pesoCorner) || 0.035;
    const kPriorCal = Number(pesosCal.kPrior) || 0.45;
    const fGlobalCal = Number(pesosCal.factorRitmoGlobal) || 1.0;
    const fLigaCal = (ctx.ligaId && pesosCal.factoresLiga?.[ctx.ligaId]) ? Number(pesosCal.factoresLiga[ctx.ligaId]) : 1.0;

    // Proxy de peligro real en cancha: descuenta parcialmente tiros bloqueados por la defensa rival
    // y, cuando hay comentario ESPN disponible, integra calidad real (ocasiones claras / área / palos vs tiros lejanos).
    const noArcoL = Math.max(shotsL - sotL, 0);
    const noArcoV = Math.max(shotsV - sotV, 0);
    const blkContraL = Math.min(blkV, noArcoL);
    const blkContraV = Math.min(blkL, noArcoV);
    const xgBoxL = wSot * sotL + wNoArco * Math.max(noArcoL - blkContraL, 0) + 0.02 * blkContraL + wCor * corL;
    const xgBoxV = wSot * sotV + wNoArco * Math.max(noArcoV - blkContraV, 0) + 0.02 * blkContraV + wCor * corV;

    const numReal = v => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) ? Number(v) : null;
    const insideL = numReal(sL.shotsInsideBox);
    const insideV = numReal(sV.shotsInsideBox);
    const outsideL = numReal(sL.shotsOutsideBox);
    const outsideV = numReal(sV.shotsOutsideBox);
    const xgRealL = numReal(sL.expectedGoals);
    const xgRealV = numReal(sV.expectedGoals);
    const usaXGReal = Boolean(xgRealL !== null && xgRealV !== null);

    const cv = ctx.contextoVivo || null;
    const remComL = Number(cv?.rematesParsedL) || 0;
    const remComV = Number(cv?.rematesParsedV) || 0;
    const xgShotL = (cv && cv.tieneComentario && Number.isFinite(Number(cv.xgShotL))) ? Number(cv.xgShotL) : null;
    const xgShotV = (cv && cv.tieneComentario && Number.isFinite(Number(cv.xgShotV))) ? Number(cv.xgShotV) : null;
    const usaXGComentario = Boolean(!usaXGReal && xgShotL !== null && xgShotV !== null && (remComL + remComV) >= 3);

    // Si no vino shotsInsideBox externo pero ESPN commentary ya clasificó remates de zona, promoverlo a $0
    const areaComL = (Number(cv?.ocasionClaraL) || 0) + (Number(cv?.tirosAreaL) || 0);
    const areaComV = (Number(cv?.ocasionClaraV) || 0) + (Number(cv?.tirosAreaV) || 0);
    const fueraComL = Number(cv?.tirosFueraAreaL) || 0;
    const fueraComV = Number(cv?.tirosFueraAreaV) || 0;
    const tieneZonaCom = Boolean(cv && cv.tieneComentario && (areaComL + areaComV + fueraComL + fueraComV) >= 2);
    const insideEffL = insideL !== null ? insideL : (tieneZonaCom ? areaComL : null);
    const insideEffV = insideV !== null ? insideV : (tieneZonaCom ? areaComV : null);
    const outsideEffL = outsideL !== null ? outsideL : (tieneZonaCom ? fueraComL : null);
    const outsideEffV = outsideV !== null ? outsideV : (tieneZonaCom ? fueraComV : null);

    let xgVivoL = +xgBoxL.toFixed(2);
    let xgVivoV = +xgBoxV.toFixed(2);
    if (usaXGReal) {
        // xG real explícito domina el cálculo (78% real + 22% volumen/córners)
        xgVivoL = +(0.78 * xgRealL + 0.22 * xgBoxL).toFixed(2);
        xgVivoV = +(0.78 * xgRealV + 0.22 * xgBoxV).toFixed(2);
    } else if (usaXGComentario) {
        // xG tiro-a-tiro desde el minuto a minuto crudo de ESPN (zona exacta + cabeza + bloqueo + contraataque + palo)
        xgVivoL = +(0.68 * xgShotL + 0.32 * xgBoxL).toFixed(2);
        xgVivoV = +(0.68 * xgShotV + 0.32 * xgBoxV).toFixed(2);
    } else if (insideEffL !== null && insideEffV !== null) {
        // Sin xG pero con tiros dentro vs fuera del área: calidad de zona real
        const xgAreaL = 0.14 * insideEffL + 0.03 * Math.max(outsideEffL || 0, 0) + 0.08 * sotL + wCor * corL;
        const xgAreaV = 0.14 * insideEffV + 0.03 * Math.max(outsideEffV || 0, 0) + 0.08 * sotV + wCor * corV;
        xgVivoL = +(0.65 * xgAreaL + 0.35 * xgBoxL).toFixed(2);
        xgVivoV = +(0.65 * xgAreaV + 0.35 * xgBoxV).toFixed(2);
    } else if (cv && cv.tieneComentario) {
        const remParsedL = (cv.ocasionClaraL || 0) + (cv.tirosAreaL || 0) + (cv.tirosFueraAreaL || 0);
        const remParsedV = (cv.ocasionClaraV || 0) + (cv.tirosAreaV || 0) + (cv.tirosFueraAreaV || 0);
        if (remParsedL >= 2) {
            const xgComL = 0.34 * (cv.ocasionClaraL || 0) + 0.14 * (cv.tirosAreaL || 0) + 0.03 * (cv.tirosFueraAreaL || 0) + wCor * corL;
            xgVivoL = +(0.50 * xgBoxL + 0.50 * xgComL).toFixed(2);
        }
        if (remParsedV >= 2) {
            const xgComV = 0.34 * (cv.ocasionClaraV || 0) + 0.14 * (cv.tirosAreaV || 0) + 0.03 * (cv.tirosFueraAreaV || 0) + wCor * corV;
            xgVivoV = +(0.50 * xgBoxV + 0.50 * xgComV).toFixed(2);
        }
    }

    const fracJugada = U.clamp(min / 90, 0.12, 1.0);
    const xgEspL = Math.max(ctx.lambdaBaseL * fracJugada, 0.18);
    const xgEspV = Math.max(ctx.lambdaBaseV * fracJugada, 0.18);

    // Prior bayesiano (kPrior calibrado o 0.45 xG) y rampa gradual: evita castigar a la mitad
    // a un equipo por tener 0 tiros en los primeros 14-20 minutos de partido.
    let multL = 1.0;
    let multV = 1.0;
    if (ctx.telemetriaDisponible && min >= 10) {
        const kPrior = kPriorCal;
        const pesoCancha = min < 20 ? 0.10 : U.clamp((min - 10) / 65, 0.10, 0.65);
        const ratioL = U.clamp((xgVivoL + kPrior) / (xgEspL + kPrior), 0.58, 1.65);
        const ratioV = U.clamp((xgVivoV + kPrior) / (xgEspV + kPrior), 0.58, 1.65);
        multL = (1 - pesoCancha) + pesoCancha * ratioL;
        multV = (1 - pesoCancha) + pesoCancha * ratioV;
    }
    // Realidad en tiempo real desde la 1ra consulta (aunque aún no haya delta previo en BD):
    // integra xG reciente de últimos 10 min y consistencia real de gol cuando un equipo sigue en 0 goles
    if (cv?.tieneComentario && Number(cv.eventosRec10Total) >= 2 && Number.isFinite(Number(cv.peligroRec10XGL)) && Number.isFinite(Number(cv.peligroRec10XGV))) {
        const xg10L = Number(cv.peligroRec10XGL);
        const xg10V = Number(cv.peligroRec10XGV);
        if (xg10L >= 0.28 && xg10L > xg10V * 1.4) multL *= U.clamp(1 + 0.14 * xg10L, 1.0, 1.10);
        if (xg10V >= 0.28 && xg10V > xg10L * 1.4) multV *= U.clamp(1 + 0.14 * xg10V, 1.0, 1.10);
    }
    if (min >= 48) {
        const anoteCasaL = ctx.formaL?.splitCasa?.pj >= 4 ? ctx.formaL.splitCasa.tasaAnote : ctx.formaL?.tasaAnote;
        const anoteFueraV = ctx.formaV?.splitFuera?.pj >= 4 ? ctx.formaV.splitFuera.tasaAnote : ctx.formaV?.tasaAnote;
        if (g0L === 0 && (ctx.formaL?.pj || 0) >= 6 && Number.isFinite(anoteCasaL) && anoteCasaL < 0.45 && sotL < 3) {
            multL *= U.clamp(0.80 + 0.40 * anoteCasaL, 0.80, 0.98);
        }
        if (g0V === 0 && (ctx.formaV?.pj || 0) >= 6 && Number.isFinite(anoteFueraV) && anoteFueraV < 0.45 && sotV < 3) {
            multV *= U.clamp(0.80 + 0.40 * anoteFueraV, 0.80, 0.98);
        }
    }

    const posesionEsterilL = ctx.telemetriaDisponible && min >= 28 && posL >= 62 && sotL <= 1;
    const posesionEsterilV = ctx.telemetriaDisponible && min >= 28 && posV >= 62 && sotV <= 1;
    if (posesionEsterilL) multL *= 0.80;
    if (posesionEsterilV) multV *= 0.80;

    // Muro defensivo rival: muchos despejes / bloqueos / intercepciones+entradas concediendo casi nada al arco
    const intL = Number(sL.interceptions) || 0;
    const intV = Number(sV.interceptions) || 0;
    const tklL = Number(sL.effectiveTackles) || 0;
    const tklV = Number(sV.effectiveTackles) || 0;
    const offL = Number(sL.offsides) || 0;
    const offV = Number(sV.offsides) || 0;
    const totPassL = pasTotL;
    const totPassV = pasTotV;
    const passPctL = Number.isFinite(Number(sL.passPct)) && Number(sL.passPct) > 0
        ? (Number(sL.passPct) > 1 ? Number(sL.passPct) / 100 : Number(sL.passPct))
        : (totPassL > 0 ? pasAccL / totPassL : null);
    const passPctV = Number.isFinite(Number(sV.passPct)) && Number(sV.passPct) > 0
        ? (Number(sV.passPct) > 1 ? Number(sV.passPct) / 100 : Number(sV.passPct))
        : (totPassV > 0 ? pasAccV / totPassV : null);
    const longL = Number(sL.totalLongBalls) || 0;
    const longV = Number(sV.totalLongBalls) || 0;

    const sinOcasionClaraL = !cv || !cv.tieneComentario || (Number(cv.ocasionClaraL) || 0) === 0;
    const sinOcasionClaraV = !cv || !cv.tieneComentario || (Number(cv.ocasionClaraV) || 0) === 0;
    const muroDefensivoContraL = ctx.telemetriaDisponible && min >= 30 && (
        (clrV >= 14 && sotL <= 2) ||
        (clrV >= 18 && sotL <= 3 && sinOcasionClaraL) ||
        (blkV >= 5 && clrV >= 6 && sotL <= 2 && shotsL >= 7) ||
        ((intV + tklV) >= 18 && clrV >= 10 && sotL <= 2 && (insideEffL === null || insideEffL <= 2))
    );
    const muroDefensivoContraV = ctx.telemetriaDisponible && min >= 30 && (
        (clrL >= 14 && sotV <= 2) ||
        (clrL >= 18 && sotV <= 3 && sinOcasionClaraV) ||
        (blkL >= 5 && clrL >= 6 && sotV <= 2 && shotsV >= 7) ||
        ((intL + tklL) >= 18 && clrL >= 10 && sotV <= 2 && (insideEffV === null || insideEffV <= 2))
    );
    if (muroDefensivoContraL) multL *= 0.85;
    if (muroDefensivoContraV) multV *= 0.85;

    // Señales finas del boxscore crudo de ESPN (acotadas para afilar sin sobreajustar):
    // - Arquero rival heroico (saves >= 5 + xG alto): asedio real que suele romperse
    // - Rupturas a la espalda (offsides >= 4 con remates al arco): amenaza vertical activa
    // - Pelotazo impreciso (passPct < 0.70 + >=35 balones largos sin entrar al área): ataque desordenado
    if (ctx.telemetriaDisponible && min >= 25) {
        if (savesV >= 5 && xgVivoL >= 1.15 && !posesionEsterilL) multL *= 1.05;
        if (savesL >= 5 && xgVivoV >= 1.15 && !posesionEsterilV) multV *= 1.05;
        if (offL >= 4 && sotL >= 3) multL *= 1.04;
        if (offV >= 4 && sotV >= 3) multV *= 1.04;
        if (totPassL >= 150 && passPctL !== null && passPctL < 0.70 && longL >= 35 && (insideEffL !== null && insideEffL <= 1)) multL *= 0.95;
        if (totPassV >= 150 && passPctV !== null && passPctV < 0.70 && longV >= 35 && (insideEffV !== null && insideEffV <= 1)) multV *= 0.95;
    }

    // Volumen falso de tiros lejanos/bloqueados sin puntería real al arco (exime si hay >= 3 llegadas reales dentro del área)
    const tirosSinPunteriaL = Boolean(ctx.telemetriaDisponible && shotsL >= 6 && sotL <= 2 && (sotL / Math.max(shotsL, 1)) < 0.28 && (blkV + (shotsL - sotL)) >= 5 && (insideEffL === null || insideEffL <= 2));
    const tirosSinPunteriaV = Boolean(ctx.telemetriaDisponible && shotsV >= 6 && sotV <= 2 && (sotV / Math.max(shotsV, 1)) < 0.28 && (blkL + (shotsV - sotV)) >= 5 && (insideEffV === null || insideEffV <= 2));
    if (tirosSinPunteriaL && g0L <= g0V) multL *= 0.88;
    if (tirosSinPunteriaV && g0V <= g0L) multV *= 0.88;

    if (rojasL > rojasV) {
        const d = rojasL - rojasV;
        multL *= Math.pow(0.62, d);
        multV *= Math.pow(1.35, d);
    } else if (rojasV > rojasL) {
        const d = rojasV - rojasL;
        multV *= Math.pow(0.62, d);
        multL *= Math.pow(1.35, d);
    }

    // Rotación fuerte confirmada en alineaciones (>= 5 cambios vs último XI), ahora aplicada también EN VIVO
    const al = ctx.alineaciones || null;
    if (al && al.disponible) {
        const wRot = min <= 45 ? 1.0 : U.clamp((85 - min) / 40, 0.25, 1.0);
        if (al.rotacionFuerteL && !al.rotacionFuerteV) multL *= (1 - 0.10 * wRot);
        else if (al.rotacionFuerteV && !al.rotacionFuerteL) multV *= (1 - 0.10 * wRot);
    }

    // Incidencias reales en cancha: lesión/salida de portero, lesión de atacante, dirección táctica de cambios y presión reciente 10'
    const balanceCambiosL = Number(cv?.balanceCambiosL) || 0;
    const balanceCambiosV = Number(cv?.balanceCambiosV) || 0;
    const presionRec10L = Number(cv?.presionRec10L) || 0;
    const presionRec10V = Number(cv?.presionRec10V) || 0;
    const sharePresionRec10L = Number.isFinite(Number(cv?.sharePresionRec10L)) ? Number(cv.sharePresionRec10L) : 0.5;
    const eventosRec10Total = Number(cv?.eventosRec10Total) || 0;

    if (cv && cv.disponible) {
        if (cv.porteroSalioL || cv.lesionPorteroL) multV *= 1.12;
        if (cv.porteroSalioV || cv.lesionPorteroV) multL *= 1.12;
        if (cv.lesionAtacanteL || cv.lesionTempranaL) multL *= 0.94;
        if (cv.lesionAtacanteV || cv.lesionTempranaV) multV *= 0.94;

        // Dirección táctica de cambios: meter delanteros por defensas sube ataque y abre atrás; meter defensas cierra
        if (balanceCambiosL !== 0) {
            multL *= U.clamp(1 + 0.035 * balanceCambiosL, 0.91, 1.10);
            multV *= U.clamp(1 + 0.015 * balanceCambiosL, 0.95, 1.05);
        }
        if (balanceCambiosV !== 0) {
            multV *= U.clamp(1 + 0.035 * balanceCambiosV, 0.91, 1.10);
            multL *= U.clamp(1 + 0.015 * balanceCambiosV, 0.95, 1.05);
        }

        // Presión relativa de los últimos 10 min (proporción real vs rival, nunca conteo aislado)
        if (eventosRec10Total >= 3) {
            const factorRecL = U.clamp(0.84 + 0.32 * sharePresionRec10L, 0.86, 1.14);
            const factorRecV = U.clamp(0.84 + 0.32 * (1 - sharePresionRec10L), 0.86, 1.14);
            multL *= factorRecL;
            multV *= factorRecV;
        }
    }

    // Desgaste defensivo continuo (amarillas + despejes altos + centros rivales en tramo final)
    const desgasteDefL = ctx.telemetriaDisponible && min >= 55
        ? U.clamp((ycL / 4) * 0.45 + (clrL / 22) * 0.35 + (crsV / 18) * 0.20, 0, 1)
        : 0;
    const desgasteDefV = ctx.telemetriaDisponible && min >= 55
        ? U.clamp((ycV / 4) * 0.45 + (clrV / 22) * 0.35 + (crsL / 18) * 0.20, 0, 1)
        : 0;
    if (desgasteDefL >= 0.65) multV *= (1 + 0.08 * (desgasteDefL - 0.50));
    if (desgasteDefV >= 0.65) multL *= (1 + 0.08 * (desgasteDefV - 0.50));

    // Fatiga real por calendario (días de descanso y congestión en 14 días, con mayor efecto en 2do tiempo)
    const fatL = Boolean(ctx.formaL?.fatigado || (Number.isFinite(Number(ctx.formaL?.diasDescanso)) && Number(ctx.formaL.diasDescanso) <= 3.3) || (Number(ctx.formaL?.partidos14d) >= 4));
    const fatV = Boolean(ctx.formaV?.fatigado || (Number.isFinite(Number(ctx.formaV?.diasDescanso)) && Number(ctx.formaV.diasDescanso) <= 3.3) || (Number(ctx.formaV?.partidos14d) >= 4));
    const descL = Boolean(Number.isFinite(Number(ctx.formaL?.diasDescanso)) && Number(ctx.formaL.diasDescanso) >= 5.5 && (Number(ctx.formaL?.partidos14d) || 0) <= 2);
    const descV = Boolean(Number.isFinite(Number(ctx.formaV?.diasDescanso)) && Number(ctx.formaV.diasDescanso) >= 5.5 && (Number(ctx.formaV?.partidos14d) || 0) <= 2);
    if (min >= 50) {
        const wFat = U.clamp((min - 45) / 45, 0.15, 1.0);
        if (fatL && descV) {
            multL *= (1 - 0.06 * wFat);
            multV *= (1 + 0.04 * wFat);
        } else if (fatV && descL) {
            multV *= (1 - 0.06 * wFat);
            multL *= (1 + 0.04 * wFat);
        }
    }

    // Contexto de eliminatoria ida/vuelta: si la serie global ya está decidida, baja la urgencia ofensiva
    const elim = ctx.eliminatoria || null;
    if (elim && elim.ventajaGlobalDecidida) {
        multL *= 0.88;
        multV *= 0.88;
    }

    // Ataques peligrosos de 5DollarFootballAPI (cuando no hay xG real ni comentario por zonas)
    const dAttL = Number(sL.dangerousAttacks) || 0;
    const dAttV = Number(sV.dangerousAttacks) || 0;
    if (ctx.telemetriaDisponible && !usaXGReal && !usaXGComentario && min >= 20 && (dAttL + dAttV) >= 24) {
        if (dAttL >= Math.max(18, dAttV * 1.6)) {
            multL *= 1.07;
            multV *= 0.94;
        } else if (dAttV >= Math.max(18, dAttL * 1.6)) {
            multV *= 1.07;
            multL *= 0.94;
        }
    }

    // Momentum reciente (deltas de últimos ~8-20 min, no estadísticas viejas del 1er tiempo)
    const delta = ctx.delta;
    if (delta && delta.disponible && delta.deltaMin >= 6) {
        const dSotL = delta.deltaSotL || 0;
        const dSotV = delta.deltaSotV || 0;
        if (dSotL >= 2 && dSotV === 0) multL *= 1.09;
        if (dSotV >= 2 && dSotL === 0) multV *= 1.09;
        if (dSotL === 0 && delta.deltaMin >= 14 && dSotV >= 2) multL *= 0.90;
        if (dSotV === 0 && delta.deltaMin >= 14 && dSotL >= 2) multV *= 0.90;
    }

    // CAPA 1: Matriz de Estado del Partido (Game-State Markov / Efecto Guion)
    // Distingue el 1-0 donde el favorito va abajo y empuja (partido roto) vs el 1-0 donde el perdedor no reacciona (ventaja congelada).
    const diffGoles = g0L - g0V;
    const lamBaseRefL = Number(ctx.lambdaBaseL) || 1.35;
    const lamBaseRefV = Number(ctx.lambdaBaseV) || 1.15;
    let guionMarkov = 'NEUTRO';
    if (ctx.telemetriaDisponible && min >= 24 && Math.abs(diffGoles) === 1 && rojasL === rojasV) {
        const maxShotsPasivo = Math.max(4, Math.floor(min / 11));
        if (diffGoles === -1 && lamBaseRefL >= lamBaseRefV * 1.22 && (sotL >= sotV + 1 || shotsL >= shotsV + 3 || presionRec10L > presionRec10V)) {
            multL *= 1.10;
            multV *= 1.04;
            guionMarkov = 'FAVORITO_REMONTANDO';
        } else if (diffGoles === 1 && lamBaseRefV >= lamBaseRefL * 1.22 && (sotV >= sotL + 1 || shotsV >= shotsL + 3 || presionRec10V > presionRec10L)) {
            multV *= 1.10;
            multL *= 1.04;
            guionMarkov = 'FAVORITO_REMONTANDO';
        } else if (min >= 30 && diffGoles === 1 && sotV <= 1 && shotsV <= 3 && (sotL + sotV) <= 4 && shotsL <= 6 && (delta?.deltaSotV || 0) === 0 && presionRec10V <= 2) {
            multL *= 0.88;
            multV *= 0.84;
            guionMarkov = 'VENTAJA_CONGELADA';
        } else if (min >= 30 && diffGoles === -1 && sotL <= 1 && shotsL <= 3 && (sotL + sotV) <= 4 && shotsV <= 6 && (delta?.deltaSotL || 0) === 0 && presionRec10L <= 2) {
            multV *= 0.88;
            multL *= 0.84;
            guionMarkov = 'VENTAJA_CONGELADA';
        }
    }

    // CAPA 2: Proceso de Hawkes (Intensidad Auto-Excitada por Ráfagas de Peligro + xG real últimos 10 min)
    const dSotHawkesL = Number(delta?.deltaSotL) || 0;
    const dSotHawkesV = Number(delta?.deltaSotV) || 0;
    const dCorHawkesL = Number(delta?.deltaCornersL) || 0;
    const dCorHawkesV = Number(delta?.deltaCornersV) || 0;
    const palosOcL = (Number(cv?.palosL) || 0) + (Number(cv?.ocasionClaraL) || 0);
    const palosOcV = (Number(cv?.palosV) || 0) + (Number(cv?.ocasionClaraV) || 0);
    const peligroRec10XGL = (cv && cv.tieneComentario && Number.isFinite(Number(cv.peligroRec10XGL))) ? Number(cv.peligroRec10XGL) : null;
    const peligroRec10XGV = (cv && cv.tieneComentario && Number.isFinite(Number(cv.peligroRec10XGV))) ? Number(cv.peligroRec10XGV) : null;
    const velSotL = min >= 10 ? (sotL / min) * 18 : 0;
    const velSotV = min >= 10 ? (sotV / min) * 18 : 0;
    const hawkesL = ctx.telemetriaDisponible
        ? +U.clamp(0.30 * dSotHawkesL + 0.10 * dCorHawkesL + 0.025 * Math.max(0, presionRec10L - 2) + 0.85 * (peligroRec10XGL || 0) + 0.25 * palosOcL + 0.18 * Math.max(0, velSotL - 1.0), 0, 1.5).toFixed(3)
        : 0;
    const hawkesV = ctx.telemetriaDisponible
        ? +U.clamp(0.30 * dSotHawkesV + 0.10 * dCorHawkesV + 0.025 * Math.max(0, presionRec10V - 2) + 0.85 * (peligroRec10XGV || 0) + 0.25 * palosOcV + 0.18 * Math.max(0, velSotV - 1.0), 0, 1.5).toFixed(3)
        : 0;
    const hawkesTotal = +(hawkesL + hawkesV).toFixed(3);
    if (hawkesL >= 0.60 && hawkesL >= hawkesV + 0.25) {
        multL *= U.clamp(1 + 0.08 * (hawkesL - 0.45), 1.0, 1.09);
    } else if (hawkesV >= 0.60 && hawkesV >= hawkesL + 0.25) {
        multV *= U.clamp(1 + 0.08 * (hawkesV - 0.45), 1.0, 1.09);
    }

    const aplicarCalVivo = Boolean(ctx.telemetriaDisponible && min >= 10);
    const fRitmoVivo = aplicarCalVivo ? (fGlobalCal * fLigaCal) : 1.0;
    const lambdaVivoL = U.clamp(ctx.lambdaBaseL * multL * fRitmoVivo, 0.20, 4.2);
    const lambdaVivoV = U.clamp(ctx.lambdaBaseV * multV * fRitmoVivo, 0.20, 4.2);

    // CAPA 3: Curva de Supervivencia de Weibull para el Tramo Final (65'-90'+)
    // En partidos cerrados (|gL-gV| <= 1) con volumen ofensivo vivo, la tasa de gol tardío + descuento no cae linealmente a cero.
    const remLineal = ctx.esTiempoAnadido
        ? 0.04
        : U.clamp((90 - min) / 90, 0.03, 1.0);
    const partidoAbiertoTardio = !ctx.esTiempoAnadido && min >= 65 && Math.abs(diffGoles) <= 1 && (
        (sotL + sotV) >= 4 || (g0L + g0V) >= 2 || hawkesTotal >= 0.45 || eventosRec10Total >= 3
    );
    const factorWeibullTardio = partidoAbiertoTardio
        ? +(1 + U.clamp(Math.pow((min - 65) / 25, 1.35) * 0.18, 0, 0.18)).toFixed(4)
        : 1.0;
    const rem = partidoAbiertoTardio
        ? U.clamp(remLineal * factorWeibullTardio, 0.03, 0.28)
        : remLineal;

    const lambdaRemL = U.clamp(lambdaVivoL * rem, 0.02, 4.0);
    const lambdaRemV = U.clamp(lambdaVivoV * rem, 0.02, 4.0);

    const MAX_G = 10;
    const pmfL = [Math.exp(-lambdaRemL)];
    const pmfV = [Math.exp(-lambdaRemV)];
    for (let k = 1; k <= MAX_G; k++) {
        pmfL.push(pmfL[k - 1] * lambdaRemL / k);
        pmfV.push(pmfV[k - 1] * lambdaRemV / k);
    }

    let pL = 0, pE = 0, pV = 0, pSinMasGoles = 0, masa = 0;
    let pOver15 = 0, pOver25 = 0, pOver35 = 0, pBtts = 0;
    let topI = 0, topJ = 0, topP = -1;

    const distRaw = [];
    for (let i = 0; i <= MAX_G; i++) {
        for (let j = 0; j <= MAX_G; j++) {
            const fL = g0L + i;
            const fV = g0V + j;
            // La corrección Dixon-Coles debe usar los lambdas de la distribución
            // que se está modelando (goles RESTANTES), no los del partido completo.
            const tau = Math.max(U.tauDC(fL, fV, lambdaRemL, lambdaRemV, ctx.rho), 0.05);
            const p = Math.max(pmfL[i] * pmfV[j] * tau, 0);
            masa += p;
            distRaw.push([fL, fV, p]);
            if (fL > fV) pL += p;
            else if (fL === fV) pE += p;
            else pV += p;
            if (i === 0 && j === 0) pSinMasGoles += p;
            if (fL + fV > 1.5) pOver15 += p;
            if (fL + fV > 2.5) pOver25 += p;
            if (fL + fV > 3.5) pOver35 += p;
            if (fL >= 1 && fV >= 1) pBtts += p;
            if (p > topP) { topP = p; topI = i; topJ = j; }
        }
    }

    const d = Math.max(masa, 1e-9);
    const distribucionMarcadores = distRaw.map(([fL, fV, p]) => [fL, fV, p / d]);
    let nL = pL / d, nE = pE / d, nV = pV / d;
    let nSinGol = pSinMasGoles / d;
    let nAlMenosUnGol = 1 - nSinGol;

    // Anclaje ligero a Live Odds reales cuando ESPN entrega mercado en vivo
    const impLive = ctx.cuotasLive ? ODDS.probImplicitaMercado(ctx.cuotasLive) : null;
    if (impLive && impLive.pH && impLive.pD && impLive.pA) {
        nL = 0.72 * nL + 0.28 * impLive.pH;
        nE = 0.72 * nE + 0.28 * impLive.pD;
        nV = 0.72 * nV + 0.28 * impLive.pA;
    }
    if (impLive && Number.isFinite(impLive.pOver) && Number.isFinite(ctx.cuotasLive?.lineaTotales) && Math.abs(ctx.cuotasLive.lineaTotales - (g0L + g0V + 0.5)) < 0.05) {
        nAlMenosUnGol = U.clamp(0.70 * nAlMenosUnGol + 0.30 * impLive.pOver, 0.02, 0.98);
        nSinGol = 1 - nAlMenosUnGol;
    }

    // Si el modelo walk-forward ya acumuló muestra real y pasó validación out-of-sample, mezclar
    if (!process.env.NODE_TEST_CONTEXT && MEMORIA_CASOS && ctx.telemetriaDisponible && min >= 10) {
        const rL = Number(ctx.tabla?.local?.rank), rV = Number(ctx.tabla?.visita?.rank);
        const rankDiff = (Number.isFinite(rL) && Number.isFinite(rV) && rL > 0 && rV > 0) ? (rV - rL) : 0;
        const gfL = Number(ctx.formaL?.gfMedio), gfV = Number(ctx.formaV?.gfMedio);
        const formGfDiff = (Number.isFinite(gfL) && Number.isFinite(gfV)) ? (gfL - gfV) : 0;
        const mlInput = {
            minuto: min,
            goles_l: g0L, goles_v: g0V,
            sot_l: sotL, sot_v: sotV,
            shots_l: shotsL, shots_v: shotsV,
            pos_l: posL, pos_v: posV,
            cor_l: corL, cor_v: corV,
            clr_l: clrL, clr_v: clrV,
            blk_l: blkL, blk_v: blkV,
            delta_sot_l: delta?.deltaSotL || 0,
            delta_sot_v: delta?.deltaSotV || 0,
            rojas_l: rojasL, rojas_v: rojasV,
            lambda_vivo_l: lambdaVivoL, lambda_vivo_v: lambdaVivoV,
            pre_h: ctx.cuotasPre?.H || null,
            pre_d: ctx.cuotasPre?.D || null,
            pre_a: ctx.cuotasPre?.A || null,
            live_h: ctx.cuotasLive?.H || null,
            live_d: ctx.cuotasLive?.D || null,
            live_a: ctx.cuotasLive?.A || null,
            rank_diff: rankDiff,
            form_gf_diff: formGfDiff,
            cambios_of_l: balanceCambiosL,
            cambios_of_v: balanceCambiosV,
            presion_rec10_l: presionRec10L,
            presion_rec10_v: presionRec10V,
            xg_l: usaXGReal ? xgRealL : (usaXGComentario ? xgShotL : xgVivoL),
            xg_v: usaXGReal ? xgRealV : (usaXGComentario ? xgShotV : xgVivoV),
            inside_box_l: insideEffL !== null ? insideEffL : (cv?.tirosAreaL || 0),
            inside_box_v: insideEffV !== null ? insideEffV : (cv?.tirosAreaV || 0),
            es_xg_real: usaXGReal ? 1 : 0
        };
        const pML = MEMORIA_CASOS.predecirProbGolAdicionalML(mlInput);
        if (Number.isFinite(pML)) {
            nAlMenosUnGol = U.clamp(0.65 * nAlMenosUnGol + 0.35 * pML, 0.02, 0.98);
            nSinGol = 1 - nAlMenosUnGol;
        }
        const pML1X2 = MEMORIA_CASOS.predecir1X2ML ? MEMORIA_CASOS.predecir1X2ML(mlInput) : null;
        if (Array.isArray(pML1X2) && pML1X2.length === 3) {
            nL = 0.78 * nL + 0.22 * pML1X2[0];
            nE = 0.78 * nE + 0.22 * pML1X2[1];
            nV = 0.78 * nV + 0.22 * pML1X2[2];
            const suma1X2 = nL + nE + nV;
            if (suma1X2 > 0) { nL /= suma1X2; nE /= suma1X2; nV /= suma1X2; }
        }
    }
    const shareL = lambdaVivoL / Math.max(lambdaVivoL + lambdaVivoV, 1e-6);

    const pesos = CONOCIMIENTO ? CONOCIMIENTO.cargarConocimiento().pesosAprendidos : { pesoSot: 4.0, pesoShots: 1.6, pesoCorners: 2.2 };
    const pesoPeligroL = sotL * (pesos.pesoSot || 4.0) + shotsL * (pesos.pesoShots || 1.6) + corL * (pesos.pesoCorners || 2.2) + savesV * 1.5;
    const pesoPeligroV = sotV * (pesos.pesoSot || 4.0) + shotsV * (pesos.pesoShots || 1.6) + corV * (pesos.pesoCorners || 2.2) + savesL * 1.5;
    const totPeligro = Math.max(pesoPeligroL + pesoPeligroV, 1);

    const mercadoLive = impLive ? {
        ...impLive,
        proveedor: ctx.cuotasLive.proveedor,
        cuotaH: ctx.cuotasLive.H,
        cuotaD: ctx.cuotasLive.D,
        cuotaA: ctx.cuotasLive.A,
        cuotaOver: ctx.cuotasLive.Over,
        cuotaUnder: ctx.cuotasLive.Under
    } : null;

    return {
        minuto: min,
        esTiempoAnadido: !!ctx.esTiempoAnadido,
        golesActuales: g0L + g0V,
        lambdaVivoL: +lambdaVivoL.toFixed(3),
        lambdaVivoV: +lambdaVivoV.toFixed(3),
        lambdaRemL: +lambdaRemL.toFixed(3),
        lambdaRemV: +lambdaRemV.toFixed(3),
        xgVivoL,
        xgVivoV,
        xgRealL,
        xgRealV,
        usaXGReal,
        xgShotL,
        xgShotV,
        usaXGComentario,
        shotsInsideBoxL: insideEffL,
        shotsInsideBoxV: insideEffV,
        shotsOutsideBoxL: outsideEffL,
        shotsOutsideBoxV: outsideEffV,
        balanceCambiosL,
        balanceCambiosV,
        presionRec10L,
        presionRec10V,
        peligroRec10XGL,
        peligroRec10XGV,
        eventosRec10Total,
        sharePresionRec10L,
        desgasteDefL: +desgasteDefL.toFixed(3),
        desgasteDefV: +desgasteDefV.toFixed(3),
        guionMarkov,
        hawkesL,
        hawkesV,
        hawkesTotal,
        factorWeibullTardio,
        sotL, sotV, shotsL, shotsV, corL, corV, posL, posV, savesL, savesV,
        rojasL, rojasV, ycL, ycV, blkL, blkV, clrL, clrV,
        acrL, crsL, acrV, crsV, pasAccL, pasTotL, pasAccV, pasTotV,
        posesionEsterilL,
        posesionEsterilV,
        muroDefensivoContraL,
        muroDefensivoContraV,
        tirosSinPunteriaL,
        tirosSinPunteriaV,
        mercadoLive,
        tiltLocal: +((pesoPeligroL / totPeligro) * 100).toFixed(1),
        tiltVisita: +((pesoPeligroV / totPeligro) * 100).toFixed(1),
        probs: {
            L: nL, E: nE, V: nV,
            '1X': nL + nE,
            X2: nV + nE,
            dnbL: nL / Math.max(nL + nV, 1e-6),
            dnbV: nV / Math.max(nL + nV, 1e-6),
            alMenosUnGolMas: nAlMenosUnGol,
            sinMasGoles: nSinGol,
            proxGolL: nAlMenosUnGol * shareL,
            proxGolV: nAlMenosUnGol * (1 - shareL),
            over15: pOver15 / d,
            under15: 1 - pOver15 / d,
            over25: pOver25 / d,
            under25: 1 - pOver25 / d,
            over35: pOver35 / d,
            under35: 1 - pOver35 / d,
            btts: pBtts / d
        },
        ht: (() => {
            if (min >= 45 || ctx.esTiempoAnadido) return null;
            const remHT = (min === 0 && !ctx.telemetriaDisponible)
                ? 0.41
                : Math.max((45 - min) / 90, 0.02);
            const lamHL = U.clamp(lambdaVivoL * remHT, 0.01, 2.2);
            const lamHV = U.clamp(lambdaVivoV * remHT, 0.01, 2.2);
            const pmHL = [Math.exp(-lamHL)], pmHV = [Math.exp(-lamHV)];
            for (let k = 1; k <= 5; k++) {
                pmHL.push(pmHL[k - 1] * lamHL / k);
                pmHV.push(pmHV[k - 1] * lamHV / k);
            }
            let hL = 0, hE = 0, hV = 0, h00 = 0, hMasa = 0, bI = 0, bJ = 0, bP = -1;
            for (let i = 0; i <= 5; i++) {
                for (let j = 0; j <= 5; j++) {
                    const pHT = pmHL[i] * pmHV[j];
                    hMasa += pHT;
                    const sL = g0L + i, sV = g0V + j;
                    if (sL > sV) hL += pHT;
                    else if (sL === sV) hE += pHT;
                    else hV += pHT;
                    if (i === 0 && j === 0) h00 += pHT;
                    if (pHT > bP) { bP = pHT; bI = i; bJ = j; }
                }
            }
            const hd = Math.max(hMasa, 1e-9);
            const pGolAntesDescanso = +(1 - h00 / hd).toFixed(4);
            let marHT = `${g0L + bI}-${g0V + bJ}`;
            if (pGolAntesDescanso >= 0.56 && marHT === `${g0L}-${g0V}`) {
                marHT = lamHL >= lamHV ? `${g0L + 1}-${g0V}` : `${g0L}-${g0V + 1}`;
            }
            return {
                pL: +(hL / hd).toFixed(4),
                pE: +(hE / hd).toFixed(4),
                pV: +(hV / hd).toFixed(4),
                pGolAntesDescanso,
                marcadorHT: marHT
            };
        })(),
        marcadorMasProbable: `${g0L + topI}-${g0V + topJ}`,
        distribucionMarcadores
    };
}

function obtenerDistribucionEstado(estado) {
    if (Array.isArray(estado?.distribucionMarcadores) && estado.distribucionMarcadores.length) {
        return estado.distribucionMarcadores;
    }
    const lamL = U.clamp(U.finito(estado?.lambdaRemL ?? estado?.lambdaVivoL ?? estado?.lambdaBaseL, 1.30), 0.02, 4.5);
    const lamV = U.clamp(U.finito(estado?.lambdaRemV ?? estado?.lambdaVivoV ?? estado?.lambdaBaseV, 1.05), 0.02, 4.5);
    const MAX_G = 9;
    const pmL = [Math.exp(-lamL)], pmV = [Math.exp(-lamV)];
    for (let k = 1; k <= MAX_G; k++) {
        pmL.push(pmL[k - 1] * lamL / k);
        pmV.push(pmV[k - 1] * lamV / k);
    }
    const raw = [];
    let suma = 0;
    for (let i = 0; i <= MAX_G; i++) {
        for (let j = 0; j <= MAX_G; j++) {
            const p = pmL[i] * pmV[j];
            suma += p;
            raw.push([i, j, p]);
        }
    }
    const d = Math.max(suma, 1e-9);
    return raw.map(([i, j, p]) => [i, j, p / d]);
}

function descomponerCuarto(linea) {
    const l = Number(linea);
    if (!Number.isFinite(l)) return [];
    const frac = Math.abs(l - Math.round(l * 2) / 2);
    if (frac > 0.05) return [+(l - 0.25).toFixed(2), +(l + 0.25).toFixed(2)];
    return [+l.toFixed(2)];
}

/**
 * Evalúa Hándicap Asiático (entero, medio o cuarto: -0.25, 0, +0.5, -0.75, etc.)
 * sobre marcador final (`lado = 'L' | 'V'`, `lineaLocal` siempre respecto al local).
 */
function evaluarHandicapAsiatico(estado, lado = 'L', lineaLocal = 0, cuota = null) {
    const dist = obtenerDistribucionEstado(estado);
    const lin = Number(lineaLocal);
    if (!Number.isFinite(lin)) return null;
    const h = String(lado).toUpperCase() === 'V' ? -lin : lin;
    const subLineas = descomponerCuarto(h);
    const esVisita = String(lado).toUpperCase() === 'V';

    let pWinTotal = 0, pPushTotal = 0, pLossTotal = 0;
    for (const sl of subLineas) {
        let pw = 0, pp = 0, pl = 0;
        for (const [fL, fV, p] of dist) {
            const diff = esVisita ? ((fV - fL) + sl) : ((fL - fV) + sl);
            if (diff > 0.01) pw += p;
            else if (Math.abs(diff) <= 0.01) pp += p;
            else pl += p;
        }
        pWinTotal += pw / subLineas.length;
        pPushTotal += pp / subLineas.length;
        pLossTotal += pl / subLineas.length;
    }

    const probNoLose = U.clamp(pWinTotal + 0.5 * pPushTotal, 0, 1);
    const probWinExPush = (pWinTotal + pLossTotal) > 1e-6 ? (pWinTotal / (pWinTotal + pLossTotal)) : probNoLose;
    const cNum = Number(cuota);
    const ev = (Number.isFinite(cNum) && cNum > 1.01)
        ? +(pWinTotal * cNum + pPushTotal - 1).toFixed(4)
        : null;

    return {
        probWin: +pWinTotal.toFixed(4),
        probPush: +pPushTotal.toFixed(4),
        probLoss: +pLossTotal.toFixed(4),
        probEfectiva: +probWinExPush.toFixed(4),
        ev
    };
}

/**
 * Evalúa Totales Asiáticos (`tipo = 'OVER' | 'UNDER'`, incluyendo líneas .0, .25, .5, .75).
 */
function evaluarTotalAsiatico(estado, tipo = 'OVER', linea = 2.5, cuota = null) {
    const dist = obtenerDistribucionEstado(estado);
    const lin = Number(linea);
    if (!Number.isFinite(lin)) return null;
    const subLineas = descomponerCuarto(lin);
    const esOver = String(tipo).toUpperCase() === 'OVER';

    let pWinTotal = 0, pPushTotal = 0, pLossTotal = 0;
    for (const sl of subLineas) {
        let pw = 0, pp = 0, pl = 0;
        for (const [fL, fV, p] of dist) {
            const tot = fL + fV;
            const diff = esOver ? (tot - sl) : (sl - tot);
            if (diff > 0.01) pw += p;
            else if (Math.abs(diff) <= 0.01) pp += p;
            else pl += p;
        }
        pWinTotal += pw / subLineas.length;
        pPushTotal += pp / subLineas.length;
        pLossTotal += pl / subLineas.length;
    }

    const probEfectiva = (pWinTotal + pLossTotal) > 1e-6
        ? (pWinTotal / (pWinTotal + pLossTotal))
        : U.clamp(pWinTotal + 0.5 * pPushTotal, 0, 1);
    const cNum = Number(cuota);
    const ev = (Number.isFinite(cNum) && cNum > 1.01)
        ? +(pWinTotal * cNum + pPushTotal - 1).toFixed(4)
        : null;

    return {
        probWin: +pWinTotal.toFixed(4),
        probPush: +pPushTotal.toFixed(4),
        probLoss: +pLossTotal.toFixed(4),
        probEfectiva: +probEfectiva.toFixed(4),
        ev
    };
}

function probPoissonAlMenos(kMin, lam) {
    if (!(lam > 0)) return 0;
    let cdfMenor = 0;
    let term = Math.exp(-lam);
    for (let k = 0; k < kMin; k++) {
        cdfMenor += term;
        term *= lam / (k + 1);
    }
    return U.clamp(1 - cdfMenor, 0, 1);
}

/**
 * Calibra lambdas pre-partido usando la línea de Totales (Over/Under) y 1X2 reales de la casa.
 */
function calibrarLambdasPreviaConTotales(base, cuotas, ctx = {}) {
    if (!base) return base;
    let lamL = U.finito(base.lambdaBaseL, 1.30);
    let lamV = U.finito(base.lambdaBaseV, 1.05);
    const rho = U.finito(base.rho, -0.04);

    if (cuotas && Number.isFinite(cuotas.lineaTotales) && cuotas.lineaTotales >= 1.5 && cuotas.Over > 1.05 && cuotas.Under > 1.05) {
        const invO = 1 / Number(cuotas.Over);
        const invU = 1 / Number(cuotas.Under);
        const pOverMkt = invO / (invO + invU);
        const kMin = Math.ceil(cuotas.lineaTotales);
        let lo = 1.0, hi = 4.8;
        for (let it = 0; it < 14; it++) {
            const mid = (lo + hi) / 2;
            if (probPoissonAlMenos(kMin, mid) < pOverMkt) lo = mid;
            else hi = mid;
        }
        const lambdaTotMkt = (lo + hi) / 2;
        const sumBase = Math.max(lamL + lamV, 0.5);
        const lambdaTotal = U.clamp(0.45 * sumBase + 0.55 * lambdaTotMkt, 1.35, 4.40);
        const factor = lambdaTotal / sumBase;
        const lamFundL = U.clamp(lamL * factor, 0.30, 3.5);
        const lamFundV = U.clamp(lamV * factor, 0.30, 3.5);
        const mkt = shareDesdeCuotasMercado(cuotas, lambdaTotal, rho);
        if (mkt) {
            const origenTxt = String(base.origenFuerza || '');
            const tieneBaseFuerte = origenTxt.includes('MLE') || origenTxt.includes('xG');
            const wSplitMkt = tieneBaseFuerte ? 0.45 : 0.62;
            lamL = U.clamp((1 - wSplitMkt) * lamFundL + wSplitMkt * mkt.lambdaMktL, 0.30, 3.5);
            lamV = U.clamp((1 - wSplitMkt) * lamFundV + wSplitMkt * mkt.lambdaMktV, 0.30, 3.5);
        } else {
            lamL = U.clamp(lamFundL, 0.35, 3.3);
            lamV = U.clamp(lamFundV, 0.35, 3.3);
        }
    } else if (!cuotas?.H || !cuotas?.A) {
        // Sin cuotas de mercado pre-partido: regresión a la media de liga para evitar inflación de goles
        // y sesgo por diferencia de categoría en copas.
        const textoLiga = `${ctx.ligaId || ''} ${ctx.ligaNombre || ''}`.toLowerCase();
        const esCopa = /\b(copa|cup|pokal|trofeo|shield|taça|coupe)\b/.test(textoLiga);
        const pesoForma = esCopa ? 0.48 : 0.68;
        lamL = U.clamp(pesoForma * lamL + (1 - pesoForma) * 1.30, 0.45, 2.55);
        lamV = U.clamp(pesoForma * lamV + (1 - pesoForma) * 1.05, 0.40, 2.30);
    }

    return {
        lambdaBaseL: +lamL.toFixed(3),
        lambdaBaseV: +lamV.toFixed(3),
        rho,
        origenFuerza: base.origenFuerza
    };
}

function resolverCuotaDetalleParaMercado(jugada, cuotas, ctx = {}) {
    if (!jugada || !cuotas) return null;
    const live = cuotas.live || null;
    const hayLive = !!(live && (live.H > 1.01 || live.D > 1.01 || live.A > 1.01 || live.Over > 1.01 || live.Under > 1.01));
    const golesAct = Number(ctx.golesActuales) || 0;
    const minAct = Number(ctx.minuto) || 0;

    // Detectar si el feed live repite exactamente la misma línea 1X2 o Totales pre-partido cuando ya hubo goles (cuota congelada)
    const live1X2Congelada = Boolean(
        golesAct > 0 && live &&
        Number(cuotas.H) > 1.01 && Number(cuotas.D) > 1.01 && Number(cuotas.A) > 1.01 &&
        Number(live.H) > 1.01 && Number(live.D) > 1.01 && Number(live.A) > 1.01 &&
        Math.abs(Number(live.H) - Number(cuotas.H)) < 1e-3 &&
        Math.abs(Number(live.D) - Number(cuotas.D)) < 1e-3 &&
        Math.abs(Number(live.A) - Number(cuotas.A)) < 1e-3
    );
    const liveTotCongelada = Boolean(
        golesAct > 0 && live &&
        Number.isFinite(Number(cuotas.lineaTotales)) && Number.isFinite(Number(live.lineaTotales)) &&
        Math.abs(Number(live.lineaTotales) - Number(cuotas.lineaTotales)) < 0.05 &&
        Number(cuotas.Over) > 1.01 && Number(cuotas.Under) > 1.01 &&
        Number(live.Over) > 1.01 && Number(live.Under) > 1.01 &&
        Math.abs(Number(live.Over) - Number(cuotas.Over)) < 1e-3 &&
        Math.abs(Number(live.Under) - Number(cuotas.Under)) < 1e-3
    );

    const probarFuente = (src, esLive) => {
        if (!src) return null;
        if (esLive && live1X2Congelada && ['L', 'E', 'V', '1X', 'X2', 'DNB_L', 'DNB_V'].includes(jugada.clave)) {
            return null;
        }
        const imp1X2 = (src.H > 1.01 && src.D > 1.01 && src.A > 1.01)
            ? (() => {
                const ih = 1 / src.H, id = 1 / src.D, ia = 1 / src.A, s = ih + id + ia;
                return { L: ih / s, E: id / s, V: ia / s };
            })()
            : null;
        if (jugada.clave === 'L' && src.H > 1.01) return { cuota: src.H, esLive, probMkt: imp1X2?.L ?? null };
        if (jugada.clave === 'E' && src.D > 1.01) return { cuota: src.D, esLive, probMkt: imp1X2?.E ?? null };
        if (jugada.clave === 'V' && src.A > 1.01) return { cuota: src.A, esLive, probMkt: imp1X2?.V ?? null };
        if (jugada.clave === '1X' && src.m1X > 1.01) return { cuota: src.m1X, esLive, probMkt: imp1X2 ? (imp1X2.L + imp1X2.E) : null };
        if (jugada.clave === 'X2' && src.mX2 > 1.01) return { cuota: src.mX2, esLive, probMkt: imp1X2 ? (imp1X2.V + imp1X2.E) : null };
        if (jugada.clave === '1X' || jugada.clave === 'X2' || jugada.clave === 'DNB_L' || jugada.clave === 'DNB_V') {
            try {
                const der = ODDS.derivarDe1X2(src);
                if (jugada.clave === '1X' && der.m1X > 1.01) return { cuota: der.m1X, esLive, probMkt: imp1X2 ? (imp1X2.L + imp1X2.E) : null };
                if (jugada.clave === 'X2' && der.mX2 > 1.01) return { cuota: der.mX2, esLive, probMkt: imp1X2 ? (imp1X2.V + imp1X2.E) : null };
                const esAhCeroEmpatado = Boolean(
                    ctx.marcadorEmpatado &&
                    Number.isFinite(Number(src.spreadLinea)) &&
                    Math.abs(Number(src.spreadLinea)) < 0.05 &&
                    src.spreadLocal > 1.01 && src.spreadVisita > 1.01
                );
                if (jugada.clave === 'DNB_L') {
                    const cDnbL = esAhCeroEmpatado ? Math.max(der.dnbL || 0, src.spreadLocal) : der.dnbL;
                    const pMktAhL = esAhCeroEmpatado ? ((1 / src.spreadLocal) / ((1 / src.spreadLocal) + (1 / src.spreadVisita))) : null;
                    if (cDnbL > 1.01) return { cuota: +cDnbL.toFixed(3), esLive, probMkt: pMktAhL ?? (imp1X2 ? (imp1X2.L / Math.max(imp1X2.L + imp1X2.V, 1e-6)) : null) };
                }
                if (jugada.clave === 'DNB_V') {
                    const cDnbV = esAhCeroEmpatado ? Math.max(der.dnbV || 0, src.spreadVisita) : der.dnbV;
                    const pMktAhV = esAhCeroEmpatado ? ((1 / src.spreadVisita) / ((1 / src.spreadLocal) + (1 / src.spreadVisita))) : null;
                    if (cDnbV > 1.01) return { cuota: +cDnbV.toFixed(3), esLive, probMkt: pMktAhV ?? (imp1X2 ? (imp1X2.V / Math.max(imp1X2.L + imp1X2.V, 1e-6)) : null) };
                }
            } catch (e) {}
        }
        if (jugada.clave === 'BTTS_SI' && src.bttsSi > 1.01) {
            const pMkt = (src.bttsNo > 1.01) ? ((1 / src.bttsSi) / ((1 / src.bttsSi) + (1 / src.bttsNo))) : null;
            return { cuota: src.bttsSi, esLive, probMkt: pMkt };
        }
        if (jugada.clave === 'BTTS_NO' && src.bttsNo > 1.01) {
            const pMkt = (src.bttsSi > 1.01) ? ((1 / src.bttsNo) / ((1 / src.bttsSi) + (1 / src.bttsNo))) : null;
            return { cuota: src.bttsNo, esLive, probMkt: pMkt };
        }
        const mAh = String(jugada.clave || '').match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
        if (mAh && Number.isFinite(Number(src.spreadLinea))) {
            const lado = mAh[1];
            const lineaPedida = Number(mAh[2]);
            const lineaLocalSrc = Number(src.spreadLinea);
            const lineaObjetivoSrc = lado === 'L' ? lineaPedida : -lineaPedida;
            if (Math.abs(lineaLocalSrc - lineaObjetivoSrc) < 0.05) {
                const c = lado === 'L' ? src.spreadLocal : src.spreadVisita;
                const opp = lado === 'L' ? src.spreadVisita : src.spreadLocal;
                if (c > 1.01) {
                    const pMkt = (opp > 1.01) ? ((1 / c) / ((1 / c) + (1 / opp))) : null;
                    return { cuota: c, esLive, probMkt: pMkt };
                }
            }
        }
        const mHtTot = String(jugada.clave || '').match(/^HT_(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (mHtTot && esLive && src.htTotalesPorLinea) {
            const par = src.htTotalesPorLinea[String(Number(mHtTot[2]))];
            if (par) {
                const c = mHtTot[1] === 'OVER' ? par.Over : par.Under;
                const opp = mHtTot[1] === 'OVER' ? par.Under : par.Over;
                if (c > 1.01) {
                    const pMkt = (opp > 1.01) ? ((1 / c) / ((1 / c) + (1 / opp))) : null;
                    return { cuota: c, esLive, probMkt: pMkt };
                }
            }
        }
        const mTot = String(jugada.clave || '').match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (mTot) {
            if (!esLive && (minAct >= 10 || golesAct > 0)) return null;
            if (esLive && liveTotCongelada) return null;
            const linea = Number(mTot[2]);
            const parMapa = src.totalesPorLinea ? src.totalesPorLinea[String(linea)] : null;
            if (parMapa) {
                const c = mTot[1] === 'OVER' ? parMapa.Over : parMapa.Under;
                const opp = mTot[1] === 'OVER' ? parMapa.Under : parMapa.Over;
                if (c > 1.01) {
                    const pMkt = (opp > 1.01) ? ((1 / c) / ((1 / c) + (1 / opp))) : null;
                    return { cuota: c, esLive, probMkt: pMkt };
                }
            }
            if (Number.isFinite(src.lineaTotales) && Math.abs(src.lineaTotales - linea) < 0.05) {
                const c = mTot[1] === 'OVER' ? src.Over : src.Under;
                const opp = mTot[1] === 'OVER' ? src.Under : src.Over;
                if (c > 1.01) {
                    const pMkt = (opp > 1.01) ? ((1 / c) / ((1 / c) + (1 / opp))) : null;
                    return { cuota: c, esLive, probMkt: pMkt };
                }
            }
        }
        return null;
    };
    const resLive = probarFuente(live, true);
    if (resLive) return resLive;
    // Si ya existe feed Live Odds, o ya pasó el min 10, o ya hubo goles, jamás usar cuotas pre-partido obsoletas
    if (hayLive || minAct >= 10 || golesAct > 0) return null;
    return probarFuente(cuotas, false);
}

function resolverCuotaRealParaMercado(jugada, cuotas, ctx = {}) {
    return resolverCuotaDetalleParaMercado(jugada, cuotas, ctx)?.cuota || null;
}

function evaluarEVJugada(jugada, estado, cuotas) {
    if (!jugada || !estado?.probs || !cuotas) return null;
    const det = resolverCuotaDetalleParaMercado(jugada, cuotas, {
        minuto: estado.minuto,
        golesActuales: estado.golesActuales
    });
    if (!det || !det.esLive || !(det.cuota > 1.01)) return null;
    const p = estado.probs;
    let prob = null;
    if (jugada.clave === 'L') prob = p.L;
    else if (jugada.clave === 'E') prob = p.E;
    else if (jugada.clave === 'V') prob = p.V;
    else if (jugada.clave === '1X') prob = p['1X'];
    else if (jugada.clave === 'X2') prob = p.X2;
    else if (jugada.clave === 'DNB_L') prob = p.dnbL;
    else if (jugada.clave === 'DNB_V') prob = p.dnbV;
    else if (jugada.clave === 'BTTS_SI') prob = p.btts;
    else if (jugada.clave === 'BTTS_NO' && Number.isFinite(p.btts)) prob = 1 - p.btts;
    else {
        const mAh = String(jugada.clave || '').match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
        if (mAh) {
            const linL = mAh[1] === 'L' ? Number(mAh[2]) : -Number(mAh[2]);
            const resAh = evaluarHandicapAsiatico(estado, mAh[1], linL, det.cuota);
            if (resAh) {
                return { cuota: det.cuota, probModelo: resAh.probEfectiva, ev: resAh.ev, esLive: det.esLive };
            }
        }
        const mTot = String(jugada.clave || '').match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
        if (mTot) {
            const linea = Number(mTot[2]);
            const resTot = evaluarTotalAsiatico(estado, mTot[1], linea, det.cuota);
            if (resTot) {
                return { cuota: det.cuota, probModelo: resTot.probEfectiva, ev: resTot.ev, esLive: det.esLive };
            }
        }
    }
    if (!Number.isFinite(prob)) return null;
    const ev = +(prob * det.cuota - 1).toFixed(4);
    return { cuota: det.cuota, probModelo: +prob.toFixed(4), ev, esLive: det.esLive };
}

/**
 * Traduce la proyección numérica del modelo (1X2, gol adicional, próximo gol y
 * marcador más probable) a lectura clara sin porcentajes.
 */
function describirTendenciaModelo(analisis) {
    const { info, estado } = analisis || {};
    const p = estado?.probs;
    if (!info || !p) return '';
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';

    let escenario1X2;
    if (p.E >= p.L && p.E >= p.V) {
        if (p.L >= p.V + 0.08 && p['1X'] >= 0.70) escenario1X2 = `empate con inclinación hacia ${loc} (1X)`;
        else if (p.V >= p.L + 0.08 && p.X2 >= 0.70) escenario1X2 = `empate con inclinación hacia ${vis} (X2)`;
        else escenario1X2 = 'empate como resultado más probable';
    } else if (p.L >= p.V) {
        escenario1X2 = p.L >= 0.55 ? `triunfo de ${loc}` : `duelo equilibrado inclinado hacia ${loc} o empate`;
    } else {
        escenario1X2 = p.V >= 0.55 ? `triunfo de ${vis}` : `duelo equilibrado inclinado hacia ${vis} o empate`;
    }

    let escenarioGol;
    if (p.alMenosUnGolMas >= 0.62) {
        let quien = 'ambos con opciones';
        if (p.proxGolL >= p.proxGolV * 1.35) quien = `más probable que anote ${loc}`;
        else if (p.proxGolV >= p.proxGolL * 1.35) quien = `más probable que anote ${vis}`;
        escenarioGol = `probable al menos un gol más (${quien})`;
    } else if (p.sinMasGoles >= 0.60) {
        escenarioGol = 'tendencia a que no caigan más goles';
    } else {
        escenarioGol = 'opción dividida de gol adicional';
    }

    let marcadorProy = estado.marcadorMasProbable;
    if (p.alMenosUnGolMas >= 0.62 && marcadorProy === `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`) {
        const gL = Number(info.local?.goles) || 0;
        const gV = Number(info.visitante?.goles) || 0;
        marcadorProy = p.proxGolL >= p.proxGolV ? `${gL + 1}-${gV}` : `${gL}-${gV + 1}`;
    }
    if (marcadorProy) {
        const [mL, mV] = String(marcadorProy).split('-').map(Number);
        if (Number.isFinite(mL) && Number.isFinite(mV)) {
            if ((p.L >= 0.55 || escenario1X2.includes(`triunfo de ${loc}`) || escenario1X2.includes(`inclinado hacia ${loc}`)) && mL <= mV) {
                marcadorProy = `${Math.max(mL, mV + 1)}-${mV}`;
            } else if ((p.V >= 0.55 || escenario1X2.includes(`triunfo de ${vis}`) || escenario1X2.includes(`inclinado hacia ${vis}`)) && mV <= mL) {
                marcadorProy = `${mL}-${Math.max(mV, mL + 1)}`;
            } else if (escenario1X2 === 'empate como resultado más probable' && mL !== mV) {
                const eq = Math.max(mL, mV);
                marcadorProy = `${eq}-${eq}`;
            }
        }
    }
    const marcador = marcadorProy ? ` · marcador final proyectado ${marcadorProy}` : '';
    let bloqueHT = '';
    if (estado.ht) {
        const h = estado.ht;
        const marAct = `${info.local?.goles ?? 0}-${info.visitante?.goles ?? 0}`;
        let marHTVis = h.marcadorHT;
        if (h.pGolAntesDescanso >= 0.56 && marHTVis === marAct) {
            const gLAct = Number(info.local?.goles) || 0;
            const gVAct = Number(info.visitante?.goles) || 0;
            marHTVis = h.pL >= h.pV ? `${gLAct + 1}-${gVAct}` : `${gLAct}-${gVAct + 1}`;
        }
        const [htLStr, htVStr] = String(marHTVis || '').split('-');
        const htLNum = Number(htLStr);
        const htVNum = Number(htVStr);
        let favHT;
        if (h.pGolAntesDescanso >= 0.56 && Number.isFinite(htLNum) && Number.isFinite(htVNum) && htLNum !== htVNum) {
            favHT = htLNum > htVNum ? `ventaja de ${loc} al descanso` : `ventaja de ${vis} al descanso`;
        } else {
            favHT = h.pE >= h.pL && h.pE >= h.pV
                ? 'empate al descanso'
                : (h.pL >= h.pV ? `ventaja de ${loc} al descanso` : `ventaja de ${vis} al descanso`);
        }
        const golHT = h.pGolAntesDescanso >= 0.56
            ? 'alta opción de otro gol antes del descanso'
            : (h.pGolAntesDescanso <= 0.36 ? 'baja opción de otro gol antes del descanso' : 'opción moderada de gol en 1T');
        bloqueHT = ` Al descanso (1T): ${favHT} (${golHT}, marcador HT ${marHTVis}).`;
    }
    if (!info.telemetriaDisponible && info.minuto >= 10) {
        return `Lectura preliminar (sin stats de cancha): apunta a ${escenario1X2} y ${escenarioGol}${marcador}.${bloqueHT}`;
    }
    return `Final (FT): ${escenario1X2} y ${escenarioGol}${marcador}.${bloqueHT}`;
}

/**
 * Calcula el riesgo de forma puramente matemática y continua (indiceRiesgo en 0..1)
 * directamente desde las salidas del algoritmo (probabilidad de fallo, fragilidad ante
 * 1 gol adverso según tiempo/lambdas restantes, presión relativa en contra 10-vs-1 y
 * incertidumbre de datos). Sin reglas fijas tipo "if min >= 75 entonces MEDIO".
 */
function evaluarRiesgoYSugerencia(analisis) {
    const { info, estado, formaL, formaV, seleccion } = analisis || {};
    if (!info || !estado) return { nivel: 'ALTO', indiceRiesgo: 1, resumen: 'Sin lectura suficiente para medir riesgo.', sugerencia: 'No arriesgar a ciegas.' };

    const min = estado.minuto || 0;
    const p = estado.probs || {};
    const sotTotal = (estado.sotL || 0) + (estado.sotV || 0);
    const shotsTotal = (estado.shotsL || 0) + (estado.shotsV || 0);
    const loc = info.local?.nombre || 'Local';
    const vis = info.visitante?.nombre || 'Visita';
    const rem = estado.esTiempoAnadido ? 0.04 : U.clamp((90 - min) / 90, 0.03, 1.0);
    const lamRemL = Number.isFinite(Number(estado.lambdaRemL)) ? Number(estado.lambdaRemL) : (U.finito(estado.lambdaVivoL, 1.2) * rem);
    const lamRemV = Number.isFinite(Number(estado.lambdaRemV)) ? Number(estado.lambdaRemV) : (U.finito(estado.lambdaVivoV, 1.0) * rem);

    const factores = [];

    if (!info.telemetriaDisponible && min >= 10) {
        if (seleccion?.operar && seleccion?.jugada) {
            const pSelST = obtenerProbTesis(seleccion.jugada.clave, estado);
            const pFalloST = Number.isFinite(pSelST) ? U.clamp(1 - pSelST, 0.05, 0.60) : 0.35;
            const idxST = +(U.clamp(0.45 * pFalloST + 0.22, 0, 1)).toFixed(3);
            const nivST = idxST < 0.27 ? 'BAJO' : (idxST <= 0.48 ? 'MEDIO' : 'ALTO');
            return {
                nivel: nivST,
                indiceRiesgo: idxST,
                resumen: `Riesgo ${nivST} (respaldo previo y marcador en vivo; sin conteo de remates en este torneo).`,
                sugerencia: `Se puede operar con prudencia en ${seleccion.jugada.jugadaLimpia}${seleccion.alternativa ? `, o cubrirte con ${seleccion.alternativa.jugadaLimpia}` : ''}.`
            };
        }
        return {
            nivel: 'ALTO',
            indiceRiesgo: 0.85,
            resumen: 'ESPN no entrega estadísticas en vivo (tiros, despejes ni córners).',
            sugerencia: 'No arriesgar: sin datos reales de cancha es apostar a ciegas.'
        };
    }

    const clave = String(seleccion?.jugada?.clave || seleccion?.inclinacion?.clave || '').toUpperCase();
    const probSel = clave ? obtenerProbTesis(clave, estado) : null;
    const pFallo = Number.isFinite(probSel) ? U.clamp(1 - probSel, 0.02, 0.85) : 0.48;

    // 1. Fragilidad matemática ante 1 solo gol adverso (0 para mercados de gol a favor; alta cuando 1 gol rival destruye la jugada sin tiempo de respuesta)
    const pGolLRest = 1 - Math.exp(-Math.max(lamRemL, 0.01));
    const pGolVRest = 1 - Math.exp(-Math.max(lamRemV, 0.01));
    const pGolTotRest = 1 - Math.exp(-Math.max(lamRemL + lamRemV, 0.01));
    const faltaTiempoResp = 1 - U.clamp(rem * 1.25, 0.05, 0.80); // 0.20 en min 25, ~0.85 en min 80

    let fragilidadUnGol = 0;
    if (/^(OVER|HT_OVER|PROX_GOL|BTTS_SI)/.test(clave)) {
        // Para Over, el peligro no es un gol sino la sequía (pSinGol ya está en pFallo) + poco tiempo restante
        fragilidadUnGol = U.clamp((1 - rem) * 0.22, 0, 0.22);
    } else if (/^(UNDER|HT_UNDER)/.test(clave) || clave === 'E' || clave === 'HT_E') {
        fragilidadUnGol = U.clamp(pGolTotRest * (0.55 + 0.45 * faltaTiempoResp), 0, 1);
    } else if (clave === 'L' || clave === '1X' || clave === 'DNB_L' || clave === 'HT_L') {
        // Si anota el visitante: impacto proporcional a la falta de tiempo de reacción y probabilidad de gol rival
        const pesoDef = (clave === '1X') ? 0.85 : 1.0;
        fragilidadUnGol = U.clamp((0.40 * pGolVRest + 0.60 * Math.sqrt(pGolVRest)) * faltaTiempoResp * pesoDef, 0, 1);
    } else if (clave === 'V' || clave === 'X2' || clave === 'DNB_V' || clave === 'HT_V') {
        const pesoDef = (clave === 'X2') ? 0.85 : 1.0;
        fragilidadUnGol = U.clamp((0.40 * pGolLRest + 0.60 * Math.sqrt(pGolLRest)) * faltaTiempoResp * pesoDef, 0, 1);
    } else {
        fragilidadUnGol = 0.40;
    }

    // 2. Presión RELATIVA en contra (proporción real vs el rival: ej. 1 tiro propio vs 10 del rival = 91% de presión en contra)
    const pelL = 3.0 * (estado.sotL || 0) + 1.0 * (estado.shotsL || 0) + 1.5 * (estado.corL || 0);
    const pelV = 3.0 * (estado.sotV || 0) + 1.0 * (estado.shotsV || 0) + 1.5 * (estado.corV || 0);
    const shareAcumL = (pelL + 2.0) / (pelL + pelV + 4.0);
    const shareRecL = (estado.eventosRec10Total >= 3 && Number.isFinite(estado.sharePresionRec10L))
        ? estado.sharePresionRec10L
        : shareAcumL;
    // Combina presión reciente (60%) y acumulada (40%) en una proporción continua 0..1
    const shareL = 0.60 * shareRecL + 0.40 * shareAcumL;
    const shareV = 1 - shareL;

    let contraPresionRelativa = 0.25;
    if (clave === 'L' || clave === '1X' || clave === 'DNB_L' || clave === 'HT_L' || clave === 'PROX_GOL_L') {
        contraPresionRelativa = U.clamp(shareV + 0.25 * (estado.desgasteDefL || 0), 0, 1);
    } else if (clave === 'V' || clave === 'X2' || clave === 'DNB_V' || clave === 'HT_V' || clave === 'PROX_GOL_V') {
        contraPresionRelativa = U.clamp(shareL + 0.25 * (estado.desgasteDefV || 0), 0, 1);
    } else if (/^(OVER|HT_OVER|BTTS_SI)/.test(clave)) {
        const xgTot = (estado.xgVivoL || 0) + (estado.xgVivoV || 0);
        const xgEsp = Math.max((min / 90) * 2.2, 0.65);
        contraPresionRelativa = U.clamp(1 - (xgTot / (xgEsp * 1.45)), 0, 1);
        if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) contraPresionRelativa = U.clamp(contraPresionRelativa + 0.25, 0, 1);
    } else if (/^(UNDER|HT_UNDER)/.test(clave) || clave === 'E' || clave === 'HT_E') {
        const xgTot = (estado.xgVivoL || 0) + (estado.xgVivoV || 0);
        const xgEsp = Math.max((min / 90) * 2.4, 0.70);
        contraPresionRelativa = U.clamp(xgTot / (xgEsp * 1.35), 0, 1);
    }

    // 3. Incertidumbre de información / disrupciones reales del partido (continua)
    let incertidumbre = 0;
    if (min < 15) incertidumbre += U.clamp((15 - min) / 30, 0.05, 0.35);
    if (info.calidadDatos === 'MEDIA') incertidumbre += 0.08;
    if (estado.rojasL !== estado.rojasV) incertidumbre += 0.14;
    if (estado.posesionEsterilL || estado.posesionEsterilV) incertidumbre += 0.10;
    if (info.contextoVivo?.porteroSalioL || info.contextoVivo?.porteroSalioV || info.contextoVivo?.lesionPorteroL || info.contextoVivo?.lesionPorteroV) incertidumbre += 0.14;
    if (info.eliminatoria?.ventajaGlobalDecidida) incertidumbre += 0.12;
    if (info.eliminatoria?.esAmistoso && min >= 45) incertidumbre += 0.16;
    incertidumbre = U.clamp(incertidumbre, 0, 0.50);

    // Índice matemático continuo de riesgo (0.00 = riesgo mínimo, 1.00 = riesgo máximo)
    const indiceRiesgo = +U.clamp(
        0.42 * pFallo +
        0.33 * fragilidadUnGol +
        0.20 * contraPresionRelativa +
        0.25 * incertidumbre +
        (seleccion?.operar ? 0 : 0.18),
        0, 1
    ).toFixed(3);

    if (fragilidadUnGol >= 0.35) factores.push('alta sensibilidad a un gol aislado en este tramo');
    if (contraPresionRelativa >= 0.55) factores.push('presión relativa rival elevada frente a esta lectura');
    if (estado.muroDefensivoContraL || estado.muroDefensivoContraV) factores.push('muro defensivo rival (despejes y bloqueos altos)');
    if (estado.rojasL !== estado.rojasV) factores.push('expulsión en cancha altera el guion');
    if (info.contextoVivo?.porteroSalioL || info.contextoVivo?.porteroSalioV) factores.push('incidencia en portería');
    if (min < 15) factores.push(`muestra temprana (${min}')`);

    const nivel = indiceRiesgo < 0.27 ? 'BAJO' : (indiceRiesgo <= 0.48 ? 'MEDIO' : 'ALTO');
    const motivoRiesgo = factores.length ? factores.slice(0, 2).join('; ') : 'probabilidad alta y presión relativa favorable';

    if (seleccion?.operar && seleccion?.jugada) {
        const sug = nivel === 'BAJO'
            ? `Respaldo sólido en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`
            : (nivel === 'MEDIO'
                ? `Entrada moderada en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`
                : `Entrada especulativa en ${seleccion.jugada.jugadaLimpia} (${motivoRiesgo}).`);
        return { nivel, indiceRiesgo, resumen: `Riesgo ${nivel} (${motivoRiesgo}).`, sugerencia: sug };
    }

    // No opera de forma segura: medir si vale la pena arriesgar o pasar
    const lineaInm = (estado.golesActuales || 0) + 0.5;
    let sugNoOp = seleccion?.cambioTesisNota || 'Mejor no arriesgar ahora: no hay ventaja clara frente al riesgo.';
    if (!seleccion?.cambioTesisNota && min < 45 && estado.ht) {
        if (estado.ht.pGolAntesDescanso >= 0.56 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV)) {
            sugNoOp = `Si decides arriesgar con prudencia en 1T: el modelo proyecta gol antes del descanso (HT ${estado.ht.marcadorHT}), opción Más de ${lineaInm} Goles (1T).`;
        } else if (estado.ht.pGolAntesDescanso >= 0.52 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV) && shotsTotal >= 4) {
            sugNoOp = `Si quieres arriesgar en 1T: hay llegada (HT esperado ${estado.ht.marcadorHT}), busca Más de ${lineaInm} Goles (1T) solo si sube la presión.`;
        } else if (estado.ht.pE >= 0.62 && info.local.goles === info.visitante.goles && sotTotal <= 3) {
            sugNoOp = `Si buscas arriesgar en 1T: duelo cerrado (${sotTotal} al arco), inclinado a Empate 1er Tiempo (HT ${estado.ht.marcadorHT}).`;
        } else {
            sugNoOp = `No arriesgar en 1T todavía (${motivoRiesgo}); espera al minuto 25-30 o al segundo tiempo.`;
        }
    } else if (!seleccion?.cambioTesisNota && p.alMenosUnGolMas >= 0.60 && !(estado.muroDefensivoContraL && estado.muroDefensivoContraV)) {
        const lado = p.proxGolL >= p.proxGolV * 1.3 ? loc : (p.proxGolV >= p.proxGolL * 1.3 ? vis : 'cualquiera de los dos');
        sugNoOp = `Si asumes riesgo moderado: el modelo ve gol probable (inclinado a ${lado}), opción especulativa Más de ${lineaInm} Goles.`;
    } else if (!seleccion?.cambioTesisNota && (formaL?.pj >= 3 || formaV?.pj >= 3) && min < 22) {
        sugNoOp = `Partido recién arrancado: espera 10-15 minutos para confirmar si el ritmo de tiros acompaña al estudio previo.`;
    }

    return { nivel, indiceRiesgo, resumen: `Riesgo ${nivel} (${motivoRiesgo}).`, sugerencia: sugNoOp };
}

function obtenerProbTesis(clave, estado) {
    const p = estado?.probs;
    const h = estado?.ht;
    const c = String(clave || '').toUpperCase();
    if (!p) return null;
    if (c === 'L') return p.L;
    if (c === 'E') return p.E;
    if (c === 'V') return p.V;
    if (c === '1X') return p['1X'];
    if (c === 'X2') return p.X2;
    if (c === 'DNB_L') return p.dnbL;
    if (c === 'DNB_V') return p.dnbV;
    if (c === 'PROX_GOL_L') return p.proxGolL;
    if (c === 'PROX_GOL_V') return p.proxGolV;
    if (c === 'BTTS_SI') return p.btts ?? null;
    if (c === 'HT_E') return h?.pE ?? null;
    if (c === 'HT_L') return h?.pL ?? null;
    if (c === 'HT_V') return h?.pV ?? null;
    if (c.startsWith('HT_OVER_')) return h?.pGolAntesDescanso ?? null;
    if (c.startsWith('HT_UNDER_')) return h ? (1 - h.pGolAntesDescanso) : null;
    const mAh = c.match(/^AH_(L|V)_([+-]?\d+(?:\.\d+)?)$/);
    if (mAh) {
        const linL = mAh[1] === 'L' ? Number(mAh[2]) : -Number(mAh[2]);
        return evaluarHandicapAsiatico(estado, mAh[1], linL)?.probEfectiva ?? null;
    }
    const m = c.match(/^(OVER|UNDER)_(\d+(?:\.\d+)?)$/);
    if (m) {
        const l = Number(m[2]);
        const gAct = Number(estado?.golesActuales) || 0;
        if (m[1] === 'OVER') {
            if (Math.abs(l - (gAct + 0.5)) < 0.05) return p.alMenosUnGolMas;
            if (Math.abs(l - 1.5) < 0.05) return p.over15;
            if (Math.abs(l - 2.5) < 0.05) return p.over25;
            if (Math.abs(l - 3.5) < 0.05) return p.over35;
        } else {
            if (Math.abs(l - (gAct + 0.5)) < 0.05) return p.sinMasGoles;
            if (Math.abs(l - 1.5) < 0.05) return p.under15;
            if (Math.abs(l - 2.5) < 0.05) return p.under25;
            if (Math.abs(l - 3.5) < 0.05) return p.under35;
        }
        return evaluarTotalAsiatico(estado, m[1], l)?.probEfectiva ?? null;
    }
    return null;
}


module.exports = {
    DIV_POR_LIGA,
    emparejarMLE,
    shareDesdeCuotasMercado,
    estimarFuerzaBase,
    calcularEstadoEnVivo,
    probPoissonAlMenos,
    calibrarLambdasPreviaConTotales,
    resolverCuotaDetalleParaMercado,
    resolverCuotaRealParaMercado,
    evaluarEVJugada,
    evaluarHandicapAsiatico,
    evaluarTotalAsiatico,
    obtenerProbTesis,
    describirTendenciaModelo,
    evaluarRiesgoYSugerencia
};
