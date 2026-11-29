from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
from sklearn.model_selection import GroupShuffleSplit
from xgboost import XGBClassifier

DATA_PATH = Path("ml_entrenamiento/data/dataset_sb.parquet")
MODEL_PATH = Path("ml_entrenamiento/data/modelo_gol_mas_xgb.json")

BASE_FEATURES = [
    "minuto",
    "goles_l",
    "goles_v",
    "diff_goles",
    "rojas_l",
    "rojas_v",
    "diff_rojas",
    "xg_l",
    "xg_v",
    "diff_xg",
    "xgot_l",
    "xgot_v",
    "tiros_l",
    "tiros_v",
    "sot_l",
    "sot_v",
    "box_shots_l",
    "box_shots_v",
    "box_touches_l",
    "box_touches_v",
    "opp_pass_l",
    "opp_pass_v",
    "xg_10m_l",
    "xg_10m_v",
    "box_10m_l",
    "box_10m_v",
]

BASELINE_RELOJ_FEATURES = ["minuto", "goles_l", "goles_v", "diff_goles", "rojas_l", "rojas_v"]

DERIVED_TOTALS = [
    "xg_total",
    "xgot_total",
    "box_shots_total",
    "box_touches_total",
    "opp_pass_total",
    "xg_10m_total",
    "box_10m_total",
    "goles_totales",
]

DERIVED_RATES = [
    "xg_total_pm",
    "xgot_total_pm",
    "box_shots_total_pm",
    "box_touches_total_pm",
    "opp_pass_total_pm",
]

FULL_FEATURES = BASE_FEATURES + DERIVED_TOTALS + DERIVED_RATES


def _add_derived(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["xg_total"] = df["xg_l"] + df["xg_v"]
    df["xgot_total"] = df["xgot_l"] + df["xgot_v"]
    df["box_shots_total"] = df["box_shots_l"] + df["box_shots_v"]
    df["box_touches_total"] = df["box_touches_l"] + df["box_touches_v"]
    df["opp_pass_total"] = df["opp_pass_l"] + df["opp_pass_v"]
    df["xg_10m_total"] = df["xg_10m_l"] + df["xg_10m_v"]
    df["box_10m_total"] = df["box_10m_l"] + df["box_10m_v"]
    df["goles_totales"] = df["goles_l"] + df["goles_v"]
    minu = df["minuto"].replace(0, np.nan)
    df["xg_total_pm"] = df["xg_total"] / minu
    df["xgot_total_pm"] = df["xgot_total"] / minu
    df["box_shots_total_pm"] = df["box_shots_total"] / minu
    df["box_touches_total_pm"] = df["box_touches_total"] / minu
    df["opp_pass_total_pm"] = df["opp_pass_total"] / minu
    return df


def _make_model() -> XGBClassifier:
    return XGBClassifier(
        n_estimators=400,
        max_depth=4,
        learning_rate=0.03,
        subsample=0.8,
        colsample_bytree=0.8,
        min_child_weight=15,
        eval_metric="logloss",
        early_stopping_rounds=25,
        random_state=42,
        n_jobs=-1,
    )


def _metrics(y_true: pd.Series, probs: np.ndarray) -> tuple[float, float, float]:
    y_arr = y_true.to_numpy(dtype=int)
    # log_loss y roc_auc necesitan ambas clases; si falta, devolver nan para AUC
    ll = log_loss(y_arr, np.clip(probs, 1e-15, 1 - 1e-15))
    br = brier_score_loss(y_arr, probs)
    try:
        auc = roc_auc_score(y_arr, probs) if len(np.unique(y_arr)) > 1 else float("nan")
    except Exception:
        auc = float("nan")
    return ll, br, auc


def main() -> None:
    if not DATA_PATH.exists():
        raise FileNotFoundError(f"Falta {DATA_PATH}. Corré primero construir_dataset.py.")

    df = pd.read_parquet(DATA_PATH).dropna(subset=BASE_FEATURES + ["target_gol_mas", "match_id"])
    df = _add_derived(df)
    need = FULL_FEATURES + ["target_gol_mas", "match_id"]
    df = df.dropna(subset=need)

    splitter = GroupShuffleSplit(n_splits=1, test_size=0.2, random_state=42)
    train_idx, test_idx = next(splitter.split(df, df["target_gol_mas"], groups=df["match_id"]))

    train_df = df.iloc[train_idx]
    test_df = df.iloc[test_idx]

    y_train = train_df["target_gol_mas"].astype(int)
    y_test = test_df["target_gol_mas"].astype(int)

    print(f"Total filas tras derivadas: {len(df)} ({df['match_id'].nunique()} partidos)")
    print(f"Train filas: {len(train_df)} ({train_df['match_id'].nunique()} partidos)")
    print(f"Test  filas: {len(test_df)} ({test_df['match_id'].nunique()} partidos)")
    print(f"Features baseline_reloj ({len(BASELINE_RELOJ_FEATURES)}): {BASELINE_RELOJ_FEATURES}")
    print(f"Features modelo_completo ({len(FULL_FEATURES)}): base + totales + tasas/min")

    models: dict[str, tuple[XGBClassifier, np.ndarray]] = {}
    for name, feats in [("baseline_reloj", BASELINE_RELOJ_FEATURES), ("modelo_completo", FULL_FEATURES)]:
        model = _make_model()
        model.fit(
            train_df[feats],
            y_train,
            eval_set=[(test_df[feats], y_test)],
            verbose=False,
        )
        probs = model.predict_proba(test_df[feats])[:, 1]
        models[name] = (model, probs)

    print("\n=== 1) Comparativa global (test) ===")
    print(f"{'modelo':16s} {'Log Loss':>10s} {'Brier':>10s} {'ROC-AUC':>10s}")
    for name in ["baseline_reloj", "modelo_completo"]:
        _, probs = models[name]
        ll, br, auc = _metrics(y_test, probs)
        print(f"{name:16s} {ll:10.4f} {br:10.4f} {auc:10.4f}")

    print("\n=== 2) Tabla minuto por minuto (test aislado) ===")
    header = f"{'minuto':>8s} {'n':>6s} {'LL_reloj':>10s} {'LL_comp':>10s} {'AUC_reloj':>10s} {'AUC_comp':>10s}"
    print(header)
    for minu in [45, 55, 65, 75]:
        mask = test_df["minuto"] == minu
        if mask.sum() == 0:
            print(f"{minu:8d} {0:6d} {'-':>10s} {'-':>10s} {'-':>10s} {'-':>10s}")
            continue
        y_m = y_test[mask]
        ll_r, _, auc_r = _metrics(y_m, models["baseline_reloj"][1][mask])
        ll_c, _, auc_c = _metrics(y_m, models["modelo_completo"][1][mask])
        def _f(v: float) -> str:
            return f"{v:.4f}" if np.isfinite(v) else "nan"
        print(f"{minu:8d} {int(mask.sum()):6d} {_f(ll_r):>10s} {_f(ll_c):>10s} {_f(auc_r):>10s} {_f(auc_c):>10s}")

    print("\n=== 3) Calibracion 5 bins (modelo_completo, test) ===")
    print(f"{'bin':>14s} {'n':>6s} {'prob_media':>12s} {'freq_real':>12s}")
    _, probs_c = models["modelo_completo"]
    bins = [(0.0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)]
    y_arr = y_test.to_numpy(dtype=int)
    for lo, hi in bins:
        m = (probs_c >= lo) & (probs_c < hi) if hi < 1.0 else (probs_c >= lo) & (probs_c <= 1.0)
        n = int(m.sum())
        if n == 0:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {'-':>12s} {'-':>12s}")
        else:
            print(f"[{lo:.1f},{hi:.1f}) {n:6d} {float(probs_c[m].mean()):12.4f} {float(y_arr[m].mean()):12.4f}")

    print("\n=== 4) Top 10 features (modelo_completo) ===")
    model_c = models["modelo_completo"][0]
    importances = pd.Series(model_c.feature_importances_, index=FULL_FEATURES).sort_values(ascending=False)
    for feat, val in importances.head(10).items():
        print(f"  {feat:16s}: {val:.4f}")

    model_c.save_model(str(MODEL_PATH))
    print(f"\nModelo guardado en: {MODEL_PATH}")


if __name__ == "__main__":
    main()
