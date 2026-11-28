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
            if isinstance(v, dict) and "value" in v:
                return None if v.get("type") == "null" else v["value"]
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

    # Evaluacion sobre cerradas con live
    mask = cerrado & live_ok
    sub = obs[mask].copy().reset_index(drop=True)
    print(f"\nFilas evaluables (cerradas con live): {len(sub)}")
    if "fuente_cuota_live" in sub.columns and len(sub) > 0:
        sub["_fuente"] = sub["fuente_cuota_live"].fillna("(null)").astype(str)
        print("Desglose evaluables por fuente_cuota_live:")
        for fuente, g in sub.groupby("_fuente"):
            uniq = int(g["partido_id"].nunique()) if "partido_id" in g.columns else -1
            print(f"  {fuente}: n={len(g)} partidos_unicos={uniq}")
        print(f"  TOTAL: n={len(sub)} partidos_unicos={sub['partido_id'].nunique() if 'partido_id' in sub.columns else -1}")
        sub = sub.drop(columns=["_fuente"])
    elif len(sub) > 0:
        print(f"  TOTAL: n={len(sub)} sin fuente_cuota_live (columna ausente en esta fuente)")
    if len(sub) == 0:
        print("Sin filas evaluables: nada que simular.")
        print(f"Tiempo total: {time.monotonic() - t0:.1f}s", flush=True)
        return
    X = _build_features(sub, features)
    model = XGBClassifier()
    model.load_model(str(MODEL_PATH))
    probs = model.predict_proba(X)
    if probs.ndim == 1:
        probs = np.vstack([1 - probs, probs]).T
    # final -> clase
    fl = pd.to_numeric(sub["final_l"], errors="coerce").to_numpy()
    fv = pd.to_numeric(sub["final_v"], errors="coerce").to_numpy()
    valid = np.isfinite(fl) & np.isfinite(fv)
    sub = sub[valid].reset_index(drop=True)
    X = X[valid].reset_index(drop=True)
    probs = probs[valid]
    y = np.where(fl[valid] > fv[valid], 0, np.where(fl[valid] == fv[valid], 1, 2)).astype(int)
    lh = pd.to_numeric(sub["live_h"], errors="coerce").to_numpy()
    ld = pd.to_numeric(sub["live_d"], errors="coerce").to_numpy()
    la = pd.to_numeric(sub["live_a"], errors="coerce").to_numpy()
    inv = 1.0 / lh + 1.0 / ld + 1.0 / la
    q = np.vstack([1.0 / lh, 1.0 / ld, 1.0 / la]).T / inv[:, None]
    ll_model = log_loss(y, np.clip(probs, 1e-15, 1.0), labels=[0, 1, 2])
    ll_bet = log_loss(y, np.clip(q, 1e-15, 1.0), labels=[0, 1, 2])
    print("\n=== Log Loss multiclase (cerradas con live) ===")
    print(f"Modelo XGBoost : {ll_model:.4f}")
    print(f"Bet365 sin vig : {ll_bet:.4f}")

    def _sim_1x2(p: np.ndarray, cuota: np.ndarray, win: np.ndarray) -> tuple[int, int, float]:
        ev = p * cuota - 1.0
        bet = (ev >= 0.05) & (cuota >= 1.30) & (cuota <= 4.50)
        n = int(bet.sum())
        if n == 0:
            return 0, 0, 0.0
        profit = np.where(win[bet], cuota[bet] - 1.0, -1.0)
        return n, int(win[bet].sum()), float(profit.sum() / n)

    print("\n=== Simulacion 1X2 (EV>=0.05, cuota 1.30-4.50, flat 1u) ===")
    for cls, cname, cuota in [(0, "Local", lh), (1, "Empate", ld), (2, "Visita", la)]:
        n, hits, roi = _sim_1x2(probs[:, cls], cuota, y == cls)
        print(f"{cname:>7s}: n={n} aciertos={hits} ROI={roi:+.4f}")

    # DNB estimado
    denom = probs[:, 0] + probs[:, 2]
    p_dnb = np.where(denom > 0, probs[:, 0] / denom, np.nan)
    cuota_dnb = lh * (1.0 - 1.0 / ld)
    win_dnb = y == 0
    push_dnb = y == 1
    ev_dnb = p_dnb * cuota_dnb - 1.0
    bet_dnb = np.isfinite(ev_dnb) & (ev_dnb >= 0.05) & np.isfinite(cuota_dnb) & (cuota_dnb >= 1.30) & (cuota_dnb <= 4.50)
    n_d = int(bet_dnb.sum())
    if n_d > 0:
        prof = np.where(win_dnb[bet_dnb], cuota_dnb[bet_dnb] - 1.0, np.where(push_dnb[bet_dnb], 0.0, -1.0))
        hits_d = int(win_dnb[bet_dnb].sum())
        roi_d = float(prof.sum() / n_d)
    else:
        hits_d, roi_d = 0, 0.0
    print(f"\nDNB_Local estimado (cuota=live_h*(1-1/live_d)): n={n_d} aciertos={hits_d} ROI={roi_d:+.4f}")
    print(f"Tiempo total: {time.monotonic() - t0:.1f}s", flush=True)


if __name__ == "__main__":
    main()
