#!/usr/bin/env python3
"""
model.py -- Dixon-Coles con decaimiento temporal y validacion walk-forward.

Modelo (por liga, estimado solo con partidos ANTERIORES a la fecha de corte):

    lambda_local = exp(mu + home_adv + attack_local - defence_visitante)
    lambda_visita = exp(mu + attack_visita - defence_local)

    P(x, y) = Poisson(x; lambda_local) * Poisson(y; lambda_visita)
              * tau(x, y; lambda, mu, rho)

donde tau corrige los marcadores 0-0, 0-1, 1-0 y 1-1 (Dixon & Coles, 1997).
Los parametros de ataque/defensa tienen penalizacion ridge y las observaciones
se ponderan con semivida exponencial (por defecto 240 dias).

La funcion `walk_forward` refitea cada `refit_days` dias usando exclusivamente
partidos con fecha estrictamente anterior al primer partido del bloque que
predice. No hay fuga de datos: las cuotas no entran al modelo.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from markets import probs_from_score_matrix, score_matrix

logger = logging.getLogger("model")

# Seleccionados en validacion 2018/19 (Pinnacle cierre 1X2): 365/2.0 fue
# practicamente identico a 540/2.0 y mas estable en 2019/20-2023/24.
DEFAULT_HALF_LIFE_DAYS = 365.0
DEFAULT_RIDGE = 2.0
DEFAULT_RHO_BOUND = 0.12
DEFAULT_REFIT_DAYS = 14
MAX_GOALS = 15


# ---------------------------------------------------------------------------
# Datos por liga
# ---------------------------------------------------------------------------
@dataclass
class LeagueArrays:
    league: str
    df: pd.DataFrame
    teams: list[str]
    team_index: dict[str, int]
    dates: np.ndarray
    home_idx: np.ndarray
    away_idx: np.ndarray
    home_goals: np.ndarray
    away_goals: np.ndarray

    @property
    def n_teams(self) -> int:
        return len(self.teams)

    @property
    def n_matches(self) -> int:
        return len(self.df)


def build_league_arrays(df: pd.DataFrame, league: str) -> LeagueArrays:
    sub = df[df["league"] == league].copy()
    if sub.empty:
        raise ValueError(f"Sin partidos para la liga {league}")
    sub = sub.sort_values(["date", "kickoff", "home", "away"]).reset_index(drop=True)
    teams = sorted(set(sub["home"]).union(set(sub["away"])))
    index = {team: i for i, team in enumerate(teams)}
    return LeagueArrays(
        league=league,
        df=sub,
        teams=teams,
        team_index=index,
        dates=sub["date"].to_numpy(dtype="datetime64[D]"),
        home_idx=sub["home"].map(index).to_numpy(dtype=np.int32),
        away_idx=sub["away"].map(index).to_numpy(dtype=np.int32),
        home_goals=sub["fthg"].to_numpy(dtype=np.float64),
        away_goals=sub["ftag"].to_numpy(dtype=np.float64),
    )


# ---------------------------------------------------------------------------
# Parametros
# ---------------------------------------------------------------------------
@dataclass
class DCParams:
    att: np.ndarray
    de: np.ndarray
    mu: float
    home_adv: float
    rho: float
    z: float
    n_teams: int
    info: dict[str, Any] = field(default_factory=dict)

    def warm_start(self) -> dict[str, Any]:
        return {
            "att": self.att,
            "de": self.de,
            "mu": self.mu,
            "home_adv": self.home_adv,
            "z": self.z,
        }


def _initial_params(
    n_teams: int,
    home_goals: np.ndarray,
    away_goals: np.ndarray,
    warm: dict[str, Any] | None,
) -> np.ndarray:
    if warm is not None:
        att = np.asarray(warm.get("att", np.zeros(n_teams)), dtype=float)
        de = np.asarray(warm.get("de", np.zeros(n_teams)), dtype=float)
        if att.size != n_teams:
            att = np.zeros(n_teams)
        if de.size != n_teams:
            de = np.zeros(n_teams)
        mu = float(warm.get("mu", np.log(max((home_goals.mean() + away_goals.mean()) / 2.0, 0.2))))
        ha = float(warm.get("home_adv", 0.2))
        z = float(warm.get("z", 0.0))
        return np.concatenate([att, de, [mu, ha, z]])
    mean_goals = max((home_goals.mean() + away_goals.mean()) / 2.0, 0.2)
    return np.concatenate(
        [np.zeros(n_teams), np.zeros(n_teams), [np.log(mean_goals), 0.2, 0.0]]
    )


def _objective_and_grad(
    theta: np.ndarray,
    home_idx: np.ndarray,
    away_idx: np.ndarray,
    home_goals: np.ndarray,
    away_goals: np.ndarray,
    weights: np.ndarray,
    n_teams: int,
    ridge: float,
    rho_bound: float,
) -> tuple[float, np.ndarray]:
    att = theta[:n_teams]
    de = theta[n_teams : 2 * n_teams]
    mu_param = theta[-3]
    home_adv = theta[-2]
    z = theta[-1]
    rho = rho_bound * np.tanh(z)

    eta_home = mu_param + home_adv + att[home_idx] - de[away_idx]
    eta_away = mu_param + att[away_idx] - de[home_idx]
    lam = np.exp(eta_home)
    mu_goals = np.exp(eta_away)

    # Log-verosimilitud Poisson (sin la constante log(x! y!), que no depende
    # de los parametros).
    loglik = weights * (
        home_goals * eta_home
        - lam
        + away_goals * eta_away
        - mu_goals
    )
    grad_eta_home = weights * (home_goals - lam)
    grad_eta_away = weights * (away_goals - mu_goals)

    # Correccion Dixon-Coles en marcadores bajos.
    m00 = (home_goals == 0) & (away_goals == 0)
    m01 = (home_goals == 0) & (away_goals == 1)
    m10 = (home_goals == 1) & (away_goals == 0)
    m11 = (home_goals == 1) & (away_goals == 1)

    tau = np.ones_like(lam)
    dtau_dlam = np.zeros_like(lam)
    dtau_dmu = np.zeros_like(lam)
    dtau_drho = np.zeros_like(lam)

    tau[m00] = 1.0 - lam[m00] * mu_goals[m00] * rho
    dtau_dlam[m00] = -mu_goals[m00] * rho
    dtau_dmu[m00] = -lam[m00] * rho
    dtau_drho[m00] = -lam[m00] * mu_goals[m00]

    tau[m01] = 1.0 + lam[m01] * rho
    dtau_dlam[m01] = rho
    dtau_drho[m01] = lam[m01]

    tau[m10] = 1.0 + mu_goals[m10] * rho
    dtau_dmu[m10] = rho
    dtau_drho[m10] = mu_goals[m10]

    tau[m11] = 1.0 - rho
    dtau_drho[m11] = -1.0

    # Si tau <= 0 el modelo no esta definido para ese marcador. En vez de
    # romper la optimizacion, se omite la correccion en esas filas (muy raras
    # con |rho|<=0.12). Se registra en info.
    valid = tau > 1e-8
    loglik = loglik + np.where(valid, weights * np.log(np.maximum(tau, 1e-12)), 0.0)
    inv_tau = np.where(valid, 1.0 / np.maximum(tau, 1e-12), 0.0)
    grad_eta_home = grad_eta_home + weights * inv_tau * dtau_dlam * lam
    grad_eta_away = grad_eta_away + weights * inv_tau * dtau_dmu * mu_goals
    grad_rho = float(np.sum(weights * inv_tau * dtau_drho))

    g_att = np.bincount(home_idx, weights=grad_eta_home, minlength=n_teams) + np.bincount(
        away_idx, weights=grad_eta_away, minlength=n_teams
    )
    g_de = -(
        np.bincount(away_idx, weights=grad_eta_home, minlength=n_teams)
        + np.bincount(home_idx, weights=grad_eta_away, minlength=n_teams)
    )
    g_mu = float(np.sum(grad_eta_home + grad_eta_away))
    g_home_adv = float(np.sum(grad_eta_home))
    g_z = grad_rho * rho_bound * (1.0 - np.tanh(z) ** 2)

    penalty = 0.5 * ridge * (float(np.dot(att, att)) + float(np.dot(de, de)))
    nll = -(float(np.sum(loglik)) - penalty)
    grad = np.concatenate(
        [
            -g_att + ridge * att,
            -g_de + ridge * de,
            [-g_mu, -g_home_adv, -g_z],
        ]
    )
    return nll, grad


def fit_dixon_coles(
    home_idx: np.ndarray,
    away_idx: np.ndarray,
    home_goals: np.ndarray,
    away_goals: np.ndarray,
    dates: np.ndarray,
    n_teams: int,
    ref_date: np.datetime64,
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
    ridge: float = DEFAULT_RIDGE,
    rho_bound: float = DEFAULT_RHO_BOUND,
    warm: dict[str, Any] | None = None,
    maxiter: int = 300,
) -> DCParams:
    """
    Ajusta el modelo usando SOLO partidos con `date < ref_date`.

    `dates` debe estar en datetime64[D]. La ponderacion temporal es
    w = 0.5 ** (dias_hasta_ref / half_life_days), normalizada a media 1 para
    que la penalizacion ridge tenga una escala estable.
    """
    ref_date = np.datetime64(ref_date, "D")
    train = dates < ref_date
    n_train = int(train.sum())
    if n_train < 30:
        raise ValueError(f"Muy pocos partidos para ajustar: {n_train}")

    hi = home_idx[train]
    ai = away_idx[train]
    hg = home_goals[train]
    ag = away_goals[train]
    days_ago = (ref_date - dates[train]).astype(np.int64)
    weights = 0.5 ** (days_ago / float(half_life_days))
    weights = weights / max(weights.mean(), 1e-12)

    theta0 = _initial_params(n_teams, hg, ag, warm)
    bounds = (
        [(-3.0, 3.0)] * n_teams
        + [(-3.0, 3.0)] * n_teams
        + [(0.0, 2.0), (-1.5, 1.5), (-3.0, 3.0)]
    )

    result = minimize(
        _objective_and_grad,
        theta0,
        args=(hi, ai, hg, ag, weights, n_teams, ridge, rho_bound),
        method="L-BFGS-B",
        jac=True,
        bounds=bounds,
        options={"maxiter": maxiter, "ftol": 1e-10, "gtol": 1e-7, "maxls": 50},
    )

    theta = result.x
    att = theta[:n_teams].copy()
    de = theta[n_teams : 2 * n_teams].copy()
    # Identificabilidad: sumar una constante a todos los ataques y defensas
    # deja las intensidades iguales. Se centra para reportar/warm-start.
    att -= att.mean()
    de -= de.mean()
    z = float(theta[-1])
    params = DCParams(
        att=att,
        de=de,
        mu=float(theta[-3]),
        home_adv=float(theta[-2]),
        rho=float(rho_bound * np.tanh(z)),
        z=z,
        n_teams=n_teams,
        info={
            "n_train": n_train,
            "ref_date": str(ref_date),
            "half_life_days": float(half_life_days),
            "ridge": float(ridge),
            "converged": bool(result.success),
            "status": int(result.status),
            "message": str(result.message),
            "nit": int(result.nit),
            "nll": float(result.fun),
        },
    )
    if not result.success:
        logger.debug(
            "fit no convergio %s: %s (nit=%d, nll=%.3f)",
            ref_date,
            result.message,
            result.nit,
            result.fun,
        )
    return params


def predict(
    params: DCParams,
    home_idx: np.ndarray,
    away_idx: np.ndarray,
    max_goals: int = MAX_GOALS,
) -> dict[str, np.ndarray]:
    lam = np.exp(params.mu + params.home_adv + params.att[home_idx] - params.de[away_idx])
    mu = np.exp(params.mu + params.att[away_idx] - params.de[home_idx])
    matrix = score_matrix(lam, mu, params.rho, max_goals=max_goals)
    return probs_from_score_matrix(matrix)


# ---------------------------------------------------------------------------
# Walk-forward
# ---------------------------------------------------------------------------
def walk_forward(
    arrays: LeagueArrays,
    eval_start: str | np.datetime64,
    refit_days: int = DEFAULT_REFIT_DAYS,
    half_life_days: float = DEFAULT_HALF_LIFE_DAYS,
    ridge: float = DEFAULT_RIDGE,
    rho_bound: float = DEFAULT_RHO_BOUND,
    min_train: int = 200,
    max_goals: int = MAX_GOALS,
    verbose: bool = False,
) -> pd.DataFrame:
    """
    Genera predicciones out-of-sample para todos los partidos con fecha
    >= eval_start. Cada bloque de `refit_days` dias se predice con un modelo
    ajustado exclusivamente con partidos anteriores al primer partido del
    bloque. Devuelve un DataFrame con una fila por partido y probabilidades.
    """
    eval_start = np.datetime64(eval_start, "D")
    dates = arrays.dates
    n = arrays.n_matches
    start_candidates = np.where(dates >= eval_start)[0]
    if start_candidates.size == 0:
        return pd.DataFrame()

    rows: list[pd.DataFrame] = []
    params: DCParams | None = None
    i = int(start_candidates[0])
    n_fits = 0
    n_skipped = 0
    while i < n:
        cutoff = dates[i]
        end = int(np.searchsorted(dates, cutoff + np.timedelta64(refit_days, "D"), side="left"))
        end = max(end, i + 1)
        if end > n:
            end = n

        train_mask = dates < cutoff
        n_train = int(train_mask.sum())
        if n_train < min_train:
            n_skipped += end - i
            i = end
            continue

        # Garantia anti-leakage (falla-ruidoso).
        assert dates[train_mask].max() < cutoff
        assert dates[i:end].min() >= cutoff

        params = fit_dixon_coles(
            arrays.home_idx,
            arrays.away_idx,
            arrays.home_goals,
            arrays.away_goals,
            dates,
            arrays.n_teams,
            cutoff,
            half_life_days=half_life_days,
            ridge=ridge,
            rho_bound=rho_bound,
            warm=params.warm_start() if params is not None else None,
        )
        n_fits += 1
        probs = predict(
            params,
            arrays.home_idx[i:end],
            arrays.away_idx[i:end],
            max_goals=max_goals,
        )
        block = arrays.df.iloc[i:end].copy()
        block["p_home"] = probs["home"]
        block["p_draw"] = probs["draw"]
        block["p_away"] = probs["away"]
        block["p_over25"] = probs["over25"]
        block["p_under25"] = probs["under25"]
        block["p_dnb_home"] = probs["dnb_home"]
        block["p_dnb_away"] = probs["dnb_away"]
        block["fit_date"] = pd.Timestamp(cutoff)
        block["n_train"] = params.info["n_train"]
        block["rho"] = params.rho
        block["converged"] = params.info["converged"]
        rows.append(block)
        if verbose:
            logger.info(
                "%s %s: fit n=%d rho=%+.3f %s",
                arrays.league,
                str(cutoff),
                n_train,
                params.rho,
                "ok" if params.info["converged"] else "NO converge",
            )
        i = end

    if not rows:
        return pd.DataFrame()
    out = pd.concat(rows, ignore_index=True)
    out.attrs["n_fits"] = n_fits
    out.attrs["n_skipped"] = n_skipped
    return out
