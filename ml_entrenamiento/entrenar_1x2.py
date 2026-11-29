from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import log_loss
from sklearn.model_selection import GroupKFold
from xgboost import XGBClassifier

DATA_PATH = Path("ml_entrenamiento/data/dataset_sb.parquet")
MODEL_PATH = Path("ml_entrenamiento/data/modelo_1x2_xgb.json")
META_PATH = Path("ml_entrenamiento/data/modelo_1x2_meta.json")

BASELINE_RELOJ = ["minuto", "goles_l", "goles_v", "diff_goles", "rojas_l", "rojas_v", "diff_rojas"]

ESTADO = ["minuto", "goles_l", "goles_v", "diff_goles", "rojas_l", "rojas_v", "diff_rojas"]
DIFFS = ["diff_xg", "diff_xgot", "diff_sot", "diff_tiros", "diff_box_shots", "diff_box_touches", "diff_opp_pass"]
DIFFS_PM = ["diff_xg_pm", "diff_xgot_pm", "diff_box_shots_pm", "diff_box_touches_pm", "diff_opp_pass_pm"]
VOLUMEN_PM = ["xg_total_pm", "xgot_total_pm"]
FEATURES_CANCHA = ESTADO + DIFFS + DIFFS_PM + VOLUMEN_PM


def _add_features(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["diff_xg"] = df["xg_l"] - df["xg_v"]
    df["diff_xgot"] = df["xgot_l"] - df["xgot_v"]
    df["diff_sot"] = df["sot_l"] - df["sot_v"]
    df["diff_tiros"] = df["tiros_l"] - df["tiros_v"]
    df["diff_box_shots"] = df["box_shots_l"] - df["box_shots_v"]
    df["diff_box_touches"] = df["box_touches_l"] - df["box_touches_v"]
    df["diff_opp_pass"] = df["opp_pass_l"] - df["opp_pass_v"]
    minu = df["minuto"].replace(0, np.nan)
    df["diff_xg_pm"] = df["diff_xg"] / minu
    df["diff_xgot_pm"] = df["diff_xgot"] / minu
    df["diff_box_shots_pm"] = df["diff_box_shots"] / minu
    df["diff_box_touches_pm"] = df["diff_box_touches"] / minu
    df["diff_opp_pass_pm"] = df["diff_opp_pass"] / minu
    df["xg_total_pm"] = (df["xg_l"] + df["xg_v"]) / minu
    df["xgot_total_pm"] = (df["xgot_l"] + df["xgot_v"]) / minu
    return df


def _make_model() -> XGBClassifier:
    return XGBClassifier(
        max_depth=3,
        learning_rate=0.03,
        n_estimators=350,
        subsample=0.8,
        colsample_bytree=0.8,
        min_child_weight=50,
        reg_lambda=10.0,
        objective="multi:softprob",
        num_class=3,
        eval_metric="mlogloss",
        random_state=42,
        n_jobs=-1,
    )


def _ll(y: np.ndarray, p: np.ndarray) -> float:
    return log_loss(y, np.clip(p, 1e-15, 1.0))


def main() -> None:
    if not DATA_PATH.exists():
        raise FileNotFoundError(f"Falta {DATA_PATH}.")
    df = pd.read_parquet(DATA_PATH)
    df = _add_features(df)
    df = df.dropna(subset=FEATURES_CANCHA + ["target_resultado", "match_id"]).reset_index(drop=True)
    print(f"Filas: {len(df)} ({df['match_id'].nunique()} partidos)")
    print(f"Baseline ({len(BASELINE_RELOJ)}): {BASELINE_RELOJ}")
    print(f"Cancha ({len(FEATURES_CANCHA)}): {FEATURES_CANCHA}")

    y = df["target_resultado"].astype(int).to_numpy()
    groups = df["match_id"].to_numpy()
    gkf = GroupKFold(n_splits=5)

    oof = {k: np.full((len(df), 3), np.nan) for k in ["base", "cancha"]}
    for fold, (tr, te) in enumerate(gkf.split(df, y, groups=groups), start=1):
        for key, feats in [("base", BASELINE_RELOJ), ("cancha", FEATURES_CANCHA)]:
            m = _make_model()
            m.fit(df.iloc[tr][feats], y[tr])
            oof[key][te] = m.predict_proba(df.iloc[te][feats])
        print(f"fold {fold}/5 listo", flush=True)

    ll_base = _ll(y, oof["base"])
    ll_cancha = _ll(y, oof["cancha"])
    print("\n=== Log Loss multiclase OOF global ===")
    print(f"baseline_reloj: {ll_base:.4f}")
    print(f"modelo_cancha : {ll_cancha:.4f}")

    print("\n=== Log Loss multiclase OOF por minuto ===")
    print(f"{'minuto':>8s} {'n':>6s} {'LL_base':>10s} {'LL_cancha':>10s}")
    for minu in [45, 55, 65, 75]:
        mask = (df["minuto"] == minu).to_numpy()
        if mask.sum() == 0:
            continue
        print(f"{minu:8d} {int(mask.sum()):6d} {_ll(y[mask], oof['base'][mask]):10.4f} {_ll(y[mask], oof['cancha'][mask]):10.4f}")

    # Calibracion por clase + DNB
    print("\n=== Calibracion OOF 5 bins (modelo_cancha) ===")
    names = ["Local", "Empate", "Visita"]
    probs = oof["cancha"]
    for cls, cname in enumerate(names):
        print(f"-- {cname} --")
        print(f"{'bin':>14s} {'n':>6s} {'prob_media':>12s} {'freq_real':>12s}")
        p = probs[:, cls]
        true_bin = (y == cls).astype(int)
        for lo, hi in [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)]:
            m = (p >= lo) & (p < hi) if hi < 1.0 else (p >= lo) & (p <= 1.0)
            n = int(m.sum())
            if n == 0:
                print(f"[{lo:.1f},{hi:.1f}) {n:6d} {'-':>12s} {'-':>12s}")
            else:
                print(f"[{lo:.1f},{hi:.1f}) {n:6d} {float(p[m].mean()):12.4f} {float(true_bin[m].mean()):12.4f}")

    print("\n=== Calibracion OOF 5 bins (DNB_Local: P(Local | no Empate)) ===")
    mask_win = y != 1
    denom = probs[:, 0] + probs[:, 2]
    denom_safe = np.where(denom <= 0, np.nan, denom)
    p_dnb = probs[:, 0] / denom_safe
    y_dnb = (y == 0).astype(int)
    print(f"{'bin':>14s} {'n':>6s} {'prob_media':>12s} {'freq_real':>12s}")
    for lo, hi in [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)]:
        m = mask_win & (p_dnb >= lo) & (p_dnb < hi) if hi < 1.0 else mask_win & (p_dnb >= lo) & (p_dnb <= 1.0)
        n = int(m.sum())
        if n == 0:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {'-':>12s} {'-':>12s}")
        else:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {float(p_dnb[m].mean()):12.4f} {float(y_dnb[m].mean()):12.4f}")

    # Empatados al snapshot
    mask_draw = (df["diff_goles"] == 0).to_numpy()
    print(f"\n=== Log Loss OOF solo empatados al snapshot (diff_goles==0, n={int(mask_draw.sum())}) ===")
    if mask_draw.sum() > 0:
        print(f"baseline_reloj: {_ll(y[mask_draw], oof['base'][mask_draw]):.4f}")
        print(f"modelo_cancha : {_ll(y[mask_draw], oof['cancha'][mask_draw]):.4f}")
    print("\n=== Log Loss OOF empatados por minuto ===")
    print(f"{'minuto':>8s} {'n':>6s} {'LL_base':>10s} {'LL_cancha':>10s}")
    for minu in [45, 55, 65, 75]:
        mask = mask_draw & (df["minuto"] == minu).to_numpy()
        if mask.sum() == 0:
            continue
        print(f"{minu:8d} {int(mask.sum()):6d} {_ll(y[mask], oof['base'][mask]):10.4f} {_ll(y[mask], oof['cancha'][mask]):10.4f}")

    # Modelo final 100%
    final_model = _make_model()
    final_model.fit(df[FEATURES_CANCHA], y)
    final_model.save_model(str(MODEL_PATH))
    META_PATH.parent.mkdir(parents=True, exist_ok=True)
    META_PATH.write_text(json.dumps({"features": FEATURES_CANCHA}, indent=2))
    print(f"\nModelo final guardado en: {MODEL_PATH}")
    print(f"Meta guardada en: {META_PATH} ({len(FEATURES_CANCHA)} features)")


if __name__ == "__main__":
    main()
