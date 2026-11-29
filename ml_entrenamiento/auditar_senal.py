from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import log_loss, roc_auc_score
from sklearn.model_selection import GroupKFold
from xgboost import XGBClassifier

DATA_PATH = Path("ml_entrenamiento/data/dataset_sb.parquet")

BASE_RELOJ = ["minuto", "goles_l", "goles_v", "diff_goles", "rojas_l", "rojas_v"]

# Prueba A — ritmo sin acumulados redundantes
RATES_A = ["xg_total_pm", "xgot_total_pm", "box_shots_total_pm", "box_touches_total_pm", "opp_pass_total_pm"]
LAST10_A = ["xg_10m_total", "box_10m_total"]
ABS_A = ["abs_diff_xg", "abs_diff_box_shots"]
FEATURES_A_RITMO = BASE_RELOJ + RATES_A + LAST10_A + ABS_A
FEATURES_A_BASE = BASE_RELOJ

# Prueba B — cancha 1X2
DIFFS_B = [
    "diff_xg",
    "diff_xgot",
    "diff_box_shots",
    "diff_box_touches",
    "diff_opp_pass",
    "diff_xg_10m",
    "diff_box_10m",
]
PM_B = ["diff_xg_pm", "diff_box_shots_pm", "diff_opp_pass_pm"]
FEATURES_B_CANCHA = BASE_RELOJ + DIFFS_B + PM_B
FEATURES_B_BASE = BASE_RELOJ


def _add_all(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["xg_total"] = df["xg_l"] + df["xg_v"]
    df["xgot_total"] = df["xgot_l"] + df["xgot_v"]
    df["box_shots_total"] = df["box_shots_l"] + df["box_shots_v"]
    df["box_touches_total"] = df["box_touches_l"] + df["box_touches_v"]
    df["opp_pass_total"] = df["opp_pass_l"] + df["opp_pass_v"]
    df["xg_10m_total"] = df["xg_10m_l"] + df["xg_10m_v"]
    df["box_10m_total"] = df["box_10m_l"] + df["box_10m_v"]
    minu = df["minuto"].replace(0, np.nan)
    df["xg_total_pm"] = df["xg_total"] / minu
    df["xgot_total_pm"] = df["xgot_total"] / minu
    df["box_shots_total_pm"] = df["box_shots_total"] / minu
    df["box_touches_total_pm"] = df["box_touches_total"] / minu
    df["opp_pass_total_pm"] = df["opp_pass_total"] / minu
    df["abs_diff_xg"] = (df["xg_l"] - df["xg_v"]).abs()
    df["abs_diff_box_shots"] = (df["box_shots_l"] - df["box_shots_v"]).abs()
    df["diff_xgot"] = df["xgot_l"] - df["xgot_v"]
    df["diff_box_shots"] = df["box_shots_l"] - df["box_shots_v"]
    df["diff_box_touches"] = df["box_touches_l"] - df["box_touches_v"]
    df["diff_opp_pass"] = df["opp_pass_l"] - df["opp_pass_v"]
    df["diff_xg_10m"] = df["xg_10m_l"] - df["xg_10m_v"]
    df["diff_box_10m"] = df["box_10m_l"] - df["box_10m_v"]
    df["diff_xg_pm"] = df["diff_xg"] / minu
    df["diff_box_shots_pm"] = df["diff_box_shots"] / minu
    df["diff_opp_pass_pm"] = df["diff_opp_pass"] / minu
    return df


def _make_bin() -> XGBClassifier:
    return XGBClassifier(
        max_depth=3,
        learning_rate=0.03,
        n_estimators=300,
        subsample=0.8,
        colsample_bytree=0.8,
        min_child_weight=50,
        reg_lambda=10.0,
        eval_metric="logloss",
        random_state=42,
        n_jobs=-1,
    )


def _make_multi() -> XGBClassifier:
    return XGBClassifier(
        max_depth=3,
        learning_rate=0.03,
        n_estimators=300,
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


def _bin_ll_auc(y_true: pd.Series, prob_pos: np.ndarray) -> tuple[float, float]:
    y = y_true.to_numpy(dtype=int)
    ll = log_loss(y, np.clip(prob_pos, 1e-15, 1 - 1e-15))
    try:
        auc = roc_auc_score(y, prob_pos) if len(np.unique(y)) > 1 else float("nan")
    except Exception:
        auc = float("nan")
    return ll, auc


def main() -> None:
    if not DATA_PATH.exists():
        raise FileNotFoundError(f"Falta {DATA_PATH}.")
    df = pd.read_parquet(DATA_PATH)
    df = _add_all(df)
    df = df.dropna(subset=FEATURES_A_RITMO + ["target_gol_mas", "match_id"]).reset_index(drop=True)
    print(f"Filas auditadas: {len(df)} ({df['match_id'].nunique()} partidos, {df['minuto'].nunique()} minutos)")

    gkf = GroupKFold(n_splits=5)
    groups = df["match_id"].to_numpy()

    # ---------- Prueba A ----------
    y_bin = df["target_gol_mas"].astype(int).to_numpy()
    oof = {k: np.full(len(df), np.nan) for k in ["base", "ritmo"]}
    for fold, (tr, te) in enumerate(gkf.split(df, y_bin, groups=groups), start=1):
        for key, feats in [("base", FEATURES_A_BASE), ("ritmo", FEATURES_A_RITMO)]:
            m = _make_bin()
            m.fit(df.iloc[tr][feats], y_bin[tr])
            oof[key][te] = m.predict_proba(df.iloc[te][feats])[:, 1]
        print(f"[A] fold {fold}/5 listo", flush=True)

    for key in ["base", "ritmo"]:
        ll, auc = _bin_ll_auc(df["target_gol_mas"], oof[key])
        df[f"oofA_{key}"] = oof[key]
        print(f"[A] {key}: Log Loss OOF = {ll:.4f} | AUC OOF = {auc:.4f}")

    print("\n[A] Minuto por minuto (OOF) — baseline_reloj vs modelo_ritmo")
    print(f"{'minuto':>8s} {'n':>6s} {'LL_base':>10s} {'LL_ritmo':>10s} {'AUC_base':>10s} {'AUC_ritmo':>10s}")
    for minu in [45, 55, 65, 75]:
        mask = (df["minuto"] == minu).to_numpy()
        if mask.sum() == 0:
            continue
        y_m = df.loc[mask, "target_gol_mas"]
        ll_b, auc_b = _bin_ll_auc(y_m, oof["base"][mask])
        ll_r, auc_r = _bin_ll_auc(y_m, oof["ritmo"][mask])
        def _f(v: float) -> str:
            return f"{v:.4f}" if np.isfinite(v) else "nan"
        print(f"{minu:8d} {int(mask.sum()):6d} {_f(ll_b):>10s} {_f(ll_r):>10s} {_f(auc_b):>10s} {_f(auc_r):>10s}")

    print("\n[A] Calibracion 5 bins OOF (modelo_ritmo)")
    print(f"{'bin':>14s} {'n':>6s} {'prob_media':>12s} {'freq_real':>12s}")
    probs = oof["ritmo"]
    y_arr = y_bin
    for lo, hi in [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)]:
        m = (probs >= lo) & (probs < hi) if hi < 1.0 else (probs >= lo) & (probs <= 1.0)
        n = int(m.sum())
        if n == 0:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {'-':>12s} {'-':>12s}")
        else:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {float(probs[m].mean()):12.4f} {float(y_arr[m].mean()):12.4f}")
    print("\n[A] Calibracion 5 bins OOF (baseline_reloj, referencia)")
    probs = oof["base"]
    for lo, hi in [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)]:
        m = (probs >= lo) & (probs < hi) if hi < 1.0 else (probs >= lo) & (probs <= 1.0)
        n = int(m.sum())
        if n == 0:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {'-':>12s} {'-':>12s}")
        else:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {float(probs[m].mean()):12.4f} {float(y_arr[m].mean()):12.4f}")

    # ---------- Prueba B ----------
    y_multi = df["target_resultado"].astype(int).to_numpy()
    oof_multi = {k: np.full((len(df), 3), np.nan) for k in ["base", "cancha"]}
    importances_acc = np.zeros(len(FEATURES_B_CANCHA), dtype=float)
    for fold, (tr, te) in enumerate(gkf.split(df, y_multi, groups=groups), start=1):
        for key, feats in [("base", FEATURES_B_BASE), ("cancha", FEATURES_B_CANCHA)]:
            m = _make_multi()
            m.fit(df.iloc[tr][feats], y_multi[tr])
            oof_multi[key][te] = m.predict_proba(df.iloc[te][feats])
            if key == "cancha":
                importances_acc += np.asarray(m.feature_importances_, dtype=float)
        print(f"[B] fold {fold}/5 listo", flush=True)

    def _multi_ll(y_true: np.ndarray, probs: np.ndarray) -> float:
        return log_loss(y_true, np.clip(probs, 1e-15, 1.0))

    for key in ["base", "cancha"]:
        ll = _multi_ll(y_multi, oof_multi[key])
        print(f"[B] {key}: Log Loss multiclase OOF = {ll:.4f}")
        df[f"oofB_{key}_p0"] = oof_multi[key][:, 0]

    print("\n[B] Minuto por minuto (OOF) — Log Loss multiclase")
    print(f"{'minuto':>8s} {'n':>6s} {'LL_base':>10s} {'LL_cancha':>10s}")
    for minu in [45, 55, 65, 75]:
        mask = (df["minuto"] == minu).to_numpy()
        if mask.sum() == 0:
            continue
        ll_b = _multi_ll(y_multi[mask], oof_multi["base"][mask])
        ll_c = _multi_ll(y_multi[mask], oof_multi["cancha"][mask])
        print(f"{minu:8d} {int(mask.sum()):6d} {ll_b:10.4f} {ll_c:10.4f}")

    print("\n[B] Top 8 features (modelo_cancha_1x2, promedio 5 folds)")
    avg_imp = importances_acc / 5.0
    ser = pd.Series(avg_imp, index=FEATURES_B_CANCHA).sort_values(ascending=False)
    for feat, val in ser.head(8).items():
        print(f"  {feat}: {val:.4f}")


if __name__ == "__main__":
    main()
