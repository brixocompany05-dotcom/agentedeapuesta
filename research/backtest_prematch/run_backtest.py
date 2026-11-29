#!/usr/bin/env python3
"""
run_backtest.py -- Orquestador del backtest pre-partido.

Uso tipico:
  python fetch_data.py
  python run_backtest.py

Flujo:
  1. Carga el dataset normalizado (data/processed/matches.parquet).
  2. Por cada liga, corre Dixon-Coles walk-forward (refit cada 14 dias).
  3. Evalua log-loss vs cierre sin vig, CLV, ROI, p-values y FDR.
  4. Guarda predictions/bets/tablas en output/ y escribe REPORTE.md.

Nada de este script escribe fuera de research/backtest_prematch/.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

import evaluate
import model
import report
from fetch_data import LEAGUES, SEASONS, load_dataset

ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = ROOT / "output"
PREDICTIONS_PATH = OUTPUT_DIR / "predictions.parquet"
CONFIG_PATH = OUTPUT_DIR / "run_config.json"

DEFAULT_EVAL_START = "2019-07-01"
DEFAULT_REFIT_DAYS = 14
DEFAULT_HALF_LIFE = model.DEFAULT_HALF_LIFE_DAYS
DEFAULT_RIDGE = model.DEFAULT_RIDGE

logger = logging.getLogger("run_backtest")


def json_safe(value: Any) -> Any:
    """Convierte NaN/Inf/numpy a tipos JSON estandar."""
    if isinstance(value, dict):
        return {str(k): json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(v) for v in value]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (np.floating, float)):
        v = float(value)
        return None if (math.isnan(v) or math.isinf(v)) else v
    if isinstance(value, (np.bool_, bool)):
        return bool(value)
    if value is None or isinstance(value, (str, int)):
        return value
    return str(value)


def dataframe_records(df: pd.DataFrame | None) -> list[dict[str, Any]]:
    if df is None or df.empty:
        return []
    return json_safe(df.to_dict(orient="records"))


def run_league(
    df: pd.DataFrame,
    league: str,
    eval_start: str,
    refit_days: int,
    half_life: float,
    ridge: float,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    arrays = model.build_league_arrays(df, league)
    t0 = time.time()
    pred = model.walk_forward(
        arrays,
        eval_start=eval_start,
        refit_days=refit_days,
        half_life_days=half_life,
        ridge=ridge,
        verbose=False,
    )
    elapsed = time.time() - t0
    meta = {
        "league": league,
        "matches": int(arrays.n_matches),
        "teams": int(arrays.n_teams),
        "predictions": int(len(pred)),
        "fits": int(pred.attrs.get("n_fits", 0)),
        "skipped": int(pred.attrs.get("n_skipped", 0)),
        "convergence_rate": float(pred["converged"].mean()) if len(pred) else None,
        "rho_mean": float(pred["rho"].mean()) if len(pred) else None,
        "elapsed_s": round(elapsed, 1),
    }
    return pred, meta


def print_coverage(coverage: dict[str, Any]) -> None:
    print("\n" + "=" * 92)
    print("COBERTURA DE DATOS (cuotas de cierre disponibles)")
    print("=" * 92)
    header = (
        f"{'Liga':<5} {'Nombre':<23} {'Part.':>7} {'B365 1X2':>9} {'B365 OU':>8} "
        f"{'Pin 1X2':>8} {'Pin OU':>7} {'DNB':>7} {'AH0':>6}"
    )
    print(header)
    print("-" * len(header))
    for div in LEAGUES:
        row = coverage.get(div)
        if not row:
            continue
        print(
            f"{div:<5} {row['league'][:23]:<23} {row['matches']:>7} "
            f"{row['pct_b365_close_1x2']:>8.1f}% {row['pct_b365_ou_close']:>7.1f}% "
            f"{row['pct_pin_close_1x2']:>7.1f}% {row['pct_pin_ou_close']:>6.1f}% "
            f"{row['pct_b365_dnb_close']:>6.1f}% {row['dnb_close_ah0_pct']:>5.1f}%"
        )
    g = coverage.get("_global", {})
    print(
        f"\nTotal: {g.get('matches')} partidos | {g.get('teams')} equipos | "
        f"{g.get('date_min')} a {g.get('date_max')} | {len(g.get('seasons', []))} temporadas"
    )


def print_results(results: dict[str, Any]) -> None:
    pd.set_option("display.width", 220)
    pd.set_option("display.max_columns", 40)
    diag = results["diagnostics"]
    print("\n" + "=" * 92)
    print("DIAGNOSTICO DEL WALK-FORWARD")
    print("=" * 92)
    print(
        f"Predicciones OOS: {diag['n_predictions']} | ligas: {diag['leagues']} | "
        f"{diag['date_min']} a {diag['date_max']}"
    )
    print(
        f"Fits: {diag.get('total_fits')} walk-forward ({diag['fit_dates']} fechas de corte únicas) | "
        f"convergencia: {diag['convergence_rate']:.1%} | rho medio: {diag['rho_mean']:+.4f} | "
        f"violaciones de leakage: {diag['leakage_violations']}"
    )
    print(
        f"Picks: {diag['n_bets']} (holdout: {diag['n_bets_holdout']})"
    )

    ll = results["ll_overall_all"]
    if not ll.empty:
        print("\n" + "=" * 92)
        print("LOG-LOSS AGREGADO (modelo vs cierre sin vig; delta>0 = modelo peor)")
        print("=" * 92)
        cols = ["market", "book", "n", "ll_model", "ll_market", "delta", "delta_ci_low", "delta_ci_high", "p_delta", "q_delta"]
        print(ll[cols].round(4).to_string(index=False))

    bets = results["bet_overall_all"]
    if not bets.empty:
        print("\n" + "=" * 92)
        print("ROI / CLV AGREGADO (EV>=5%, cuota 1.30-4.50, flat 1u)")
        print("=" * 92)
        cols = [
            "market", "book", "n", "hit_rate", "roi", "roi_ci_low", "roi_ci_high",
            "p_roi", "q_roi", "clv_beat_rate", "clv_mean", "line_beat_rate", "ref_beat_rate",
        ]
        available = [c for c in cols if c in bets.columns]
        print(bets[available].round(4).to_string(index=False))

    summary = results["bet_summary"]
    if not summary.empty:
        print("\n" + "=" * 92)
        print("COMBINACIONES ORDENADAS POR ROI (n>=100; sin conclusion causal)")
        print("=" * 92)
        view = summary[(summary["n"] >= 100)].copy()
        if not view.empty:
            view = view.sort_values("roi", ascending=False).head(12)
            cols = ["league", "market", "book", "n", "roi", "p_roi", "q_roi", "clv_beat_rate", "line_beat_rate"]
            print(view[cols].round(4).to_string(index=False))
        else:
            print("Sin combinaciones con n>=100.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--leagues", help="lista separada por comas (default: todas)")
    parser.add_argument("--quick", action="store_true", help="solo E0,SP1,E1 para smoke test")
    parser.add_argument("--eval-start", default=DEFAULT_EVAL_START)
    parser.add_argument("--refit-days", type=int, default=DEFAULT_REFIT_DAYS)
    parser.add_argument("--half-life", type=float, default=DEFAULT_HALF_LIFE)
    parser.add_argument("--ridge", type=float, default=DEFAULT_RIDGE)
    parser.add_argument("--bootstrap", type=int, default=2000)
    parser.add_argument("--skip-shin", action="store_true")
    parser.add_argument("--reuse-predictions", action="store_true")
    parser.add_argument("--no-report", action="store_true")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.WARNING if args.quiet else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    if args.quick:
        leagues = ["E0", "SP1", "E1"]
    elif args.leagues:
        leagues = [x.strip() for x in args.leagues.split(",") if x.strip()]
    else:
        leagues = list(LEAGUES)
    unknown = [lg for lg in leagues if lg not in LEAGUES]
    if unknown:
        raise SystemExit(f"Ligas desconocidas: {unknown}")

    config = {
        "eval_start": args.eval_start,
        "refit_days": args.refit_days,
        "half_life_days": args.half_life,
        "ridge": args.ridge,
        "rho_bound": model.DEFAULT_RHO_BOUND,
        "ev_threshold": 0.05,
        "min_odds": 1.30,
        "max_odds": 4.50,
        "devig_primary": "multiplicative",
        "devig_sensitivity": "shin",
        "bootstrap_reps": args.bootstrap,
        "leagues": leagues,
        "seasons": list(SEASONS.keys()),
        "source": "football-data.co.uk",
        "holdout_start": evaluate.HOLDOUT_START,
        "max_goals": model.MAX_GOALS,
    }

    t_start = time.time()
    if args.reuse_predictions and PREDICTIONS_PATH.exists():
        logger.info("reutilizando predicciones de %s", PREDICTIONS_PATH)
        pred = pd.read_parquet(PREDICTIONS_PATH)
        pred["date"] = pd.to_datetime(pred["date"]).dt.normalize()
        pred["fit_date"] = pd.to_datetime(pred["fit_date"]).dt.normalize()
        run_meta: list[dict[str, Any]] = []
    else:
        df = load_dataset()
        print_coverage(json.loads((ROOT / "data" / "processed" / "coverage.json").read_text(encoding="utf-8")))
        frames: list[pd.DataFrame] = []
        run_meta = []
        for league in leagues:
            logger.info("walk-forward %s ...", league)
            pred_lg, meta = run_league(
                df,
                league,
                eval_start=args.eval_start,
                refit_days=args.refit_days,
                half_life=args.half_life,
                ridge=args.ridge,
            )
            frames.append(pred_lg)
            run_meta.append(meta)
            print(
                f"  {league:<4} {meta['predictions']:>5} preds | {meta['fits']:>4} fits | "
                f"{meta['convergence_rate']:.1%} conv | rho {meta['rho_mean']:+.3f} | "
                f"{meta['elapsed_s']:>5.1f}s"
            )
        pred = pd.concat(frames, ignore_index=True)
        pred.to_parquet(PREDICTIONS_PATH, index=False)
        CONFIG_PATH.write_text(json.dumps(json_safe(config), indent=2), encoding="utf-8")

    if pred.empty:
        raise SystemExit("No hay predicciones; revisar datos y eval_start")

    # Auditoria de fuga de datos.
    leakage = int((pred["date"] < pred["fit_date"]).sum())
    if leakage:
        raise SystemExit(f"LEAKAGE DETECTADO: {leakage} predicciones con fecha < fit_date")
    if (pred["date"] < pd.Timestamp(args.eval_start)).any():
        raise SystemExit("Hay predicciones anteriores a eval_start")

    logger.info("evaluando %d predicciones ...", len(pred))
    results = evaluate.analyze(
        pred,
        method="multiplicative",
        ev_threshold=0.05,
        min_odds=1.30,
        max_odds=4.50,
        n_boot=args.bootstrap,
        compute_shin=not args.skip_shin,
    )
    results["run_meta"] = run_meta
    results["config"] = config
    results["elapsed_s"] = round(time.time() - t_start, 1)

    # Guardar tablas.
    tables = {
        "ll_all": results["ll_all"],
        "ll_holdout": results["ll_holdout"],
        "ll_overall": results["ll_overall"],
        "bet_summary": results["bet_summary"],
        "bet_holdout": results["bet_holdout"],
        "bet_overall": results["bet_overall"],
        "bet_by_season": results["bet_by_season"],
        "bets": results["bets"],
        "shin_overall": results["shin_overall"],
        "overround": results["overround"],
    }
    for name, frame in tables.items():
        if frame is not None and not frame.empty:
            frame.to_csv(OUTPUT_DIR / f"{name}.csv", index=False)

    metrics = {
        "config": config,
        "elapsed_s": results["elapsed_s"],
        "diagnostics": results["diagnostics"],
        "run_meta": run_meta,
        "ll_overall": dataframe_records(results["ll_overall_all"]),
        "ll_overall_by_period": dataframe_records(results["ll_overall"]),
        "bet_overall": dataframe_records(results["bet_overall_all"]),
        "bet_overall_by_period": dataframe_records(results["bet_overall"]),
        "shin_overall": dataframe_records(results["shin_overall"]),
    }
    (OUTPUT_DIR / "metrics.json").write_text(
        json.dumps(json_safe(metrics), indent=2, ensure_ascii=False), encoding="utf-8"
    )

    print_results(results)

    if not args.no_report:
        coverage = json.loads(
            (ROOT / "data" / "processed" / "coverage.json").read_text(encoding="utf-8")
        )
        report_path = ROOT / "REPORTE.md"
        report.write_report(
            report_path,
            results=results,
            coverage=coverage,
            config=config,
            run_meta=run_meta,
        )
        logger.info("reporte escrito en %s", report_path)

    logger.info("listo en %.1fs", results["elapsed_s"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
