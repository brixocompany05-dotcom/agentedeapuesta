# -*- coding: utf-8 -*-
"""
DOBLE TEST DE SEÑAL: HÁNDICAP DE CÓRNERS (HC-AC) Y TARJETAS CON ÁRBITRO (E0)
============================================================================
scripts/test_signal_ah_corners_and_cards.py · solo-lectura de backtest/datos.
Mismo walk-forward temporal sin fuga del gate (holdout 2425/2526/2627,
calentamiento 1920/2021 fuera de los fits, sí usado como historia/priors).

EXPERIMENTO A · HC - AC (12.911 partidos, 5 ligas)
  Features: EWMA largo (media vida 17 PJ) por equipo y condición de
  córners a favor/en contra, tiros totales y tiros desviados/bloqueados
  (HS-HST / AS-AST) + cuotas de APERTURA Pinnacle de-vig (pH, pA, AHh).
  Modelos: Poisson L2 doble (HC y AC por separado -> Skellam) con alpha
  calibrado por CV temporal en train; Ridge gaussiano directo sobre la
  diferencia (alpha temporal CV); LightGBM regularizado (max_depth=3,
  min_child_samples=100, reg_lambda=10) doble Poisson -> Skellam; Naive
  (media histórica de HC-AC por liga).

EXPERIMENTO B · TARJETAS CON ÁRBITRO (solo E0, 2.750 partidos, Referee 100%)
  Target principal: conteo bet365 HY+AY+2*(HR+AR); también conteo simple.
  Features: media bayesiana del árbitro (shrinkage k=3 a la media de liga)
  sobre partidos anteriores, EWMA largo de faltas cometidas/recibidas y
  tarjetas recibidas por equipo, competitividad |pH_open - pA_open|.
  Líneas binarias: 3.5 / 4.5 / 5.5 tarjetas.

Uso: python scripts/test_signal_ah_corners_and_cards.py
Salida: tablas en consola + scripts/test_signal_resultado.json
"""

import sys, os, csv, math, json, glob, warnings
from datetime import datetime
from math import lgamma, erf, sqrt

import numpy as np

try:
    import lightgbm as lgb
    CON_LGBM = True
except ImportError:
    CON_LGBM = False

warnings.filterwarnings("ignore", message="X does not have valid feature names")

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATOS = os.path.join(RAIZ, "backtest", "datos")
LIGAS = ["E0", "SP1", "I1", "D1", "F1"]
LIGA_BASE = "E0"
TEMP_CALENTAMIENTO = {"1920", "2021"}
TEMP_HOLDOUT = ["2425", "2526", "2627"]
HL = 17.0  # EWMA larga (media vida 17 PJ, pedido: 15-20)
K_SHRINK = 3.0

# ----------------------------------------------------------------------------
# CARGA
# ----------------------------------------------------------------------------

def _num(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None

def _fecha(s):
    for fmt in ("%d/%m/%Y", "%d/%m/%y"):
        try:
            return datetime.strptime(s.strip(), fmt)
        except (ValueError, AttributeError):
            continue
    return None

def cargar_partidos():
    filas = []
    for liga in LIGAS:
        for ruta in sorted(glob.glob(os.path.join(DATOS, f"{liga}_*.csv"))):
            temp = os.path.basename(ruta).replace(".csv", "").split("_")[1]
            with open(ruta, encoding="utf-8-sig", newline="") as f:
                for row in csv.DictReader(f):
                    local = (row.get("HomeTeam") or "").strip()
                    visita = (row.get("AwayTeam") or "").strip()
                    fecha = _fecha(row.get("Date"))
                    base = {"liga": liga, "temp": temp, "local": local, "visita": visita}
                    if not local or not visita or fecha is None:
                        continue
                    hora = (row.get("Time") or "12:00")[:5]
                    try:
                        dt = datetime(fecha.year, fecha.month, fecha.day, int(hora[:2]), int(hora[3:5]))
                    except ValueError:
                        dt = datetime(fecha.year, fecha.month, fecha.day)
                    base["dt"] = dt
                    base["hc"], base["ac"] = _num(row.get("HC")), _num(row.get("AC"))
                    base["hs"], base["as"] = _num(row.get("HS")), _num(row.get("AS"))
                    base["hst"], base["ast"] = _num(row.get("HST")), _num(row.get("AST"))
                    base["hf"], base["af"] = _num(row.get("HF")), _num(row.get("AF"))
                    base["hy"], base["ay"] = _num(row.get("HY")), _num(row.get("AY"))
                    base["hr"], base["ar"] = _num(row.get("HR")), _num(row.get("AR"))
                    base["referee"] = (row.get("Referee") or "").strip()
                    base["psh"] = _num(row.get("PSH")) or _num(row.get("PPH"))
                    base["psd"] = _num(row.get("PSD")) or _num(row.get("PPD"))
                    base["psa"] = _num(row.get("PSA")) or _num(row.get("PPA"))
                    base["ahh"] = _num(row.get("AHh"))
                    if base["hc"] is None or base["ac"] is None:
                        continue
                    if base["hy"] is not None and base["ay"] is not None and base["hr"] is not None and base["ar"] is not None:
                        base["cards_b365"] = base["hy"] + base["ay"] + 2.0 * (base["hr"] + base["ar"])
                        base["cards_simple"] = base["hy"] + base["ay"] + base["hr"] + base["ar"]
                    filas.append(base)
    filas.sort(key=lambda r: (r["dt"], r["liga"]))
    return filas

# ----------------------------------------------------------------------------
# DE-VIG POWER
# ----------------------------------------------------------------------------

def devig_power(odds):
    if any(o is None or o <= 1.01 for o in odds):
        return None
    s = sum(1.0 / o for o in odds)
    if abs(s - 1.0) < 1e-12:
        return [1.0 / o for o in odds]
    lo, hi = 1e-6, 5.0
    for _ in range(100):
        k = (lo + hi) / 2.0
        if sum(o ** (-k) for o in odds) > 1.0:
            lo = k
        else:
            hi = k
    return [o ** (-k) for o in odds]

# ----------------------------------------------------------------------------
# EWMA genérica (una pasada cronológica; cada partido mira SOLO matches previos)
# ----------------------------------------------------------------------------

def ewma_pass(partidos, metricas_fn, claves_m, hl=HL):
    """metricas_fn(f, es_local) -> dict con las claves `claves_m` para el equipo en ese partido."""
    w = 1.0 - 0.5 ** (1.0 / hl)
    # priors de calentamiento por liga y condición
    acum = {liga: {c: {m: [] for m in claves_m} for c in ("H", "A")} for liga in LIGAS}
    for f in partidos:
        if f["temp"] not in TEMP_CALENTAMIENTO:
            continue
        for ctx, s in (("H", metricas_fn(f, True)), ("A", metricas_fn(f, False))):
            for m, v in s.items():
                if v is not None:
                    acum[f["liga"]][ctx][m].append(v)
    priors = {l: {c: {m: (float(np.mean(a)) if a else 0.0) for m, a in mm.items()} for c, mm in ctx.items()}
              for l, ctx in acum.items()}
    estado = {}
    for f in partidos:
        liga = f["liga"]
        feats = []
        for ctx, equipo, prior_ctx in (("H", f["local"], "H"), ("A", f["visita"], "A")):
            e = estado.get((equipo, ctx), priors[liga][prior_ctx])
            for m in claves_m:
                feats.append(float(e[m]))
        f["_feats_ewma"] = feats
        for ctx, equipo, es_local in (("H", f["local"], True), ("A", f["visita"], False)):
            s = metricas_fn(f, es_local)
            clave = (equipo, ctx)
            e = dict(estado.get(clave, priors[liga][ctx]))
            for m, v in s.items():
                if v is not None:
                    e[m] = (1 - w) * e[m] + w * v
            estado[clave] = e
    return estado, priors

# ----------------------------------------------------------------------------
# GLMs penalizadas (L2 con intercepto libre) + CV temporal de alpha
# ----------------------------------------------------------------------------

def irls_poisson_l2(X, y, alpha, iters=40):
    d = X.shape[1]
    beta = np.zeros(d)
    beta[0] = math.log(max(y.mean(), 1e-3))
    reg = alpha * np.eye(d)
    reg[0, 0] = 0.0  # intercepto sin penalizar
    for _ in range(iters):
        eta = np.clip(X @ beta, 1.0, 4.5)
        m = np.exp(eta)
        z = eta + (y - m) / m
        XTW = X.T * m
        beta_new = np.linalg.solve(XTW @ X + reg + 1e-10 * np.eye(d), XTW @ z)
        if np.max(np.abs(beta_new - beta)) < 1e-10:
            beta = beta_new
            break
        beta = beta_new
    return beta

def ridge_gauss(X, y, alpha):
    d = X.shape[1]
    reg = alpha * np.eye(d)
    reg[0, 0] = 0.0
    return np.linalg.solve(X.T @ X + reg + 1e-10 * np.eye(d), X.T @ y)

def cv_alpha_temporal(X1, y, kind, alphas):
    """CV temporal forward-chaining en 2 folds dentro de train (sin shuffle)."""
    n = len(y)
    n3 = max(1, n // 3)
    folds = [(slice(0, n3), slice(n3, 2 * n3)), (slice(0, 2 * n3), slice(2 * n3, n))]
    mejor = None
    for a in alphas:
        metrica = []
        for tr_s, va_s in folds:
            Xtr, ytr, Xva, yva = X1[tr_s], y[tr_s], X1[va_s], y[va_s]
            if kind == "poisson":
                b = irls_poisson_l2(Xtr, ytr, a)
                m = np.exp(np.clip(Xva @ b, 1.0, 4.5))
                lg = np.vectorize(lgamma)
                metrica.append(float(np.mean(-( -m + yva * np.log(np.maximum(m, 1e-9)) - lg(yva + 1.0)))))
            else:
                b = ridge_gauss(Xtr, ytr, a)
                resid = yva - Xva @ b
                metrica.append(float(np.mean(resid ** 2)))
        v = float(np.mean(metrica))
        if mejor is None or v < mejor[1]:
            mejor = (float(a), v)
    return mejor

GRILLA_POISSON = list(np.exp(np.linspace(math.log(1e-3), math.log(1e3), 12)))
GRILLA_RIDGE = list(np.exp(np.linspace(math.log(1e-1), math.log(1e5), 12)))

def pmf_poisson(m, kmax=45):
    out = [math.exp(-m)]
    for k in range(kmax):
        out.append(out[-1] * m / (k + 1))
    return np.array(out)

def p_hc_mayor_ac(pmh, pma):
    """P(HC > AC) por convolución de las dos Poisson truncadas."""
    cdfa = np.cumsum(pma)
    total = 0.0
    for h in range(1, len(pmh)):
        total += pmh[h] * cdfa[min(h - 1, len(cdfa) - 1)]
    return total

def phi(x):
    return 0.5 * (1.0 + erf(x / sqrt(2.0)))

def metricas_reg(y_real, y_pred):
    e = np.asarray(y_real) - np.asarray(y_pred)
    ss_tot = float(np.sum((y_real - np.mean(y_real)) ** 2)) or 1e-12
    return (float(np.mean(np.abs(e))), float(math.sqrt(np.mean(e ** 2))),
            1.0 - float(np.sum(e ** 2)) / ss_tot)

def binario_normal(mu_arr, sigma):
    ps = [phi(m / sigma) for m in mu_arr]
    return ps

def brier_ll(ps, reales):
    b = float(np.mean([(p - r) ** 2 for p, r in zip(ps, reales)]))
    ll = float(np.mean([-math.log(max(p if r == 1 else 1 - p, 1e-12)) for p, r in zip(ps, reales)]))
    return b, ll

# ----------------------------------------------------------------------------
# EXPERIMENTO A · HC - AC
# ----------------------------------------------------------------------------

def metricas_corner(f, es_local):
    hs, as_ = f["hs"], f["as"]
    hst, ast = f["hst"], f["ast"]
    if es_local:
        return {"cf": f["hc"], "cc": f["ac"], "tiros": hs, "desv": max(0.0, hs - hst)}
    return {"cf": f["ac"], "cc": f["hc"], "tiros": as_, "desv": max(0.0, as_ - ast)}

def experimento_a(partidos):
    print("\n" + "=" * 100)
    print("EXPERIMENTO A · HÁNDICAP DE CÓRNERS (HC - AC) · EWMA largo (HL=17 PJ) + apertura Pinnacle")
    print("=" * 100)
    ewma_pass(partidos, metricas_corner, ["cf", "cc", "tiros", "desv"], hl=HL)
    nombres = []
    for ctx in ("local_H", "visita_A"):
        for m in ("cf", "cc", "tiros", "desv"):
            nombres.append(f"{ctx}_{m}_hl17")
    nombres += ["pH_open", "pA_open", "AHh"]
    nombres += [f"liga_{l}" for l in LIGAS if l != LIGA_BASE]

    X_rows, y_rows, liga_list, temp_list = [], [], [], []
    for f in partidos:
        pv = devig_power([f["psh"], f["psd"], f["psa"]])
        pH, pA = (pv[0], pv[2]) if pv else (1 / 3, 1 / 3)
        ahh = f["ahh"] if f["ahh"] is not None else 0.0
        feats = f["_feats_ewma"] + [pH, pA, ahh] + [1.0 if f["liga"] == l else 0.0 for l in LIGAS if l != LIGA_BASE]
        X_rows.append(feats)
        y_rows.append(f["hc"] - f["ac"])
        liga_list.append(f["liga"])
        temp_list.append(f["temp"])
    X_all = np.array(X_rows)
    y_all = np.array(y_rows)

    y_ho, ho_ligas = [], []
    salida = {"naive": {"mu": [], "p": []}, "pois_skellam": {"mu": [], "p": []},
              "ridge_diff": {"mu": [], "p": []}, "lgbm_skellam": {"mu": [], "p": []}}
    alphas_usados = {}
    lgbm_ultimo = None

    for temp in TEMP_HOLDOUT:
        tr_idx = [i for i, t in enumerate(temp_list) if t not in TEMP_CALENTAMIENTO and t < temp]
        ho_idx = [i for i, t in enumerate(temp_list) if t == temp]
        if not ho_idx:
            continue
        Xtr_raw, ytr = X_all[tr_idx], y_all[tr_idx]
        mu_f, sd_f = Xtr_raw.mean(axis=0), Xtr_raw.std(axis=0)
        sd_f[sd_f < 1e-8] = 1.0
        Xtr = (Xtr_raw - mu_f) / sd_f
        Xho = (X_all[ho_idx] - mu_f) / sd_f
        Xtr1 = np.hstack([np.ones((len(Xtr), 1)), Xtr])
        Xho1 = np.hstack([np.ones((len(Xho), 1)), Xho])
        Xtr1_cv = np.hstack([np.ones((len(Xtr), 1)), Xtr])  # igual; CV usa el mismo armado

        # Poisson L2 doble (HC, AC) — extraigo primero para el Naive y el fit
        y_hc_tr = np.array([partidos[i]["hc"] for i in tr_idx])
        y_ac_tr = np.array([partidos[i]["ac"] for i in tr_idx])

        # Naive por liga (media de la diferencia + medias HC/AC separadas para el binario)
        media_liga, media_hc_liga, media_ac_liga = {}, {}, {}
        for l in LIGAS:
            mask_l = [liga_list[i] == l for i in tr_idx]
            vals = ytr[mask_l]
            media_liga[l] = float(np.mean(vals)) if len(vals) else float(np.mean(ytr))
            media_hc_liga[l] = float(np.mean(y_hc_tr[mask_l])) if len(vals) else 6.0
            media_ac_liga[l] = float(np.mean(y_ac_tr[mask_l])) if len(vals) else 5.0
        a_hc = cv_alpha_temporal(Xtr1, y_hc_tr, "poisson", GRILLA_POISSON)
        a_ac = cv_alpha_temporal(Xtr1, y_ac_tr, "poisson", GRILLA_POISSON)
        b_hc = irls_poisson_l2(Xtr1, y_hc_tr, a_hc[0])
        b_ac = irls_poisson_l2(Xtr1, y_ac_tr, a_ac[0])
        lam_hc = np.exp(np.clip(Xho1 @ b_hc, 1.0, 4.5))
        lam_ac = np.exp(np.clip(Xho1 @ b_ac, 1.0, 4.5))
        alphas_usados["pois_HC"] = a_hc[0]
        alphas_usados["pois_AC"] = a_ac[0]

        # Ridge directo sobre la diferencia
        a_rg = cv_alpha_temporal(Xtr1, ytr, "ridge", GRILLA_RIDGE)
        b_rg = ridge_gauss(Xtr1, ytr, a_rg[0])
        mu_rg_ho = Xho1 @ b_rg
        resid_tr = ytr - Xtr1 @ b_rg
        sigma_rg = float(np.std(resid_tr)) or 1.0
        alphas_usados["ridge"] = a_rg[0]

        # LightGBM regularizado doble Poisson -> Skellam
        if CON_LGBM:
            lgbm_hc = lgb.LGBMRegressor(objective="poisson", n_estimators=300, learning_rate=0.05,
                                        max_depth=3, min_child_samples=100, reg_lambda=10,
                                        subsample=0.9, colsample_bytree=0.9, random_state=42, n_jobs=-1, verbose=-1)
            lgbm_ac = lgb.LGBMRegressor(objective="poisson", n_estimators=300, learning_rate=0.05,
                                        max_depth=3, min_child_samples=100, reg_lambda=10,
                                        subsample=0.9, colsample_bytree=0.9, random_state=43, n_jobs=-1, verbose=-1)
            lgbm_hc.fit(Xtr_raw, y_hc_tr, feature_name=nombres)
            lgbm_ac.fit(Xtr_raw, y_ac_tr, feature_name=nombres)
            lam_hc_l = np.clip(lgbm_hc.predict(X_all[ho_idx]), 0.5, 30.0)
            lam_ac_l = np.clip(lgbm_ac.predict(X_all[ho_idx]), 0.5, 30.0)
            lgbm_ultimo = lgbm_hc

        for j, i in enumerate(ho_idx):
            y_ho.append(float(y_all[i]))
            ho_ligas.append(liga_list[i])
            salida["naive"]["mu"].append(media_liga.get(liga_list[i], float(np.mean(ytr))))
            salida["naive"]["p"].append(p_hc_mayor_ac(pmf_poisson(media_hc_liga.get(liga_list[i], 6.0)),
                                                       pmf_poisson(media_ac_liga.get(liga_list[i], 5.0))))
            salida["pois_skellam"]["mu"].append(float(lam_hc[j] - lam_ac[j]))
            salida["ridge_diff"]["mu"].append(float(mu_rg_ho[j]))
            if CON_LGBM:
                salida["lgbm_skellam"]["mu"].append(float(lam_hc_l[j] - lam_ac_l[j]))
            salida["pois_skellam"]["p"].append(p_hc_mayor_ac(pmf_poisson(lam_hc[j]), pmf_poisson(lam_ac[j])))
            salida["ridge_diff"]["p"].append(phi(float(mu_rg_ho[j]) / sigma_rg))
            if CON_LGBM:
                salida["lgbm_skellam"]["p"].append(p_hc_mayor_ac(pmf_poisson(lam_hc_l[j]), pmf_poisson(lam_ac_l[j])))
        print(f"fold {temp}: train={len(tr_idx)} holdout={len(ho_idx)} · alpha_pois(HC)={a_hc[0]:.3g} alpha_pois(AC)={a_ac[0]:.3g} · alpha_ridge={a_rg[0]:.3g} · sigma_ridge={sigma_rg:.2f}")

    y_ho = np.array(y_ho)
    reales_bin = (np.array([partidos[i]["hc"] - partidos[i]["ac"] for i in range(len(partidos)) if temp_list[i] in TEMP_HOLDOUT]) > 0).astype(float)

    print(f"\nn holdout={len(y_ho)} · media real HC-AC={y_ho.mean():+.3f} · P(HC>AC) real={reales_bin.mean():.3f}")
    hdr = f"{'modelo':<26} | {'MAE':>6} | {'RMSE':>6} | {'R2 OOS':>7} | {'Brier':>7} | {'LogLoss':>7} | {'p̄ vs real':>14}"
    print(hdr)
    print("-" * len(hdr))
    filas_json = {}
    for clave, nombre in [("naive", "Naive (media liga)"), ("pois_skellam", "PoissonL2 Skellam"),
                          ("ridge_diff", "Ridge diff (normal)"), ("lgbm_skellam", "LGBM Poisson Skellam")]:
        if not salida[clave]["mu"]:
            continue
        mae, rmse, r2 = metricas_reg(y_ho, salida[clave]["mu"])
        ps = salida[clave]["p"]
        b, ll = brier_ll(ps, reales_bin)
        print(f"{nombre:<26} | {mae:>6.3f} | {rmse:>6.3f} | {r2:>+7.3f} | {b:>7.4f} | {ll:>7.4f} | {np.mean(ps):.3f} vs {reales_bin.mean():.3f}")
        filas_json[nombre] = {"mae": mae, "rmse": rmse, "r2": r2, "brier": b, "logloss": ll}
    if CON_LGBM and lgbm_ultimo:
        imp = sorted(zip(nombres, lgbm_ultimo.booster_.feature_importance(importance_type="gain")), key=lambda x: -x[1])
        tot = sum(v for _, v in imp) or 1
        print("  top 5 features LGBM-HC (gain): " + " · ".join(f"{n} {100*v/tot:.1f}%" for n, v in imp[:5]))
        filas_json["top5_HC"] = [(n, 100 * v / tot) for n, v in imp[:5]]
    return y_ho, filas_json, alphas_usados

# ----------------------------------------------------------------------------
# EXPERIMENTO B · TARJETAS CON ÁRBITRO (E0)
# ----------------------------------------------------------------------------

def metricas_disciplina(f, es_local):
    if es_local:
        com = f["hf"]; rec = f["af"]; cards = (f["hy"] or 0) + (f["hr"] or 0)
    else:
        com = f["af"]; rec = f["hf"]; cards = (f["ay"] or 0) + (f["ar"] or 0)
    return {"faltas_com": com, "faltas_rec": rec, "cards_recv": cards}

def experimento_b(partidos):
    print("\n" + "=" * 100)
    print("EXPERIMENTO B · TARJETAS CON ÁRBITRO (E0, Referee 100%) · shrinkage k=3 + EWMA HL=17")
    print("=" * 100)
    e0 = [f for f in partidos if f["liga"] == "E0" and f.get("cards_b365") is not None]
    print(f"partidos E0 con tarjetas y árbitro: {len(e0)}")
    ewma_pass(e0, metricas_disciplina, ["faltas_com", "faltas_rec", "cards_recv"], hl=HL)

    # stats de árbitro SIN fuga: acumuladas cronológicamente (solo partidos previos)
    ref_stats = {}
    prior_b365 = float(np.mean([f["cards_b365"] for f in e0 if f["temp"] in TEMP_CALENTAMIENTO])) or 20.0
    prior_simple = float(np.mean([f["cards_simple"] for f in e0 if f["temp"] in TEMP_CALENTAMIENTO])) or 4.0

    X_rows, yb_rows, ys_rows, temp_list = [], [], [], []
    for f in e0:
        r = f["referee"]
        st = ref_stats.get(r)
        if st and st["n"] > 0:
            ref_mean_b = (st["sum_b"] + K_SHRINK * prior_b365) / (st["n"] + K_SHRINK)
            ref_mean_s = (st["sum_s"] + K_SHRINK * prior_simple) / (st["n"] + K_SHRINK)
        else:
            ref_mean_b, ref_mean_s = prior_b365, prior_simple
        pv = devig_power([f["psh"], f["psd"], f["psa"]])
        competitividad = abs(pv[0] - pv[2]) if pv else 0.33
        feats = [ref_mean_b, f["_feats_ewma"][0], f["_feats_ewma"][1], f["_feats_ewma"][2],
                 f["_feats_ewma"][3], f["_feats_ewma"][4], f["_feats_ewma"][5], competitividad]
        X_rows.append(feats)
        yb_rows.append(f["cards_b365"])
        ys_rows.append(f["cards_simple"])
        temp_list.append(f["temp"])
        # actualizar stats del árbitro DESPUÉS
        st = ref_stats.setdefault(r, {"n": 0, "sum_b": 0.0, "sum_s": 0.0})
        st["n"] += 1
        st["sum_b"] += f["cards_b365"]
        st["sum_s"] += f["cards_simple"]

    nombres_b = ["ref_mean_b365", "local_faltas_com", "local_faltas_rec", "local_cards_recv",
                 "visita_faltas_com", "visita_faltas_rec", "visita_cards_recv", "competitividad"]
    X_all = np.array(X_rows)
    yb_all = np.array(yb_rows)
    ys_all = np.array(ys_rows)

    res = {}
    for etiqueta, y_all, prior in (("b365", yb_all, prior_b365), ("simple", ys_all, prior_simple)):
        y_ho, ho_idx_total = [], []
        salidas = {"naive": [], "poisson_l2": [], "ridge": [], "lgbm": []}
        ps_out = {"poisson_l2": [], "lgbm": []}
        mu_rg_store, sigma_rg_store = [], []
        lgbm_ultimo = None
        alpha_info = {}
        for temp in TEMP_HOLDOUT:
            tr_idx = [i for i, t in enumerate(temp_list) if t not in TEMP_CALENTAMIENTO and t < temp]
            ho_idx = [i for i, t in enumerate(temp_list) if t == temp]
            if not ho_idx:
                continue
            Xtr_raw, ytr = X_all[tr_idx], y_all[tr_idx]
            mu_f, sd_f = Xtr_raw.mean(axis=0), Xtr_raw.std(axis=0)
            sd_f[sd_f < 1e-8] = 1.0
            Xtr = (Xtr_raw - mu_f) / sd_f
            Xho = (X_all[ho_idx] - mu_f) / sd_f
            Xtr1 = np.hstack([np.ones((len(Xtr), 1)), Xtr])
            Xho1 = np.hstack([np.ones((len(Xho), 1)), Xho])
            media_tr = float(np.mean(ytr))
            a_p = cv_alpha_temporal(Xtr1, ytr, "poisson", GRILLA_POISSON)
            b_p = irls_poisson_l2(Xtr1, ytr, a_p[0])
            lam_ho = np.exp(np.clip(Xho1 @ b_p, 1.0, 4.5))
            a_r = cv_alpha_temporal(Xtr1, ytr, "ridge", GRILLA_RIDGE)
            b_r = ridge_gauss(Xtr1, ytr, a_r[0])
            mu_rg = Xho1 @ b_r
            sigma_rg = float(np.std(ytr - Xtr1 @ b_r)) or 1.0
            mu_rg_store.extend(mu_rg.tolist())
            sigma_rg_store.extend([sigma_rg] * len(mu_rg))
            if CON_LGBM:
                lgbm = lgb.LGBMRegressor(objective="poisson", n_estimators=300, learning_rate=0.05,
                                         max_depth=3, min_child_samples=100, reg_lambda=10,
                                         subsample=0.9, colsample_bytree=0.9, random_state=44, n_jobs=-1, verbose=-1)
                lgbm.fit(Xtr_raw, ytr, feature_name=nombres_b)
                lam_l = np.clip(lgbm.predict(X_all[ho_idx]), 0.5, 30.0)
                lgbm_ultimo = lgbm
            alpha_info = {"poisson": a_p[0], "ridge": a_r[0]}
            for j in range(len(ho_idx)):
                y_ho.append(float(y_all[ho_idx[j]]))
                salidas["naive"].append(media_tr)
                salidas["poisson_l2"].append(float(lam_ho[j]))
                salidas["ridge"].append(float(mu_rg[j]))
                if CON_LGBM:
                    salidas["lgbm"].append(float(lam_l[j]))
                ps_out["poisson_l2"].append(pmf_poisson(float(lam_ho[j])))
                if CON_LGBM:
                    ps_out["lgbm"].append(pmf_poisson(float(lam_l[j])))
        y_ho = np.array(y_ho)
        print(f"\n  target {etiqueta} (prior calentamiento={prior:.2f}) · n holdout={len(y_ho)} · media real={y_ho.mean():.2f} · alphas={alpha_info}")
        hdr = f"  {'modelo':<22} | {'MAE':>6} | {'RMSE':>6} | {'R2 OOS':>7}"
        print(hdr)
        print("  " + "-" * (len(hdr) - 2))
        filas = {}
        for clave, nombre in [("naive", "Naive (media E0)"), ("poisson_l2", "PoissonL2"), ("ridge", "Ridge gauss"), ("lgbm", "LightGBM reg")]:
            if not salidas[clave]:
                continue
            mae, rmse, r2 = metricas_reg(y_ho, salidas[clave])
            print(f"  {nombre:<22} | {mae:>6.3f} | {rmse:>6.3f} | {r2:>+7.3f}")
            filas[nombre] = {"mae": mae, "rmse": rmse, "r2": r2}
        if etiqueta == "b365":
            print("  binario en líneas (Brier | LogLoss | p̄ vs real):")
            for linea in (3.5, 4.5, 5.5):
                reales = [1.0 if y > linea else 0.0 for y in y_ho]
                print(f"    línea {linea}:")
                for clave, nombre in [("naive_pmf", "Naive (poisson media)"), ("poisson_l2", "PoissonL2"), ("ridge", "Ridge (normal)"), ("lgbm", "LightGBM")]:
                    if clave == "naive_pmf":
                        ps = [p_mayor_bin(pmf_poisson(media_tr), linea) for _ in y_ho]
                    elif clave == "ridge":
                        # aproximación normal por línea: P(X > linea) = Phi((mu - linea)/sigma)
                        ps = [phi((mu - linea) / s) for mu, s in zip(mu_rg_store, sigma_rg_store)]
                    else:
                        ps = [p_mayor_bin(pm, linea) for pm in ps_out[clave]]
                    b, ll = brier_ll(ps, reales)
                    print(f"      {nombre:<18}: Brier={b:.4f} · LogLoss={ll:.4f} · p̄={np.mean(ps):.3f} vs real={np.mean(reales):.3f}")
            if CON_LGBM and lgbm_ultimo:
                imp = sorted(zip(nombres_b, lgbm_ultimo.booster_.feature_importance(importance_type="gain")), key=lambda x: -x[1])
                tot = sum(v for _, v in imp) or 1
                print("    top 5 features (gain): " + " · ".join(f"{n} {100*v/tot:.1f}%" for n, v in imp[:5]))
                filas["top5"] = [(n, 100 * v / tot) for n, v in imp[:5]]
        res[etiqueta] = filas
    return res

def p_mayor_bin(pmf, linea):
    k = min(int(math.floor(linea)), len(pmf) - 1)
    return 1.0 - float(np.sum(pmf[:k + 1]))

# ----------------------------------------------------------------------------
# MAIN
# ----------------------------------------------------------------------------

def main():
    print("=== DOBLE TEST DE SEÑAL: HÁNDICAP DE CÓRNERS (A) Y TARJETAS CON ÁRBITRO (B) ===")
    partidos = cargar_partidos()
    print(f"Partidos cargados: {len(partidos)}")
    y_a, res_a, alphas_a = experimento_a(partidos)
    res_b = experimento_b(partidos)
    resumen = {
        "experimento_a": {"n_holdout": int(len(y_a)), "modelos": res_a, "alphas": alphas_a},
        "experimento_b": res_b,
        "nota": "walk-forward temporal 2425/2526/2627; features estrictamente previas al kickoff",
    }
    ruta = os.path.join(RAIZ, "scripts", "test_signal_resultado.json")
    with open(ruta, "w", encoding="utf-8") as f:
        json.dump(resumen, f, ensure_ascii=False, indent=1, default=str)
    print(f"\nResumen guardado en {ruta}")

if __name__ == "__main__":
    sys.exit(main())
