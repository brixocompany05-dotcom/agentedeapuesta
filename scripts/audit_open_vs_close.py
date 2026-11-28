# -*- coding: utf-8 -*-
"""
AUDITORÍA APERTURA vs CIERRE · scripts/audit_open_vs_close.py
============================================================
Audita la base histórica (holdout 2425/2526/2627, walk-forward SIN fuga)
separando el rendimiento contra cuotas de APERTURA (PSH/P>2.5/PAHH) vs
CIERRE (PSCH/PC>2.5/PCAHH) de Pinnacle.

Método:
  1) Puente a Node: replica EXACTAMENTE el walk-forward del gate
     (ia/entrenar.js [D]) con la config ganadora de informe_validacion.json
     y vuelca, por partido del holdout, las probabilidades del modelo de
     producción (ML+DC), las del DC puro, p(Over 2.5), p(BTTS) y la
     distribución P(diferencia de goles) para el hándicap.
  2) De-vig con el MÉTODO POWER: p_i ∝ o_i^(-k), resolviendo k por
     bisección para que sum(p)=1. Aplicado a apertura y cierre.
  3) Umbrales de EV 2/4/6/8% contra cuotas de APERTURA (1 apuesta por
     partido: la de mayor EV calificada).
  4) Métricas por umbral: apuestas, yield% con IC95, CLV% = media de
     (prob_cierre_sin_vig * cuota_apertura - 1), log-loss modelo vs
     apertura vs cierre (1X2).
  5) Desglose del umbral 4%: por liga, por mercado, por banda de cuota.

ADVERTENCIA METODOLÓGICA (declarada, no oculta): el modelo de producción
usa las probabilidades implícitas de APERTURA como feature (nunca las de
cierre). Por eso el EV contra apertura no es 100% out-of-sample; el test
limpio de "¿le ganamos al mercado?" es el CLV contra CIERRE.

Uso: python scripts/audit_open_vs_close.py
Salida: tablas en consola + scripts/audit_open_vs_close_resultado.json
"""

import sys, os, json, csv, math, subprocess
from datetime import datetime

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATOS = os.path.join(RAIZ, "backtest", "datos")
LIGAS = ["E0", "SP1", "I1", "D1", "F1"]
HOLDOUT = ["2425", "2526", "2627"]
UMBRAL_EV = [0.02, 0.04, 0.06, 0.08]
MAX_GOLES = 10
BANDAS = [(1.45, 1.80), (1.80, 2.30), (2.30, 3.50), (3.50, 100.0)]

# ----------------------------------------------------------------------------
# 1) PUENTE A NODE: replica el walk-forward del gate y vuelca el holdout
# ----------------------------------------------------------------------------

BRIDGE_JS = r"""
'use strict';
const path = require('path');
const fs = require('fs');
const RAIZ = path.resolve(__dirname, '..');
const U = require(path.join(RAIZ, 'ia/util'));
const { RUTAS } = require(path.join(RAIZ, 'ia/config'));
const FS = require(path.join(RAIZ, 'ia/feature_store'));
const ML = require(path.join(RAIZ, 'ia/modelo_ml'));
const ENT = require(path.join(RAIZ, 'ia/entrenar'));

const salidaPath = process.argv[2];
const MAX_GOLES = 10;
const informe = U.leerJSON(RUTAS.informe, null);
const cfg = informe && informe.config;
if (!cfg) { console.error('[bridge] informe_validacion.json sin config'); process.exit(1); }

const t0 = Date.now();
const log = (m) => console.log(`[bridge ${((Date.now() - t0) / 1000) | 0}s] ${m}`);

log(`config: ventana=${cfg.ventana} halflife=${cfg.halflifeDias}d l2DC=${cfg.l2DC} lrML=${cfg.lrML} epocas=${cfg.epocasML}`);
const store = FS.construirFeatureStore({ ventana: cfg.ventana, forzar: false });
const partidos = store.partidos;
log(`partidos en store: ${partidos.length}`);

// Dixon-Coles fuera de muestra: cada temporada se ajusta solo con temporadas previas.
const oos = ENT.oosDC(partidos, { halflifeDias: cfg.halflifeDias, l2: cfg.l2DC, iteraciones: cfg.iteracionesDC });
log(`preds DC OOS: ${oos.preds.size}`);

const filas = [];
for (const temp of ENT.TEMP_HOLDOUT) {
    const train = ENT.filasML(partidos, oos.preds, temp);       // solo temporadas < temp
    const test = ENT.filasML(partidos, oos.preds, null, temp);  // la temporada holdout
    log(`holdout ${temp}: train=${train.length} test=${test.length}`);
    if (!test.length) continue;
    const modelo = ML.entrenar(train, { lr: cfg.lrML, epocas: cfg.epocasML, l2: cfg.l2ML });
    for (const f of test) {
        const p = f.p;
        const pML = U.normalizar(ML.predecir(modelo, f.x));
        const dcPred = oos.preds.get(ENT.clave(p));
        const dif = new Array(2 * MAX_GOLES + 1).fill(0);
        let pO25 = null, pBtts = null, pDC = null;
        if (dcPred) {
            const M = dcPred.matriz;
            for (let h = 0; h < M.length; h++) {
                for (let a = 0; a < M[h].length; a++) dif[h - a + MAX_GOLES] += M[h][a];
            }
            pO25 = Number.isFinite(dcPred.pOver25) ? +dcPred.pOver25.toFixed(6) : null;
            pBtts = Number.isFinite(dcPred.pBtts) ? +dcPred.pBtts.toFixed(6) : null;
            pDC = Array.isArray(dcPred.p) ? dcPred.p.map(v => +v.toFixed(6)) : null;
        }
        filas.push({
            liga: p.liga, temp: p.temp, fecha: p.fechaISO,
            local: p.local, visita: p.visita, hg: p.hg, ag: p.ag, y: p.y,
            pML: pML.map(v => +v.toFixed(6)), pDC, pO25, pBtts, dif
        });
    }
}
log(`filas holdout totales: ${filas.length}`);
fs.writeFileSync(salidaPath, JSON.stringify({ generadoEn: new Date().toISOString(), config: cfg, filas }));
log(`escrito ${salidaPath}`);
"""

def ejecutar_bridge(ruta_json):
    # El puente debe vivir en scripts/ del repo: resuelve la raíz como __dirname/..
    bridge = os.path.join(RAIZ, "scripts", "_audit_bridge.js")
    with open(bridge, "w", encoding="utf-8") as f:
        f.write(BRIDGE_JS)
    try:
        print("[1/4] Generando probabilidades del modelo con el walk-forward del gate (Node)...")
        r = subprocess.run(["node", bridge, ruta_json], cwd=RAIZ,
                           capture_output=True, text=True, timeout=560)
        print(r.stdout.strip())
        if r.returncode != 0:
            print(r.stderr[-2000:])
            raise RuntimeError("el puente Node falló")
    finally:
        try:
            os.remove(bridge)
        except OSError:
            pass

# ----------------------------------------------------------------------------
# 2) CARGA DE CUOTAS DESDE LOS CSV (football-data) + JOIN con el holdout
# ----------------------------------------------------------------------------

def _num(x):
    try:
        v = float(x)
        return v if v > 1.01 else None
    except (TypeError, ValueError):
        return None

def _linea(x):
    try:
        v = float(x)
        return v if abs(v) < 10 else None
    except (TypeError, ValueError):
        return None

def cargar_cuotas_csv():
    """Devuelve {(liga,temp,local,visita): dict de cuotas Pinnacle apertura/cierre}."""
    mapa = {}
    for liga in LIGAS:
        for temp in HOLDOUT:
            ruta = os.path.join(DATOS, f"{liga}_{temp}.csv")
            if not os.path.exists(ruta):
                continue
            with open(ruta, encoding="utf-8-sig", newline="") as f:
                for fila in csv.DictReader(f):
                    local = (fila.get("HomeTeam") or "").strip()
                    visita = (fila.get("AwayTeam") or "").strip()
                    if not local or not visita:
                        continue
                    clave = (liga, temp, local, visita)
                    if clave in mapa:
                        continue  # doble ronda: local/visita fijo es único por temporada
                    mapa[clave] = {
                        # 2425/2526 usan PSH/PSD/PSA; 2627 usa el naming nuevo PPH/PPD/PPA
                        "apH": _num(fila.get("PSH")) or _num(fila.get("PPH")),
                        "apD": _num(fila.get("PSD")) or _num(fila.get("PPD")),
                        "apA": _num(fila.get("PSA")) or _num(fila.get("PPA")),
                        "apO25": _num(fila.get("P>2.5")), "apU25": _num(fila.get("P<2.5")),
                        "ciH": _num(fila.get("PSCH")) or _num(fila.get("PPCH")),
                        "ciD": _num(fila.get("PSCD")) or _num(fila.get("PPCD")),
                        "ciA": _num(fila.get("PSCA")) or _num(fila.get("PPCA")),
                        "ciO25": _num(fila.get("PC>2.5")), "ciU25": _num(fila.get("PC<2.5")),
                        "ahLineaOpen": _linea(fila.get("AHh")),
                        "ahOpenH": _num(fila.get("PAHH")), "ahOpenA": _num(fila.get("PAHA")),
                        "ahLineaClose": _linea(fila.get("AHCh")),
                        "ahCloseH": _num(fila.get("PCAHH")), "ahCloseA": _num(fila.get("PCAHA")),
                    }
    return mapa

# ----------------------------------------------------------------------------
# 3) DE-VIG MÉTODO POWER
# ----------------------------------------------------------------------------

def devig_power(odds):
    """p_i = o_i^(-k) con sum(p)=1 (bisección sobre k). Devuelve (probs, k) o (None, None)."""
    if any(o is None or o <= 1.01 for o in odds):
        return None, None
    s = sum(1.0 / o for o in odds)
    if abs(s - 1.0) < 1e-12:
        return [1.0 / o for o in odds], 0.0
    lo, hi = 1e-6, 5.0
    for _ in range(100):
        k = (lo + hi) / 2.0
        if sum(o ** (-k) for o in odds) > 1.0:
            lo = k
        else:
            hi = k
    k = (lo + hi) / 2.0
    return [o ** (-k) for o in odds], k

# ----------------------------------------------------------------------------
# 4) HÁNDICAP: EV y liquidación desde la distribución P(dif goles)
# ----------------------------------------------------------------------------

def _partes_linea(linea):
    """0.25/0.75 -> [(entero/half inferior, 0.5), (superior, 0.5)] ; resto -> [(linea, 1.0)]"""
    f = round((abs(linea) % 0.5) * 100) / 100
    if abs(f - 0.25) < 1e-6:
        b = math.floor(linea * 2) / 2
        return [(b, 0.5), (b + 0.5, 0.5)]
    return [(linea, 1.0)]

def ah_retorno_esperado(dif_probs, linea, cuota):
    """Retorno esperado por unidad apostada al LOCAL con 'linea' y 'cuota'."""
    if linea is None or cuota is None:
        return None
    total = 0.0
    for (h, w) in _partes_linea(linea):
        e = 0.0
        for d, p in dif_probs.items():
            if p <= 0:
                continue
            adj = d + h
            if adj > 1e-9:
                e += (cuota - 1.0) * p
            elif adj < -1e-9:
                e += -1.0 * p
            # adj == 0: push, retorno 0
        total += w * e
    return total

def ah_retorno_realizado(dif_real, linea, cuota):
    total = 0.0
    for (h, w) in _partes_linea(linea):
        adj = dif_real + h
        if adj > 1e-9:
            total += w * (cuota - 1.0)
        elif adj < -1e-9:
            total += w * (-1.0)
    return total

# ----------------------------------------------------------------------------
# 5) MOTOR DE AUDITORÍA
# ----------------------------------------------------------------------------

def logloss(probs_matrix, y_list):
    n = 0
    s = 0.0
    for p, y in zip(probs_matrix, y_list):
        if not p or y is None:
            continue
        pv = max(min(p[y], 1 - 1e-12), 1e-12)
        s += -math.log(pv)
        n += 1
    return (s / n, n) if n else (None, 0)

def banda_cuota(c):
    for lo, hi in BANDAS:
        if lo <= c < hi:
            return f"{lo:.2f}-{hi:.2f}" if hi < 100 else ">3.50"
    return "otra"

def precomputar(datos):
    """Una vez por partido: de-vigs y todas las oportunidades (mercado, lado, prob, EV)."""
    ops_por_partido = []
    for idx, (fila, c) in enumerate(datos):
        ops = []
        y = fila["y"]
        # ---- 1X2: modelo de producción (ML+DC walk-forward). Las cuotas están en c, no en fila.
        if all(c.get(k) is not None for k in ("apH", "apD", "apA")):
            p_open, _ = devig_power([c["apH"], c["apD"], c["apA"]])
            tiene_cierre = all(c.get(k) is not None for k in ("ciH", "ciD", "ciA"))
            p_close, _ = devig_power([c["ciH"], c["ciD"], c["ciA"]]) if tiene_cierre else (None, None)
            lados = [("L", 0, c["apH"], y == 0), ("E", 1, c["apD"], y == 1), ("V", 2, c["apA"], y == 2)]
            for nombre, k, cuota_open, gana in lados:
                if cuota_open is None:
                    continue
                ops.append({
                    "mercado": "1X2", "lado": nombre, "prob": fila["pML"][k], "cuota_open": cuota_open,
                    "p_close": p_close[k] if p_close else None,
                    "ev": fila["pML"][k] * cuota_open - 1.0,
                    "ret_fn": ("1x2", gana),
                })
        # ---- Totales O/U 2.5: probabilidad del Dixon-Coles puro (pO25)
        if fila.get("pO25") is not None and c.get("apO25") and c.get("apU25"):
            pO = fila["pO25"]
            pU = 1.0 - pO
            tiene_cierre = c.get("ciO25") is not None and c.get("ciU25") is not None
            p_close, _ = devig_power([c["ciO25"], c["ciU25"]]) if tiene_cierre else (None, None)
            total = fila["hg"] + fila["ag"]
            ops.append({
                "mercado": "Totales", "lado": "Over2.5", "prob": pO, "cuota_open": c["apO25"],
                "p_close": p_close[0] if p_close else None,
                "ev": pO * c["apO25"] - 1.0,
                # BUGFIX: al ganar paga cuota-1, no 1.0 fijo (antes subestimaba el yield con cuotas > 2)
                "ret_fn": ("fija", (c["apO25"] - 1.0) if total > 2.5 else -1.0),
            })
            ops.append({
                "mercado": "Totales", "lado": "Under2.5", "prob": pU, "cuota_open": c["apU25"],
                "p_close": p_close[1] if p_close else None,
                "ev": pU * c["apU25"] - 1.0,
                "ret_fn": ("fija", (c["apU25"] - 1.0) if total < 2.5 else -1.0),
            })
        # ---- Hándicap asiático: EV del DC desde la distribución de diferencias
        # Convención: local cubre si (dif + linea) > 0; visitante cubre si (-dif - linea) > 0
        # (el lado visitante mira la dif MIRADA y su propia línea −linea).
        linea_open = c.get("ahLineaOpen")
        if linea_open is not None and c.get("ahOpenH") and c.get("ahOpenA"):
            dif = {d - MAX_GOLES: fila["dif"][d] for d in range(2 * MAX_GOLES + 1)}
            dif_inv = {-d: p for d, p in dif.items()}  # dif vista por el visitante
            ev_h = ah_retorno_esperado(dif, linea_open, c["ahOpenH"])
            ev_a = ah_retorno_esperado(dif_inv, -linea_open, c["ahOpenA"])
            linea_close = c.get("ahLineaClose")
            p_close = None
            if linea_close is not None and c.get("ahCloseH") and c.get("ahCloseA") and \
               abs(linea_close - linea_open) < 1e-9:
                p_close, _ = devig_power([c["ahCloseH"], c["ahCloseA"]])
            dif_real = fila["hg"] - fila["ag"]
            ops.append({
                "mercado": "Hándicap", "lado": "AH_Local", "prob": None, "cuota_open": c["ahOpenH"],
                "p_close": p_close[0] if p_close else None,
                "ev": ev_h, "ret_fn": ("ah", (dif_real, linea_open)),
            })
            ops.append({
                "mercado": "Hándicap", "lado": "AH_Visita", "prob": None, "cuota_open": c["ahOpenA"],
                "p_close": p_close[1] if p_close else None,
                "ev": ev_a, "ret_fn": ("ah", (-dif_real, -linea_open)),
            })
        ops_por_partido.append((idx, fila, ops))
    return ops_por_partido

def _retorno(op):
    tipo, arg = op["ret_fn"]
    if tipo == "1x2":
        return (op["cuota_open"] - 1.0) if arg else -1.0
    if tipo == "fija":
        return arg
    dif_real, linea = arg
    return ah_retorno_realizado(dif_real, linea, op["cuota_open"])

def run():
    ruta_json = os.path.join(RAIZ, "scripts", "_audit_holdout.json")
    if os.path.exists(ruta_json):
        print("[1/4] Reusando volcado existente (borrar scripts/_audit_holdout.json para regenerar).")
    else:
        ejecutar_bridge(ruta_json)
    with open(ruta_json, encoding="utf-8") as f:
        dump = json.load(f)
    filas = dump["filas"]
    print(f"      {len(filas)} partidos del holdout con probabilidades del modelo.")

    print("[2/4] Cargando cuotas de apertura y cierre de Pinnacle desde los CSV...")
    mapa = cargar_cuotas_csv()
    print(f"      {len(mapa)} filas de cuotas cargadas.")

    datos = []
    sin_match = 0
    for fila in filas:
        clave = (fila["liga"], fila["temp"], fila["local"], fila["visita"])
        c = mapa.get(clave)
        if c is None:
            sin_match += 1
            continue
        datos.append((fila, c))
    print(f"      {len(datos)} partidos con odds de Pinnacle ({sin_match} sin match en el CSV).")

    # Log-loss global del holdout (1X2, de-vig power, misma muestra para los tres)
    Pm, Pa, Pc, Y = [], [], [], []
    for fila, c in datos:
        if all(c.get(k) is not None for k in ("apH", "apD", "apA", "ciH", "ciD", "ciA")):
            po, _ = devig_power([c["apH"], c["apD"], c["apA"]])
            pc, _ = devig_power([c["ciH"], c["ciD"], c["ciA"]])
            Pm.append(fila["pML"])
            Pa.append(po)
            Pc.append(pc)
            Y.append(fila["y"])
    llm, nll = logloss(Pm, Y)
    lla, _ = logloss(Pa, Y)
    llc, _ = logloss(Pc, Y)
    # Log-loss del DC PURO (sin anclaje de mercado): justifica tratar Totales/AH como no calibrados
    Pd, Yd = [], []
    for fila, c in datos:
        if fila.get("pDC"):
            Pd.append(fila["pDC"])
            Yd.append(fila["y"])
    lld, nld = logloss(Pd, Yd)
    print(f"[3/4] Log-loss holdout (n={nll}, de-vig POWER): modelo={llm:.4f} · apertura={lla:.4f} · cierre={llc:.4f}")
    print(f"      Log-loss DC puro (sin cuotas como feature, n={nld}): {lld:.4f}  <- sus Totales/AH NO estan calibrados")

    print("[4/4] Evaluando umbrales de EV y desgloses...")
    ops_por_partido = precomputar(datos)

    # Subset 1X2 por umbral (para el log-loss del subset)
    subsets = {}
    for idx, fila, ops in ops_por_partido:
        for op in ops:
            if op["mercado"] == "1X2" and op["ev"] is not None:
                for thr in UMBRAL_EV:
                    if op["ev"] >= thr:
                        subsets.setdefault(thr, set()).add(idx)
    subsets_ll = {}
    for thr in UMBRAL_EV:
        idxs = subsets.get(thr, set())
        Pm_s = [datos[i][0]["pML"] for i in sorted(idxs)]
        Y_s = [datos[i][0]["y"] for i in sorted(idxs)]
        ll_s, n_s = logloss(Pm_s, Y_s)
        subsets_ll[thr] = (ll_s, n_s)

    def construir_apuestas(thr, solo_1x2=False):
        mercados = ("1X2",) if solo_1x2 else ("1X2", "Totales", "Hándicap")
        apuestas = []
        for idx, fila, ops in ops_por_partido:
            # Una apuesta POR MERCADO por partido (no cross-market): el EV del DC
            # puro en Totales/Hándicap no es comparable con el del 1X2 de producción.
            for mercado in mercados:
                calificadas = [op for op in ops
                               if op["mercado"] == mercado and op["ev"] is not None and op["ev"] >= thr]
                if not calificadas:
                    continue
                op = max(calificadas, key=lambda o: o["ev"])
                ret = _retorno(op)
                clv = (op["p_close"] * op["cuota_open"] - 1.0) if op["p_close"] is not None else None
                apuestas.append({
                    "liga": fila["liga"], "temp": fila["temp"], "mercado": op["mercado"],
                    "lado": op["lado"], "cuota_open": op["cuota_open"],
                    "ret": ret, "clv": clv, "ev": op["ev"],
                })
        return apuestas

    def resumir(apuestas):
        n = len(apuestas)
        rends = [a["ret"] * 100 for a in apuestas]
        clvs = [a["clv"] * 100 for a in apuestas if a["clv"] is not None]
        if n:
            media = sum(rends) / n
            sd = (sum((x - media) ** 2 for x in rends) / (n - 1)) ** 0.5 if n > 1 else 0.0
            ic = 1.96 * sd / math.sqrt(n)
            ganadas = sum(1 for a in apuestas if a["ret"] > 0)
        else:
            media = ic = 0.0
            ganadas = 0
        if clvs:
            clv_med = sum(clvs) / len(clvs)
            clv_sd = (sum((x - clv_med) ** 2 for x in clvs) / (len(clvs) - 1)) ** 0.5 if len(clvs) > 1 else 0.0
            clv_ic = 1.96 * clv_sd / math.sqrt(len(clvs))
        else:
            clv_med = clv_ic = None
        return {"n": n, "aciertos": ganadas, "yield": media, "ic": ic,
                "clv": clv_med, "clv_n": len(clvs), "clv_ic": clv_ic}

    resultados = {thr: resumir(construir_apuestas(thr)) for thr in UMBRAL_EV}
    resultados_1x2 = {thr: resumir(construir_apuestas(thr, solo_1x2=True)) for thr in UMBRAL_EV}
    detalle_4 = construir_apuestas(0.04)
    detalle_4_1x2 = construir_apuestas(0.04, solo_1x2=True)

    # ---------------- IMPRESIÓN ----------------
    W = 100
    print("\n" + "=" * W)
    print("AUDITORIA APERTURA vs CIERRE | holdout walk-forward 2425/2526/2627 | de-vig POWER")
    print(f"Partidos holdout con odds Pinnacle: {len(datos)} | modelo = pipeline de produccion (ML+DC, walk-forward)")
    print("ADVERTENCIA 1: el modelo usa la APERTURA como feature -> el EV contra apertura no es 100% out-of-sample.")
    print("               El test limpio contra el mercado es el CLV vs CIERRE. BTTS: sin cuotas en la fuente.")
    print("ADVERTENCIA 2: Totales y Handicap usan probabilidades del DC PURO (sin calibrar contra mercado).")
    print("               El 1X2 usa las probabilidades de produccion. Leer cada mercado por separado.")
    print("=" * W)
    hdr = f"{'EV>=':>5} | {'Apuestas':>8} | {'Acierto':>8} | {'Yield%':>8} | {'IC95 yield':>19} | {'CLV% vs cierre':>14} | {'IC95 CLV':>10} | {'nCLV':>5}"
    print("TABLA A | TODOS LOS MERCADOS (1X2 produccion + Totales/AH del DC puro sin calibrar)")
    print(hdr)
    print("-" * len(hdr))
    for thr in UMBRAL_EV:
        r = resultados[thr]
        clv_txt = f"{r['clv']:+.2f}" if r["clv"] is not None else "n/d"
        icl = f"+-{r['clv_ic']:.2f}" if r["clv"] is not None else "n/d"
        print(f"{thr*100:>4.0f}% | {r['n']:>8} | {100.0*r['aciertos']/max(r['n'],1):>7.2f}% | {r['yield']:>+8.2f} | [{r['yield']-r['ic']:>+7.2f}, {r['yield']+r['ic']:>+7.2f}] | {clv_txt:>14} | {icl:>10} | {r['clv_n']:>5}")
    print("-" * len(hdr))
    print()
    print("TABLA B | SOLO 1X2 (probabilidades de produccion ML+DC — las unicas calibradas)")
    print(hdr)
    print("-" * len(hdr))
    for thr in UMBRAL_EV:
        r = resultados_1x2[thr]
        clv_txt = f"{r['clv']:+.2f}" if r["clv"] is not None else "n/d"
        icl = f"+-{r['clv_ic']:.2f}" if r["clv"] is not None else "n/d"
        print(f"{thr*100:>4.0f}% | {r['n']:>8} | {100.0*r['aciertos']/max(r['n'],1):>7.2f}% | {r['yield']:>+8.2f} | [{r['yield']-r['ic']:>+7.2f}, {r['yield']+r['ic']:>+7.2f}] | {clv_txt:>14} | {icl:>10} | {r['clv_n']:>5}")
    print("-" * len(hdr))
    print(f"Log-loss 1X2 holdout completo (n={nll}): modelo {llm:.4f} | apertura {lla:.4f} | cierre {llc:.4f}")
    for thr in UMBRAL_EV:
        ll_s, n_s = subsets_ll[thr]
        if ll_s:
            print(f"  subset con apuesta 1X2 al EV>={thr*100:.0f}% (n={n_s}): log-loss modelo {ll_s:.4f}")
    print()

    # ---- desgloses del 4%
    def desglose(titulo, key_fn, orden=None):
        grupos = {}
        for a in detalle_4:
            grupos.setdefault(key_fn(a), []).append(a)
        print(f"--- Desglose EV>=4% por {titulo} ---")
        print(f"{'Grupo':<12} | {'n':>5} | {'Yield%':>8} | {'IC95 yield':>19} | {'CLV%':>8} | {'nCLV':>5} | {'Cuota med':>9}")
        print("-" * 84)
        claves = orden if orden else sorted(grupos.keys())
        for k in claves:
            lst = grupos.get(k, [])
            if not lst:
                print(f"{k:<12} | {0:>5} | {'-':>8} | {'sin apuestas':>19}")
                continue
            rends = [a["ret"] * 100 for a in lst]
            media = sum(rends) / len(lst)
            sd = (sum((x - media) ** 2 for x in rends) / (len(lst) - 1)) ** 0.5 if len(lst) > 1 else 0.0
            ic = 1.96 * sd / math.sqrt(len(lst))
            clvs_g = [a["clv"] * 100 for a in lst if a["clv"] is not None]
            clv_med = (sum(clvs_g) / len(clvs_g)) if clvs_g else None
            cm = f"{clv_med:+.2f}" if clv_med is not None else "n/d"
            cuota_med = sum(a["cuota_open"] for a in lst) / len(lst)
            print(f"{k:<12} | {len(lst):>5} | {media:>+8.2f} | [{media-ic:>+7.2f}, {media+ic:>+7.2f}] | {cm:>8} | {len(clvs_g):>5} | {cuota_med:>9.2f}")
        print()

    desglose("liga", lambda a: a["liga"], orden=LIGAS)
    desglose("mercado", lambda a: a["mercado"], orden=["1X2", "Totales", "Hándicap", "BTTS"])
    desglose("banda de cuota", lambda a: banda_cuota(a["cuota_open"]))

    # ---------------- JSON de salida ----------------
    resumen = {
        "generadoEn": datetime.now().isoformat(timespec="seconds"),
        "nHoldoutConOdds": len(datos),
        "logLoss": {"modelo": llm, "apertura": lla, "cierre": llc, "n": nll},
        "umbrales": {
            f"{thr:.2f}": {k: v for k, v in r.items() if k != "apuestas"}
            for thr, r in resultados.items()
        },
        "umbrales_solo_1x2": {
            f"{thr:.2f}": {k: v for k, v in r.items() if k != "apuestas"}
            for thr, r in resultados_1x2.items()
        },
        "nota": "modelo de produccion usa apertura como feature; CLV vs cierre es el test limpio",
    }
    ruta_res = os.path.join(RAIZ, "scripts", "audit_open_vs_close_resultado.json")
    with open(ruta_res, "w", encoding="utf-8") as f:
        json.dump(resumen, f, ensure_ascii=False, indent=1)
    print(f"Resumen guardado en {ruta_res}")

if __name__ == "__main__":
    sys.exit(run())
