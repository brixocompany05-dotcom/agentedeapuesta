'use strict';
/**
 * ia/cerebro_cuantico.js
 *
 * Sustituye al falso "cerebro cuántico" (motores/5_cerebro_cuantico_trampas.js,
 * que sólo hacía sqrt(p) y multiplicaba por 1.35) por un modelo REAL de
 * probabilidad cuántica-INSPIRADA, entrenable y falsable.
 *
 * Espacio de Hilbert compuesto:
 *   H = H_resultado(3: |L>,|E>,|V>) ⊗ H_totales(2: |Over2.5>,|Under2.5>)
 *   dimensión d = 6.  Índice k = 3*t + r  (t=0 Over, t=1 Under; r=0,1,2).
 *
 * Pipeline:
 *   pJoint (6 probs clásicas conjuntas) -> matriz de densidad rho (6x6,
 *   hermítica, PSD, traza 1) con coherencias OFF-DIAGONAL controladas.
 *   POVM en base rotada U(ángulos) -> interferencia.
 *   Evidencia en vivo -> efecto de Kraus diagonal -> regla de Lüders.
 *   MLE por descenso por coordenadas sobre datos históricos.
 *
 * HONESTIDAD (ver describir()): es un MODELO DE MATRIZ DE DENSIDAD / POVM /
 * LÜDERS, cuántico-INSPIRADO (mecánica cuántica como álgebra lineal),
 * ejecutado en CPU con números complejos en punto flotante. NO hay qubits,
 * NO hay QPU, NO es computación cuántica en hardware. Las coherencias, las
 * fases de estado y los ángulos de la POVM se ESTIMAN de datos (MLE); no se
 * fijan a mano como "factores de confianza".
 */

const A = require('./algebra_compleja');

const DIM = 6;
const ETIQUETAS = {
  dimension: DIM,
  hilbert: 'H_resultado(3) ⊗ H_totales(2)',
  resultado: ['L (Local)', 'E (Empate)', 'V (Visita)'],
  totales: ['Over2.5', 'Under2.5'],
  base: [
    'L⊗Over', 'E⊗Over', 'V⊗Over',
    'L⊗Under', 'E⊗Under', 'V⊗Under'
  ],
  indice: 'k = 3*t + r   (t=0 Over, t=1 Under; r=0 L, 1 E, 2 V)'
};

/* ------------------------------------------------------------------ *
 * Utilidades internas
 * ------------------------------------------------------------------ */

function num(x, d) { const v = Number(x); return Number.isFinite(v) ? v : d; }
function clamp01(x, defecto = 0) {
  const v = num(x, defecto);
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}
function asegurar6(p) {
  const arr = Array.isArray(p) ? p.slice(0, DIM) : [];
  const out = new Array(DIM);
  for (let i = 0; i < DIM; i++) out[i] = num(arr[i], 0);
  return A.normalizar(out);
}
function sumaMatrices(...Ms) {
  const R = A.ceros(DIM);
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++) {
      let sr = 0, si = 0;
      for (const M of Ms) { sr += M[i][j].re; si += M[i][j].im; }
      R[i][j] = A.c(sr, si);
    }
  return R;
}
function maxDif(X, Y) {
  let m = 0;
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++)
      m = Math.max(m, Math.sqrt(A.abs2(A.sub(X[i][j], Y[i][j]))));
  return m;
}
function kl(pAntes, qDespues) {
  let s = 0;
  for (let i = 0; i < pAntes.length; i++) {
    const q = Math.max(1e-12, qDespues[i]);
    const p = Math.max(1e-12, pAntes[i]);
    s += q * Math.log(q / p);
  }
  return Math.max(0, s);
}

/* ------------------------------------------------------------------ *
 * Parámetros
 * ------------------------------------------------------------------ */

function crearParametros() {
  // Valores INICIALES deterministas (sin Math.random). Se ajustan por MLE.
  return {
    angulos: [ // 5 = DIM-1 pares consecutivos (0,1),(1,2),(2,3),(3,4),(4,5)
      { theta: 0.35, fase: 0.10 },
      { theta: -0.20, fase: 0.25 },
      { theta: 0.15, fase: -0.15 },
      { theta: 0.28, fase: 0.05 },
      { theta: -0.12, fase: 0.20 }
    ],
    fasesEstado: [0.0, 0.6, 1.1, 1.7, 2.3, 2.9], // 6 fases relativas
    ruido: 0.02,
    coherencia: 0.15,
    lambdaMezcla: 0.0 // mezcla depolarizante adicional (reserva; por defecto 0, no optimizada)
  };
}

/* ------------------------------------------------------------------ *
 * Construcción de la matriz de densidad
 * ------------------------------------------------------------------ */

/**
 * rho = (1-w)·[ (1-coherencia)·diag(p) + coherencia·|psi><psi| ] + w·I/d
 * donde psi_k = sqrt(p_k)·exp(i·fasesEstado[k]) y w = ruido + lambdaMezcla.
 *
 * Escalar la parte OFF-DIAGONAL por `coherencia` es EXACTAMENTE un canal de
 * defaseo: (1-c)·diag(p) + c·|psi><psi| (combinación convexa de PSD -> PSD).
 * El ruido es una mezcla depolarizante con I/d (también PSD). proyectarPSD
 * garantiza hermiticidad, PSD y traza 1 de forma numéricamente estable.
 */
function construirRho(pJoint, params) {
  const P = params || crearParametros();
  const p = asegurar6(pJoint);
  const fases = P.fasesEstado || [];

  const psi = new Array(DIM);
  for (let k = 0; k < DIM; k++) {
    const amp = Math.sqrt(p[k]);
    const f = num(fases[k], 0);
    psi[k] = A.c(amp * Math.cos(f), amp * Math.sin(f));
  }
  const pure = A.ceros(DIM); // |psi><psi|
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++)
      pure[i][j] = A.mul(psi[i], A.conj(psi[j]));

  const coh = clamp01(P.coherencia, 0.15);
  const w = clamp01(num(P.ruido, 0.02) + num(P.lambdaMezcla, 0), 0.02);

  const base = A.ceros(DIM);
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++) {
      const diag = (i === j) ? A.c(p[i], 0) : A.c(0, 0);
      base[i][j] = A.add(A.escala(diag, 1 - coh), A.escala(pure[i][j], coh));
    }

  const I = A.identidad(DIM);
  const mezcla = A.ceros(DIM);
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++)
      mezcla[i][j] = A.add(A.escala(base[i][j], 1 - w), A.escala(I[i][j], w / DIM));

  return A.proyectarPSD(mezcla, 1e-8);
}

/* ------------------------------------------------------------------ *
 * POVM (medición en base rotada -> interferencia)
 * ------------------------------------------------------------------ */

/**
 * Convenio (documentado y consistente):  M_k = U† |k><k| U,
 * con U = unitariaDesdeAngulos(d, angulos). Como U es unitaria:
 *   - Σ_k M_k = U† I U = I  (POVM completa);
 *   - cada M_k es un proyector de rango 1 conjugado -> PSD.
 *
 * Efectos agregados:
 *   M1X2[r] = Σ_t M_{3t+r}      (r = L,E,V; suma sobre Over/Under)
 *   MOver   = [ Σ_r M_r , Σ_r M_{3+r} ]  (Over2.5 / Under2.5)
 *   MJoint  = [M_0 .. M_5]
 * Todos suman I y son PSD; las clases son consistentes:
 *   tr(rho M1X2[r]) = Σ_t tr(rho MJoint[3t+r]).
 */
function operadoresMedicion(params) {
  const P = params || crearParametros();
  const U = A.unitariaDesdeAngulos(DIM, P.angulos);
  const Ud = A.dag(U); // U†
  const Mk = [];
  for (let k = 0; k < DIM; k++) {
    const Pk = A.ceros(DIM);
    Pk[k][k] = A.c(1, 0);
    Mk.push(A.mulMat(A.mulMat(Ud, Pk), U));
  }
  const M1X2 = [
    sumaMatrices(Mk[0], Mk[3]), // L  (t=0 -> k=0, t=1 -> k=3)
    sumaMatrices(Mk[1], Mk[4]), // E
    sumaMatrices(Mk[2], Mk[5])  // V
  ];
  const MOver = [
    sumaMatrices(Mk[0], Mk[1], Mk[2]), // Over  (t=0)
    sumaMatrices(Mk[3], Mk[4], Mk[5])  // Under (t=1)
  ];
  return { M1X2, MOver, MJoint: Mk };
}

function medir1X2(rho, params) {
  const ops = operadoresMedicion(params);
  return A.normalizar(ops.M1X2.map(M => A.medir(rho, M)));
}
function medirTotales(rho, params) {
  const ops = operadoresMedicion(params);
  return A.normalizar(ops.MOver.map(M => A.medir(rho, M)));
}

/* ------------------------------------------------------------------ *
 * Evidencia en vivo -> efecto de Kraus -> regla de Lüders
 * ------------------------------------------------------------------ */

/**
 * Pesos por estado k = f(marcador parcial Poisson + intensidad de llegadas
 * + minuto + rojas). Se mezclan con el uniforme para que NUNCA sean 0.
 * Devuelve 6 pesos normalizados (>0).
 */
function pesosPorEstado(ev) {
  const E = ev || {};
  const gL = Math.max(0, num(E.golesLocal, 0));
  const gV = Math.max(0, num(E.golesVisita, 0));
  const min = Math.max(0, num(E.minuto, 0));
  const frac = Math.min(1.2, min / 90);       // fracción de partido jugada
  const rem = Math.max(0, 1 - frac);
  const lamL0 = Math.max(0.05, num(E.lambdaL, 1.2));
  const lamV0 = Math.max(0.05, num(E.lambdaV, 1.2));
  const taL = Math.max(0, num(E.tirosArcoL, 0));
  const taV = Math.max(0, num(E.tirosArcoV, 0));
  const coL = Math.max(0, num(E.cornersL, 0));
  const coV = Math.max(0, num(E.cornersV, 0));
  const roL = Math.min(2, Math.max(0, num(E.rojasL, 0)));
  const roV = Math.min(2, Math.max(0, num(E.rojasV, 0)));

  // Poisson del marcador parcial: verosimilitud de (gL,gV) dado lo jugado.
  const pois = (g, mu) => {
    let t = Math.exp(-mu);
    const n = Math.floor(g);
    for (let m = 1; m <= n; m++) t *= mu / m;
    return t;
  };
  const muL = lamL0 * Math.min(frac, 1);
  const muV = lamV0 * Math.min(frac, 1);
  const lik = Math.min(1, pois(gL, muL) * pois(gV, muV) + 1e-9); // (0,1]

  // Llegadas reales y penalización por expulsiones.
  const facL = 1 - 0.25 * roL, facV = 1 - 0.25 * roV;
  const lleL = (taL + 0.35 * coL) * facL;
  const lleV = (taV + 0.35 * coV) * facV;
  const lamL = lamL0 * facL, lamV = lamV0 * facV;

  // Goles esperados que quedan, con empuje por el ritmo de llegadas.
  const addL = lamL * rem + 0.05 * lleL * rem;
  const addV = lamV * rem + 0.05 * lleV * rem;

  // Preferencia 1X2 (diferencial proyectado, tipo Skellam vía softmax).
  let z = (gL - gV) + (addL - addV) + 0.15 * (lleL - lleV) - 0.8 * (roL - roV);
  z = Math.max(-6, Math.min(6, z));
  const prefR = [Math.exp(z), 1.0, Math.exp(-z)]; // L, E, V

  // Preferencia Totales (Over/Under) desde el total de goles proyectado.
  const expTotal = (gL + gV) + addL + addV;
  const sOver = 1 / (1 + Math.exp(-1.4 * (expTotal - 2.5)));
  const prefT = [sOver + 0.05, (1 - sOver) + 0.05]; // evita ceros

  // Confianza creciente con el minuto y con la verosimilitud Poisson.
  const conf = Math.min(0.95, (0.25 + 0.7 * Math.min(frac, 1)) * (0.6 + 0.4 * lik));

  const pesos = new Array(DIM);
  for (let k = 0; k < DIM; k++) {
    const t = Math.floor(k / 3), r = k % 3;
    const forma = prefR[r] * prefT[t];
    pesos[k] = (1 - conf) + conf * forma; // siempre > 0
  }
  return A.normalizar(pesos);
}

/**
 * K = diag(sqrt(peso_k / maxPeso))  (operador de efecto positivo, K ≤ I).
 * rho' = K rho K† / tr(K rho K†)   (K† = K, diagonal real): regla de Lüders.
 * Devuelve { rho, traza, gananciaInfo } donde gananciaInfo = KL(despues||antes)
 * sobre medir1X2, para auditar que la evidencia cambió REALMENTE el estado.
 * Estable: pesos con epsilon; si tr ~ 0 devuelve rho sin cambios.
 */
function actualizarConEvidencia(rho, evidencia, params) {
  const P = params || crearParametros();
  const antes = medir1X2(rho, P);
  const pesos = pesosPorEstado(evidencia);
  let maxP = 1e-12;
  for (const w of pesos) maxP = Math.max(maxP, w);

  const K = A.ceros(DIM);
  for (let i = 0; i < DIM; i++)
    K[i][i] = A.c(Math.sqrt(Math.max(pesos[i], 1e-12) / maxP), 0);

  const KR = A.mulMat(K, rho);
  const KRK = A.mulMat(KR, K);
  const tr = A.trazaReal(KRK);
  if (!(tr > 1e-15) || !Number.isFinite(tr))
    return { rho, traza: tr, gananciaInfo: 0 }; // traza ~0: sin cambios

  const rhoN = A.ceros(DIM);
  for (let i = 0; i < DIM; i++)
    for (let j = 0; j < DIM; j++)
      rhoN[i][j] = A.c(KRK[i][j].re / tr, KRK[i][j].im / tr);

  const despues = medir1X2(rhoN, P);
  return { rho: rhoN, traza: tr, gananciaInfo: kl(antes, despues) };
}

/* ------------------------------------------------------------------ *
 * Predicción (atajo)
 * ------------------------------------------------------------------ */

function predecir(pJoint, params) {
  const P = params || crearParametros();
  const rho = construirRho(pJoint, P);
  return { rho, p1X2: medir1X2(rho, P), pTotales: medirTotales(rho, P) };
}

/* ------------------------------------------------------------------ *
 * MLE (descenso por coordenadas + diferencias finitas)
 * ------------------------------------------------------------------ */

/**
 * Submuestra ESTRATIFICADA determinista por y (sin Math.random).
 * `semilla` sólo fija la fase del muestreo sistemático.
 */
function prepararMuestras(datos, maxMuestras, semilla) {
  const N = datos.length;
  const indices = [];
  if (N <= maxMuestras) {
    for (let i = 0; i < N; i++) indices.push(i);
  } else {
    const grupos = [[], [], []];
    for (let i = 0; i < N; i++) {
      const y = datos[i] && datos[i].y;
      grupos[(y === 0 || y === 1 || y === 2) ? y : 0].push(i);
    }
    const fase = (Math.abs(Math.floor(semilla)) % 997) / 997;
    for (let g = 0; g < 3; g++) {
      const arr = grupos[g];
      if (!arr.length) continue;
      const cuota = Math.max(1, Math.round(maxMuestras * arr.length / N));
      const paso = arr.length / cuota;
      for (let n = 0; n < cuota; n++)
        indices.push(arr[Math.min(arr.length - 1, Math.floor((n + fase) * paso))]);
    }
  }
  const out = new Array(indices.length);
  for (let m = 0; m < indices.length; m++) {
    const d = datos[indices[m]] || {};
    const p = asegurar6(d.pJoint);
    out[m] = {
      p,
      sqrtP: p.map(Math.sqrt),
      y: (d.y === 0 || d.y === 1 || d.y === 2) ? d.y : 0
    };
  }
  return out;
}

/**
 * Contexto precomputado por evaluación (depende SÓLO de params, no de fila).
 * Identidad algebraica usada para velocidad (exacta para params válidos):
 *   sigma = U rho U† ;  p_k^joint = sigma[k][k]
 *   sigma[k][k] = a·|amp_k|² + b·q_k + c0
 *     amp_k = Σ_i U[k][i]·psi_i ,  q_k = Σ_i |U[k][i]|²·p_i
 *     a = coh(1-w), b = (1-coh)(1-w), c0 = w/DIM
 *   proyectarPSD añade eps·I y renormaliza:  p_r = (Σ_{k∈S_r} sigma_k + 2eps)/(1+DIM·eps)
 * Se verifica contra la ruta pública en la auto-comprobación.
 */
function contexto(P) {
  const U = A.unitariaDesdeAngulos(DIM, P.angulos);
  const u2 = new Array(DIM);
  for (let k = 0; k < DIM; k++) {
    u2[k] = new Array(DIM);
    for (let i = 0; i < DIM; i++) u2[k][i] = A.abs2(U[k][i]); // |U[k][i]|²
  }
  const coh = clamp01(P.coherencia, 0.15);
  const w = clamp01(num(P.ruido, 0.02) + num(P.lambdaMezcla, 0), 0.02);
  const cosF = new Array(DIM), sinF = new Array(DIM);
  const fas = P.fasesEstado || [];
  for (let i = 0; i < DIM; i++) {
    const f = num(fas[i], 0);
    cosF[i] = Math.cos(f); sinF[i] = Math.sin(f);
  }
  const EPS = 1e-8;
  return {
    U, u2, cosF, sinF,
    a: coh * (1 - w), b: (1 - coh) * (1 - w), c0: w / DIM,
    eps: EPS, denom: 1 + DIM * EPS
  };
}

function predRapida(m, ctx) {
  const { U, u2, cosF, sinF, a, b, c0, eps, denom } = ctx;
  const sig = new Array(DIM);
  for (let k = 0; k < DIM; k++) {
    let ar = 0, ai = 0, q = 0;
    for (let i = 0; i < DIM; i++) {
      const sp = m.sqrtP[i];
      const pr = sp * cosF[i], pi = sp * sinF[i]; // psi_i
      const ukr = U[k][i].re, uki = U[k][i].im;
      ar += ukr * pr - uki * pi;
      ai += ukr * pi + uki * pr;
      q += u2[k][i] * m.p[i];
    }
    sig[k] = a * (ar * ar + ai * ai) + b * q + c0;
  }
  let pL = (sig[0] + sig[3] + 2 * eps) / denom;
  let pE = (sig[1] + sig[4] + 2 * eps) / denom;
  let pV = (sig[2] + sig[5] + 2 * eps) / denom;
  pL = pL > 0 ? pL : 0; pE = pE > 0 ? pE : 0; pV = pV > 0 ? pV : 0;
  const s = pL + pE + pV;
  if (s > 0) return [pL / s, pE / s, pV / s];
  return [1 / 3, 1 / 3, 1 / 3];
}

function logLoss(P, muestras) {
  if (!muestras.length) return 0;
  const ctx = contexto(P);
  let loss = 0;
  for (const m of muestras) {
    const p = predRapida(m, ctx);
    const py = m.y === 0 ? p[0] : (m.y === 1 ? p[1] : p[2]);
    loss += -Math.log(Math.max(py, 1e-9));
  }
  return loss / muestras.length;
}

function coordsDe(P) {
  const coords = [];
  for (let i = 0; i < (P.angulos || []).length; i++) {
    coords.push({ t: 'ang', i, campo: 'theta' });
    coords.push({ t: 'ang', i, campo: 'fase' });
  }
  for (let i = 0; i < (P.fasesEstado || []).length; i++)
    coords.push({ t: 'fas', i });
  coords.push({ t: 'ruido' });
  coords.push({ t: 'coherencia' });
  return coords;
}
function obtener(P, cd) {
  if (cd.t === 'ang') return P.angulos[cd.i][cd.campo];
  if (cd.t === 'fas') return P.fasesEstado[cd.i];
  if (cd.t === 'ruido') return P.ruido;
  return P.coherencia;
}
function poner(P, cd, v) {
  if (!Number.isFinite(v)) return;
  if (cd.t === 'ang') P.angulos[cd.i][cd.campo] = v;
  else if (cd.t === 'fas') P.fasesEstado[cd.i] = v;
  else if (cd.t === 'ruido') P.ruido = clamp01(v, 0.02);
  else P.coherencia = clamp01(v, 0.15);
}

/**
 * MLE: minimiza log-loss = media(-log(max(p_pred[y],1e-9))) sobre
 * medir1X2(construirRho(pJoint)). Optimiza angulos[].theta/fase,
 * fasesEstado[], ruido y coherencia. Determinista, sin Math.random.
 */
function ajustar(datos, opciones = {}) {
  const O = opciones || {};
  const arr = Array.isArray(datos) ? datos : [];
  const maxMuestras = Math.max(1, Math.floor(num(O.maxMuestras, 1200)) || 1200);
  const iterMax = Math.min(150, Math.max(1, Math.floor(num(O.iteraciones, 80)) || 80));
  const semilla = num(O.semilla, 0);
  const doLog = O.log === true;

  const params = cargar(O.paramsIniciales || crearParametros());
  const muestras = prepararMuestras(arr, maxMuestras, semilla);
  const coords = coordsDe(params);

  const evaluar = (P) => logLoss(P, muestras);
  const evaluarCon = (P, cd, v) => {
    const old = obtener(P, cd);
    poner(P, cd, v);
    const l = evaluar(P);
    poner(P, cd, old);
    return l;
  };

  const L0 = evaluar(params);
  const historial = [L0];
  let L = L0, paso = 0.08, iterHechas = 0;

  for (let it = 0; it < iterMax; it++) {
    iterHechas++;
    const antesSweep = L;
    for (const cd of coords) {
      const val = obtener(params, cd);
      const h = paso;
      const Lp = evaluarCon(params, cd, val + h);
      const Lm = evaluarCon(params, cd, val - h);
      let bestL = L, bestV = val;
      if (Lp < bestL) { bestL = Lp; bestV = val + h; }
      if (Lm < bestL) { bestL = Lm; bestV = val - h; }
      if (bestV !== val) { poner(params, cd, bestV); L = bestL; }
    }
    historial.push(L);
    if (doLog) console.log(`[ajustar] barrido ${it + 1}: logLoss=${L.toFixed(6)} paso=${paso.toFixed(4)}`);
    if (antesSweep - L < 1e-6) break; // early-stop
    paso *= 0.97;                      // reducción gradual
    if (paso < 1e-4) paso = 1e-4;
  }

  return {
    params,
    logLossInicial: L0,
    logLossFinal: L,
    iteraciones: iterHechas,
    historial
  };
}

/* ------------------------------------------------------------------ *
 * Serialización / validación / descripción
 * ------------------------------------------------------------------ */

function serializar(params) {
  const P = params || crearParametros();
  const base = crearParametros();
  const ang = Array.isArray(P.angulos) ? P.angulos : [];
  const fas = Array.isArray(P.fasesEstado) ? P.fasesEstado : [];
  return {
    angulos: base.angulos.map((a, i) => ({
      theta: num(ang[i] && ang[i].theta, a.theta),
      fase: num(ang[i] && ang[i].fase, a.fase)
    })),
    fasesEstado: base.fasesEstado.map((f, i) => num(fas[i], f)),
    ruido: num(P.ruido, base.ruido),
    coherencia: num(P.coherencia, base.coherencia),
    lambdaMezcla: num(P.lambdaMezcla, base.lambdaMezcla)
  };
}
function cargar(obj) {
  if (!obj || typeof obj !== 'object') return crearParametros();
  return serializar(obj); // normaliza longitudes y valores con la plantilla
}

function validar(params) {
  const P = params || crearParametros();
  const errores = [];
  const pPrueba = [0.2, 0.05, 0.12, 0.13, 0.2, 0.3];
  let traza = 0, esPSD = false, sumaPOVM = false;
  try {
    const rho = construirRho(pPrueba, P);
    const herm = A.esHermitica(rho, 1e-8);
    traza = A.trazaReal(rho);
    esPSD = A.esPSD(rho);
    if (!herm) errores.push('rho no es hermítica');
    if (Math.abs(traza - 1) > 1e-6) errores.push(`traza(rho)=${traza} != 1`);
    if (!esPSD) errores.push('rho no es PSD');

    const ops = operadoresMedicion(P);
    const I = A.identidad(DIM);
    const d1 = maxDif(sumaMatrices(...ops.M1X2), I);
    const d2 = maxDif(sumaMatrices(...ops.MOver), I);
    const dJ = maxDif(sumaMatrices(...ops.MJoint), I);
    sumaPOVM = (d1 <= 1e-6 && d2 <= 1e-6 && dJ <= 1e-6);
    if (d1 > 1e-6) errores.push(`POVM 1X2 no suma I (err=${d1})`);
    if (d2 > 1e-6) errores.push(`POVM Totales no suma I (err=${d2})`);
    if (dJ > 1e-6) errores.push(`POVM Joint no suma I (err=${dJ})`);
    for (const M of ops.M1X2.concat(ops.MOver, ops.MJoint)) {
      if (!A.esPSD(M)) { errores.push('algún efecto POVM no es PSD'); break; }
    }
  } catch (e) {
    errores.push('excepción: ' + e.message);
  }
  return { ok: errores.length === 0, errores, traza, esPSD, sumaPOVM };
}

function describir() {
  return [
    'Modelo de probabilidad CUÁNTICO-INSPIRADO (mecánica cuántica como ÁLGEBRA LINEAL).',
    'Matriz de DENSIDAD rho (6x6, hermítica, PSD, traza 1) sobre',
    'H = H_resultado(3: |L>,|E>,|V>) ⊗ H_totales(2: |Over2.5>,|Under2.5>).',
    'POVM en BASE ROTADA U(ángulos) => INTERFERENCIA controlada por coherencias.',
    'Actualización de LÜDERS / KRAUS con evidencia en vivo (operador de efecto K).',
    '',
    'HONESTIDAD CRÍTICA:',
    ' - Se EJECUTA EN CPU con números complejos en punto flotante.',
    ' - NO hay qubits, NO hay QPU, NO es computación cuántica en hardware.',
    ' - Las COHERENCIAS (off-diagonal), las FASES DE ESTADO y los ÁNGULOS de',
    '   la POVM se ESTIMAN de datos históricos por máxima verosimilitud (MLE);',
    '   NO se fijan a mano ni son "porcentajes de confianza" inventados.',
    ' - Salidas = PROBABILIDADES de medir1X2 / medirTotales, falsables y auditables',
    '   (gananciaInfo = KL antes/después de asimilar evidencia).'
  ].join('\n');
}

module.exports = {
  DIM, ETIQUETAS,
  crearParametros,
  construirRho,
  operadoresMedicion,
  medir1X2,
  medirTotales,
  actualizarConEvidencia,
  predecir,
  ajustar,
  serializar,
  cargar,
  validar,
  describir
};

/* ------------------------------------------------------------------ *
 * Auto-comprobación:  node ia/cerebro_cuantico.js
 * (verifica que la ruta rápida del MLE coincide con la ruta pública)
 * ------------------------------------------------------------------ */
if (require.main === module) {
  try {
    const P = crearParametros();
    const j = [0.2, 0.05, 0.12, 0.13, 0.2, 0.3];
    const v = validar(P);
    if (!v.ok) throw new Error('validar() falló: ' + JSON.stringify(v.errores));

    // Consistencia ruta rápida vs ruta pública (construirRho + medir1X2).
    const ctx = contexto(P);
    const m = { p: A.normalizar(j), sqrtP: A.normalizar(j).map(Math.sqrt), y: 0 };
    const rap = predRapida(m, ctx);
    const pub = medir1X2(construirRho(j, P), P);
    for (let i = 0; i < 3; i++)
      if (Math.abs(rap[i] - pub[i]) > 1e-6)
        throw new Error(`ruta rápida != pública en ${i}: ${rap[i]} vs ${pub[i]}`);

    // Consistencia también tras variar parámetros (coherencia/ruido/ángulos).
    const P2 = cargar(P);
    P2.coherencia = 0.8; P2.ruido = 0.3; P2.angulos[2].theta = -0.9;
    const ctx2 = contexto(P2);
    const rap2 = predRapida(m, ctx2);
    const pub2 = medir1X2(construirRho(j, P2), P2);
    for (let i = 0; i < 3; i++)
      if (Math.abs(rap2[i] - pub2[i]) > 1e-6)
        throw new Error(`ruta rápida(P2) != pública en ${i}: ${rap2[i]} vs ${pub2[i]}`);

    console.log('OK  ia/cerebro_cuantico.js: validar().ok=true y ruta rápida == ruta pública.');
  } catch (e) {
    console.error('FAIL ia/cerebro_cuantico.js:', e.message);
    process.exitCode = 1;
  }
}
