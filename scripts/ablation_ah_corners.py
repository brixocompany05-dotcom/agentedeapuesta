# -*- coding: utf-8 -*-
"""
ABLATION DE SEÑAL EN HÁNDICAP DE CÓRNERS — scripts/ablation_ah_corners.py
=========================================================================
Pregunta: ¿las stats de equipo (EWMA de córners/tiros) agregan señal REAL
encima de las cuotas de apertura de Pinnacle, o solo redescubrimos AHh?

Mismo holdout walk-forward sin fuga (2425/2526/2627, n≈3.955). Solo 2 familias
de modelos: PoissonL2 Skellam (HC y AC por separado) y Ridge gaussiano directo
sobre la diferencia. Grid de regularización ESTABILIZADO: 3 folds de CV
temporal encadenados con bloques grandes y grid acotado (sin saltos extremos).

Bloques exactos:
  M1_Solo_Mercado : AHh, pH_open, pD_open, pA_open, pOver25_open
  M2_Solo_Stats   : EWMA (HL=17) de córners a favor/en contra, tiros y
                    tiros desviados, por equipo y condición local/visita
  M3_Mercado_mas_Stats : M1 + M2

Test pareado (n=3.955): delta LogLoss binario y delta squared error
M3-M1 (también M3-M2 y M1-M2 como referencia) con bootstrap 2.000 y
p-value por aproximación normal del t pareado.

Sección 3: estado actual de datos/dataset_tarjetas_corners.jsonl.

Uso: python scripts/ablation_ah_corners.py
Salida: tablas en consola + scripts/ablation_ah_corners_resultado.json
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
TEMP_CALENTAMIENTO = {"1920", "2021"}
TEMP_HOLDOUT = ["2425", "2526", "2627"]
HL = 17.0
METRICAS = ["cf", "cc", "tiros", "desv"]
BOOT_N = 2000
SEED = 42

GRILLA_POISSON = [10.0, 50.0, 100.0, 200.0]  # fija (orden del Arquitecto): elimina saltos a 0.1
GRILLA_RIDGE = list(np.exp(np.linspace(math.log(1.0), math.log(1000.0), 14)))

# ----------------------------------------------------------------------------
# CARGA + EWMA (idéntico al test de señal anterior)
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
                    if not local or not visita or fecha is None or None in (hc, ac, hs, as_, hst, ast):
                        continue
                    hora = (row.get("Time") or "12:00")[:5]
                    try:
                        dt = datetime(fecha.year, fecha.month, fecha.day, int(hora[:2]), int(hora[3:5]))
                    except ValueError:
                        dt = datetime(fecha.year, fecha.month, fecha.day)
                    filas.append({
                        "liga": liga, "temp": temp, "dt": dt,
                        "local": local, "visita": visita,
                        "hc": hc, "ac": ac, "diff": hc - ac,
                        "hs": hs, "as": as_, "hst": hst, "ast": ast,
                        "psh": _num(row.get("PSH")) or _num(row.get("PPH")),
                        "psd": _num(row.get("PSD")) or _num(row.get("PPD")),
                        "psa": _num(row.get("PSA")) or _num(row.get("PPA")),
                        "p25": _num(row.get("P>2.5")),
                        "ahh": _num(row.get("AHh")),
                    })
    filas.sort(key=lambda r: (r["dt"], r["liga"]))
    return filas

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

def stats_corner(f, es_local):
    if es_local:
        return {"cf": f["hc"], "cc": f["ac"], "tiros": f["hs"], "desv": max(0.0, f["hs"] - f["hst"])}
    return {"cf": f["ac"], "cc": f["hc"], "tiros": f["as"], "desv": max(0.0, f["as"] - f["ast"])}

def ewma_pass(partidos, hl=HL):
    w = 1.0 - 0.5 ** (1.0 / hl)
    acum = {liga: {c: {m: [] for m in METRICAS} for c in ("H", "A")} for liga in LIGAS}
    for f in partidos:
        if f["temp"] in TEMP_CALENTAMIENTO:
            for ctx, s in (("H", stats_corner(f, True)), ("A", stats_corner(f, False))):
                for m, v in s.items():
                    acum[f["liga"]][ctx][m].append(v)
    priors = {l: {c: {m: (float(np.mean(a)) if a else 0.0) for m, a in mm.items()} for c, mm in ctx.items()}
              for l, ctx in acum.items()}
    estado = {}
    for f in partidos:
        liga = f["liga"]
        sL, sV = stats_corner(f, True), stats_corner(f, False)
        feats = []
        for ctx, equipo in (("H", f["local"]), ("A", f["visita"])):
            e = estado.get((equipo, ctx), priors[liga][ctx])
            for m in METRICAS:
                feats.append(float(e[m]))
        f["_stats_feats"] = feats
        for ctx, equipo, s in (("H", f["local"], sL), ("A", f["visita"], sV)):
            clave = (equipo, ctx)
            e = dict(estado.get(clave, priors[liga][ctx]))
            for m, v in s.items():
                e[m] = (1 - w) * e[m] + w * v
            estado[clave] = e
    return priors

# ----------------------------------------------------------------------------
# GLMs penalizadas + CV temporal de alpha ESTABILIZADA (3 folds encadenados)
# ----------------------------------------------------------------------------

def irls_poisson_l2(X, y, alpha, iters=40):
    d = X.shape[1]
    beta = np.zeros(d)
    beta[0] = math.log(max(y.mean(), 1e-3))
    reg = alpha * np.eye(d)
    reg[0, 0] = 0.0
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

def nll_poisson(y, m):
    lg = np.vectorize(lgamma)
    return float(np.mean(-(-m + y * np.log(np.maximum(m, 1e-9)) - lg(y + 1.0))))

def cv_alpha_temporal(X1, y, kind):
    """3 folds encadenados con bloques grandes: elige alpha por métrica media en validación."""
    n = len(y)
    q = max(1, n // 4)
    folds = [(slice(0, q), slice(q, 2 * q)), (slice(0, 2 * q), slice(2 * q, 3 * q)),
             (slice(0, 3 * q), slice(3 * q, 4 * q))]
    mejor = None
    for a in (GRILLA_POISSON if kind == "poisson" else GRILLA_RIDGE):
        vals = []
        for tr_s, va_s in folds:
            Xtr, ytr, Xva, yva = X1[tr_s], y[tr_s], X1[va_s], y[va_s]
            if kind == "poisson":
                b = irls_poisson_l2(Xtr, ytr, a)
                vals.append(nll_poisson(yva, np.exp(np.clip(Xva @ b, 1.0, 4.5))))
            else:
                b = ridge_gauss(Xtr, ytr, a)
                resid = yva - Xva @ b
                vals.append(float(np.mean(resid ** 2)))
        v = float(np.mean(vals))
        if mejor is None or v < mejor[1]:
            mejor = (float(a), v)
    return mejor

def pmf_poisson(m, kmax=45):
    out = [math.exp(-m)]
    for k in range(kmax):
        out.append(out[-1] * m / (k + 1))
    return np.array(out)

def p_hc_mayor_ac(pmh, pma):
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

def brier_ll(ps, reales):
    b = float(np.mean([(p - r) ** 2 for p, r in zip(ps, reales)]))
    ll = float(np.mean([-math.log(max(p if r == 1 else 1 - p, 1e-12)) for p, r in zip(ps, reales)]))
    return b, ll

def bootstrap_pareado(delta, rng, n_boot=BOOT_N):
    """delta: array de diferencias por partido. Devuelve (media, ic95, p-value normal del t pareado)."""
    delta = np.asarray(delta, dtype=float)
    n = len(delta)
    media = float(np.mean(delta))
    idx = rng.integers(0, n, size=(n_boot, n))
    medias_boot = delta[idx].mean(axis=1)
    ic = np.percentile(medias_boot, [2.5, 97.5])
    sd = float(np.std(delta, ddof=1))
    t = media / (sd / math.sqrt(n)) if sd > 0 else 0.0
    p = math.erfc(abs(t) / sqrt(2.0))  # dos colas, aproximación normal (n≈4k)
    return media, (float(ic[0]), float(ic[1])), float(t), float(p)

# ----------------------------------------------------------------------------
# ABLATION
# ----------------------------------------------------------------------------

def ablation(partidos):
    print("\n" + "=" * 104)
    print("ABLATION · HC-AC · M1_Solo_Mercado vs M2_Solo_Stats vs M3_Mercado_mas_Stats")
    print("=" * 104)
    ewma_pass(partidos)

    n_stats = 4 * 2
    nombres_stats = [f"{ctx}_{m}_hl17" for ctx in ("local_H", "visita_A") for m in METRICAS]
    nombres_mercado = ["AHh", "pH_open", "pD_open", "pA_open", "pOver25_open"]

    X_stats, X_mkt, y_all, liga_list, temp_list, mkt_ok_list = [], [], [], [], [], []
    for f in partidos:
        pv = devig_power([f["psh"], f["psd"], f["psa"]])
        mkt_ok = bool(pv) and f["ahh"] is not None and f["p25"] is not None  # features de mercado 100% reales
        mkt_ok_list.append(mkt_ok)
        if pv:
            mkt = [f["ahh"] if f["ahh"] is not None else 0.0, pv[0], pv[1], pv[2],
                   f["p25"] if f["p25"] is not None else 0.5]
        else:
            mkt = [0.0, 1 / 3, 1 / 3, 1 / 3, 0.5]
        X_mkt.append(mkt)
        X_stats.append(f["_stats_feats"])
        y_all.append(f["diff"])
        liga_list.append(f["liga"])
        temp_list.append(f["temp"])
    X_stats = np.array(X_stats)
    X_mkt = np.array(X_mkt)
    y_all = np.array(y_all)
    X_mkt_mas_stats = np.hstack([X_mkt, X_stats])
    bloques = {
        "M1_Solo_Mercado": (X_mkt, nombres_mercado),
        "M2_Solo_Stats": (X_stats, nombres_stats),
        "M3_Mercado_mas_Stats": (X_mkt_mas_stats, nombres_mercado + nombres_stats),
    }

    # salidas por bloque/modelo: mu (diferencia esperada) y p binaria P(HC>AC)
    out = {b: {m: {"mu": [], "p": []} for m in ("poisson_skellam", "ridge")} for b in bloques}
    out["naive"] = {"mu": [], "p": []}
    alphas_por_fold = {}
    y_ho, ho_ligas, ho_mkt_ok = [], [], []

    for temp in TEMP_HOLDOUT:
        tr_idx = [i for i, t in enumerate(temp_list) if t not in TEMP_CALENTAMIENTO and t < temp]
        ho_idx = [i for i, t in enumerate(temp_list) if t == temp]
        if not ho_idx:
            continue
        ytr = y_all[tr_idx]
        y_hc_tr = np.array([partidos[i]["hc"] for i in tr_idx])
        y_ac_tr = np.array([partidos[i]["ac"] for i in tr_idx])
        alphas_fold = {}

        # Naive por liga
        media_liga, media_hc_l, media_ac_l = {}, {}, {}
        for l in LIGAS:
            mask_l = np.array([liga_list[i] == l for i in tr_idx])
            if mask_l.any():
                media_liga[l] = float(np.mean(ytr[mask_l]))
                media_hc_l[l] = float(np.mean(y_hc_tr[mask_l]))
                media_ac_l[l] = float(np.mean(y_ac_tr[mask_l]))
            else:
                media_liga[l] = float(np.mean(ytr))
                media_hc_l[l], media_ac_l[l] = 6.0, 5.0

        # Naive y y_ho: UNA vez por partido del holdout (fuera del loop de bloques)
        for i in ho_idx:
            l = liga_list[i]
            y_ho.append(float(y_all[i]))
            ho_ligas.append(l)
            ho_mkt_ok.append(mkt_ok_list[i])
            out["naive"]["mu"].append(media_liga[l])
            out["naive"]["p"].append(p_hc_mayor_ac(pmf_poisson(media_hc_l[l]), pmf_poisson(media_ac_l[l])))

        for bname, (Xb, _) in bloques.items():
            mu_f, sd_f = Xb[tr_idx].mean(axis=0), Xb[tr_idx].std(axis=0)
            sd_f[sd_f < 1e-8] = 1.0
            Xtr = (Xb[tr_idx] - mu_f) / sd_f
            Xho = (Xb[ho_idx] - mu_f) / sd_f
            Xtr1 = np.hstack([np.ones((len(Xtr), 1)), Xtr])
            Xho1 = np.hstack([np.ones((len(Xho), 1)), Xho])

            a_hc = cv_alpha_temporal(Xtr1, y_hc_tr, "poisson")
            b_hc = irls_poisson_l2(Xtr1, y_hc_tr, a_hc[0])
            a_ac = cv_alpha_temporal(Xtr1, y_ac_tr, "poisson")
            b_ac = irls_poisson_l2(Xtr1, y_ac_tr, a_ac[0])
            lam_hc = np.exp(np.clip(Xho1 @ b_hc, 1.0, 4.5))
            lam_ac = np.exp(np.clip(Xho1 @ b_ac, 1.0, 4.5))

            a_rg = cv_alpha_temporal(Xtr1, ytr, "ridge")
            b_rg = ridge_gauss(Xtr1, ytr, a_rg[0])
            mu_rg = Xho1 @ b_rg
            sigma_rg = float(np.std(ytr - Xtr1 @ b_rg)) or 1.0

            alphas_fold[bname] = {"pois_HC": a_hc[0], "pois_AC": a_ac[0], "ridge": a_rg[0]}
            for j, i in enumerate(ho_idx):
                out[bname]["poisson_skellam"]["mu"].append(float(lam_hc[j] - lam_ac[j]))
                out[bname]["poisson_skellam"]["p"].append(p_hc_mayor_ac(pmf_poisson(lam_hc[j]), pmf_poisson(lam_ac[j])))
                out[bname]["ridge"]["mu"].append(float(mu_rg[j]))
                out[bname]["ridge"]["p"].append(phi(float(mu_rg[j]) / sigma_rg))
        alphas_por_fold[temp] = alphas_fold
        print(f"fold {temp}: train={len(tr_idx)} holdout={len(ho_idx)}")
        for bname, aa in alphas_fold.items():
            print(f"    {bname}: { {k: round(v, 2) for k, v in aa.items()} }")

    y_ho = np.array(y_ho)
    reales = (y_ho > 0).astype(float)
    mkt_ok_arr = np.array(ho_mkt_ok, dtype=bool)
    idx_ok = np.where(mkt_ok_arr)[0]

    def tabla_metricas(idx, titulo):
        yv = y_ho[idx]
        rev = reales[idx]
        print(f"\n{titulo} (n={len(idx)}) · media real HC-AC={yv.mean():+.3f} · P(HC>AC) real={rev.mean():.3f}")
        hdr = f"{'bloque':<24} | {'modelo':<18} | {'MAE':>6} | {'RMSE':>6} | {'R2 OOS':>7} | {'Brier':>7} | {'LogLoss':>7} | {'p̄ vs real':>14}"
        print(hdr)
        print("-" * len(hdr))
        tabla_local = {}
        for bname in list(bloques.keys()) + ["naive"]:
            modelos = ["poisson_skellam", "ridge"] if bname != "naive" else ["naive"]
            for mname in modelos:
                src = out[bname] if bname == "naive" else out[bname][mname]
                mu = np.array(src["mu"])[idx]
                ps = np.array(src["p"])[idx]
                mae, rmse, r2 = metricas_reg(yv, mu)
                b, ll = brier_ll(ps, rev)
                etiqueta = "Naive (media liga)" if bname == "naive" else mname
                print(f"{bname:<24} | {etiqueta:<18} | {mae:>6.3f} | {rmse:>6.3f} | {r2:>+7.3f} | {b:>7.4f} | {ll:>7.4f} | {np.mean(ps):.3f} vs {rev.mean():.3f}")
                tabla_local[f"{bname}/{mname}"] = {"mae": mae, "rmse": rmse, "r2": r2, "brier": b, "logloss": ll}
        return tabla_local

    print(f"\nn holdout completo={len(y_ho)} · filas con AHh y P>2.5 REALES: {len(idx_ok)} "
          f"(2627 no trae P>2.5; 2526 trae {210}/380)")
    tabla_full = tabla_metricas(np.arange(len(y_ho)), "TABLA FULL (con imputación de p25 en 2526/2627 — solo contexto)")
    tabla_ok = tabla_metricas(idx_ok, "TABLA LIMPIA (solo filas con features de mercado 100% reales — autoritativa)")
    tabla = {"full": tabla_full, "limpia": tabla_ok}

    # ---- test pareado de deltas SOLO sobre filas con features de mercado reales
    print("\n--- TEST PAREADO (subset limpio con AHh y P>2.5 reales; positivo = el primero pierde) ---")

    def nll_binario(clave_b, clave_m, idx):
        ps = np.array(out[clave_b][clave_m]["p"])[idx]
        rev = reales[idx]
        return np.array([-math.log(max(p if r == 1 else 1 - p, 1e-12)) for p, r in zip(ps, rev)])

    def se(clave_b, clave_m, idx):
        mu = np.array(out[clave_b][clave_m]["mu"])[idx]
        return (y_ho[idx] - mu) ** 2

    rng = np.random.default_rng(SEED)
    pares = [("M3_Mercado_mas_Stats", "M1_Solo_Mercado"),
             ("M3_Mercado_mas_Stats", "M2_Solo_Stats"),
             ("M1_Solo_Mercado", "M2_Solo_Stats")]
    deltas_json = {}
    for a_b, b_b in pares:
        for metrica in ("LogLoss_binario", "SE_regresion"):
            if metrica == "LogLoss_binario":
                da = nll_binario(a_b, "poisson_skellam", idx_ok)
                db = nll_binario(b_b, "poisson_skellam", idx_ok)
            else:
                da = se(a_b, "poisson_skellam", idx_ok)
                db = se(b_b, "poisson_skellam", idx_ok)
            delta = da - db  # positivo => el segundo (b) es mejor
            media, ic, t, p = bootstrap_pareado(delta, rng)
            etiqueta = f"{a_b.split('_')[0]} − {b_b.split('_')[0]}"
            print(f"  Δ{metrica} {etiqueta:<10}: media={media:+.5f} · IC95=[{ic[0]:+.5f}, {ic[1]:+.5f}] · t={t:+.2f} · p={p:.4f} "
                  f"{'(significativo)' if p < 0.05 else ''}")
            deltas_json[f"{metrica}:{a_b}-{b_b}"] = {"media": media, "ic95": ic, "t": t, "p": p}

    # ---- también el par con Ridge para referencia (subset limpio)
    da = np.array(out["M3_Mercado_mas_Stats"]["ridge"]["mu"])[idx_ok]
    db = np.array(out["M1_Solo_Mercado"]["ridge"]["mu"])[idx_ok]
    delta = (y_ho[idx_ok] - da) ** 2 - (y_ho[idx_ok] - db) ** 2
    media, ic, t, p = bootstrap_pareado(delta, rng)
    print(f"  ΔSE_regresion (M3 − M1) con RIDGE   : media={media:+.5f} · IC95=[{ic[0]:+.5f}, {ic[1]:+.5f}] · t={t:+.2f} · p={p:.4f} "
          f"{'(significativo)' if p < 0.05 else ''}")
    deltas_json["SE_regresion:ridge_M3-M1"] = {"media": media, "ic95": ic, "t": t, "p": p}

    return {"tabla": tabla, "deltas": deltas_json, "alphas": alphas_por_fold, "n_holdout": len(y_ho)}

# ----------------------------------------------------------------------------
# SECCIÓN 3 · ESTADO DE LA COSECHA FORWARD
# ----------------------------------------------------------------------------

def estado_cosecha():
    print("\n" + "=" * 104)
    print("ESTADO DE LA COSECHA FORWARD · datos/dataset_tarjetas_corners.jsonl")
    print("=" * 104)
    ruta = os.path.join(RAIZ, "datos", "dataset_tarjetas_corners.jsonl")
    if not os.path.exists(ruta):
        print("El dataset no existe todavía.")
        return None
    filas = []
    with open(ruta, encoding="utf-8") as f:
        for linea in f:
            if linea.strip():
                try:
                    filas.append(json.loads(linea))
                except json.JSONDecodeError:
                    pass
    if not filas:
        print("Dataset vacío.")
        return None
    ids = [str(f.get("fixture_id")) for f in filas]
    fechas = sorted(str(f.get("kickoff_utc") or "")[:10] for f in filas)
    print(f"filas: {len(filas)} · fixture_ids únicos: {len(set(ids))}")
    print(f"fechas kickoff cubiertas: {fechas[0]} .. {fechas[-1]} · días distintos: {len(set(fechas))}")

    TOP_EUROPA = ("england premier", "spain la liga", "italy serie a", "germany bundesliga i",
                  "france ligue 1", "england championship", "germany bundesliga ii",
                  "spain segunda", "italy serie b", "france ligue 2", "scotland premiership",
                  "netherlands eredivisie", "portugal primeira")

    def grupo(league):
        s = str(league or "").lower()
        return "top_europa" if any(t in s for t in TOP_EUROPA) else "resto"

    def cobertura(subset):
        n = len(subset)
        if not n:
            return "n/d"
        cl = sum(1 for f in subset if f.get("odds", {}).get("corner_line"))
        ca = sum(1 for f in subset if f.get("odds", {}).get("corner_asian"))
        cd = sum(1 for f in subset if f.get("odds", {}).get("card_line"))
        x2 = sum(1 for f in subset if f.get("odds", {}).get("1x2"))
        return f"n={n} · corner_line={100*cl/n:.1f}% · corner_asian={100*ca/n:.1f}% · card_line={100*cd/n:.1f}% · 1x2={100*x2/n:.1f}%"

    print(f"\nCobertura global : {cobertura(filas)}")
    for g in ("top_europa", "resto"):
        subset = [f for f in filas if grupo(f.get("league")) == g]
        print(f"Cobertura {g:<10}: {cobertura(subset)}")
    ligas_vistas = {}
    for f in filas:
        ligas_vistas[f.get("league")] = ligas_vistas.get(f.get("league"), 0) + 1
    print("Ligas en el dataset (top 12): " + ", ".join(f"{k} ({v})" for k, v in
          sorted(ligas_vistas.items(), key=lambda kv: -kv[1])[:12]))
    return {"filas": len(filas), "unicos": len(set(ids)),
            "fechas": [fechas[0], fechas[-1]], "dias": len(set(fechas))}

# ----------------------------------------------------------------------------
# MAIN
# ----------------------------------------------------------------------------

def main():
    print("=== ABLATION DE SEÑAL EN HÁNDICAP DE CÓRNERS ===")
    partidos = cargar_partidos()
    print(f"Partidos cargados: {len(partidos)}")
    res_ablation = ablation(partidos)
    res_cosecha = estado_cosecha()

    resumen = {
        "ablation": res_ablation,
        "cosecha": res_cosecha,
        "nota": "walk-forward temporal sin fuga; bootstrap 2000 con seed fija; p-value por aprox normal del t pareado",
    }
    ruta = os.path.join(RAIZ, "scripts", "ablation_ah_corners_resultado.json")
    with open(ruta, "w", encoding="utf-8") as f:
        json.dump(resumen, f, ensure_ascii=False, indent=1, default=str)
    print(f"\nResumen guardado en {ruta}")

if __name__ == "__main__":
    sys.exit(main())
