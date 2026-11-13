'use strict';
/**
 * ia/algebra_compleja.js
 *
 * Álgebra lineal compleja minimalista para un modelo de probabilidad
 * cuántico-INSPIRADO. Node.js puro, CERO dependencias.
 *
 * HONESTIDAD: esto es MECÁNICA CUÁNTICA COMO ÁLGEBRA LINEAL (números
 * complejos en punto flotante ejecutados en CPU). NO es computación
 * cuántica en hardware: no hay qubits, no hay QPU, no hay aceleración
 * cuántica. Es el sustrato matemático (matrices de densidad, POVM,
 * unitarias) de un modelo estadístico entrenable y falsable.
 *
 * Representación:
 *   - Complejo: { re, im }
 *   - Matriz: array de arrays de complejos (M[i][fila] -> M[i][j])
 */

/* ------------------------------------------------------------------ *
 * Escalares complejos
 * ------------------------------------------------------------------ */

function c(re = 0, im = 0) {
  let r = typeof re === 'number' ? re : Number(re);
  let i = typeof im === 'number' ? im : Number(im);
  if (!Number.isFinite(r)) r = 0;
  if (!Number.isFinite(i)) i = 0;
  return { re: r, im: i };
}
const C = c; // alias

function asC(x) { return (x && typeof x === 'object') ? x : c(x, 0); }

function add(a, b) {
  a = asC(a); b = asC(b);
  return { re: a.re + b.re, im: a.im + b.im };
}
function sub(a, b) {
  a = asC(a); b = asC(b);
  return { re: a.re - b.re, im: a.im - b.im };
}
function mul(a, b) {
  a = asC(a); b = asC(b);
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}
function div(a, b) {
  a = asC(a); b = asC(b);
  const den = b.re * b.re + b.im * b.im;
  if (!(den > 0) || !Number.isFinite(den))
    throw new Error('div: división por cero complejo (|b|² = 0)');
  return {
    re: (a.re * b.re + a.im * b.im) / den,
    im: (a.im * b.re - a.re * b.im) / den
  };
}
function conj(a) { a = asC(a); return { re: a.re, im: -a.im }; }
function abs2(a) { a = asC(a); return a.re * a.re + a.im * a.im; }

/** Escala un complejo por un real; acepta escala(z,k) y escala(k,z). */
function escala(a, b) {
  if (typeof a === 'number' && b && typeof b === 'object')
    return { re: b.re * a, im: b.im * a };
  if (a && typeof a === 'object' && typeof b === 'number')
    return { re: a.re * b, im: a.im * b };
  if (a && typeof a === 'object' && b && typeof b === 'object')
    return mul(a, b);
  return c(Number(a) * Number(b), 0);
}

/* ------------------------------------------------------------------ *
 * Matrices (internas)
 * ------------------------------------------------------------------ */

function crearMatriz(f, col) {
  const M = new Array(f);
  for (let i = 0; i < f; i++) {
    const fila = new Array(col);
    for (let j = 0; j < col; j++) fila[j] = { re: 0, im: 0 };
    M[i] = fila;
  }
  return M;
}
function enteroPositivo(d, nombre) {
  if (!Number.isInteger(d) || d <= 0)
    throw new Error(`${nombre}: se esperaba un entero positivo (recibido ${d})`);
  return d;
}
/** Devuelve {f, c} y valida que todas las filas tengan la misma longitud. */
function forma(M, nombre = 'M') {
  if (!Array.isArray(M) || M.length === 0 || !Array.isArray(M[0]))
    throw new Error(`${nombre}: se esperaba una matriz no vacía (array de arrays de complejos)`);
  const f = M.length, col = M[0].length;
  for (let i = 0; i < f; i++)
    if (!Array.isArray(M[i]) || M[i].length !== col)
      throw new Error(`${nombre}: filas de longitudes inconsistentes (fila ${i}: ${M[i] && M[i].length} cols, esperadas ${col})`);
  return { f, c: col };
}
function validarCuadrada(M, nombre = 'M') {
  const { f, c } = forma(M, nombre);
  if (f !== c) throw new Error(`${nombre}: la matriz debe ser cuadrada (es ${f}x${c})`);
  return f;
}
function escalarMatriz(M, s) {
  const { f, c } = forma(M, 'escalarMatriz');
  const R = crearMatriz(f, c);
  for (let i = 0; i < f; i++)
    for (let j = 0; j < c; j++) R[i][j] = { re: M[i][j].re * s, im: M[i][j].im * s };
  return R;
}
function sumarDiagonal(M, delta) {
  const d = validarCuadrada(M, 'sumarDiagonal');
  const R = copiar(M);
  for (let i = 0; i < d; i++) R[i][i] = { re: R[i][i].re + delta, im: R[i][i].im };
  return R;
}

/* ------------------------------------------------------------------ *
 * Constructores y copia
 * ------------------------------------------------------------------ */

function ceros(d) { enteroPositivo(d, 'ceros(d)'); return crearMatriz(d, d); }
function identidad(d) {
  enteroPositivo(d, 'identidad(d)');
  const M = crearMatriz(d, d);
  for (let i = 0; i < d; i++) M[i][i] = { re: 1, im: 0 };
  return M;
}
function copiar(M) {
  if (Array.isArray(M)) {
    return M.map(fila => Array.isArray(fila)
      ? fila.map(z => (z && typeof z === 'object') ? { re: z.re, im: z.im } : z)
      : ((fila && typeof fila === 'object') ? { re: fila.re, im: fila.im } : fila));
  }
  if (M && typeof M === 'object') return { re: M.re, im: M.im };
  return M;
}

/* ------------------------------------------------------------------ *
 * Operaciones matriciales
 * ------------------------------------------------------------------ */

function traza(M) {
  const d = validarCuadrada(M, 'traza(M)');
  let re = 0, im = 0;
  for (let i = 0; i < d; i++) { re += M[i][i].re; im += M[i][i].im; }
  return { re, im };
}
function trazaReal(M) { return traza(M).re; }

function mulMat(A, B) {
  const a = forma(A, 'mulMat(A)'), b = forma(B, 'mulMat(B)');
  if (a.c !== b.f)
    throw new Error(`mulMat: dimensiones incompatibles A(${a.f}x${a.c}) · B(${b.f}x${b.c}); B debía tener ${a.c} filas`);
  const R = crearMatriz(a.f, b.c);
  for (let i = 0; i < a.f; i++)
    for (let j = 0; j < b.c; j++) {
      let sr = 0, si = 0;
      for (let k = 0; k < a.c; k++) {
        const x = A[i][k], y = B[k][j];
        sr += x.re * y.re - x.im * y.im;
        si += x.re * y.im + x.im * y.re;
      }
      R[i][j] = { re: sr, im: si };
    }
  return R;
}
/** Conjugada traspuesta (daga). */
function dag(M) {
  const { f, c } = forma(M, 'dag(M)');
  const R = crearMatriz(c, f);
  for (let i = 0; i < f; i++)
    for (let j = 0; j < c; j++) R[j][i] = conj(M[i][j]);
  return R;
}
function hermitizar(M) {
  const d = validarCuadrada(M, 'hermitizar(M)');
  const H = crearMatriz(d, d), D = dag(M);
  for (let i = 0; i < d; i++)
    for (let j = 0; j < d; j++)
      H[i][j] = { re: (M[i][j].re + D[i][j].re) / 2, im: (M[i][j].im + D[i][j].im) / 2 };
  return H;
}
function esHermitica(M, tol = 1e-9) {
  const d = validarCuadrada(M, 'esHermitica(M)');
  const T = Math.max(0, Number(tol) || 0);
  for (let i = 0; i < d; i++)
    for (let j = 0; j < d; j++)
      if (Math.sqrt(abs2(sub(M[i][j], conj(M[j][i])))) > T) return false;
  return true;
}

/* ------------------------------------------------------------------ *
 * Cholesky hermítico complejo: M = L·L†  (L triangular inferior)
 * ------------------------------------------------------------------ */

/**
 * Algoritmo estándar para matrices hermíticas definidas positivas.
 *   L[j][j] = sqrt(M[j][j] - Σ_{k<j} |L[j][k]|²)
 *   L[i][j] = (M[i][j] - Σ_{k<j} L[i][k]·conj(L[j][k])) / L[j][j],  i>j
 * Tolera matrices semidefinidas (pivotes ~0) y rechaza las indefinidas.
 * @returns {{ok:boolean, L:Array|null}}
 */
function choleskyHermitica(M, tol = 1e-12) {
  const d = validarCuadrada(M, 'choleskyHermitica(M)');
  const T = Math.max(0, Number(tol) || 0);
  const pivTol = 1e-14;
  const L = crearMatriz(d, d);
  for (let j = 0; j < d; j++) {
    let s = M[j][j].re; // diagonal real (hermítica)
    for (let k = 0; k < j; k++) s -= abs2(L[j][k]);
    if (s < -T) return { ok: false, L: null };
    const piv = Math.sqrt(Math.max(s, 0));
    L[j][j] = { re: piv, im: 0 };
    for (let i = j + 1; i < d; i++) {
      let nr = M[i][j].re, ni = M[i][j].im;
      for (let k = 0; k < j; k++) {
        const p = mul(L[i][k], conj(L[j][k]));
        nr -= p.re; ni -= p.im;
      }
      if (piv > pivTol) {
        L[i][j] = { re: nr / piv, im: ni / piv };
      } else {
        // Pivote ~0: para una PSD real el numerador también debe ser ~0.
        if (Math.sqrt(nr * nr + ni * ni) > T) return { ok: false, L: null };
        L[i][j] = { re: 0, im: 0 };
      }
    }
  }
  return { ok: true, L };
}

function esPSD(M) {
  try {
    if (!esHermitica(M, 1e-8)) return false;
    const r = choleskyHermitica(M, 1e-9);
    if (!r.ok) return false;
    // Verificación extra: L·L† debe reconstruir M.
    const LL = mulMat(r.L, dag(r.L));
    const d = M.length;
    let maxErr = 0;
    for (let i = 0; i < d; i++)
      for (let j = 0; j < d; j++)
        maxErr = Math.max(maxErr, Math.sqrt(abs2(sub(M[i][j], LL[i][j]))));
    return maxErr <= 1e-6;
  } catch (e) { return false; }
}

/**
 * Garantiza una matriz de densidad: hermítica, PSD y traza 1.
 * Estrategia robusta (sin autovalores explícitos):
 *   1) hermitiza y normaliza la traza;
 *   2) estima |autovalor más negativo| con búsqueda binaria sobre el
 *      menor desplazamiento 'delta' que hace (H + delta·I) definida positiva;
 *   3) añade (eps + delta)·I  ==  (eps + |minAuto|)·I;
 *   4) renormaliza la traza a 1, lo cual equivale a MEZCLAR con I/d.
 * Nunca destruye el estado: si ya es PSD, delta=0 y sólo añade eps·I.
 */
function proyectarPSD(M, eps = 1e-8) {
  const d = validarCuadrada(M, 'proyectarPSD(M)');
  const I = identidad(d);
  let H = hermitizar(M);
  let tr = trazaReal(H);
  if (!(tr > 0) || !Number.isFinite(tr)) return escalarMatriz(I, 1 / d);
  H = escalarMatriz(H, 1 / tr);

  const E = Math.max(0, Number(eps) || 0);
  const pd = (delta) => choleskyHermitica(sumarDiagonal(H, delta), 1e-10).ok;

  let delta = 0;
  if (!pd(0)) {
    let hi = Math.max(E, 1e-8), guard = 0;
    while (!pd(hi) && hi < 1e6 && guard++ < 80) hi *= 2;
    let lo = 0;
    for (let it = 0; it < 50; it++) {
      const mid = (lo + hi) / 2;
      if (pd(mid)) hi = mid; else lo = mid;
    }
    delta = hi;
  }
  delta += E;
  const A = sumarDiagonal(H, delta);
  const trA = trazaReal(A); // 1 + d·delta
  return escalarMatriz(A, 1 / trA);
}

/* ------------------------------------------------------------------ *
 * Vectores, unitarias, medida
 * ------------------------------------------------------------------ */

function vectorComplejo(arr) {
  if (!Array.isArray(arr)) throw new Error('vectorComplejo: se esperaba un array');
  return arr.map(x => (x && typeof x === 'object') ? c(x.re, x.im) : c(x, 0));
}

/**
 * Rotación de Givens unitaria d×d en el bloque (i,j).
 * Bloque 2x2:  [ cosθ , -sinθ·e^{-iφ} ; sinθ·e^{iφ} , cosθ ]
 * Identidad en el resto. Con fase=0 es una rotación real.
 */
function givens(d, i, j, theta = 0, fase = 0) {
  enteroPositivo(d, 'givens(d)');
  if (!Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 || i >= d || j >= d || i === j)
    throw new Error(`givens: índices inválidos (i=${i}, j=${j}) para d=${d}`);
  const G = identidad(d);
  const ct = Math.cos(theta), st = Math.sin(theta);
  const ep = c(Math.cos(fase), Math.sin(fase)); // e^{i·fase}
  const em = conj(ep);
  G[i][i] = c(ct, 0);
  G[i][j] = mul(c(-st, 0), em);
  G[j][i] = mul(c(st, 0), ep);
  G[j][j] = c(ct, 0);
  return G;
}

/** Producto de Givens para pares consecutivos (0,1),(1,2),...,(d-2,d-1). */
function unitariaDesdeAngulos(d, angulos) {
  enteroPositivo(d, 'unitariaDesdeAngulos(d)');
  let U = identidad(d);
  for (let p = 0; p < d - 1; p++) {
    const a = (Array.isArray(angulos) && angulos[p]) || {};
    U = mulMat(U, givens(d, p, p + 1, Number(a.theta) || 0, Number(a.fase) || 0));
  }
  return U;
}

/** tr(rho·M) como REAL (>= -1e-12). Sólo calcula la traza, no el producto completo. */
function medir(rho, M) {
  const a = forma(rho, 'medir(rho)'), b = forma(M, 'medir(M)');
  if (a.f !== b.f || a.c !== b.c)
    throw new Error(`medir: rho y M deben tener la misma forma (${a.f}x${a.c} vs ${b.f}x${b.c})`);
  let re = 0;
  for (let i = 0; i < a.f; i++)
    for (let j = 0; j < a.c; j++) {
      const x = rho[i][j], y = M[j][i];
      re += x.re * y.re - x.im * y.im; // parte real de x·y
    }
  if (re < 0 && re > -1e-9) re = 0;     // ruido numérico
  return Math.max(re, -1e-12);           // suelo duro
}

function normalizar(v) {
  const out = v.map(x => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; });
  let s = 0; for (const x of out) s += x;
  if (!(s > 0) || !Number.isFinite(s)) return out.map(() => 1 / (out.length || 1));
  return out.map(x => x / s);
}

function describir() {
  return [
    'Álgebra lineal compleja minimalista (Node.js puro, sin dependencias).',
    'Complejos {re, im}; matrices = arrays de arrays de complejos.',
    'Cholesky hermítico, proyección a PSD, Givens unitarias, trazas y POVM.',
    'HONESTIDAD: es ÁLGEBRA LINEAL en punto flotante sobre CPU.',
    'No hay qubits, no hay QPU, no hay computación cuántica en hardware:',
    'es el sustrato de un modelo cuántico-INSPIRADO (mecánica cuántica como álgebra).'
  ].join('\n');
}

module.exports = {
  c, C,
  add, sub, mul, div, conj, abs2, escala,
  ceros, identidad, copiar,
  traza, mulMat, dag,
  hermitizar, esHermitica,
  choleskyHermitica, esPSD, proyectarPSD,
  trazaReal, vectorComplejo,
  givens, unitariaDesdeAngulos,
  medir, normalizar,
  describir
};

/* ------------------------------------------------------------------ *
 * Auto-comprobación ejecutable:  node ia/algebra_compleja.js
 * ------------------------------------------------------------------ */
if (require.main === module) {
  const TOL = 1e-8;
  const ok = (cond, msg) => { if (!cond) throw new Error('FAIL: ' + msg); };
  const cercaC = (z, re, im, msg) =>
    ok(Math.abs(z.re - re) < TOL && Math.abs(z.im - im) < TOL,
      `${msg} (obtenido {re:${z.re},im:${z.im}}, esperado {re:${re},im:${im}})`);
  const cercaNum = (a, b, msg) => ok(Math.abs(a - b) < TOL, `${msg} (${a} vs ${b})`);
  const identidadCerca = (M, d, msg) => {
    const I = identidad(d);
    for (let i = 0; i < d; i++) for (let j = 0; j < d; j++)
      cercaC(M[i][j], I[i][j].re, I[i][j].im, msg);
  };

  try {
    ok(C === c, 'C debe ser alias de c');
    cercaC(mul(c(0, 1), c(0, 1)), -1, 0, 'i·i = -1');
    cercaC(div(c(1, 0), c(0, 1)), 0, -1, '1/i = -i');
    cercaNum(abs2(c(3, 4)), 25, '|3+4i|² = 25');
    cercaC(conj(c(1, 2)), 1, -2, 'conj(1+2i)');
    cercaC(escala(c(2, 3), 0.5), 1, 1.5, 'escala(z,k)');
    cercaC(escala(2, c(3, 4)), 6, 8, 'escala(k,z)');
    cercaC(add(c(1, 2), c(3, -1)), 4, 1, 'add');
    cercaC(sub(c(1, 2), c(3, -1)), -2, 3, 'sub');

    const d = 6;
    cercaC(traza(identidad(d)), d, 0, 'traza(I6)');
    cercaNum(trazaReal(identidad(d)), d, 'trazaReal(I6)');

    const G = givens(d, 0, 1, 0.37, 0.21);
    identidadCerca(mulMat(dag(G), G), d, 'givens: G†G = I');

    const angs = [
      { theta: 0.3, fase: 0.1 }, { theta: -0.2, fase: 0.4 }, { theta: 0.15, fase: -0.3 },
      { theta: 0.5, fase: 0.05 }, { theta: -0.1, fase: 0.2 }
    ];
    const U = unitariaDesdeAngulos(d, angs);
    identidadCerca(mulMat(dag(U), U), d, 'unitariaDesdeAngulos: U†U = I');

    ok(esHermitica(identidad(d)), 'I es hermítica');
    const noH = crearMatriz(2, 2); noH[0][1] = c(1, 0); noH[1][0] = c(0, 0);
    ok(!esHermitica(noH), 'detecta matriz no hermítica');

    // PSD conocido: M = L·L† (L triangular inferior, diagonal real positiva)
    const L0 = crearMatriz(d, d);
    for (let i = 0; i < d; i++)
      for (let j = 0; j <= i; j++) L0[i][j] = c(0.2 * (i + 1) / (j + 1) + 0.1, 0.05 * (i - j));
    for (let i = 0; i < d; i++) L0[i][i] = c(Math.abs(L0[i][i].re) + 1, 0);
    const Mpsd = mulMat(L0, dag(L0));
    const chol = choleskyHermitica(Mpsd);
    ok(chol.ok, 'cholesky(M = L·L†) debe devolver ok=true');
    const rec = mulMat(chol.L, dag(chol.L));
    for (let i = 0; i < d; i++) for (let j = 0; j < d; j++)
      cercaC(rec[i][j], Mpsd[i][j].re, Mpsd[i][j].im, 'cholesky reconstruye M');
    ok(esPSD(Mpsd), 'esPSD(M) = true');

    const indef = crearMatriz(2, 2);
    indef[0][1] = c(1, 0); indef[1][0] = c(1, 0);
    ok(!esPSD(indef), 'esPSD rechaza [[0,1],[1,0]] (indefinida)');

    // proyectarPSD: hermítica, PSD, traza 1 para d=6 (incluido caso indefinido)
    const casi = escalarMatriz(Mpsd, 1.5);
    casi[2][2] = c(casi[2][2].re - 3, 0);
    const proj = proyectarPSD(casi);
    ok(esHermitica(proj, 1e-7), 'proyectarPSD -> hermítica');
    ok(esPSD(proj), 'proyectarPSD -> PSD');
    cercaNum(trazaReal(proj), 1, 'proyectarPSD -> traza 1');

    const rhoMix = escalarMatriz(identidad(d), 1 / d);
    cercaNum(medir(rhoMix, identidad(d)), 1, 'medir(rho,I) = tr(rho) = 1');

    const n1 = normalizar([1, 2, 3]);
    cercaNum(n1[0], 1 / 6, 'normalizar(1)'); cercaNum(n1[2], 1 / 2, 'normalizar(3)');
    const n2 = normalizar([-1, 0, 0]);
    cercaNum(n2[0], 1 / 3, 'normalizar con negativos -> uniforme');

    const v = vectorComplejo([1, 2, 3]);
    ok(v.length === 3 && v[1].re === 2 && v[1].im === 0, 'vectorComplejo');
    const cp = copiar(Mpsd); cp[0][0] = c(99, 99);
    ok(Mpsd[0][0].re !== 99, 'copiar es profundo');

    console.log('OK  ia/algebra_compleja.js: todas las auto-comprobaciones pasaron.');
  } catch (e) {
    console.error('FAIL ia/algebra_compleja.js:', e.message);
    process.exitCode = 1;
  }
}
