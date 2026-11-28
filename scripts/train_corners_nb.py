# -*- coding: utf-8 -*-
"""
CARRIL 2 · BENCHMARK DE CÓRNERS — scripts/train_corners_nb.py
=============================================================
Sobre los 12.911 partidos de backtest/datos (5 ligas), predice el TOTAL de
córners del partido (HC+AC) con el MISMO walk-forward temporal sin fuga del
gate (holdout 2425/2526/2627, calentamiento 1920/2021 nunca evaluado).

Features (100% retrospectivas, por equipo y separadas por condición local/visita):
  · EWMA de media vida ~5 PJ y ~15 PJ de: córners a favor, córners en contra,
    tiros totales, tiros al arco y tiros desviados/bloqueados (HS-HST / AS-AST).
  · Contexto de mercado de APERTURA de Pinnacle (de-vig Power): pL/pE/pV,
    línea AHh y prob implícita de Over 2.5.
  · One-hot de liga (E0 = base).

Modelos comparados en el mismo holdout:
  A) Naive: media de córners por liga en train (referencia sin features)
  B) Regresión Poisson (log-link, IRLS)
  C) Regresión Binomial Negativa NB2 (alpha por liga si n>=300, si no global,
     elegido por verosimilitud en train)
  D) LightGBM (objective='poisson') + alpha NB2 calibrado por momentos sobre
     los residuales de train -> distribución completa de conteo.

Métricas en holdout: sobredispersión empírica, MAE, RMSE, NLL de conteo,
Brier y LogLoss binario en las líneas comerciales 8.5/9.5/10.5/11.5.

Uso: python scripts/train_corners_nb.py
Salida: tablas en consola + scripts/train_corners_resultado.json
"""

import sys, os, csv, math, json, glob, warnings
from datetime import datetime
from math import lgamma

import numpy as np

warnings.filterwarnings("ignore", message="X does not have valid feature names")

try:
    import lightgbm as lgb
    CON_LGBM = True
except ImportError:
    CON_LGBM = False

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATOS = os.path.join(RAIZ, "backtest", "datos")
LIGAS = ["E0", "SP1", "I1", "D1", "F1"]
LIGA_BASE = "E0"
TEMP_CALENTAMIENTO = {"1920", "2021"}
TEMP_HOLDOUT = ["2425", "2526", "2627"]
LINES = [8.5, 9.5, 10.5, 11.5]
HL_CORTA, HL_LARGA = 5.0, 15.0
METRICAS = ["cf", "cc", "tiros", "sot", "desv"]

# ----------------------------------------------------------------------------
# CARGA (mismo origen que el gate: backtest/datos/*.csv)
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
                    hc, ac = _num(row.get("HC")), _num(row.get("AC"))
                    hs, as_ = _num(row.get("HS")), _num(row.get("AS"))
                    hst, ast = _num(row.get("HST")), _num(row.get("AST"))
                    if not local or not visita or fecha is None:
                        continue
                    if None in (hc, ac, hs, as_, hst, ast):
                        continue
                    hora = (row.get("Time") or "12:00")[:5]
                    try:
                        dt = datetime(fecha.year, fecha.month, fecha.day, int(hora[:2]), int(hora[3:5]))
                    except ValueError:
                        dt = datetime(fecha.year, fecha.month, fecha.day)
                    filas.append({
                        "liga": liga, "temp": temp, "dt": dt,
                        "local": local, "visita": visita,
                        "hc": hc, "ac": ac, "total": hc + ac,
                        "hs": hs, "as": as_, "hst": hst, "ast": ast,
                        "psh": _num(row.get("PSH")) or _num(row.get("PPH")),
                        "psd": _num(row.get("PSD")) or _num(row.get("PPD")),
                        "psa": _num(row.get("PSA")) or _num(row.get("PPA")),
                        "p25": _num(row.get("P>2.5")),
                        "ahh": _num(row.get("AHh")),
                    })
    filas.sort(key=lambda r: (r["dt"], r["liga"]))
    return filas

# ----------------------------------------------------------------------------
# DE-VIG POWER (idéntico a la auditoría)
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
# FEATURES EWMA (una pasada cronológica; cada partido mira SOLO matches previos)
# ----------------------------------------------------------------------------

def construir_features(partidos):
    ws, wl = 1.0 - 0.5 ** (1.0 / HL_CORTA), 1.0 - 0.5 ** (1.0 / HL_LARGA)
    estado = {}  # (equipo, 'H'|'A', 's'|'l') -> {metrica: ewma}

    def stats_local(f):
        return {"cf": f["hc"], "cc": f["ac"], "tiros": f["hs"], "sot": f["hst"], "desv": max(0.0, f["hs"] - f["hst"])}

    def stats_visita(f):
        return {"cf": f["ac"], "cc": f["hc"], "tiros": f["as"], "sot": f["ast"], "desv": max(0.0, f["as"] - f["ast"])}

    # 1) priors: medias de calentamiento (temporadas más viejas del dataset; seguro temporal)
    acum = {liga: {c: {m: [] for m in METRICAS} for c in ("H", "A")} for liga in LIGAS}
    for f in partidos:
        if f["temp"] not in TEMP_CALENTAMIENTO:
            continue
        liga = f["liga"]
        for ctx, s in (("H", stats_local(f)), ("A", stats_visita(f))):
            for m in METRICAS:
                acum[liga][ctx][m].append(s[m])
    priors = {l: {c: {m: (float(np.mean(a)) if a else 10.0) for m, a in mm.items()} for c, mm in ctx.items()}
              for l, ctx in acum.items()}

    # 2) pasada cronológica principal
    for f in partidos:
        liga = f["liga"]
        sL, sV = stats_local(f), stats_visita(f)
        feats = []
        # features ANTES de actualizar estado (sin leakage); orden:
        # ventana s -> [local_H, visita_A] x métricas; ventana l -> idem
        for ventana in ("s", "l"):
            for ctx, equipo, prior_ctx in (("H", f["local"], "H"), ("A", f["visita"], "A")):
                e = estado.get((equipo, ctx, ventana), priors[liga][prior_ctx])
                for m in METRICAS:
                    feats.append(float(e[m]))
        # mercado de apertura (conocido pre-partido; imputación neutra si falta)
        pv = devig_power([f["psh"], f["psd"], f["psa"]])
        if pv:
            feats.extend([pv[0], pv[1], pv[2]])
        else:
            feats.extend([1 / 3, 1 / 3, 1 / 3])
        feats.append(f["ahh"] if f["ahh"] is not None else 0.0)
        feats.append(f["p25"] if f["p25"] is not None else 0.5)
        feats.extend([1.0 if liga == l else 0.0 for l in LIGAS if l != LIGA_BASE])
        f["features"] = feats

        # actualizar estados DESPUÉS de calcular features
        for ctx, equipo, s_propio in (("H", f["local"], sL), ("A", f["visita"], sV)):
            for ventana, w in (("s", ws), ("l", wl)):
                clave = (equipo, ctx, ventana)
                e = dict(estado.get(clave, priors[liga][ctx]))
                for m in METRICAS:
                    e[m] = (1 - w) * e[m] + w * s_propio[m]
                estado[clave] = e
    return partidos

# ----------------------------------------------------------------------------
# GLMs: Poisson y Binomial Negativa NB2 por IRLS
# ----------------------------------------------------------------------------

def irls_poisson(X, y, iters=30):
    n, d = X.shape
    beta = np.zeros(d)
    beta[0] = math.log(max(y.mean(), 1e-3))
    for _ in range(iters):
        eta = np.clip(X @ beta, 1.0, 4.5)
        m = np.exp(eta)
        W = m
        z = eta + (y - m) / m
        XTW = X.T * W
        beta_new = np.linalg.solve(XTW @ X + 1e-8 * np.eye(d), XTW @ z)
        if np.max(np.abs(beta_new - beta)) < 1e-9:
            beta = beta_new
            break
        beta = beta_new
    return beta

def irls_nb2(X, y, alpha, iters=40):
    beta = irls_poisson(X, y)
    d = X.shape[1]
    for _ in range(iters):
        eta = np.clip(X @ beta, 1.0, 4.5)
        m = np.exp(eta)
        w_den = 1.0 + alpha * m
        W = m / w_den
        z = eta + (y - m) / (m * w_den)
        XTW = X.T * W
        beta_new = np.linalg.solve(XTW @ X + 1e-8 * np.eye(d), XTW @ z)
        if np.max(np.abs(beta_new - beta)) < 1e-10:
            beta = beta_new
            break
        beta = beta_new
    return beta

def nll_nb2(y, m, alpha):
    r = 1.0 / alpha
    t = r / (r + m)
    y = np.asarray(y, dtype=float)
    lg = np.vectorize(lgamma)
    return -(lg(y + r) - lg(np.full_like(y, r)) - lg(y + 1.0) + r * np.log(t) + y * np.log1p(-t))

def perfil_alpha(Xtr, ytr, n_grid=40):
    alphas = np.exp(np.linspace(math.log(0.01), math.log(6.0), n_grid))
    mejor = None
    for a in alphas:
        beta = irls_nb2(Xtr, ytr, a)
        eta = np.clip(Xtr @ beta, 1.0, 4.5)
        nll = float(np.mean(nll_nb2(ytr, np.exp(eta), a)))
        if mejor is None or nll < mejor[1]:
            mejor = (float(a), nll, beta)
    return mejor

def pmf_nb2(m, alpha, kmax=45):
    r = 1.0 / alpha
    out = [(r / (r + m)) ** r]
    q = m / (r + m)
    for k in range(kmax):
        out.append(out[-1] * (k + r) / (k + 1) * q)
    return np.array(out)

def pmf_poisson(m, kmax=45):
    out = [math.exp(-m)]
    for k in range(kmax):
        out.append(out[-1] * m / (k + 1))
    return np.array(out)

def p_mayor(pmf, linea):
    k = min(int(math.floor(linea)), len(pmf) - 1)
    return 1.0 - float(np.sum(pmf[:k + 1]))

# ----------------------------------------------------------------------------
# PIPELINE
# ----------------------------------------------------------------------------

def construir_nombres():
    nombres = []
    for ventana in ("s", "l"):
        for ctx in ("local_H", "visita_A"):
            for m in METRICAS:
                nombres.append(f"{ctx}_{m}_{ventana}")
    nombres += ["pL_open", "pE_open", "pV_open", "AHh_open", "pOver25_open"]
    nombres += [f"liga_{l}" for l in LIGAS if l != LIGA_BASE]
    return nombres

def main():
    print("=== CARRIL 2 · BENCHMARK DE CÓRNERS (Poisson vs NegBin vs LightGBM) ===\n")
    partidos = cargar_partidos()
    print(f"Partidos cargados: {len(partidos)} (5 ligas, con HC/AC y tiros completos)")
    construir_features(partidos)
    nombres = construir_nombres()
    N_FEATS = len(nombres)
    for f in partidos:
        assert len(f["features"]) == N_FEATS, f"{len(f['features'])} != {N_FEATS}"

    X_all = np.array([f["features"] for f in partidos], dtype=float)
    y_all = np.array([f["total"] for f in partidos], dtype=float)
    liga_arr = [f["liga"] for f in partidos]
    temp_arr = [f["temp"] for f in partidos]

    # ---- sobredispersión empírica en train acumulado
    mask_tr_full = np.array([t not in TEMP_CALENTAMIENTO and t < "2627" for t in temp_arr])
    y_tr = y_all[mask_tr_full]
    media_tr, var_tr = float(np.mean(y_tr)), float(np.var(y_tr))
    print(f"\n--- SOBREDISPERSIÓN (train acumulado <2627, n={int(mask_tr_full.sum())}) ---")
    print(f"media={media_tr:.3f} · varianza={var_tr:.3f} · var/media={var_tr/media_tr:.2f}  (1.0 = Poisson pura)")
    for liga in LIGAS:
        arr = y_all[[i for i, t in enumerate(temp_arr) if liga_arr[i] == liga and t not in TEMP_CALENTAMIENTO and t < "2627"]]
        if len(arr):
            print(f"  {liga}: media={arr.mean():.2f} · var/media={arr.var()/arr.mean():.2f} (n={len(arr)})")

    # ---- walk-forward por temporada de holdout (igual que el gate)
    pred = {"naive": [], "poisson": [], "negbin": [], "lgbm": []}
    pmfs = {"naive": [], "poisson": [], "negbin": [], "lgbm": []}
    alphas_usados = {}
    y_ho = []

    for temp in TEMP_HOLDOUT:
        tr_mask = np.array([t not in TEMP_CALENTAMIENTO and t < temp for t in temp_arr])
        ho_idx = [i for i, t in enumerate(temp_arr) if t == temp]
        if not ho_idx:
            continue
        Xtr_raw, ytr = X_all[tr_mask], y_all[tr_mask]
        mu_f, sd_f = Xtr_raw.mean(axis=0), Xtr_raw.std(axis=0)
        sd_f[sd_f < 1e-8] = 1.0
        Xtr = (Xtr_raw - mu_f) / sd_f
        Xho = (X_all[ho_idx] - mu_f) / sd_f
        Xtr1 = np.hstack([np.ones((Xtr.shape[0], 1)), Xtr])
        Xho1 = np.hstack([np.ones((Xho.shape[0], 1)), Xho])

        # A) naive por liga
        media_liga_tr = {}
        for l in LIGAS:
            vals = ytr[[liga_arr[i] == l for i in np.where(tr_mask)[0]]]
            media_liga_tr[l] = float(np.mean(vals)) if len(vals) else media_tr

        # B) Poisson
        beta_p = irls_poisson(Xtr1, ytr)
        lam_p = np.exp(np.clip(Xho1 @ beta_p, 1.0, 4.5))

        # C) NegBin: alpha global + por liga (n>=300)
        alpha_g, nll_g, beta_g = perfil_alpha(Xtr1, ytr)
        alpha_liga = {}
        for l in LIGAS:
            idx_l = [i for i in np.where(tr_mask)[0] if liga_arr[i] == l]
            if len(idx_l) >= 300:
                a_l, _, _ = perfil_alpha(Xtr1[[liga_arr[i] == l for i in np.where(tr_mask)[0]]], ytr[[liga_arr[i] == l for i in np.where(tr_mask)[0]]], n_grid=20)
                alpha_liga[l] = a_l

        # D) LightGBM + alpha por momentos sobre residuales de train
        if CON_LGBM:
            lgbm = lgb.LGBMRegressor(objective="poisson", n_estimators=400, learning_rate=0.05,
                                     num_leaves=31, min_child_samples=30, subsample=0.9, colsample_bytree=0.9,
                                     random_state=42, n_jobs=-1, verbose=-1)
            lgbm.fit(Xtr_raw, ytr, feature_name=nombres)
            lam_l = np.clip(lgbm.predict(X_all[ho_idx]), 0.5, 45.0)
            m_tr = np.clip(lgbm.predict(Xtr_raw), 0.5, 45.0)
            denom = float(np.sum(m_tr ** 2))
            alpha_l = float(np.clip((float(np.sum((ytr - m_tr) ** 2 - m_tr))) / denom if denom > 0 else 1.0, 0.01, 10.0))
        else:
            lam_l = lam_p.copy()
            alpha_l = alpha_g

        for j, i in enumerate(ho_idx):
            l = liga_arr[i]
            a_usada = alpha_liga.get(l, alpha_g)
            alphas_usados[l] = a_usada
            y_ho.append(y_all[i])
            pred["naive"].append(media_liga_tr.get(l, media_tr))
            pred["poisson"].append(float(lam_p[j]))
            lam_n = float(np.exp(np.clip(Xho1[j] @ beta_g, 1.0, 4.5)))
            pred["negbin"].append(lam_n)
            pred["lgbm"].append(float(lam_l[j]))
            pmfs["poisson"].append(pmf_poisson(lam_p[j]))
            pmfs["naive"].append(pmf_poisson(media_liga_tr.get(l, media_tr)))
            pmfs["negbin"].append(pmf_nb2(lam_n, a_usada))
            pmfs["lgbm"].append(pmf_nb2(float(lam_l[j]), alpha_l))
        extra = f" · alpha_lgbm={alpha_l:.3f}" if CON_LGBM else ""
        print(f"fold {temp}: train={int(tr_mask.sum())} holdout={len(ho_idx)} · alpha_global={alpha_g:.3f} · alphas_liga={ {k: round(v, 2) for k, v in alpha_liga.items()} }{extra}")

    y_ho = np.array(y_ho)

    # ---- métricas
    def basica(vals):
        e = np.array(vals) - y_ho
        return float(np.mean(np.abs(e))), float(math.sqrt(np.mean(e ** 2)))

    def nll_conteo(clave):
        total = 0.0
        for i, pm in enumerate(pmfs[clave]):
            yy = int(round(float(y_ho[i])))
            total += -math.log(max(pm[yy] if yy < len(pm) else 1e-12, 1e-12))
        return total / len(pmfs[clave])

    def nll_poisson_directa(vals):
        total = 0.0
        for m, yy in zip(vals, y_ho):
            total += -(-m + yy * math.log(max(m, 1e-9)) - lgamma(yy + 1.0))
        return total / len(vals)

    def binario(clave):
        res = {}
        for linea in LINES:
            ps = [p_mayor(pm, linea) for pm in pmfs[clave]]
            reales = [1.0 if y > linea else 0.0 for y in y_ho]
            brier = float(np.mean([(p - r) ** 2 for p, r in zip(ps, reales)]))
            ll = float(np.mean([-math.log(max(p if r == 1 else 1 - p, 1e-12)) for p, r in zip(ps, reales)]))
            res[linea] = (brier, ll, float(np.mean(ps)), float(np.mean(reales)))
        return res

    print(f"\n--- HOLDOUT n={len(y_ho)} · media real de córners={y_ho.mean():.2f} ---")
    hdr = f"{'modelo':<26} | {'MAE':>6} | {'RMSE':>6} | {'NLL conteo':>10}"
    print(hdr)
    print("-" * len(hdr))
    mae, rmse = basica(pred["naive"])
    print(f"{'Naive (media por liga)':<26} | {mae:>6.3f} | {rmse:>6.3f} | {'n/d':>10}")
    mae, rmse = basica(pred["poisson"])
    print(f"{'Poisson (IRLS)':<26} | {mae:>6.3f} | {rmse:>6.3f} | {nll_poisson_directa(pred['poisson']):>10.4f}")
    mae, rmse = basica(pred["negbin"])
    print(f"{'NegBin NB2 (alpha liga)':<26} | {mae:>6.3f} | {rmse:>6.3f} | {nll_conteo('negbin'):>10.4f}")
    if CON_LGBM:
        mae, rmse = basica(pred["lgbm"])
        print(f"{'LightGBM+NB2-disp':<26} | {mae:>6.3f} | {rmse:>6.3f} | {nll_conteo('lgbm'):>10.4f}")

    print("\n--- BINARIO EN LÍNEAS COMERCIALES (Brier | LogLoss | p̄ modelo vs real) ---")
    modelos_bin = [("naive", "Naive media"), ("poisson", "Poisson"), ("negbin", "NegBin NB2")]
    if CON_LGBM:
        modelos_bin.append(("lgbm", "LightGBM"))
    for linea in LINES:
        print(f"  línea {linea}:")
        for clave, nombre in modelos_bin:
            brier, ll, pm, pr = binario(clave)[linea]
            print(f"    {nombre:<14}: Brier={brier:.4f} · LogLoss={ll:.4f} · p̄={pm:.3f} vs real={pr:.3f}")
    print("\n  macro-average de las 4 líneas:")
    for clave, nombre in modelos_bin:
        res = binario(clave)
        b = float(np.mean([res[l][0] for l in LINES]))
        ll = float(np.mean([res[l][1] for l in LINES]))
        print(f"    {nombre:<14}: Brier={b:.4f} · LogLoss={ll:.4f}")

    if CON_LGBM:
        print("\n--- TOP 10 FEATURES LIGHTGBM (gain, entrenado <2627) ---")
        mask_2627 = np.array([t not in TEMP_CALENTAMIENTO and t < "2627" for t in temp_arr])
        m = lgb.LGBMRegressor(objective="poisson", n_estimators=400, learning_rate=0.05,
                              num_leaves=31, min_child_samples=30, subsample=0.9, colsample_bytree=0.9,
                              random_state=42, n_jobs=-1, verbose=-1)
        m.fit(X_all[mask_2627], y_all[mask_2627], feature_name=nombres)
        imp = sorted(zip(nombres, m.booster_.feature_importance(importance_type="gain")), key=lambda x: -x[1])
        tot = sum(v for _, v in imp) or 1
        for n, v in imp[:10]:
            print(f"    {n:<28} {v:>10.1f}  ({100 * v / tot:.1f}%)")

    resumen = {
        "n_holdout": int(len(y_ho)),
        "media_corners_holdout": float(y_ho.mean()),
        "sobredispersion_train": var_tr / media_tr,
        "alphas_por_liga": alphas_usados,
        "nota": "features estrictamente retrospectivas; walk-forward por temporada holdout",
    }
    ruta = os.path.join(RAIZ, "scripts", "train_corners_resultado.json")
    with open(ruta, "w", encoding="utf-8") as f:
        json.dump(resumen, f, ensure_ascii=False, indent=1)
    print(f"\nResumen guardado en {ruta}")

if __name__ == "__main__":
    sys.exit(main())
