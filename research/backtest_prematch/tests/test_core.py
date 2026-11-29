"""Tests unitarios del backtest pre-partido (aislados del resto del repo).

Ejecutar:
    cd research/backtest_prematch
    python -m unittest discover -s tests -v
"""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import evaluate  # noqa: E402
import markets  # noqa: E402
import model  # noqa: E402
from markets import (  # noqa: E402
    devig_multiplicative,
    devig_shin,
    dnb_fair_from_1x2_probs,
    dnb_odds_from_1x2,
    score_matrix,
)


class TestDevig(unittest.TestCase):
    def test_multiplicative_sums_one(self):
        odds = np.array([2.10, 3.40, 3.80])
        p = devig_multiplicative(odds)
        self.assertAlmostEqual(float(p.sum()), 1.0, places=12)
        self.assertTrue((p > 0).all())

    def test_multiplicative_two_way(self):
        p = devig_multiplicative([1.90, 2.05])
        self.assertAlmostEqual(float(p.sum()), 1.0, places=12)
        self.assertGreater(p[0], p[1])

    def test_shin_sums_one_and_z_reasonable(self):
        odds = np.array([2.10, 3.40, 3.80])
        p, z = devig_shin(odds)
        self.assertAlmostEqual(float(p.sum()), 1.0, places=9)
        self.assertGreaterEqual(z, 0.0)
        self.assertLess(z, 0.5)
        # Con margen positivo, Shin suele asignar mas probabilidad al favorito
        # que el multiplicativo.
        self.assertGreaterEqual(p[0], devig_multiplicative(odds)[0] - 1e-9)

    def test_shin_invalid_odds_returns_nan(self):
        out = markets.devig([np.nan, 2.0, 3.0], method="shin")
        self.assertTrue(np.isnan(out).all())


class TestDNB(unittest.TestCase):
    def test_reconstruction_preserves_booksum(self):
        oh, od, oa = 1.80, 3.60, 4.50
        dh, da = dnb_odds_from_1x2(oh, od, oa)
        booksum_1x2 = 1 / oh + 1 / od + 1 / oa
        booksum_dnb = 1 / dh + 1 / da
        self.assertAlmostEqual(booksum_dnb, booksum_1x2, places=10)
        self.assertGreater(dh, 1.0)
        self.assertGreater(da, 1.0)

    def test_fair_dnb_conditional_probabilities(self):
        ph, pd_, pa = 0.50, 0.25, 0.25
        qh, qa = dnb_fair_from_1x2_probs(ph, pd_, pa)
        self.assertAlmostEqual(float(qh), 2 / 3, places=10)
        self.assertAlmostEqual(float(qa), 1 / 3, places=10)
        self.assertAlmostEqual(float(qh + qa), 1.0, places=10)


class TestModelMath(unittest.TestCase):
    def test_score_matrix_sums_one(self):
        lam = np.array([1.6, 0.8, 2.5])
        mu = np.array([1.1, 1.3, 0.7])
        P = score_matrix(lam, mu, rho=-0.05, max_goals=15)
        self.assertEqual(P.shape, (3, 16, 16))
        np.testing.assert_allclose(P.sum(axis=(1, 2)), 1.0, rtol=1e-10)
        self.assertTrue((P >= 0).all())

    def test_market_probs_sum_one(self):
        lam = np.array([1.6, 0.8])
        mu = np.array([1.1, 1.3])
        probs = markets.probs_from_score_matrix(score_matrix(lam, mu, rho=-0.04))
        for key in ["home", "draw", "away"]:
            self.assertEqual(probs[key].shape, (2,))
        np.testing.assert_allclose(probs["home"] + probs["draw"] + probs["away"], 1.0, rtol=1e-10)
        np.testing.assert_allclose(probs["over25"] + probs["under25"], 1.0, rtol=1e-10)
        np.testing.assert_allclose(probs["dnb_home"] + probs["dnb_away"], 1.0, rtol=1e-10)

    def test_dc_correction_changes_low_scores(self):
        P0 = score_matrix([1.4], [1.2], rho=0.0)[0]
        P1 = score_matrix([1.4], [1.2], rho=-0.08)[0]
        self.assertNotAlmostEqual(float(P0[0, 0]), float(P1[0, 0]), places=8)

    def test_gradient_matches_finite_differences(self):
        rng = np.random.default_rng(7)
        n_teams = 4
        n_matches = 60
        hi = rng.integers(0, n_teams, size=n_matches)
        ai = rng.integers(0, n_teams, size=n_matches)
        # Evita equipos contra si mismos.
        ai = np.where(hi == ai, (ai + 1) % n_teams, ai)
        hg = rng.poisson(1.4, size=n_matches).astype(float)
        ag = rng.poisson(1.1, size=n_matches).astype(float)
        w = np.linspace(1.0, 0.2, n_matches)
        theta = np.concatenate(
            [
                rng.normal(0, 0.2, size=n_teams),
                rng.normal(0, 0.2, size=n_teams),
                [0.15, 0.20, -0.1],
            ]
        )
        args = (hi, ai, hg, ag, w, n_teams, 2.0, model.DEFAULT_RHO_BOUND)
        _, grad = model._objective_and_grad(theta, *args)
        eps = 1e-6
        for i in range(theta.size):
            t_plus = theta.copy()
            t_minus = theta.copy()
            t_plus[i] += eps
            t_minus[i] -= eps
            f_plus, _ = model._objective_and_grad(t_plus, *args)
            f_minus, _ = model._objective_and_grad(t_minus, *args)
            numeric = (f_plus - f_minus) / (2 * eps)
            self.assertLess(
                abs(numeric - grad[i]),
                5e-3 * (1.0 + abs(numeric)),
                msg=f"parametro {i}: analitico={grad[i]:.6f} numerico={numeric:.6f}",
            )


class TestEvaluationMath(unittest.TestCase):
    def test_settlement_1x2(self):
        self.assertEqual(markets.settle_1x2("home", 2, 0), "win")
        self.assertEqual(markets.settle_1x2("draw", 1, 1), "win")
        self.assertEqual(markets.settle_1x2("away", 2, 0), "loss")

    def test_settlement_ou25(self):
        self.assertEqual(markets.settle_ou25("over", 2, 1), "win")
        self.assertEqual(markets.settle_ou25("under", 2, 1), "loss")
        self.assertEqual(markets.settle_ou25("under", 1, 1), "win")

    def test_settlement_dnb_push(self):
        self.assertEqual(markets.settle_dnb("home", 1, 1), "push")
        self.assertEqual(markets.settle_dnb("away", 1, 1), "push")
        self.assertEqual(markets.settle_dnb("home", 2, 0), "win")
        self.assertEqual(markets.settle_dnb("away", 2, 0), "loss")

    def test_market_outcome_alignment(self):
        base = pd.DataFrame(
            {
                "fthg": [2, 1, 0],
                "ftag": [0, 1, 3],
            }
        )
        out, push = evaluate._market_outcome(base, "1X2")
        np.testing.assert_array_equal(out, [[1, 0, 0], [0, 1, 0], [0, 0, 1]])
        self.assertFalse(push.any())

        out, push = evaluate._market_outcome(base, "OU25")
        np.testing.assert_array_equal(out, [[0, 1], [0, 1], [1, 0]])
        self.assertFalse(push.any())

        out, push = evaluate._market_outcome(base, "DNB")
        self.assertTrue(np.isnan(out[1]).all())
        self.assertTrue(push[1].all())
        self.assertEqual(out[0, 0], 1.0)
        self.assertEqual(out[2, 1], 1.0)

    def test_build_bets_clv_uses_fair_odds(self):
        long = pd.DataFrame(
            {
                "match_id": [0, 0],
                "league": ["E0", "E0"],
                "season": ["2024/25", "2024/25"],
                "date": pd.to_datetime(["2024-08-01", "2024-08-01"]),
                "home": ["A", "A"],
                "away": ["B", "B"],
                "fthg": [2, 2],
                "ftag": [0, 0],
                "selection": ["home", "away"],
                "p": [0.60, 0.40],
                "open_odds": [2.00, 2.50],
                "open_fair": [0.55, 0.45],
                "close_odds": [1.80, 3.00],
                "close_fair": [0.58, 0.42],
                "outcome": [1.0, 0.0],
                "push": [False, False],
                "market": ["1X2", "1X2"],
                "book": ["b365", "b365"],
                "period": ["discovery", "discovery"],
            }
        )
        bets = evaluate.build_bets(long, ev_threshold=0.05)
        self.assertEqual(len(bets), 1)
        self.assertEqual(bets.iloc[0]["selection"], "home")
        # CLV economico = cuota_apertura * prob_cierre - 1 = 2.0*0.58-1 = 0.16
        self.assertAlmostEqual(float(bets.iloc[0]["clv_pct"]), 0.16, places=10)
        # CLV de linea = p_cierre/p_apertura - 1 = 0.58/0.55-1
        self.assertAlmostEqual(
            float(bets.iloc[0]["line_clv_pct"]), 0.58 / 0.55 - 1.0, places=10
        )


class TestWalkForward(unittest.TestCase):
    def _synthetic_df(self) -> pd.DataFrame:
        rng = np.random.default_rng(11)
        teams = ["A", "B", "C", "D"]
        start = pd.Timestamp("2022-08-01")
        rows = []
        for i in range(120):
            home = teams[i % 4]
            away = teams[(i + 1 + (i // 4) % 3) % 4]
            if home == away:
                away = teams[(teams.index(away) + 1) % 4]
            rows.append(
                {
                    "league": "TEST",
                    "season": "2022/23",
                    "date": start + pd.Timedelta(days=3 * i),
                    "kickoff": "12:00",
                    "home": home,
                    "away": away,
                    "fthg": int(rng.poisson(1.4)),
                    "ftag": int(rng.poisson(1.1)),
                }
            )
        return pd.DataFrame(rows)

    def test_no_leakage_and_predictions(self):
        df = self._synthetic_df()
        arr = model.build_league_arrays(df, "TEST")
        pred = model.walk_forward(
            arr,
            eval_start="2022-11-01",
            refit_days=21,
            min_train=20,
            half_life_days=365,
            ridge=1.0,
        )
        self.assertGreater(len(pred), 0)
        self.assertTrue((pred["date"] >= pred["fit_date"]).all())
        self.assertTrue((pred["n_train"] >= 20).all())
        # Cada bloque debe tener un unico fit_date.
        self.assertEqual(pred.groupby("fit_date").size().sum(), len(pred))
        # Probabilidades validas.
        for col in ["p_home", "p_draw", "p_away", "p_over25", "p_dnb_home"]:
            self.assertTrue(pred[col].between(0, 1).all())


if __name__ == "__main__":
    unittest.main()
