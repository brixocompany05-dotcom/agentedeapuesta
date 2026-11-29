#!/usr/bin/env python3
"""
evaluate.py -- Metricas del backtest pre-partido.

Por liga x mercado x bookmaker:
  * Log-Loss del modelo vs. cuota de cierre sin vig (multiplicativa o Shin).
  * CLV: picks con EV>=5% a cuota de apertura vs. cuota de cierre sin vig.
  * ROI flat 1u, n, acierto, p-value t-test, IC bootstrap y q-value FDR.
  * Split discovery (2019/20-2024/25) / holdout (2025/26-2026/27).

Las cuotas NUNCA se usan como features del modelo; solo se usan despues de
generar las probabilidades, para evaluar y simular apuestas.
"""

from __future__ import annotations

import math
import zlib
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

import numpy as np
import pandas as pd
from scipy.stats import binomtest, norm, ttest_1samp

from markets import EPS, devig, dnb_fair_from_1x2_probs

BOOKS: dict[str, dict[str, str]] = {
    "b365": {"label": "Bet365", "prefix": "b365"},
    "pinnacle": {"label": "Pinnacle", "prefix": "pin"},
}
MARKETS: dict[str, dict[str, Any]] = {
    "1X2": {
        "label": "1X2",
        "selections": ["home", "draw", "away"],
        "prob_cols": ["p_home", "p_draw", "p_away"],
    },
    "OU25": {
        "label": "O/U 2.5",
        "selections": ["over", "under"],
        "prob_cols": ["p_over25", "p_under25"],
    },
    "DNB": {
        "label": "DNB",
        "selections": ["home", "away"],
        "prob_cols": ["p_dnb_home", "p_dnb_away"],
    },
}
META_COLS = ["match_id", "league", "season", "date", "home", "away", "fthg", "ftag"]
HOLDOUT_START = "2025/26"


# ---------------------------------------------------------------------------
# Utilidades estadisticas
# ---------------------------------------------------------------------------
def _seed(*parts: Any) -> int:
    return zlib.crc32("|".join(str(p) for p in parts).encode("utf-8"))


def bootstrap_mean(
    values: Iterable[float], n_boot: int = 2000, seed: int = 0
) -> tuple[float, float, float, float]:
    """
    Media, IC95% percentil y p-value bootstrap bilateral (H0: media=0).
    Devuelve (media, lo, hi, p).
    """
    x = np.asarray(list(values), dtype=float)
    x = x[np.isfinite(x)]
    n = x.size
    if n == 0:
        return (math.nan, math.nan, math.nan, math.nan)
    mean = float(x.mean())
    if n == 1:
        return (mean, math.nan, math.nan, 1.0)
    rng = np.random.default_rng(seed)
    chunk = max(1, min(n_boot, 2_000_000 // max(n, 1)))
    means: list[np.ndarray] = []
    done = 0
    while done < n_boot:
        m = min(chunk, n_boot - done)
        idx = rng.integers(0, n, size=(m, n))
        means.append(x[idx].mean(axis=1))
        done += m
    draws = np.concatenate(means)
    lo, hi = np.percentile(draws, [2.5, 97.5])
    p = 2.0 * min(float(np.mean(draws <= 0.0)), float(np.mean(draws >= 0.0)))
    return (mean, float(lo), float(hi), float(min(max(p, 0.0), 1.0)))


def wilson_interval(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n <= 0:
        return (math.nan, math.nan)
    p = k / n
    denom = 1.0 + z * z / n
    center = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def _ttest_p(values: np.ndarray) -> float:
    x = np.asarray(values, dtype=float)
    x = x[np.isfinite(x)]
    if x.size < 2 or np.std(x, ddof=1) <= 1e-15:
        return math.nan
    return float(ttest_1samp(x, 0.0).pvalue)


def bh_fdr(p_values: Iterable[float]) -> np.ndarray:
    """Benjamini-Hochberg. Devuelve q-values en el orden original."""
    p = np.asarray(list(p_values), dtype=float)
    q = np.full(p.shape, np.nan, dtype=float)
    mask = np.isfinite(p)
    if not mask.any():
        return q
    idx = np.where(mask)[0]
    pv = p[idx]
    order = np.argsort(pv)
    m = pv.size
    ranked = pv[order]
    q_ranked = ranked * m / np.arange(1, m + 1)
    q_ranked = np.minimum.accumulate(q_ranked[::-1])[::-1]
    q_ranked = np.clip(q_ranked, 0.0, 1.0)
    out = np.empty(m, dtype=float)
    out[order] = q_ranked
    q[idx] = out
    return q


def _max_drawdown(profit: np.ndarray) -> float:
    if profit.size == 0:
        return math.nan
    curve = np.concatenate([[0.0], np.cumsum(profit)])
    peak = np.maximum.accumulate(curve)
    return float((curve - peak).min())


def _to_float_array(df: pd.DataFrame, cols: list[str]) -> np.ndarray:
    return df[cols].to_numpy(dtype=float)


# ---------------------------------------------------------------------------
# Construccion de tablas largas (una fila por seleccion)
# ---------------------------------------------------------------------------
def _dnb_fair(base: pd.DataFrame, book: str, method: str, timing: str) -> np.ndarray:
    """Probabilidad DNB sin vig (apertura o cierre) para cada partido."""
    n = len(base)
    prefix = BOOKS[book]["prefix"]
    dnb = _to_float_array(base, [f"{prefix}_dnb_{timing}_h", f"{prefix}_dnb_{timing}_a"])
    src = base[f"{prefix}_dnb_{timing}_src"].astype("string").fillna("missing").to_numpy()
    fair = np.full((n, 2), np.nan, dtype=float)

    mask_ah = src == "ah0"
    if mask_ah.any():
        fair[mask_ah] = devig(dnb[mask_ah], method=method)

    mask_1x2 = src == "1x2"
    if mask_1x2.any():
        one_x_two = _to_float_array(
            base.loc[mask_1x2],
            [f"{prefix}_{timing}_h", f"{prefix}_{timing}_d", f"{prefix}_{timing}_a"],
        )
        p1 = devig(one_x_two, method=method)
        qh, qa = dnb_fair_from_1x2_probs(p1[:, 0], p1[:, 1], p1[:, 2])
        fair[mask_1x2, 0] = qh
        fair[mask_1x2, 1] = qa

    invalid = ~np.isfinite(dnb).all(axis=1)
    fair[invalid] = np.nan
    return fair


def _market_outcome(
    base: pd.DataFrame, market: str
) -> tuple[np.ndarray, np.ndarray]:
    """Devuelve (outcome 0/1/NaN, push bool) con forma (n, selecciones)."""
    hg = base["fthg"].to_numpy(dtype=float)
    ag = base["ftag"].to_numpy(dtype=float)
    n = len(base)
    if market == "1X2":
        outcome = np.column_stack([hg > ag, hg == ag, hg < ag]).astype(float)
        push = np.zeros((n, 3), dtype=bool)
        return outcome, push
    if market == "OU25":
        over = (hg + ag) >= 3
        outcome = np.column_stack([over, ~over]).astype(float)
        push = np.zeros((n, 2), dtype=bool)
        return outcome, push
    if market == "DNB":
        draw = hg == ag
        outcome = np.column_stack([hg > ag, hg < ag]).astype(float)
        outcome[draw, :] = np.nan
        push = np.column_stack([draw, draw])
        return outcome, push
    raise ValueError(market)


def prepare_long(
    pred: pd.DataFrame,
    market: str,
    book: str,
    method: str = "multiplicative",
) -> pd.DataFrame:
    """
    Tabla larga: una fila por partido x seleccion. Incluye cuota de apertura,
    cuota de cierre, probabilidad justa de cierre, resultado y push.
    """
    if market not in MARKETS:
        raise ValueError(market)
    if book not in BOOKS:
        raise ValueError(book)
    spec = MARKETS[market]
    prefix = BOOKS[book]["prefix"]
    base = pred.reset_index(drop=True).copy()
    base["match_id"] = np.arange(len(base))
    n = len(base)

    p = base[spec["prob_cols"]].to_numpy(dtype=float)
    if market == "1X2":
        open_cols = [f"{prefix}_open_h", f"{prefix}_open_d", f"{prefix}_open_a"]
        close_cols = [f"{prefix}_close_h", f"{prefix}_close_d", f"{prefix}_close_a"]
    elif market == "OU25":
        open_cols = [f"{prefix}_ou_open_over", f"{prefix}_ou_open_under"]
        close_cols = [f"{prefix}_ou_close_over", f"{prefix}_ou_close_under"]
    else:
        open_cols = [f"{prefix}_dnb_open_h", f"{prefix}_dnb_open_a"]
        close_cols = [f"{prefix}_dnb_close_h", f"{prefix}_dnb_close_a"]

    open_odds = _to_float_array(base, open_cols)
    close_odds = _to_float_array(base, close_cols)
    if market == "DNB":
        open_fair = _dnb_fair(base, book, method, "open")
        fair = _dnb_fair(base, book, method, "close")
    else:
        open_fair = devig(open_odds, method=method)
        fair = devig(close_odds, method=method)
    outcome, push = _market_outcome(base, market)

    frames: list[pd.DataFrame] = []
    for k, selection in enumerate(spec["selections"]):
        d = base[META_COLS].copy()
        d["selection"] = selection
        d["p"] = p[:, k]
        d["open_odds"] = open_odds[:, k]
        d["open_fair"] = open_fair[:, k]
        d["close_odds"] = close_odds[:, k]
        d["close_fair"] = fair[:, k]
        d["outcome"] = outcome[:, k]
        d["push"] = push[:, k]
        frames.append(d)
    long = pd.concat(frames, ignore_index=True)
    long["market"] = market
    long["book"] = book
    long["season"] = long["season"].astype(str)
    long["period"] = np.where(long["season"] >= HOLDOUT_START, "holdout", "discovery")
    return long


# ---------------------------------------------------------------------------
# Log-Loss
# ---------------------------------------------------------------------------
def _ll_stats(g: pd.DataFrame, n_boot: int = 2000, seed: int = 0) -> dict[str, float]:
    n = len(g)
    if n == 0:
        return {
            "n": 0,
            "ll_model": math.nan,
            "ll_market": math.nan,
            "delta": math.nan,
            "delta_ci_low": math.nan,
            "delta_ci_high": math.nan,
            "p_delta": math.nan,
            "se_delta": math.nan,
        }
    p = np.clip(g["p"].to_numpy(dtype=float), 1e-15, 1.0)
    q = np.clip(g["close_fair"].to_numpy(dtype=float), 1e-15, 1.0)
    ll_model = float(-np.mean(np.log(p)))
    ll_market = float(-np.mean(np.log(q)))
    delta = ll_model - ll_market
    diff = -np.log(p) + np.log(q)
    _, lo, hi, p_boot = bootstrap_mean(diff, n_boot=n_boot, seed=seed)
    se = float(np.std(diff, ddof=1) / math.sqrt(n)) if n > 1 else math.nan
    return {
        "n": n,
        "ll_model": ll_model,
        "ll_market": ll_market,
        "delta": delta,
        "delta_ci_low": lo,
        "delta_ci_high": hi,
        "p_delta": p_boot,
        "se_delta": se,
    }


def _winners(long: pd.DataFrame) -> pd.DataFrame:
    mask = (
        (long["outcome"] == 1)
        & (~long["push"])
        & np.isfinite(long["p"])
        & np.isfinite(long["close_fair"])
    )
    return long.loc[mask].copy()


def summarize_logloss(
    long_all: pd.DataFrame,
    keys: list[str],
    n_boot: int = 2000,
) -> pd.DataFrame:
    winners = _winners(long_all)
    rows: list[dict[str, Any]] = []
    grouper = keys[0] if len(keys) == 1 else keys
    for key, g in winners.groupby(grouper, observed=True, dropna=False):
        if not isinstance(key, tuple):
            key = (key,)
        row = dict(zip(keys, key))
        row.update(_ll_stats(g, n_boot=n_boot, seed=_seed(*key, "ll")))
        rows.append(row)
    out = pd.DataFrame(rows)
    if not out.empty and "period" in out.columns:
        out["q_delta"] = math.nan
        for period, idx in out.groupby("period", observed=True).groups.items():
            out.loc[idx, "q_delta"] = bh_fdr(out.loc[idx, "p_delta"])
    return out


# ---------------------------------------------------------------------------
# Apuestas
# ---------------------------------------------------------------------------
def build_bets(
    long: pd.DataFrame,
    ev_threshold: float = 0.05,
    min_odds: float = 1.30,
    max_odds: float = 4.50,
) -> pd.DataFrame:
    """Un pick por partido: la seleccion de mayor EV que pasa los filtros."""
    df = long.copy()
    df["ev"] = df["p"] * df["open_odds"] - 1.0
    valid = (
        np.isfinite(df["p"])
        & np.isfinite(df["open_odds"])
        & np.isfinite(df["ev"])
        & (df["open_odds"] >= min_odds)
        & (df["open_odds"] <= max_odds)
        & (df["ev"] >= ev_threshold)
    )
    cand = df.loc[valid]
    if cand.empty:
        return cand.assign(
            result=pd.Series(dtype=object),
            profit=pd.Series(dtype=float),
            clv_pct=pd.Series(dtype=float),
        )
    bets = (
        cand.sort_values(["match_id", "ev"], ascending=[True, False])
        .drop_duplicates("match_id", keep="first")
        .copy()
    )
    bets["result"] = np.where(
        bets["push"].to_numpy(dtype=bool),
        "push",
        np.where(bets["outcome"].to_numpy(dtype=float) == 1.0, "win", "loss"),
    )
    bets["profit"] = np.where(
        bets["result"] == "win",
        bets["open_odds"] - 1.0,
        np.where(bets["result"] == "loss", -1.0, 0.0),
    )
    # close_fair es una PROBABILIDAD sin vig; la cuota justa es 1/close_fair.
    bets["clv_pct"] = bets["open_odds"] * bets["close_fair"] - 1.0
    # Movimiento puro de linea: apertura sin vig vs cierre sin vig.
    bets["line_clv_pct"] = bets["close_fair"] / bets["open_fair"] - 1.0
    return bets


def _bet_stats(g: pd.DataFrame, n_boot: int = 2000, seed: int = 0) -> dict[str, float]:
    n = len(g)
    if n == 0:
        return {
            "n": 0,
            "wins": 0,
            "losses": 0,
            "pushes": 0,
            "hit_rate": math.nan,
            "roi": math.nan,
            "roi_settled": math.nan,
            "roi_ci_low": math.nan,
            "roi_ci_high": math.nan,
            "p_roi": math.nan,
            "p_roi_boot": math.nan,
            "avg_odds": math.nan,
            "avg_ev": math.nan,
            "max_drawdown": math.nan,
            "n_clv": 0,
            "clv_beat_rate": math.nan,
            "clv_mean": math.nan,
            "clv_p": math.nan,
            "clv_ci_low": math.nan,
            "clv_ci_high": math.nan,
            "n_ref": 0,
            "ref_beat_rate": math.nan,
            "ref_mean": math.nan,
            "ref_p": math.nan,
            "n_line": 0,
            "line_beat_rate": math.nan,
            "line_mean": math.nan,
            "line_p": math.nan,
        }
    profit = g["profit"].to_numpy(dtype=float)
    wins = int((g["result"] == "win").sum())
    losses = int((g["result"] == "loss").sum())
    pushes = int((g["result"] == "push").sum())
    settled = wins + losses
    roi = float(profit.mean())
    _, roi_lo, roi_hi, p_boot = bootstrap_mean(profit, n_boot=n_boot, seed=seed)
    p_t = _ttest_p(profit)

    clv = g["clv_pct"].to_numpy(dtype=float)
    clv = clv[np.isfinite(clv)]
    n_clv = int(clv.size)
    if n_clv:
        beat = int((clv > 0).sum())
        clv_beat = beat / n_clv
        clv_p = float(binomtest(beat, n_clv, 0.5, alternative="two-sided").pvalue)
        clv_lo, clv_hi = wilson_interval(beat, n_clv)
        clv_mean = float(clv.mean())
    else:
        clv_beat = clv_p = clv_lo = clv_hi = clv_mean = math.nan

    ref = g.get("ref_clv_pct")
    if ref is not None:
        ref_arr = np.asarray(ref, dtype=float)
        ref_arr = ref_arr[np.isfinite(ref_arr)]
        n_ref = int(ref_arr.size)
    else:
        ref_arr = np.array([])
        n_ref = 0
    if n_ref:
        ref_beat = float((ref_arr > 0).mean())
        ref_mean = float(ref_arr.mean())
        ref_p = float(
            binomtest(int((ref_arr > 0).sum()), n_ref, 0.5, alternative="two-sided").pvalue
        )
    else:
        ref_beat = ref_mean = ref_p = math.nan

    line = np.asarray(g.get("line_clv_pct", []), dtype=float)
    line = line[np.isfinite(line)]
    n_line = int(line.size)
    if n_line:
        line_beat = float((line > 0).mean())
        line_mean = float(line.mean())
        line_p = float(
            binomtest(int((line > 0).sum()), n_line, 0.5, alternative="two-sided").pvalue
        )
    else:
        line_beat = line_mean = line_p = math.nan

    return {
        "n": n,
        "wins": wins,
        "losses": losses,
        "pushes": pushes,
        "hit_rate": wins / settled if settled else math.nan,
        "roi": roi,
        "roi_settled": float(profit.sum() / settled) if settled else math.nan,
        "roi_ci_low": roi_lo,
        "roi_ci_high": roi_hi,
        "p_roi": p_t,
        "p_roi_boot": p_boot,
        "avg_odds": float(g["open_odds"].mean()),
        "avg_ev": float(g["ev"].mean()),
        "max_drawdown": _max_drawdown(profit),
        "n_clv": n_clv,
        "clv_beat_rate": clv_beat,
        "clv_mean": clv_mean,
        "clv_p": clv_p,
        "clv_ci_low": clv_lo,
        "clv_ci_high": clv_hi,
        "n_ref": n_ref,
        "ref_beat_rate": ref_beat,
        "ref_mean": ref_mean,
        "ref_p": ref_p,
        "n_line": n_line,
        "line_beat_rate": line_beat,
        "line_mean": line_mean,
        "line_p": line_p,
    }


def summarize_bets(
    bets: pd.DataFrame, keys: list[str], n_boot: int = 2000
) -> pd.DataFrame:
    rows: list[dict[str, Any]] = []
    if bets.empty:
        return pd.DataFrame()
    grouper = keys[0] if len(keys) == 1 else keys
    for key, g in bets.groupby(grouper, observed=True, dropna=False):
        if not isinstance(key, tuple):
            key = (key,)
        row = dict(zip(keys, key))
        row.update(_bet_stats(g, n_boot=n_boot, seed=_seed(*key, "bets")))
        rows.append(row)
    return pd.DataFrame(rows)


# ---------------------------------------------------------------------------
# Overround
# ---------------------------------------------------------------------------
def overround_table(pred: pd.DataFrame) -> pd.DataFrame:
    rows: list[dict[str, Any]] = []
    for book, meta in BOOKS.items():
        prefix = meta["prefix"]
        for market, (over_col, under_col) in {
            "1X2": (f"{prefix}_close_h", f"{prefix}_close_d"),
            "OU25": (f"{prefix}_ou_close_over", f"{prefix}_ou_close_under"),
        }.items():
            if market == "1X2":
                cols = [f"{prefix}_close_h", f"{prefix}_close_d", f"{prefix}_close_a"]
            else:
                cols = [f"{prefix}_ou_close_over", f"{prefix}_ou_close_under"]
            odds = pred[cols].to_numpy(dtype=float)
            valid = np.isfinite(odds).all(axis=1) & (odds > 1.0).all(axis=1)
            if not valid.any():
                continue
            ov = (1.0 / odds[valid]).sum(axis=1) - 1.0
            leagues = pred.loc[valid, "league"].to_numpy()
            for league in sorted(set(leagues)):
                vals = ov[leagues == league]
                rows.append(
                    {
                        "league": league,
                        "market": market,
                        "book": book,
                        "n": int(vals.size),
                        "overround_pct": float(100.0 * vals.mean()),
                    }
                )
    return pd.DataFrame(rows)


# ---------------------------------------------------------------------------
# Analisis integral
# ---------------------------------------------------------------------------
def analyze(
    pred: pd.DataFrame,
    method: str = "multiplicative",
    ev_threshold: float = 0.05,
    min_odds: float = 1.30,
    max_odds: float = 4.50,
    n_boot: int = 2000,
    compute_shin: bool = True,
) -> dict[str, Any]:
    long_frames: dict[tuple[str, str], pd.DataFrame] = {}
    for market in MARKETS:
        for book in BOOKS:
            long_frames[(market, book)] = prepare_long(pred, market, book, method=method)

    all_long = pd.concat(long_frames.values(), ignore_index=True)

    # --- Log-loss por liga/mercado/book y por periodo ---
    ll_all = summarize_logloss(all_long, ["league", "market", "book"], n_boot=n_boot)
    ll_all["period"] = "all"
    ll_holdout = summarize_logloss(
        all_long[all_long["period"] == "holdout"], ["league", "market", "book"], n_boot=n_boot
    )
    ll_overall = summarize_logloss(all_long, ["market", "book", "period"], n_boot=n_boot)
    ll_overall_all = summarize_logloss(all_long, ["market", "book"], n_boot=n_boot)
    ll_overall_all["period"] = "all"
    # q-values para la tabla principal y holdout
    ll_all["q_delta"] = bh_fdr(ll_all["p_delta"])
    if not ll_holdout.empty:
        ll_holdout["q_delta"] = bh_fdr(ll_holdout["p_delta"])
    if not ll_overall_all.empty:
        ll_overall_all["q_delta"] = bh_fdr(ll_overall_all["p_delta"])

    # --- Apuestas ---
    bet_frames: list[pd.DataFrame] = []
    for market in MARKETS:
        for book in BOOKS:
            bets = build_bets(
                long_frames[(market, book)],
                ev_threshold=ev_threshold,
                min_odds=min_odds,
                max_odds=max_odds,
            )
            other = "pinnacle" if book == "b365" else "b365"
            ref = long_frames[(market, other)][
                ["match_id", "selection", "close_fair"]
            ].rename(columns={"close_fair": "ref_close_fair"})
            bets = bets.merge(ref, on=["match_id", "selection"], how="left")
            bets["ref_clv_pct"] = bets["open_odds"] * bets["ref_close_fair"] - 1.0
            bet_frames.append(bets)
    bets_all = pd.concat(bet_frames, ignore_index=True) if bet_frames else pd.DataFrame()

    bet_summary = summarize_bets(bets_all, ["league", "market", "book"], n_boot=n_boot)
    if not bet_summary.empty:
        bet_summary["period"] = "all"
    bet_holdout = summarize_bets(
        bets_all[bets_all["period"] == "holdout"],
        ["league", "market", "book"],
        n_boot=n_boot,
    )
    bet_overall = summarize_bets(bets_all, ["market", "book", "period"], n_boot=n_boot)
    bet_overall_all = summarize_bets(bets_all, ["market", "book"], n_boot=n_boot)
    if not bet_overall_all.empty:
        bet_overall_all["period"] = "all"
    bet_by_season = summarize_bets(bets_all, ["league", "market", "book", "season"], n_boot=n_boot)

    for frame in (bet_summary, bet_holdout, bet_overall_all, bet_by_season):
        if frame is None or frame.empty:
            continue
        for pcol, qcol in (
            ("p_roi", "q_roi"),
            ("clv_p", "q_clv"),
            ("ref_p", "q_ref"),
            ("line_p", "q_line"),
        ):
            if pcol in frame.columns:
                frame[qcol] = bh_fdr(frame[pcol])

    # --- Shin (sensibilidad agregada) ---
    shin_overall = pd.DataFrame()
    if compute_shin:
        shin_rows: list[dict[str, Any]] = []
        for market in MARKETS:
            for book in BOOKS:
                long_shin = prepare_long(pred, market, book, method="shin")
                winners = _winners(long_shin)
                if winners.empty:
                    continue
                row = {"market": market, "book": book}
                row.update(_ll_stats(winners, n_boot=min(n_boot, 1000), seed=_seed(market, book, "shin")))
                shin_rows.append(row)
        shin_overall = pd.DataFrame(shin_rows)

    overround = overround_table(pred)
    diagnostics = {
        "n_predictions": int(len(pred)),
        "leagues": int(pred["league"].nunique()),
        "date_min": str(pred["date"].min().date()) if len(pred) else None,
        "date_max": str(pred["date"].max().date()) if len(pred) else None,
        "fit_dates": int(pred["fit_date"].nunique()) if "fit_date" in pred else None,
        "total_fits": (
            int(pred.groupby(["league", "fit_date"], observed=True).ngroups)
            if "fit_date" in pred
            else None
        ),
        "convergence_rate": float(pred["converged"].mean()) if "converged" in pred else None,
        "rho_mean": float(pred["rho"].mean()) if "rho" in pred else None,
        "rho_min": float(pred["rho"].min()) if "rho" in pred else None,
        "rho_max": float(pred["rho"].max()) if "rho" in pred else None,
        "max_train_date_vs_fit": (
            str((pred["date"] - pred["fit_date"]).min().days) if "fit_date" in pred else None
        ),
        "leakage_violations": int((pred["date"] < pred["fit_date"]).sum()) if "fit_date" in pred else None,
        "n_bets": int(len(bets_all)),
        "n_bets_holdout": int((bets_all["period"] == "holdout").sum()) if len(bets_all) else 0,
    }
    return {
        "ll_all": ll_all,
        "ll_holdout": ll_holdout,
        "ll_overall": ll_overall,
        "ll_overall_all": ll_overall_all,
        "bets": bets_all,
        "bet_summary": bet_summary,
        "bet_holdout": bet_holdout,
        "bet_overall": bet_overall,
        "bet_overall_all": bet_overall_all,
        "bet_by_season": bet_by_season,
        "shin_overall": shin_overall,
        "overround": overround,
        "diagnostics": diagnostics,
        "long_frames": long_frames,
    }
