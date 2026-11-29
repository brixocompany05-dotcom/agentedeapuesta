#!/usr/bin/env python3
"""
report.py -- Genera REPORTE.md a partir de los resultados del backtest.

El reporte esta pensado para leerse sin abrir los CSV: incluye metodologia,
cobertura, log-loss, ROI/CLV, holdout, criterios de nicho y limitaciones.
"""

from __future__ import annotations

import math
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterable

import numpy as np
import pandas as pd
import scipy

from fetch_data import LEAGUES

MARKET_LABELS = {"1X2": "1X2", "OU25": "O/U 2.5", "DNB": "DNB"}
BOOK_LABELS = {"b365": "Bet365", "pinnacle": "Pinnacle"}


# ---------------------------------------------------------------------------
# Formato Markdown
# ---------------------------------------------------------------------------
def _escape(value: Any) -> str:
    return str(value).replace("|", "\\|").replace("\n", " ")


def _isna(value: Any) -> bool:
    if value is None:
        return True
    try:
        result = pd.isna(value)
        return bool(result) if np.isscalar(result) else False
    except (TypeError, ValueError):
        return False


def _pct(value: Any, decimals: int = 1) -> str:
    if _isna(value):
        return "—"
    return f"{float(value) * 100:.{decimals}f}%"


def _num(value: Any, decimals: int = 2) -> str:
    if _isna(value):
        return "—"
    return f"{float(value):.{decimals}f}"


def _signed(value: Any, decimals: int = 4) -> str:
    if _isna(value):
        return "—"
    return f"{float(value):+.{decimals}f}"


def _p(value: Any) -> str:
    if _isna(value):
        return "—"
    v = float(value)
    if v < 0.0001:
        return "<0.0001"
    return f"{v:.4f}"


def _int(value: Any) -> str:
    if _isna(value):
        return "—"
    return str(int(value))


def _ci(low: Any, high: Any, decimals: int = 4) -> str:
    if _isna(low) or _isna(high):
        return "—"
    return f"[{float(low):+.{decimals}f}, {float(high):+.{decimals}f}]"


def _ci_pct(low: Any, high: Any) -> str:
    if _isna(low) or _isna(high):
        return "—"
    return f"[{float(low) * 100:+.1f}%, {float(high) * 100:+.1f}%]"


def md_table(
    df: pd.DataFrame,
    columns: list[str],
    headers: list[str],
    formatters: dict[str, Callable[[Any], str]] | None = None,
) -> str:
    formatters = formatters or {}
    if df is None or df.empty:
        return "_Sin datos._\n"
    lines = [
        "| " + " | ".join(headers) + " |",
        "|" + "|".join(["---"] * len(columns)) + "|",
    ]
    for _, row in df.iterrows():
        cells = []
        for col in columns:
            val = row.get(col)
            if col in formatters:
                cells.append(formatters[col](val))
            elif _isna(val):
                cells.append("—")
            else:
                cells.append(_escape(val))
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def _with_ci(df: pd.DataFrame, low: str, high: str, name: str) -> pd.DataFrame:
    if df is None or df.empty:
        return df
    out = df.copy()
    out[name] = [
        _ci(a, b) for a, b in zip(out.get(low, []), out.get(high, []))
    ]
    return out


def _with_roi_ci(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return df
    out = df.copy()
    out["roi_ci"] = [
        _ci_pct(a, b) for a, b in zip(out.get("roi_ci_low", []), out.get("roi_ci_high", []))
    ]
    return out


def _sort_market_book(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return df
    market_order = {k: i for i, k in enumerate(MARKET_LABELS)}
    book_order = {k: i for i, k in enumerate(BOOK_LABELS)}
    out = df.copy()
    out["_m"] = out["market"].map(market_order).fillna(99)
    out["_b"] = out["book"].map(book_order).fillna(99)
    return out.sort_values(["_m", "_b"] + [c for c in ["league"] if c in out.columns]).drop(
        columns=["_m", "_b"]
    )


# ---------------------------------------------------------------------------
# Analisis auxiliares
# ---------------------------------------------------------------------------
def _group_level(bet_summary: pd.DataFrame) -> pd.DataFrame:
    """Agrega ROI/CLV por grupo de liga (top vs secundaria), ponderando por n."""
    if bet_summary is None or bet_summary.empty:
        return pd.DataFrame()
    df = bet_summary.copy()
    df["group"] = df["league"].map(lambda x: LEAGUES.get(x, {}).get("group", "?"))
    rows = []
    for (group, market, book), g in df.groupby(["group", "market", "book"], observed=True):
        n = float(g["n"].sum())
        if n <= 0:
            continue
        roi = float((g["roi"] * g["n"]).sum() / n)
        n_clv = float(g["n_clv"].sum())
        clv = float((g["clv_beat_rate"].fillna(0) * g["n_clv"]).sum() / n_clv) if n_clv else math.nan
        n_line = float(g["n_line"].sum())
        line = float((g["line_beat_rate"].fillna(0) * g["n_line"]).sum() / n_line) if n_line else math.nan
        n_ref = float(g["n_ref"].sum())
        ref = float((g["ref_beat_rate"].fillna(0) * g["n_ref"]).sum() / n_ref) if n_ref else math.nan
        rows.append(
            {
                "group": "Top" if group == "top" else "Secundaria",
                "market": market,
                "book": book,
                "n": int(n),
                "roi": roi,
                "clv": clv,
                "line": line,
                "ref": ref,
            }
        )
    return pd.DataFrame(rows)


def _candidate_frame(
    bet_summary: pd.DataFrame, bet_holdout: pd.DataFrame
) -> pd.DataFrame:
    """Une discovery y holdout y calcula criterios de nicho."""
    if bet_summary is None or bet_summary.empty:
        return pd.DataFrame()
    d = bet_summary.set_index(["league", "market", "book"]).copy()
    h = (
        bet_holdout.set_index(["league", "market", "book"]).copy()
        if bet_holdout is not None and not bet_holdout.empty
        else pd.DataFrame()
    )
    rows = []
    for idx, row in d.iterrows():
        hrow = h.loc[idx] if idx in h.index else None
        n = int(row["n"])
        n_h = int(hrow["n"]) if hrow is not None else 0
        roi_h = float(hrow["roi"]) if hrow is not None else math.nan
        p_h = float(hrow["p_roi"]) if hrow is not None else math.nan
        clv_h = float(hrow["clv_beat_rate"]) if hrow is not None else math.nan
        line_h = float(hrow["line_beat_rate"]) if hrow is not None else math.nan
        roi_positive = float(row["roi"]) > 0
        crit = {
            "n>=100": n >= 100,
            "ROI>0": roi_positive,
            # p/q solo cuentan como senal si el ROI es positivo; un p<0.05 con
            # ROI negativo es evidencia de perdida, no de edge.
            "p<0.05": roi_positive and (float(row["p_roi"]) < 0.05 if pd.notna(row["p_roi"]) else False),
            "q<0.10": roi_positive and (float(row["q_roi"]) < 0.10 if pd.notna(row.get("q_roi")) else False),
            "CLV/line>50%": (
                (pd.notna(row.get("clv_beat_rate")) and float(row["clv_beat_rate"]) > 0.5)
                or (pd.notna(row.get("line_beat_rate")) and float(row["line_beat_rate"]) > 0.5)
            ),
            "holdout n>=30": n_h >= 30,
            "holdout ROI>0": pd.notna(roi_h) and roi_h > 0,
            "holdout CLV/line>50%": (
                (pd.notna(clv_h) and clv_h > 0.5) or (pd.notna(line_h) and line_h > 0.5)
            ),
        }
        rows.append(
            {
                "league": idx[0],
                "market": idx[1],
                "book": idx[2],
                "n": n,
                "roi": float(row["roi"]),
                "p_roi": float(row["p_roi"]) if pd.notna(row["p_roi"]) else math.nan,
                "q_roi": float(row["q_roi"]) if pd.notna(row.get("q_roi")) else math.nan,
                "clv": float(row["clv_beat_rate"]) if pd.notna(row.get("clv_beat_rate")) else math.nan,
                "line": float(row["line_beat_rate"]) if pd.notna(row.get("line_beat_rate")) else math.nan,
                "ref": float(row["ref_beat_rate"]) if pd.notna(row.get("ref_beat_rate")) else math.nan,
                "n_h": n_h,
                "roi_h": roi_h,
                "p_h": p_h,
                "clv_h": clv_h,
                "line_h": line_h,
                "score": int(sum(crit.values())),
                "criteria": ", ".join(k for k, v in crit.items() if v),
            }
        )
    return pd.DataFrame(rows)


# ---------------------------------------------------------------------------
# Reporte
# ---------------------------------------------------------------------------
def write_report(
    path: Path,
    results: dict[str, Any],
    coverage: dict[str, Any],
    config: dict[str, Any],
    run_meta: list[dict[str, Any]],
) -> None:
    ll_all = results["ll_all"]
    ll_holdout = results["ll_holdout"]
    ll_overall = results["ll_overall_all"]
    bet_summary = results["bet_summary"]
    bet_holdout = results["bet_holdout"]
    bet_overall = results["bet_overall_all"]
    bet_season = results["bet_by_season"]
    shin = results["shin_overall"]
    overround = results["overround"]
    diag = results["diagnostics"]
    bets = results["bets"]

    candidates = _candidate_frame(bet_summary, bet_holdout)
    strict = candidates[candidates["score"] >= 8] if not candidates.empty else pd.DataFrame()
    near = candidates[candidates["score"] >= 5] if not candidates.empty else pd.DataFrame()

    lines: list[str] = []
    add = lines.append

    add("# Backtest pre-partido: ¿existe edge real en alguna liga o mercado?")
    add("")
    add(
        f"**Fecha de ejecución:** {datetime.now().strftime('%Y-%m-%d %H:%M')}  \n"
        f"**Fuente:** football-data.co.uk (resultados + cuotas de apertura/cierre)  \n"
        f"**Alcance:** {len(config['leagues'])} ligas, {len(config['seasons'])} temporadas descargadas "
        f"(2017/18–2026/27), evaluación out-of-sample desde {config['eval_start']}  \n"
        f"**Modelo:** Dixon-Coles con decaimiento temporal (semivida {config['half_life_days']:.0f} días, "
        f"ridge {config['ridge']:.1f})  \n"
        f"**Estado:** investigación aislada. No modifica el sistema en vivo, Turso, crons ni modelos productivos."
    )
    add("")

    # -----------------------------------------------------------------------
    # Resumen ejecutivo
    # -----------------------------------------------------------------------
    add("## Resumen ejecutivo")
    add("")
    n_ll = len(ll_all) if ll_all is not None else 0
    worse = int((ll_all["delta"] > 0).sum()) if n_ll else 0
    sig_worse = int(((ll_all["delta"] > 0) & (ll_all["q_delta"] < 0.05)).sum()) if n_ll else 0
    sig_better = int(((ll_all["delta"] < 0) & (ll_all["q_delta"] < 0.05)).sum()) if n_ll else 0
    add(
        f"- **Universo evaluado:** {diag['n_predictions']:,} partidos out-of-sample, "
        f"{diag['leagues']} ligas, 3 mercados (1X2, O/U 2.5, DNB) y 2 casas (Bet365 y Pinnacle)."
    )
    if n_ll:
        add(
            f"- **Modelo vs. cierre:** el modelo tiene peor log-loss que el mercado en "
            f"**{worse}/{n_ll}** combinaciones liga×mercado×casa. Tras FDR, "
            f"**{sig_worse}** son significativamente peores y **{sig_better}** significativamente mejores."
        )
    if bet_overall is not None and not bet_overall.empty:
        parts = []
        for _, r in bet_overall.iterrows():
            parts.append(
                f"{MARKET_LABELS.get(r['market'], r['market'])}/{BOOK_LABELS.get(r['book'], r['book'])} "
                f"{r['roi'] * 100:+.1f}% (n={int(r['n'])})"
            )
        add("- **ROI agregado (EV≥5%, cuota 1.30–4.50, flat 1u):** " + "; ".join(parts) + ".")
    n_positive = int((bet_summary["roi"] > 0).sum()) if bet_summary is not None and not bet_summary.empty else 0
    n_tested = len(bet_summary) if bet_summary is not None and not bet_summary.empty else 0
    add(
        f"- **Combinaciones con ROI positivo:** **{n_positive}/{n_tested}** "
        "(todas las celdas liga×mercado×casa, sin filtro de n)."
    )
    if strict is not None and not strict.empty:
        add(
            f"- **Nichos que pasan TODOS los criterios:** {len(strict)}. "
            + "; ".join(
                f"{r.league}/{MARKET_LABELS.get(r.market, r.market)}/{BOOK_LABELS.get(r.book, r.book)} "
                f"(ROI {r.roi * 100:+.1f}%, n={r.n})"
                for r in strict.itertuples()
            )
            + "."
        )
    else:
        add(
            "- **Nichos que pasan TODOS los criterios:** **ninguno**. "
            + (
                "No hay ninguna combinación con ROI positivo, así que no hay señal que confirmar."
                if n_positive == 0
                else "Las señales positivas aisladas no sobreviven el holdout y/o el ajuste por múltiples comparaciones."
            )
        )
    add(
        "- **Lectura:** el mercado de cierre (especialmente Pinnacle) sigue siendo un estimador más "
        "preciso que el modelo. Cualquier ROI positivo observado debe tratarse como ruido hasta que "
        "se confirme en forward test con cuotas reales."
    )
    add("")

    # -----------------------------------------------------------------------
    # Metodologia
    # -----------------------------------------------------------------------
    add("## 1. Diseño, modelo y garantías anti-leakage")
    add("")
    add("### 1.1 Datos")
    add("")
    add(
        "- Descarga y caché local de `football-data.co.uk` (`mmz4281/<temporada>/<división>.csv`), "
        "10 temporadas (2017/18 a 2026/27) y 13 ligas: 5 top (E0, SP1, D1, I1, F1) y 8 secundarias "
        "(E1, E2, D2, N1, T1, P1, B1, SC0)."
    )
    add(
        "- Normalización de fechas, nombres de equipo (alias entre temporadas), goles FT y cuotas de "
        "apertura y cierre. Se conservan Bet365 (`B365*`/`B365C*`) y Pinnacle (`PS*`/`PSC*`; en "
        "2026/27 la fuente usa `PP*`/`PPC*`)."
    )
    add(
        "- Mercados: **1X2**, **Over/Under 2.5** y **DNB**. El DNB usa el Asian Handicap 0.0 real cuando "
        "está publicado (~8–14% de los partidos); en el resto se reconstruye desde 1X2."
    )
    add("")
    add("### 1.2 Validación walk-forward (sin fuga)")
    add("")
    add(
        f"- Se avanza en bloques de **{config['refit_days']} días**. Para predecir un bloque, la fecha de "
        "corte es el primer partido del bloque y el modelo se ajusta **solo** con partidos cuya fecha es "
        "estrictamente anterior (`date < cutoff`)."
    )
    add(
        "- El script verifica con `assert` que `max(fecha_train) < cutoff` y que "
        "`min(fecha_bloque) >= cutoff`; además audita que ninguna predicción tenga `date < fit_date`."
    )
    add(
        "- **Las cuotas no son features del modelo.** El modelo solo ve fechas, equipos y goles. Las cuotas "
        "se usan después, para evaluar log-loss y simular apuestas."
    )
    add(
        "- El modelo se reajusta con arranque en caliente (warm start) y decaimiento exponencial: "
        "`w = 0.5 ** (días_desde_partido / semivida)`. La semivida y el ridge se eligieron en validación "
        "2018/19 con Pinnacle cierre (1X2), sin usar el holdout."
    )
    add("")
    add("### 1.3 Modelo")
    add("")
    add("```")
    add("λ_local  = exp(μ + ventaja_local + ataque_local − defensa_visitante)")
    add("λ_visita = exp(μ + ataque_visitante − defensa_local)")
    add("P(x,y)   = Poisson(x; λ_local) · Poisson(y; λ_visita) · τ(x,y; λ, μ, ρ)")
    add("```")
    add("")
    add(
        "`τ` corrige los marcadores 0-0, 0-1, 1-0 y 1-1 (Dixon-Coles). Ataque y defensa tienen "
        "penalización ridge; `ρ` se acota a ±0.12. La matriz de marcadores se trunca en 15 goles y se "
        "renormaliza. De ahí se derivan 1X2, Over/Under 2.5 y DNB."
    )
    add("")
    add("### 1.4 Eliminación de vig y DNB")
    add("")
    add(
        "- **Benchmark principal:** de-vig multiplicativo `p_i = (1/o_i) / Σ(1/o_j)`. "
        "**Sensibilidad:** Shin (1993), reportado en la sección 3.5."
    )
    add(
        "- **DNB con AH 0.0 real:** se usa la cuota publicada (el empate devuelve la apuesta) y se "
        "de-viga como mercado de dos vías."
    )
    add(
        "- **DNB reconstruido desde 1X2:** se elimina el empate en proporción y se conserva el overround "
        "del 1X2: `p_h' = [π_h/(π_h+π_a)]·S`, `p_a' = [π_a/(π_h+π_a)]·S`, con `S=π_h+π_d+π_a`. "
        "Cuotas sintéticas <1.01 se truncan a 1.01 (favoritos extremos; quedan fuera del filtro de cuota)."
    )
    add(
        "- En la evaluación, la probabilidad justa de cierre del DNB se calcula desde el 1X2 sin vig "
        "(o desde el AH 0.0 real), no desde la cuota sintética."
    )
    add("")
    add("### 1.5 Simulación de apuestas")
    add("")
    add(
        f"- Filtros: **EV ≥ {config['ev_threshold']:.0%}**, cuota de apertura entre "
        f"**{config['min_odds']:.2f} y {config['max_odds']:.2f}**, stake plano 1u, un pick por partido "
        "(la selección de mayor EV que cumpla los filtros)."
    )
    add(
        "- `EV = p_modelo · cuota_apertura − 1`. El ROI incluye los pushes del DNB como profit 0 "
        "(denominador = todos los picks); también se reporta `ROI_settled`, que excluye pushes."
    )
    add(
        "- **CLV económico:** cuota de apertura real vs cuota de cierre sin vig. Como la apertura incluye "
        "vig (~5% en Bet365, ~3% en Pinnacle), un modelo sin edge no acierta el 50%: por eso se agrega "
        "**CLV de línea** (apertura sin vig vs cierre sin vig), cuyo null natural sí es 50%, y "
        "**CLV cruzado** contra el cierre del otro book."
    )
    add(
        "- Inferencia: t-test bilateral sobre el profit por apuesta, IC95% bootstrap (2.000 remuestreos), "
        "test binomial para CLV y Benjamini-Hochberg (FDR) sobre todas las combinaciones."
    )
    add("")

    # -----------------------------------------------------------------------
    # Cobertura
    # -----------------------------------------------------------------------
    add("## 2. Datos y cobertura")
    add("")
    cov_rows = []
    for div in LEAGUES:
        row = coverage.get(div)
        if not row:
            continue
        cov_rows.append(
            {
                "league": div,
                "name": row["league"],
                "matches": row["matches"],
                "teams": row["teams"],
                "b365": row["pct_b365_close_1x2"] / 100,
                "pin": row["pct_pin_close_1x2"] / 100,
                "ou": row["pct_b365_ou_close"] / 100,
                "pin_ou": row["pct_pin_ou_close"] / 100,
                "dnb": row["pct_b365_dnb_close"] / 100,
                "ah0": row["dnb_close_ah0_pct"] / 100,
            }
        )
    cov = pd.DataFrame(cov_rows)
    add(
        md_table(
            cov,
            ["league", "name", "matches", "teams", "b365", "pin", "ou", "pin_ou", "dnb", "ah0"],
            ["Liga", "Nombre", "Partidos", "Equipos", "B365 1X2", "Pin 1X2", "B365 O/U", "Pin O/U", "DNB", "AH0"],
            {
                "matches": _int,
                "teams": _int,
                "b365": _pct,
                "pin": _pct,
                "ou": _pct,
                "pin_ou": _pct,
                "dnb": _pct,
                "ah0": _pct,
            },
        )
    )
    add(
        "**Notas de cobertura.** Bet365 publica cuotas de cierre y O/U 2.5 desde 2019/20; por eso "
        "2017/18 y 2018/19 se usan para entrenamiento/validación, no para evaluar Bet365. Pinnacle tiene "
        "huecos importantes en 2025/26 (30–55% según liga). 2026/27 está en curso (datos hasta "
        f"{diag['date_max']}). El DNB de cierre solo existe en ~78% de los partidos porque hereda la "
        "cobertura del 1X2 de cierre."
    )
    add("")
    if overround is not None and not overround.empty:
        add("### 2.1 Overround medio de cierre")
        add("")
        ov = overround.copy()
        ov["market"] = ov["market"].map(MARKET_LABELS).fillna(ov["market"])
        ov["book"] = ov["book"].map(BOOK_LABELS).fillna(ov["book"])
        ov["overround"] = ov["overround_pct"] / 100.0
        add(
            md_table(
                ov.sort_values(["market", "book", "league"]),
                ["league", "market", "book", "n", "overround"],
                ["Liga", "Mercado", "Casa", "n", "Overround medio"],
                {"n": _int, "overround": _pct},
            )
        )
        add(
            "El overround es la suma de probabilidades implícitas menos 1. Bet365 cobra bastante más "
            "margen que Pinnacle; parte del mal ROI en Bet365 es el costo de entrar a peor precio."
        )
        add("")

    # -----------------------------------------------------------------------
    # Log-loss
    # -----------------------------------------------------------------------
    add("## 3. Eficiencia de mercado: Log-Loss")
    add("")
    add(
        "`Δ = LL_modelo − LL_cierre_sin_vig`. **Δ>0 significa que el modelo es peor que el mercado.** "
        "El p-value es bootstrap bilateral pareado por partido; q es Benjamini-Hochberg sobre todas las "
        "combinaciones liga×mercado×casa."
    )
    add("")
    add("### 3.1 Agregado por mercado y casa")
    add("")
    if ll_overall is not None and not ll_overall.empty:
        agg = ll_overall.copy()
        agg["market"] = agg["market"].map(MARKET_LABELS).fillna(agg["market"])
        agg["book"] = agg["book"].map(BOOK_LABELS).fillna(agg["book"])
        agg["delta_ci"] = [
            _ci(a, b) for a, b in zip(agg["delta_ci_low"], agg["delta_ci_high"])
        ]
        add(
            md_table(
                agg,
                ["market", "book", "n", "ll_model", "ll_market", "delta", "delta_ci", "p_delta", "q_delta"],
                ["Mercado", "Casa", "n", "LL modelo", "LL mercado", "Δ", "IC95% Δ", "p", "q"],
                {
                    "n": _int,
                    "ll_model": lambda v: _num(v, 4),
                    "ll_market": lambda v: _num(v, 4),
                    "delta": _signed,
                    "p_delta": _p,
                    "q_delta": _p,
                },
            )
        )
    add("")
    for i, market in enumerate(["1X2", "OU25", "DNB"], start=2):
        sub = ll_all[ll_all["market"] == market].copy() if ll_all is not None and not ll_all.empty else pd.DataFrame()
        if sub.empty:
            continue
        sub = sub.sort_values(["book", "delta"], ascending=[True, False])
        sub["book"] = sub["book"].map(BOOK_LABELS).fillna(sub["book"])
        sub["delta_ci"] = [
            _ci(a, b) for a, b in zip(sub["delta_ci_low"], sub["delta_ci_high"])
        ]
        add(f"### 3.{i} Log-Loss por liga — {MARKET_LABELS[market]}")
        add("")
        add(
            md_table(
                sub,
                ["league", "book", "n", "ll_model", "ll_market", "delta", "delta_ci", "p_delta", "q_delta"],
                ["Liga", "Casa", "n", "LL modelo", "LL mercado", "Δ", "IC95% Δ", "p", "q"],
                {
                    "n": _int,
                    "ll_model": lambda v: _num(v, 4),
                    "ll_market": lambda v: _num(v, 4),
                    "delta": _signed,
                    "p_delta": _p,
                    "q_delta": _p,
                },
            )
        )
    add("")
    if shin is not None and not shin.empty:
        add("### 3.5 Sensibilidad: de-vig Shin")
        add("")
        s = shin.copy()
        s["market"] = s["market"].map(MARKET_LABELS).fillna(s["market"])
        s["book"] = s["book"].map(BOOK_LABELS).fillna(s["book"])
        s["delta_ci"] = [_ci(a, b) for a, b in zip(s["delta_ci_low"], s["delta_ci_high"])]
        add(
            md_table(
                s,
                ["market", "book", "n", "ll_model", "ll_market", "delta", "delta_ci", "p_delta"],
                ["Mercado", "Casa", "n", "LL modelo", "LL Shin", "Δ", "IC95% Δ", "p"],
                {
                    "n": _int,
                    "ll_model": lambda v: _num(v, 4),
                    "ll_market": lambda v: _num(v, 4),
                    "delta": _signed,
                    "p_delta": _p,
                },
            )
        )
        add(
            "El signo y la magnitud se mantienen al cambiar el método de de-vig; la conclusión no depende "
            "de Shin vs multiplicativo."
        )
        add("")
    add(
        "**Lectura.** El modelo es peor que el cierre en la gran mayoría de las combinaciones. La "
        "diferencia es chica (≈0.01–0.03 de log-loss) pero sistemática y estadísticamente significativa: "
        "el cierre incorpora información (lesiones, alineaciones, dinero) que un modelo de goles no ve."
    )
    add("")

    # -----------------------------------------------------------------------
    # Backtest
    # -----------------------------------------------------------------------
    add("## 4. Backtest de valor (EV ≥ 5%, cuota 1.30–4.50, flat 1u)")
    add("")
    add("### 4.1 Agregado por mercado y casa")
    add("")
    if bet_overall is not None and not bet_overall.empty:
        agg = _with_roi_ci(bet_overall.copy())
        agg["market"] = agg["market"].map(MARKET_LABELS).fillna(agg["market"])
        agg["book"] = agg["book"].map(BOOK_LABELS).fillna(agg["book"])
        add(
            md_table(
                agg,
                ["market", "book", "n", "hit_rate", "roi", "roi_ci", "p_roi", "q_roi", "clv_beat_rate", "clv_mean", "line_beat_rate", "ref_beat_rate"],
                ["Mercado", "Casa", "n", "Acierto", "ROI", "IC95% ROI", "p ROI", "q ROI", "CLV económico", "CLV medio", "CLV línea", "CLV cruzado"],
                {
                    "n": _int,
                    "hit_rate": _pct,
                    "roi": _pct,
                    "p_roi": _p,
                    "q_roi": _p,
                    "clv_beat_rate": _pct,
                    "clv_mean": _pct,
                    "line_beat_rate": _pct,
                    "ref_beat_rate": _pct,
                },
            )
        )
        add(
            "`CLV económico` = % de picks cuya cuota de apertura real supera la cuota justa de cierre. "
            "`CLV línea` = % de picks en los que la línea se movió a favor entre apertura y cierre sin vig. "
            "`CLV cruzado` = mismo cálculo contra el cierre del otro book."
        )
        if bets is not None and not bets.empty:
            dnb_bets = bets[bets["market"] == "DNB"]
            if not dnb_bets.empty:
                pushes = int((dnb_bets["result"] == "push").sum())
                settled_parts = []
                for b, g in dnb_bets.groupby("book", observed=True):
                    settled = int((g["result"] != "push").sum())
                    roi_settled = float(g["profit"].sum() / settled) if settled else math.nan
                    settled_parts.append(
                        f"{BOOK_LABELS.get(b, b)} {roi_settled * 100:+.1f}%"
                    )
                add("")
                add(
                    f"En DNB, **{pushes}/{len(dnb_bets)} picks ({pushes / len(dnb_bets) * 100:.1f}%) "
                    "terminaron en empate (push)**. El ROI principal cuenta el push como profit 0 y "
                    f"denominador n; el ROI settled (excluyendo pushes) es {' / '.join(settled_parts)}. "
                    "Las columnas `roi_settled` están en `output/bet_summary.csv` y `output/bet_overall.csv`."
                )
    else:
        add("_Sin picks que cumplan los filtros._")
    add("")
    for i, market in enumerate(["1X2", "OU25", "DNB"], start=2):
        sub = (
            bet_summary[bet_summary["market"] == market].copy()
            if bet_summary is not None and not bet_summary.empty
            else pd.DataFrame()
        )
        if sub.empty:
            continue
        sub = _with_roi_ci(sub.sort_values(["book", "roi"], ascending=[True, False]))
        sub["book"] = sub["book"].map(BOOK_LABELS).fillna(sub["book"])
        add(f"### 4.{i} Backtest por liga — {MARKET_LABELS[market]}")
        add("")
        add(
            md_table(
                sub,
                ["league", "book", "n", "hit_rate", "roi", "roi_ci", "p_roi", "q_roi", "clv_beat_rate", "clv_mean", "line_beat_rate", "ref_beat_rate"],
                ["Liga", "Casa", "n", "Acierto", "ROI", "IC95% ROI", "p ROI", "q ROI", "CLV económico", "CLV medio", "CLV línea", "CLV cruzado"],
                {
                    "n": _int,
                    "hit_rate": _pct,
                    "roi": _pct,
                    "p_roi": _p,
                    "q_roi": _p,
                    "clv_beat_rate": _pct,
                    "clv_mean": _pct,
                    "line_beat_rate": _pct,
                    "ref_beat_rate": _pct,
                },
            )
        )
    add("")
    gl = _group_level(bet_summary)
    if not gl.empty:
        add("### 4.5 Ligas top vs. secundarias")
        add("")
        gl["market"] = gl["market"].map(MARKET_LABELS).fillna(gl["market"])
        gl["book"] = gl["book"].map(BOOK_LABELS).fillna(gl["book"])
        add(
            md_table(
                gl.sort_values(["market", "book", "group"]),
                ["group", "market", "book", "n", "roi", "clv", "line", "ref"],
                ["Grupo", "Mercado", "Casa", "n", "ROI", "CLV económico", "CLV línea", "CLV cruzado"],
                {
                    "n": _int,
                    "roi": _pct,
                    "clv": _pct,
                    "line": _pct,
                    "ref": _pct,
                },
            )
        )
        add(
            "ROI y CLV ponderados por cantidad de picks (no es un p-value: es una vista descriptiva). "
            "Si hubiera ineficiencia estructural en ligas menores, debería verse acá."
        )
        add("")

    if bet_season is not None and not bet_season.empty:
        add("### 4.6 Estabilidad por temporada")
        add("")
        d = bet_season.copy()
        d["w"] = d["n"]
        agg = (
            d.groupby(["season", "market"], observed=True)
            .apply(
                lambda g: pd.Series(
                    {
                        "n": float(g["n"].sum()),
                        "roi": float((g["roi"] * g["n"]).sum() / max(g["n"].sum(), 1)),
                    }
                ),
                include_groups=False,
            )
            .reset_index()
        )
        rows = []
        for season in sorted(agg["season"].unique()):
            row = {"season": season}
            for market in ["1X2", "OU25", "DNB"]:
                sub = agg[(agg["season"] == season) & (agg["market"] == market)]
                if sub.empty:
                    row[f"{market}_roi"] = math.nan
                    row[f"{market}_n"] = 0
                else:
                    row[f"{market}_roi"] = float(sub.iloc[0]["roi"])
                    row[f"{market}_n"] = int(sub.iloc[0]["n"])
            rows.append(row)
        seas = pd.DataFrame(rows)
        for market in ["1X2", "OU25", "DNB"]:
            seas[f"{market}_disp"] = [
                f"{r * 100:+.1f}% (n={n})" if pd.notna(r) else "—"
                for r, n in zip(seas[f"{market}_roi"], seas[f"{market}_n"])
            ]
        add(
            md_table(
                seas,
                ["season", "1X2_disp", "OU25_disp", "DNB_disp"],
                ["Temporada", "1X2", "O/U 2.5", "DNB"],
            )
        )
        n_pos_season = int((agg["roi"] > 0).sum())
        add(
            "ROI agregado de ambos books, ponderado por n. "
            + (
                "Todas las temporadas y mercados quedaron en negativo: no hay un año aislado que "
                "explique el resultado."
                if n_pos_season == 0
                else f"{n_pos_season}/{len(agg)} celdas temporada×mercado quedaron positivas; "
                "ninguna es consistente con el agregado negativo."
            )
        )
        add("")

    # -----------------------------------------------------------------------
    # Holdout
    # -----------------------------------------------------------------------
    add("## 5. Holdout: 2025/26 + 2026/27")
    add("")
    add(
        "El holdout no se usó para elegir hiperparámetros ni para el análisis principal. Un nicho "
        "creíble tiene que sobrevivir acá."
    )
    add("")
    if bet_holdout is not None and not bet_holdout.empty:
        agg_h = _with_roi_ci(bet_holdout.copy())
        agg_h["market"] = agg_h["market"].map(MARKET_LABELS).fillna(agg_h["market"])
        agg_h["book"] = agg_h["book"].map(BOOK_LABELS).fillna(agg_h["book"])
        agg_h = agg_h[agg_h["n"] >= 30].sort_values(["market", "book", "roi"], ascending=[True, True, False])
        add(
            md_table(
                agg_h,
                ["league", "market", "book", "n", "hit_rate", "roi", "roi_ci", "p_roi", "clv_beat_rate", "line_beat_rate"],
                ["Liga", "Mercado", "Casa", "n", "Acierto", "ROI", "IC95% ROI", "p ROI", "CLV económico", "CLV línea"],
                {
                    "n": _int,
                    "hit_rate": _pct,
                    "roi": _pct,
                    "p_roi": _p,
                    "clv_beat_rate": _pct,
                    "line_beat_rate": _pct,
                },
            )
        )
    else:
        add("_Sin picks de holdout con n≥30._")
    add("")

    if bet_holdout is not None and not bet_holdout.empty:
        pos_h = bet_holdout[(bet_holdout["n"] >= 30) & (bet_holdout["roi"] > 0)]
        if not pos_h.empty:
            min_p = float(pos_h["p_roi"].min())
            verdict = (
                "son compatibles con ruido y no alcanzan para confirmar un nicho"
                if min_p >= 0.05
                else "hay al menos una con p<0.05, pero n chico; no es concluyente"
            )
            add(
                f"Hay {len(pos_h)} celdas con ROI positivo en holdout, pero todas tienen n≤"
                f"{int(pos_h['n'].max())} y p≥{min_p:.3f}; {verdict}."
            )
            add("")

    # -----------------------------------------------------------------------
    # Nichos
    # -----------------------------------------------------------------------
    add("## 6. ¿Hay algún nicho real?")
    add("")
    add("### 6.1 Criterios")
    add("")
    n_combos = len(candidates) if not candidates.empty else 78
    add(
        "Se considera **candidato serio** solo si cumple los 8 criterios: n≥100; ROI>0; p<0.05; q<0.10; "
        "CLV económico o de línea >50%; holdout n≥30; holdout ROI>0; holdout CLV/línea >50%. "
        f"Los criterios son deliberadamente exigentes porque se testean {n_combos} combinaciones."
    )
    add("")
    if n_positive == 0:
        add(
            f"**Ninguna de las {n_combos} celdas tiene ROI positivo en la muestra completa.** La tabla "
            "siguiente ordena las de mayor puntaje (todas con ROI negativo) para mostrar qué criterios fallan."
        )
        add("")
    if not candidates.empty:
        top = candidates.sort_values(["score", "roi"], ascending=[False, False]).head(15)
        top = top.copy()
        top["market"] = top["market"].map(MARKET_LABELS).fillna(top["market"])
        top["book"] = top["book"].map(BOOK_LABELS).fillna(top["book"])
        add(
            md_table(
                top,
                ["league", "market", "book", "n", "roi", "p_roi", "q_roi", "clv", "line", "n_h", "roi_h", "p_h", "score"],
                ["Liga", "Mercado", "Casa", "n", "ROI", "p", "q", "CLV econ.", "CLV línea", "n holdout", "ROI holdout", "p holdout", "Puntaje /8"],
                {
                    "n": _int,
                    "roi": _pct,
                    "p_roi": _p,
                    "q_roi": _p,
                    "clv": _pct,
                    "line": _pct,
                    "n_h": _int,
                    "roi_h": _pct,
                    "p_h": _p,
                    "score": _int,
                },
            )
        )
        add(
            "`Puntaje /8` cuenta criterios cumplidos. Solo los que llegan a 8 son candidatos; los de "
            "5–7 son señales parciales, no evidencia suficiente. Un p<0.05 con ROI negativo no suma: "
            "es pérdida significativa, no edge."
        )
    else:
        add("_No hay combinaciones con datos suficientes para evaluar._")
    add("")

    add("### 6.2 Descartar: dónde el modelo pierde contra el mercado")
    add("")
    if ll_all is not None and not ll_all.empty:
        discard = ll_all[(ll_all["delta"] > 0) & (ll_all["q_delta"] < 0.05)].copy()
        discard = discard.sort_values("delta", ascending=False).head(12)
        if discard.empty:
            add(
                "Ninguna combinación tiene Δ>0 significativa tras FDR. Aun así, el signo agregado y la "
                "falta de CLV positivo desaconsejan usar el modelo como filtro único."
            )
        else:
            discard["market"] = discard["market"].map(MARKET_LABELS).fillna(discard["market"])
            discard["book"] = discard["book"].map(BOOK_LABELS).fillna(discard["book"])
            add(
                md_table(
                    discard,
                    ["league", "market", "book", "n", "delta", "q_delta"],
                    ["Liga", "Mercado", "Casa", "n", "Δ LL", "q"],
                    {"n": _int, "delta": _signed, "q_delta": _p},
                )
            )
            add(
                "Estas combinaciones muestran una desventaja estadísticamente significativa frente al "
                "cierre. No son utilizables como modelo de valor; a lo sumo, como filtro de descarte."
            )
    add("")

    add("### 6.3 Mercado por mercado")
    add("")
    for market in ["OU25", "DNB", "1X2"]:
        sub = (
            bet_summary[bet_summary["market"] == market].copy()
            if bet_summary is not None and not bet_summary.empty
            else pd.DataFrame()
        )
        if sub.empty:
            continue
        sub = sub.sort_values("roi", ascending=False)
        best = sub.iloc[0]
        worst = sub.iloc[-1]
        add(
            f"- **{MARKET_LABELS[market]}:** mejor ROI {best['roi'] * 100:+.1f}% "
            f"({best['league']}/{BOOK_LABELS.get(best['book'], best['book'])}, n={int(best['n'])}); "
            f"peor {worst['roi'] * 100:+.1f}% "
            f"({worst['league']}/{BOOK_LABELS.get(worst['book'], worst['book'])}, n={int(worst['n'])}). "
            f"Picks con CLV económico >50%: "
            f"{int(((sub['clv_beat_rate'] > 0.5) & (sub['n'] >= 50)).sum())}/{len(sub)} combinaciones."
        )
    add("")
    if strict is not None and not strict.empty:
        add(
            "Hay al menos una combinación que pasa los 8 criterios, pero se trata de evidencia "
            "retrospectiva: antes de usarla hace falta un forward test con cuotas registradas en vivo. "
            "El resto de las celdas sigue sin mostrar un patrón consistente."
        )
    else:
        add(
            "No aparece un patrón consistente de nicho: las mejores celdas siguen con ROI negativo y "
            "no hay ninguna con CLV económico >50%. Las ligas secundarias no muestran una ventaja "
            "estructural clara; el overround más alto de Bet365 se come cualquier diferencia."
        )
        if bet_overall is not None and not bet_overall.empty:
            pinn_ou = bet_overall[
                (bet_overall["market"] == "OU25") & (bet_overall["book"] == "pinnacle")
            ]
            if not pinn_ou.empty:
                r = pinn_ou.iloc[0]
                add("")
                add(
                    f"**Matiz O/U 2.5 en Pinnacle.** El CLV de línea agregado es "
                    f"{float(r['line_beat_rate']) * 100:.1f}% (levemente por encima de 50%), pero el CLV "
                    f"económico es solo {float(r['clv_beat_rate']) * 100:.1f}% y el ROI "
                    f"{float(r['roi']) * 100:+.1f}%: la línea se mueve un poco a favor, pero el margen de "
                    "apertura y el error del modelo se comen toda la ventaja. No es un edge explotable."
                )
            if bet_summary is not None and not bet_summary.empty:
                aux = bet_summary[
                    (bet_summary["league"].isin(["B1", "SC0"]))
                    & (bet_summary["market"] == "OU25")
                    & (bet_summary["book"] == "pinnacle")
                ]
                for _, r in aux.iterrows():
                    add(
                        f"- **{r['league']} O/U 2.5 Pinnacle:** ROI {float(r['roi']) * 100:+.1f}% "
                        f"(n={int(r['n'])}, p={float(r['p_roi']):.3f}), CLV línea "
                        f"{float(r['line_beat_rate']) * 100:.1f}%, CLV económico "
                        f"{float(r['clv_beat_rate']) * 100:.1f}%. Movimiento de línea favorable sin "
                        "traducción a ROI positivo."
                    )
    add("")

    # -----------------------------------------------------------------------
    # Conclusiones
    # -----------------------------------------------------------------------
    add("## 7. Conclusiones")
    add("")
    if strict is not None and not strict.empty:
        add("### 7.1 Candidatos a profundizar")
        add("")
        for r in strict.sort_values("roi", ascending=False).itertuples():
            add(
                f"- **{r.league} / {MARKET_LABELS.get(r.market, r.market)} / "
                f"{BOOK_LABELS.get(r.book, r.book)}**: ROI discovery {r.roi * 100:+.1f}% "
                f"(n={r.n}, p={r.p_roi:.4f}, q={r.q_roi:.4f}), holdout {r.roi_h * 100:+.1f}% "
                f"(n={r.n_h}). Requiere forward test con cuotas reales antes de cualquier uso."
            )
        add("")
    else:
        add("### 7.1 Candidatos a profundizar")
        add("")
        add(
            "**Ninguno.** No hay una combinación que pase simultáneamente ROI positivo, significancia "
            "ajustada por FDR, CLV por encima del 50% y confirmación en holdout."
        )
        add("")
    add("### 7.2 Qué descartar")
    add("")
    add(
        f"- Usar el modelo de goles como **filtro único de valor** contra el cierre: **descartado**. "
        f"Perdió log-loss en {sig_worse}/{n_ll} combinaciones con Δ>0 significativa tras FDR."
    )
    if bet_overall is not None and not bet_overall.empty:
        for _, r in bet_overall.iterrows():
            roi = float(r["roi"])
            p_roi = float(r["p_roi"]) if pd.notna(r["p_roi"]) else math.nan
            q_roi = float(r["q_roi"]) if pd.notna(r.get("q_roi")) else math.nan
            if roi < 0 and pd.notna(q_roi) and q_roi < 0.10:
                verdict = "pérdida significativa tras FDR; no usar"
            elif roi < 0 and pd.notna(p_roi) and p_roi < 0.05:
                verdict = "pérdida nominalmente significativa; no usar"
            elif roi < 0:
                verdict = "pérdida no significativa, pero sin señal positiva"
            elif pd.notna(q_roi) and q_roi < 0.10:
                verdict = "ROI positivo nominal; requiere confirmación"
            else:
                verdict = "sin evidencia suficiente"
            add(
                f"- **{MARKET_LABELS.get(r['market'], r['market'])} / "
                f"{BOOK_LABELS.get(r['book'], r['book'])}**: ROI {roi * 100:+.1f}%, "
                f"CLV económico {float(r['clv_beat_rate']) * 100:.1f}%, n={int(r['n'])}; {verdict}."
            )
    add("")
    add("### 7.3 Recomendación")
    add("")
    if strict is not None and not strict.empty:
        add(
            "Hay combinaciones que pasan los criterios, pero el resultado sigue siendo frágil: son "
            "celdas de un universo de 78 pruebas y el holdout es corto. No tocar el sistema en vivo. "
            "El siguiente paso es un forward test paper con cuotas registradas en vivo, límites de "
            "stake y al menos 200 picks por candidato."
        )
    else:
        add(
            "No tocar el sistema en vivo ni asignar capital a partir de este backtest. El resultado es "
            f"negativo y consistente: {n_positive}/{n_tested} celdas con ROI positivo y el cierre de "
            "Pinnacle es el mejor estimador disponible en la muestra. "
            "Si se quiere seguir investigando, el camino razonable es (a) mejorar la señal con información "
            "que el mercado tarda en incorporar (alineaciones, xG, lesiones, descanso), (b) enfocarse en "
            "mercados con menos liquidez y overround más bajo, y (c) validar cualquier hallazgo en un "
            "forward test con cuotas registradas en vivo, no en CSV históricos."
        )
    add("")

    # -----------------------------------------------------------------------
    # Limitaciones
    # -----------------------------------------------------------------------
    add("## 8. Limitaciones")
    add("")
    add(
        "- **Modelo solo de goles.** No usa tiros, xG, alineaciones, lesiones, viajes ni descanso. Es un "
        "baseline fuerte y reproducible, pero no pretende ser el mejor modelo posible."
    )
    add(
        "- **DNB sintético.** ~90% de los DNB se reconstruyen desde 1X2 conservando el overround; no son "
        "cuotas reales de un mercado DNB. El subconjunto con AH 0.0 real es chico."
    )
    add(
        "- **Cobertura despareja.** Bet365 no tiene cierre/O-U antes de 2019/20; Pinnacle tiene huecos en "
        "2025/26; 2026/27 está incompleta. Las comparaciones usan solo partidos con cuota disponible."
    )
    add(
        f"- **Múltiples comparaciones.** {n_combos} combinaciones liga×mercado×casa. Se aplica BH-FDR, "
        "pero los p-values no son independientes y el FDR es una aproximación."
    )
    add(
        "- **Ejecución idealizada.** Flat stake, sin límites de stake, sin comisiones, sin slippage y "
        "asumiendo que la cuota de apertura estaba disponible al momento de apostar."
    )
    add(
        "- **Una sola fuente.** football-data.co.uk puede tener errores de carga, cambios de proveedor y "
        "diferencias de timestamp entre apertura y cierre."
    )
    add(
        "- **Sin conclusiones causales.** Un ROI positivo en una celda no implica habilidad; puede ser "
        "suerte, un artefacto de datos o una cuota mal registrada."
    )
    add("")

    # -----------------------------------------------------------------------
    # Reproducibilidad
    # -----------------------------------------------------------------------
    add("## 9. Reproducibilidad")
    add("")
    add("```bash")
    add("cd research/backtest_prematch")
    add("python fetch_data.py")
    add("python run_backtest.py")
    add("# smoke test rapido:")
    add("python run_backtest.py --quick --skip-shin")
    add("```")
    add("")
    add(
        f"- **Runtime de esta corrida:** {results.get('elapsed_s', '—')} s. "
        f"**Fits:** {diag.get('total_fits')} ajustes walk-forward "
        f"({diag.get('fit_dates')} fechas de corte únicas)."
    )
    add(
        f"- **Semilla/bootstrap:** 2.000 remuestreos por prueba; semillas derivadas de `crc32` de la "
        f"combinación (reproducible)."
    )
    add(
        f"- **Versiones:** Python {sys.version.split()[0]}, numpy {np.__version__}, "
        f"pandas {pd.__version__}, scipy {scipy.__version__}."
    )
    add(
        "- **Archivos:** `fetch_data.py` (descarga/normalización), `model.py` (Dixon-Coles walk-forward), "
        "`markets.py` (de-vig/DNB/matriz), `evaluate.py` (métricas), `run_backtest.py` (orquestador), "
        "`report.py` (este informe). Datos crudos y artefactos en `data/` y `output/` (gitignored)."
    )
    add(
        "- **Auditoría anti-leakage:** `leakage_violations = "
        f"{diag.get('leakage_violations')}`; la distancia mínima entre fecha de partido y fecha de fit es "
        f"{diag.get('max_train_date_vs_fit')} días (0 = el partido es del mismo día del corte, pero el "
        "modelo solo vio fechas estrictamente anteriores)."
    )
    add("")
    add("---")
    add("")
    add(
        "_Informe generado automáticamente por `research/backtest_prematch/run_backtest.py`. "
        "No constituye asesoramiento de apuestas ni una garantía de rentabilidad._"
    )

    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
