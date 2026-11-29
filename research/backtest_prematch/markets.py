#!/usr/bin/env python3
"""
markets.py -- Matematica de mercados para el backtest pre-partido.

Incluye:
  * eliminacion de vig multiplicativa y Shin;
  * reconstruccion de cuotas DNB desde 1X2;
  * matriz de marcadores Dixon-Coles -> 1X2, Over/Under 2.5 y DNB;
  * liquidacion de apuestas (incluido el push del DNB).

Convenciones:
  - Las cuotas son decimales europeas.
  - "Over 2.5" gana con 3 o mas goles; "Under 2.5" con 0, 1 o 2.
  - DNB: el empate devuelve la apuesta (push). Las probabilidades DNB son
    condicionales a que NO haya empate.
"""

from __future__ import annotations

from typing import Iterable, Literal

import numpy as np
from scipy.optimize import brentq
from scipy.special import gammaln

EPS = 1e-12
DevigMethod = Literal["multiplicative", "shin"]


# ---------------------------------------------------------------------------
# Cuotas y vig
# ---------------------------------------------------------------------------
def as_float(values) -> np.ndarray:
    return np.asarray(values, dtype=float)


def implied_probs(odds) -> np.ndarray:
    """Probabilidades implicitas brutas pi_i = 1/o_i (incluyen margen)."""
    return 1.0 / as_float(odds)


def overround(odds) -> float:
    """Suma de probabilidades implicitas menos 1 (margen del bookmaker)."""
    return float(implied_probs(odds).sum() - 1.0)


def devig_multiplicative(odds) -> np.ndarray:
    """Metodo multiplicativo/proporcional: p_i = (1/o_i) / sum_j(1/o_j)."""
    pi = implied_probs(odds)
    total = pi.sum(axis=-1, keepdims=True)
    return pi / np.maximum(total, EPS)


def _shin_probs_from_z(pi: np.ndarray, z: float) -> np.ndarray:
    """Probabilidades Shin para un vector de probabilidades implicitas."""
    s = pi.sum()
    p = (np.sqrt(z * z + 4.0 * (1.0 - z) * (pi * pi) / s) - z) / (2.0 * (1.0 - z))
    return np.maximum(p, EPS)


def devig_shin(odds) -> tuple[np.ndarray, float]:
    """
    Metodo de Shin (1993). Devuelve (probabilidades, z) donde z es la
    proporcion estimada de informados. Si no hay raiz valida, cae a
    multiplicativo con z=0 (y lo indica el valor devuelto).
    """
    pi = implied_probs(odds)
    s = pi.sum()
    if not np.isfinite(s) or s <= 1.0 + 1e-9:
        return pi / max(s, EPS), 0.0

    def excess(z: float) -> float:
        return float(_shin_probs_from_z(pi, z).sum() - 1.0)

    lo, hi = 0.0, 0.5 - 1e-9
    f_lo, f_hi = excess(lo), excess(hi)
    if not (np.isfinite(f_lo) and np.isfinite(f_hi)) or f_lo * f_hi > 0:
        return pi / max(s, EPS), 0.0
    try:
        z = brentq(excess, lo, hi, xtol=1e-10, rtol=1e-10, maxiter=200)
    except (ValueError, RuntimeError):
        return pi / max(s, EPS), 0.0
    p = _shin_probs_from_z(pi, z)
    total = p.sum()
    if total <= 0 or not np.isfinite(total):
        return pi / max(s, EPS), 0.0
    return p / total, float(z)


def devig(odds, method: DevigMethod = "multiplicative") -> np.ndarray:
    """Elimina el margen. Acepta un vector o una matriz (n, k).

    Las filas con cuotas faltantes o invalidas devuelven NaN.
    """
    arr = as_float(odds)
    if method == "multiplicative":
        return devig_multiplicative(arr)
    if method == "shin":
        if arr.ndim == 1:
            if not np.isfinite(arr).all() or not (arr > 1.0).all():
                return np.full(arr.shape, np.nan)
            return devig_shin(arr)[0]
        if arr.ndim != 2:
            raise ValueError("odds debe ser 1D o 2D")
        out = np.full(arr.shape, np.nan, dtype=float)
        valid = np.isfinite(arr).all(axis=1) & (arr > 1.0).all(axis=1)
        for i in np.where(valid)[0]:
            out[i], _ = devig_shin(arr[i])
        return out
    raise ValueError(f"Metodo de de-vig desconocido: {method}")


# ---------------------------------------------------------------------------
# DNB
# ---------------------------------------------------------------------------
def dnb_odds_from_1x2(o_h, o_d, o_a):
    """
    Cuotas DNB sinteticas a partir de 1X2, conservando el overround del 1X2.

    Derivacion:
      pi_i = 1/o_i; S = pi_h + pi_d + pi_a
      p_h' = pi_h/(pi_h+pi_a) * S ; p_a' = pi_a/(pi_h+pi_a) * S
      cuota = 1/p'
    El empate se elimina en proporcion y el margen del 1X2 se mantiene, de
    modo que el DNB sintetico NO es un mercado sin vig (seria optimista usarlo
    para calcular EV). Cuando football-data publica Asian Handicap 0.0 real se
    usa esa cuota en su lugar (ver fetch_data.py).
    """
    oh, od, oa = as_float(o_h), as_float(o_d), as_float(o_a)
    ih, id_, ia = 1.0 / oh, 1.0 / od, 1.0 / oa
    booksum = ih + id_ + ia
    denom = ih + ia
    p_h = (ih / denom) * booksum
    p_a = (ia / denom) * booksum
    return 1.0 / p_h, 1.0 / p_a


def dnb_fair_from_1x2_probs(p_h, p_d, p_a):
    """Probabilidades DNB sin vig a partir de probabilidades 1X2 sin vig."""
    p_h, p_d, p_a = as_float(p_h), as_float(p_d), as_float(p_a)
    denom = p_h + p_a
    return p_h / np.maximum(denom, EPS), p_a / np.maximum(denom, EPS)


# ---------------------------------------------------------------------------
# Matriz Dixon-Coles
# ---------------------------------------------------------------------------
def poisson_pmf(k: int, lam: np.ndarray) -> np.ndarray:
    """PMF Poisson vectorizada para k=0..K y lambda (n,)."""
    kk = np.arange(k + 1, dtype=float)
    lam = np.atleast_1d(as_float(lam))
    log_pmf = -lam[:, None] + kk[None, :] * np.log(np.maximum(lam[:, None], EPS)) - gammaln(kk[None, :] + 1.0)
    return np.exp(log_pmf)


def score_matrix(lam: np.ndarray, mu: np.ndarray, rho: float, max_goals: int = 15) -> np.ndarray:
    """
    Matriz de probabilidades de marcador (n, G, G) con correccion Dixon-Coles
    en los marcadores 0-0, 0-1, 1-0 y 1-1.
    """
    lam = np.atleast_1d(as_float(lam))
    mu = np.atleast_1d(as_float(mu))
    n = max(lam.size, mu.size)
    if lam.size == 1:
        lam = np.repeat(lam, n)
    if mu.size == 1:
        mu = np.repeat(mu, n)
    p_h = poisson_pmf(max_goals, lam)
    p_a = poisson_pmf(max_goals, mu)
    P = p_h[:, :, None] * p_a[:, None, :]

    # Correccion DC solo en marcadores bajos.
    tau00 = 1.0 - lam * mu * rho
    tau01 = 1.0 + lam * rho
    tau10 = 1.0 + mu * rho
    tau11 = 1.0 - rho
    P[:, 0, 0] *= np.maximum(tau00, 0.0)
    P[:, 0, 1] *= np.maximum(tau01, 0.0)
    P[:, 1, 0] *= np.maximum(tau10, 0.0)
    P[:, 1, 1] *= np.maximum(tau11, 0.0)
    P = np.clip(P, 0.0, None)
    totals = P.sum(axis=(1, 2), keepdims=True)
    return P / np.maximum(totals, EPS)


def probs_from_score_matrix(P: np.ndarray) -> dict[str, np.ndarray]:
    """Deriva 1X2, O/U 2.5 y DNB de una matriz (n, G, G)."""
    G = P.shape[1]
    idx = np.arange(G)
    home = np.tril(P, -1).sum(axis=(1, 2))
    away = np.triu(P, 1).sum(axis=(1, 2))
    draw = np.trace(P, axis1=1, axis2=2)
    total_goals = idx[:, None] + idx[None, :]
    over = P[:, total_goals >= 3].sum(axis=1)
    under = P[:, total_goals <= 2].sum(axis=1)
    denom = np.maximum(home + away, EPS)
    return {
        "home": home,
        "draw": draw,
        "away": away,
        "over25": over,
        "under25": under,
        "dnb_home": home / denom,
        "dnb_away": away / denom,
    }


# ---------------------------------------------------------------------------
# Liquidacion
# ---------------------------------------------------------------------------
def settle_1x2(selection: str, fthg: int, ftag: int) -> str:
    """Devuelve 'win' o 'loss'. Acepta 'home'/'H'/'1', 'draw'/'D'/'X', 'away'/'A'/'2'."""
    aliases = {
        "home": "H", "h": "H", "1": "H",
        "draw": "D", "d": "D", "x": "D",
        "away": "A", "a": "A", "2": "A",
    }
    sel = aliases.get(str(selection).strip().lower())
    if sel is None:
        raise ValueError(f"Seleccion 1X2 invalida: {selection}")
    if fthg == ftag:
        result = "D"
    elif fthg > ftag:
        result = "H"
    else:
        result = "A"
    return "win" if sel == result else "loss"


def settle_ou25(selection: str, fthg: int, ftag: int) -> str:
    total = int(fthg) + int(ftag)
    if selection == "over":
        return "win" if total >= 3 else "loss"
    if selection == "under":
        return "win" if total <= 2 else "loss"
    raise ValueError(selection)


def settle_dnb(selection: str, fthg: int, ftag: int) -> str:
    if fthg == ftag:
        return "push"
    winner = "home" if fthg > ftag else "away"
    return "win" if selection == winner else "loss"


def profit_from_settlement(odds: float, result: str) -> float:
    if result == "push":
        return 0.0
    if result == "win":
        return float(odds) - 1.0
    return -1.0


def fair_odds(prob: np.ndarray | float) -> np.ndarray:
    return 1.0 / np.maximum(as_float(prob), EPS)


def log_loss(prob: np.ndarray, outcome: np.ndarray) -> np.ndarray:
    """Log-loss por fila; outcome es un vector 0/1 (one-hot ya seleccionado)."""
    p = np.clip(as_float(prob), EPS, 1.0)
    return -np.log(p) * as_float(outcome)


def brier(prob: np.ndarray, outcome: np.ndarray) -> np.ndarray:
    return (as_float(prob) - as_float(outcome)) ** 2
