from __future__ import annotations

import json
import sqlite3
import time
import urllib.request
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import log_loss
from xgboost import XGBClassifier

DATA_SB = Path("ml_entrenamiento/data/dataset_sb.parquet")
MODEL_PATH = Path("ml_entrenamiento/data/modelo_1x2_xgb.json")
META_PATH = Path("ml_entrenamiento/data/modelo_1x2_meta.json")
ENV_PATH = Path(".env")
LOCAL_DB = Path("base_datos_quant.sqlite")

ORDER = ["Local", "Empate", "Visita"]


def _load_env() -> dict[str, str]:
    env: dict[str, str] = {}
    if not ENV_PATH.exists():
        return env
    for line in ENV_PATH.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip().strip("'\"")
        # quitar comentario inline tipo "key=val # comentario" solo si hay espacio antes de #
        if " #" in v:
            v = v.split(" #")[0].strip().strip("'\"")
        env[k.strip()] = v
    return env


def _fetch_turso() -> pd.DataFrame | None:
    env = _load_env()
    raw_url = env.get("TURSO_DATABASE_URL", "").strip()
    token = env.get("TURSO_AUTH_TOKEN", "").strip()
    if not raw_url or not token:
        return None
    http_url = raw_url.replace("libsql://", "https://").rstrip("/") + "/v2/pipeline"
    body = json.dumps(
        {"requests": [{"type": "execute", "stmt": {"sql": "SELECT * FROM observaciones_vivo"}}, {"type": "close"}]}
    ).encode("utf-8")
    req = urllib.request.Request(
        http_url,
        data=body,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        print(f"[Turso] HTTP fallo ({e!r}), fallback a sqlite local.", flush=True)
        return None
    try:
        result = payload["results"][0]["response"]["result"]
        cols = [c["name"] for c in result["cols"]]
        def _unwrap(v):
            if isinstance(v, dict):
                if v.get("type") == "null" or "value" not in v:
                    return None
                return v["value"]
            return v
        rows = [tuple(_unwrap(v) for v in r) for r in result["rows"]]
        return pd.DataFrame(rows, columns=cols)
    except Exception as e:
        print(f"[Turso] respuesta inesperada ({e!r}), fallback a sqlite local.", flush=True)
        return None


def _fetch_local() -> pd.DataFrame:
    con = sqlite3.connect(str(LOCAL_DB))
    try:
        df = pd.read_sql_query("SELECT * FROM observaciones_vivo", con)
    finally:
        con.close()
    return df


def _build_features(df: pd.DataFrame, features: list[str]) -> pd.DataFrame:
    out = pd.DataFrame(index=df.index)
    minu = pd.to_numeric(df["minuto"], errors="coerce")
    out["minuto"] = minu
    out["goles_l"] = pd.to_numeric(df["goles_l"], errors="coerce")
    out["goles_v"] = pd.to_numeric(df["goles_v"], errors="coerce")
    out["diff_goles"] = out["goles_l"] - out["goles_v"]
    out["rojas_l"] = pd.to_numeric(df["rojas_l"], errors="coerce")
    out["rojas_v"] = pd.to_numeric(df["rojas_v"], errors="coerce")
    out["diff_rojas"] = out["rojas_l"] - out["rojas_v"]
    xgl = pd.to_numeric(df["xg_l"], errors="coerce")
    xgv = pd.to_numeric(df["xg_v"], errors="coerce")
    xgotl = pd.to_numeric(df["xgot_l"], errors="coerce") if "xgot_l" in df.columns else pd.Series(np.nan, index=df.index)
    xgotv = pd.to_numeric(df["xgot_v"], errors="coerce") if "xgot_v" in df.columns else pd.Series(np.nan, index=df.index)
    sotl = pd.to_numeric(df["sot_l"], errors="coerce")
    sotv = pd.to_numeric(df["sot_v"], errors="coerce")
    tirosl = pd.to_numeric(df["shots_l"], errors="coerce") if "shots_l" in df.columns else pd.to_numeric(df["tiros_l"], errors="coerce") if "tiros_l" in df.columns else pd.Series(np.nan, index=df.index)
    tirosv = pd.to_numeric(df["shots_v"], errors="coerce") if "shots_v" in df.columns else pd.to_numeric(df["tiros_v"], errors="coerce") if "tiros_v" in df.columns else pd.Series(np.nan, index=df.index)
    shots_box_l = pd.to_numeric(df["shots_in_box_l"], errors="coerce") if "shots_in_box_l" in df.columns else pd.Series(np.nan, index=df.index)
    shots_box_v = pd.to_numeric(df["shots_in_box_v"], errors="coerce") if "shots_in_box_v" in df.columns else pd.Series(np.nan, index=df.index)
    inside_l = pd.to_numeric(df["inside_box_l"], errors="coerce") if "inside_box_l" in df.columns else pd.Series(np.nan, index=df.index)
    inside_v = pd.to_numeric(df["inside_box_v"], errors="coerce") if "inside_box_v" in df.columns else pd.Series(np.nan, index=df.index)
    boxl = shots_box_l.where(shots_box_l.notna(), inside_l)
    boxv = shots_box_v.where(shots_box_v.notna(), inside_v)
    touchl = pd.to_numeric(df["touches_box_l"], errors="coerce") if "touches_box_l" in df.columns else pd.Series(np.nan, index=df.index)
    touchv = pd.to_numeric(df["touches_box_v"], errors="coerce") if "touches_box_v" in df.columns else pd.Series(np.nan, index=df.index)
    oppl = pd.to_numeric(df["opp_half_passes_l"], errors="coerce") if "opp_half_passes_l" in df.columns else pd.Series(np.nan, index=df.index)
    oppv = pd.to_numeric(df["opp_half_passes_v"], errors="coerce") if "opp_half_passes_v" in df.columns else pd.Series(np.nan, index=df.index)
    diff_xg = xgl - xgv
    diff_xgot = xgotl - xgotv
    diff_sot = sotl - sotv
    diff_tiros = tirosl - tirosv
    diff_box = boxl - boxv
    diff_touch = touchl - touchv
    diff_opp = oppl - oppv
    out["diff_xg"] = diff_xg
    out["diff_xgot"] = diff_xgot
    out["diff_sot"] = diff_sot
    out["diff_tiros"] = diff_tiros
    out["diff_box_shots"] = diff_box
    out["diff_box_touches"] = diff_touch
    out["diff_opp_pass"] = diff_opp
    denom = minu.replace(0, np.nan)
    out["diff_xg_pm"] = diff_xg / denom
    out["diff_xgot_pm"] = diff_xgot / denom
    out["diff_box_shots_pm"] = diff_box / denom
    out["diff_box_touches_pm"] = diff_touch / denom
    out["diff_opp_pass_pm"] = diff_opp / denom
    out["xg_total_pm"] = (xgl + xgv) / denom
    out["xgot_total_pm"] = (xgotl + xgotv) / denom
    for c in features:
        if c not in out.columns:
            out[c] = np.nan
    return out[features]


def _sb_features(df: pd.DataFrame, features: list[str]) -> pd.DataFrame:
    out = pd.DataFrame(index=df.index)
    minu = pd.to_numeric(df["minuto"], errors="coerce")
    out["minuto"] = minu
    out["goles_l"] = df["goles_l"]
    out["goles_v"] = df["goles_v"]
    out["diff_goles"] = df["goles_l"] - df["goles_v"]
    out["rojas_l"] = df["rojas_l"]
    out["rojas_v"] = df["rojas_v"]
    out["diff_rojas"] = df["rojas_l"] - df["rojas_v"]
    xgl = pd.to_numeric(df["xg_l"], errors="coerce"); xgv = pd.to_numeric(df["xg_v"], errors="coerce")
    xgotl = pd.to_numeric(df["xgot_l"], errors="coerce"); xgotv = pd.to_numeric(df["xgot_v"], errors="coerce")
    diff_xg = xgl - xgv; diff_xgot = xgotl - xgotv
    diff_sot = pd.to_numeric(df["sot_l"], errors="coerce") - pd.to_numeric(df["sot_v"], errors="coerce")
    diff_tiros = pd.to_numeric(df["tiros_l"], errors="coerce") - pd.to_numeric(df["tiros_v"], errors="coerce")
    diff_box = pd.to_numeric(df["box_shots_l"], errors="coerce") - pd.to_numeric(df["box_shots_v"], errors="coerce")
    diff_touch = pd.to_numeric(df["box_touches_l"], errors="coerce") - pd.to_numeric(df["box_touches_v"], errors="coerce")
    diff_opp = pd.to_numeric(df["opp_pass_l"], errors="coerce") - pd.to_numeric(df["opp_pass_v"], errors="coerce")
    out["diff_xg"] = diff_xg; out["diff_xgot"] = diff_xgot; out["diff_sot"] = diff_sot
    out["diff_tiros"] = diff_tiros; out["diff_box_shots"] = diff_box
    out["diff_box_touches"] = diff_touch; out["diff_opp_pass"] = diff_opp
    denom = minu.replace(0, np.nan)
    out["diff_xg_pm"] = diff_xg / denom; out["diff_xgot_pm"] = diff_xgot / denom
    out["diff_box_shots_pm"] = diff_box / denom; out["diff_box_touches_pm"] = diff_touch / denom
    out["diff_opp_pass_pm"] = diff_opp / denom
    out["xg_total_pm"] = (xgl + xgv) / denom; out["xgot_total_pm"] = (xgotl + xgotv) / denom
    for c in features:
        if c not in out.columns:
            out[c] = np.nan
    return out[features]


def _sim_1x2(p: np.ndarray, cuota: np.ndarray, win: np.ndarray) -> tuple[int, int, float]:
    ev = p * cuota - 1.0
    bet = (ev >= 0.05) & (cuota >= 1.30) & (cuota <= 4.50)
    n = int(bet.sum())
    if n == 0:
        return 0, 0, 0.0
    profit = np.where(win[bet], cuota[bet] - 1.0, -1.0)
    return n, int(win[bet].sum()), float(profit.sum() / n)


def _sim_dnb(p: np.ndarray, y: np.ndarray, lh: np.ndarray, ld: np.ndarray) -> tuple[int, int, float]:
    denom = p[:, 0] + p[:, 2]
    p_dnb = np.where(denom > 0, p[:, 0] / denom, np.nan)
    cuota_dnb = lh * (1.0 - 1.0 / ld)
    win = y == 0
    push = y == 1
    ev = p_dnb * cuota_dnb - 1.0
    bet = np.isfinite(ev) & (ev >= 0.05) & np.isfinite(cuota_dnb) & (cuota_dnb >= 1.30) & (cuota_dnb <= 4.50)
    n = int(bet.sum())
    if n == 0:
        return 0, 0, 0.0
    prof = np.where(win[bet], cuota_dnb[bet] - 1.0, np.where(push[bet], 0.0, -1.0))
    return n, int(win[bet].sum()), float(prof.sum() / n)


def _sim_estrategia(tag: str, p: np.ndarray, y: np.ndarray, lh: np.ndarray, ld: np.ndarray, la: np.ndarray) -> None:
    print(f"\n=== Simulacion EV {tag} (EV>=0.05, cuota 1.30-4.50, flat 1u) ===")
    for cls, cname, cuota in [(0, "Local", lh), (1, "Empate", ld), (2, "Visita", la)]:
        n, hits, roi = _sim_1x2(p[:, cls], cuota, y == cls)
        print(f"{cname:>7s}: n={n} aciertos={hits} ROI={roi:+.4f}")
    n_d, hits_d, roi_d = _sim_dnb(p, y, lh, ld)
    print(f"DNB_Local estimado (cuota=live_h*(1-1/live_d)): n={n_d} aciertos={hits_d} ROI={roi_d:+.4f}")


def _evaluar(sub: pd.DataFrame, features: list[str], etiqueta: str) -> None:
    print(f"\n=== Evaluacion: {etiqueta} ===")
    print(f"Filas evaluables: {len(sub)}")
    if "partido_id" in sub.columns:
        print(f"partidos_unicos: {int(sub['partido_id'].nunique())}")
    if len(sub) == 0:
        print("Sin filas: nada que simular.")
        return
    X = _build_features(sub, features)
    model = XGBClassifier()
    model.load_model(str(MODEL_PATH))
    probs = model.predict_proba(X)
    if probs.ndim == 1:
        probs = np.vstack([1 - probs, probs]).T
    fl = pd.to_numeric(sub["final_l"], errors="coerce").to_numpy()
    fv = pd.to_numeric(sub["final_v"], errors="coerce").to_numpy()
    valid = np.isfinite(fl) & np.isfinite(fv)
    sub = sub[valid].reset_index(drop=True)
    probs = probs[valid]
    y = np.where(fl[valid] > fv[valid], 0, np.where(fl[valid] == fv[valid], 1, 2)).astype(int)
    lh = pd.to_numeric(sub["live_h"], errors="coerce").to_numpy()
    ld = pd.to_numeric(sub["live_d"], errors="coerce").to_numpy()
    la = pd.to_numeric(sub["live_a"], errors="coerce").to_numpy()
    inv = 1.0 / lh + 1.0 / ld + 1.0 / la
    q = np.vstack([1.0 / lh, 1.0 / ld, 1.0 / la]).T / inv[:, None]
    ll_model = log_loss(y, np.clip(probs, 1e-15, 1.0), labels=[0, 1, 2])
    ll_bet = log_loss(y, np.clip(q, 1e-15, 1.0), labels=[0, 1, 2])

    probs_ml = None
    idx_ml = None
    if all(c in sub.columns for c in ["ml_p_l", "ml_p_d", "ml_p_v"]):
        pm = np.vstack(
            [
                pd.to_numeric(sub["ml_p_l"], errors="coerce").to_numpy(),
                pd.to_numeric(sub["ml_p_d"], errors="coerce").to_numpy(),
                pd.to_numeric(sub["ml_p_v"], errors="coerce").to_numpy(),
            ]
        ).T
        s = pm.sum(axis=1)
        ok = np.isfinite(pm).all(axis=1) & (s > 0)
        if ok.any():
            idx_ml = np.where(ok)[0]
            probs_ml = pm[ok] / s[ok, None]

    print(f"\n=== Log Loss multiclase ({etiqueta}) ===")
    print(f"XGBoost puro (cancha) : {ll_model:.4f} (n={len(y)})")
    if probs_ml is not None:
        ll_ml = log_loss(y[idx_ml], np.clip(probs_ml, 1e-15, 1.0), labels=[0, 1, 2])
        print(f"ML Hibrido prod (ml_p_l/d/v): {ll_ml:.4f} (n={len(idx_ml)})")
    print(f"Bet365 sin vig        : {ll_bet:.4f} (n={len(y)})")

    _sim_estrategia("XGBoost puro (cancha)", probs, y, lh, ld, la)
    if probs_ml is not None:
        _sim_estrategia("ML Hibrido prod (ml_p_l/d/v)", probs_ml, y[idx_ml], lh[idx_ml], ld[idx_ml], la[idx_ml])
    _sim_estrategia("Bet365 sin vig (q como prob)", q, y, lh, ld, la)


def main() -> None:
    t0 = time.monotonic()
    features: list[str] = json.loads(META_PATH.read_text(encoding="utf-8"))["features"]
    print(f"Features ({len(features)}): {features}", flush=True)

    obs = _fetch_turso()
    fuente = "Turso HTTP" if obs is not None else "SQLite local"
    if obs is None:
        obs = _fetch_local()
    print(f"Fuente observaciones_vivo: {fuente} ({obs.shape[0]} filas)", flush=True)

    def _cnt(mask: pd.Series) -> int:
        return int(mask.sum()) if hasattr(mask, "sum") else 0

    total = len(obs)
    cerrado = (pd.to_numeric(obs["cerrado"], errors="coerce") == 1) if "cerrado" in obs.columns else pd.Series(False, index=obs.index)
    live_ok = (pd.to_numeric(obs.get("live_h"), errors="coerce") > 1) & (pd.to_numeric(obs.get("live_d"), errors="coerce") > 1) & (pd.to_numeric(obs.get("live_a"), errors="coerce") > 1) if all(c in obs.columns for c in ["live_h", "live_d", "live_a"]) else pd.Series(False, index=obs.index)
    print("\n=== Estado dataset real (observaciones_vivo) ===")
    print(f"Total filas: {total}")
    print(f"Filas cerradas (cerrado=1): {_cnt(cerrado)}")
    print(f"Cerradas con cuotas live (live_h/d/a>1): {_cnt(cerrado & live_ok)}")
    for col in ["xgot_l", "shots_in_box_l", "opp_half_passes_l"]:
        if col in obs.columns:
            m = pd.to_numeric(obs[col], errors="coerce").notna()
            print(f"Con {col} IS NOT NULL: {_cnt(m)} (cerradas: {_cnt(m & cerrado)})")
        else:
            print(f"Columna {col}: NO EXISTE en fuente")
    if "fuente_cuota_live" in obs.columns:
        f5 = obs["fuente_cuota_live"].fillna("").astype(str).str.strip().str.lower() == "5dollar"
        print(f"Con fuente_cuota_live='5dollar': {_cnt(f5)} (cerradas: {_cnt(f5 & cerrado)})")
    else:
        print("Columna fuente_cuota_live: NO EXISTE en fuente")
    for col in ["touches_box_l", "ml_p_l"]:
        if col in obs.columns:
            m = pd.to_numeric(obs[col], errors="coerce").notna()
            print(f"Con {col} IS NOT NULL: {_cnt(m)} (cerradas: {_cnt(m & cerrado)})")
        else:
            print(f"Columna {col}: NO EXISTE en fuente")

    # Escalas SB vs vivo
    sb_df = pd.read_parquet(DATA_SB)
    sb_feats = _sb_features(sb_df, features)
    obs_feats_all = _build_features(obs, features)
    print("\n=== Comparativa de escalas (mediana / p90) ===")
    print(f"{'feature':>18s} {'SB_med':>10s} {'Vivo_med':>10s} {'SB_p90':>10s} {'Vivo_p90':>10s}")
    for feat in ["diff_xg", "diff_xgot", "diff_box_shots", "diff_box_touches", "diff_opp_pass"]:
        s = pd.to_numeric(sb_feats[feat], errors="coerce")
        v = pd.to_numeric(obs_feats_all[feat], errors="coerce")
        def _mp(x):
            return (float(x.median()), float(x.quantile(0.9))) if x.notna().sum() > 0 else (float("nan"), float("nan"))
        sm, sp = _mp(s); vm, vp = _mp(v)
        print(f"{feat:>18s} {sm:10.4f} {vm:10.4f} {sp:10.4f} {vp:10.4f}")

    # Evaluacion: priorizar filas limpias 5Dollar; si hay pocas, bloque historico/legacy
    fuente5 = (
        obs["fuente_cuota_live"].fillna("").astype(str).str.strip().str.lower() == "5dollar"
        if "fuente_cuota_live" in obs.columns
        else pd.Series(False, index=obs.index)
    )
    mask_limpias = cerrado & live_ok & fuente5
    mask_hist = cerrado & live_ok
    sub_limpias = obs[mask_limpias]
    sub_hist = obs[mask_hist]
    uniq_l = int(sub_limpias["partido_id"].nunique()) if "partido_id" in sub_limpias.columns else -1
    print(f"\nFilas limpias (fuente_cuota_live='5dollar'): n={len(sub_limpias)} partidos_unicos={uniq_l}")

    MIN_LIMPIAS = 30
    if len(sub_limpias) >= MIN_LIMPIAS:
        _evaluar(sub_limpias.copy(), features, "LIMPIAS (fuente_cuota_live='5dollar')")
    elif len(sub_hist) > 0:
        if len(sub_limpias) > 0:
            print(f"Pocas filas limpias (<{MIN_LIMPIAS}): se muestra ademas el bloque historico/legacy.")
        if "fuente_cuota_live" in sub_hist.columns:
            tmp = sub_hist.copy()
            tmp["_f"] = tmp["fuente_cuota_live"].fillna("(null)").astype(str)
            print("Desglose historico por fuente_cuota_live:")
            for f, g in tmp.groupby("_f"):
                uniq = int(g["partido_id"].nunique()) if "partido_id" in g.columns else -1
                print(f"  {f}: n={len(g)} partidos_unicos={uniq}")
        _evaluar(sub_hist.copy(), features, "HISTORICO/LEGACY (cerrado=1, live>1, sin filtro fuente)")
    else:
        print("Sin filas evaluables: nada que simular.")
    print(f"Tiempo total: {time.monotonic() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
