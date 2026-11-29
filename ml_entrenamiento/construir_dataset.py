from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from statsbombpy import sb

OUTPUT_DIR = Path("ml_entrenamiento/data")
OUTPUT_PATH = OUTPUT_DIR / "dataset_sb.parquet"
SNAPSHOT_MINUTES = [15, 25, 35, 45, 55, 65, 75, 80]
MAX_MATCHES = None  # todos los partidos male disponibles en StatsBomb

_PRIORITY_SUBSTRINGS = (
    "bundesliga",
    "premier league",
    "la liga",
    "serie a",
    "ligue",
    "champions league",
    "europa league",
    "conference league",
    "eredivisie",
    "primeira liga",
    "liga portugal",
    "premier",
)


def _priority_rank(row: pd.Series) -> int:
    name = str(row.get("competition_name", "")).lower()
    if any(p in name for p in _PRIORITY_SUBSTRINGS):
        return 0
    return 1


def _extract_match_snapshots(
    match_id: int, home_team: str, away_team: str, competition: str, season: str
) -> list[dict[str, Any]]:
    try:
        events = sb.events(match_id=match_id)
    except Exception:
        return []

    if events is None or events.empty:
        return []

    events = events.copy()

    period = pd.to_numeric(events["period"], errors="coerce").fillna(1).astype(int).to_numpy()
    minute_c = pd.to_numeric(events["minute"], errors="coerce").fillna(0).astype(float).to_numpy()
    if "second" in events.columns:
        second_c = pd.to_numeric(events["second"], errors="coerce").fillna(0).astype(float).to_numpy()
    else:
        second_c = np.zeros(len(events), dtype=float)
    base = minute_c + second_c / 60.0
    mins = np.where((period == 2) & (base < 45.0), 45.0 + base, base)
    events["_min"] = mins

    team = events["team"].fillna("").astype(str).to_numpy()
    typ = events["type"].fillna("").astype(str).to_numpy()
    is_home = team == home_team

    if "shot_outcome" in events.columns:
        outcome = events["shot_outcome"].fillna("").astype(str).to_numpy()
    else:
        outcome = np.full(len(events), "", dtype=object)

    if "shot_statsbomb_xg" in events.columns:
        xg_raw = pd.to_numeric(events["shot_statsbomb_xg"], errors="coerce").to_numpy(dtype=float)
    else:
        xg_raw = np.full(len(events), np.nan, dtype=float)
    xg_raw = np.where(np.isnan(xg_raw), 0.0, xg_raw)

    loc = events["location"] if "location" in events.columns else pd.Series([None] * len(events))
    xs = np.full(len(events), np.nan, dtype=float)
    ys = np.full(len(events), np.nan, dtype=float)
    for i, v in enumerate(loc):
        if isinstance(v, (list, tuple)) and len(v) >= 2:
            try:
                xs[i] = float(v[0])
                ys[i] = float(v[1])
            except (TypeError, ValueError):
                pass

    is_shot = typ == "Shot"
    is_goal = is_shot & (outcome == "Goal")
    is_sot = is_shot & np.isin(outcome, ["Goal", "Saved"])
    in_box = (xs >= 102.0) & (ys >= 18.0) & (ys <= 62.0)
    is_shot_in_box = is_shot & in_box
    touch_types = np.isin(typ, ["Carry", "Dribble", "Ball Receipt*", "Pass", "Shot", "Interception", "Clearance"])
    is_touch_in_box = touch_types & in_box
    is_opp_half = (typ == "Pass") & (xs >= 60.0)

    if "foul_committed_card" in events.columns:
        card1 = events["foul_committed_card"].fillna("").astype(str).to_numpy()
    else:
        card1 = np.full(len(events), "", dtype=object)
    if "bad_behaviour_card" in events.columns:
        card2 = events["bad_behaviour_card"].fillna("").astype(str).to_numpy()
    else:
        card2 = np.full(len(events), "", dtype=object)
    is_red = np.isin(card1, ["Red Card", "Second Yellow"]) | np.isin(
        card2, ["Red Card", "Second Yellow"]
    )

    xg_val = np.where(is_shot, xg_raw, 0.0)
    xgot = np.where(
        is_sot,
        np.where(outcome == "Goal", np.maximum(xg_raw * 1.15, 0.25), xg_raw * 0.90),
        0.0,
    )

    mins_arr = mins
    final_goals_l = int(np.sum(is_goal & is_home))
    final_goals_v = int(np.sum(is_goal & ~is_home))

    rows: list[dict[str, Any]] = []
    for snap in SNAPSHOT_MINUTES:
        s = float(snap)
        sub = mins_arr <= s
        if not np.any(sub):
            continue
        if float(np.max(mins_arr[sub])) < s - 5.0:
            continue
        w10 = (mins_arr > s - 10.0) & (mins_arr <= s)
        home = is_home & sub
        away = ~is_home & sub
        home_w = is_home & w10
        away_w = ~is_home & w10

        goles_l = int(np.sum(is_goal & home))
        goles_v = int(np.sum(is_goal & away))
        xg_l = float(np.sum(xg_val[home]))
        xg_v = float(np.sum(xg_val[away]))
        xgot_l = float(np.sum(xgot[home]))
        xgot_v = float(np.sum(xgot[away]))
        tiros_l = int(np.sum(is_shot & home))
        tiros_v = int(np.sum(is_shot & away))
        sot_l = int(np.sum(is_sot & home))
        sot_v = int(np.sum(is_sot & away))
        box_l = int(np.sum(is_shot_in_box & home))
        box_v = int(np.sum(is_shot_in_box & away))
        bt_l = int(np.sum(is_touch_in_box & home))
        bt_v = int(np.sum(is_touch_in_box & away))
        opp_l = int(np.sum(is_opp_half & home))
        opp_v = int(np.sum(is_opp_half & away))
        rojas_l = int(np.sum(is_red & home))
        rojas_v = int(np.sum(is_red & away))
        xg10_l = float(np.sum(xg_val[home_w]))
        xg10_v = float(np.sum(xg_val[away_w]))
        box10_l = int(np.sum(is_shot_in_box & home_w))
        box10_v = int(np.sum(is_shot_in_box & away_w))

        goles_rest = max(0, (final_goals_l + final_goals_v) - (goles_l + goles_v))
        target_gol = 1 if goles_rest >= 1 else 0
        if final_goals_l > final_goals_v:
            target_res = 0
        elif final_goals_l == final_goals_v:
            target_res = 1
        else:
            target_res = 2

        rows.append(
            {
                "match_id": int(match_id),
                "competition": competition,
                "season": season,
                "minuto": int(snap),
                "goles_l": goles_l,
                "goles_v": goles_v,
                "diff_goles": goles_l - goles_v,
                "rojas_l": rojas_l,
                "rojas_v": rojas_v,
                "diff_rojas": rojas_l - rojas_v,
                "xg_l": round(xg_l, 4),
                "xg_v": round(xg_v, 4),
                "diff_xg": round(xg_l - xg_v, 4),
                "xgot_l": round(xgot_l, 4),
                "xgot_v": round(xgot_v, 4),
                "tiros_l": tiros_l,
                "tiros_v": tiros_v,
                "sot_l": sot_l,
                "sot_v": sot_v,
                "box_shots_l": box_l,
                "box_shots_v": box_v,
                "box_touches_l": bt_l,
                "box_touches_v": bt_v,
                "opp_pass_l": opp_l,
                "opp_pass_v": opp_v,
                "xg_10m_l": round(xg10_l, 4),
                "xg_10m_v": round(xg10_v, 4),
                "box_10m_l": box10_l,
                "box_10m_v": box10_v,
                "final_goals_l": final_goals_l,
                "final_goals_v": final_goals_v,
                "goles_restantes": goles_rest,
                "target_gol_mas": target_gol,
                "target_resultado": target_res,
            }
        )
    return rows


def main() -> None:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    comps = sb.competitions()
    comps = comps[comps["competition_gender"] == "male"].copy()
    comps["_pr"] = comps.apply(_priority_rank, axis=1)
    comps = comps.sort_values(["_pr", "competition_id", "season_id"]).drop(columns=["_pr"]).reset_index(drop=True)

    jobs: list[tuple[int, str, str, str, str]] = []
    for _, comp in comps.iterrows():
        if MAX_MATCHES is not None and len(jobs) >= MAX_MATCHES:
            break
        comp_id = int(comp["competition_id"])
        season_id = int(comp["season_id"])
        comp_name = str(comp.get("competition_name", ""))
        season_name = str(comp.get("season_name", ""))
        try:
            matches = sb.matches(competition_id=comp_id, season_id=season_id)
        except Exception:
            continue
        if matches is None or matches.empty:
            continue
        for _, m in matches.iterrows():
            if MAX_MATCHES is not None and len(jobs) >= MAX_MATCHES:
                break
            jobs.append(
                (int(m["match_id"]), str(m.get("home_team", "")), str(m.get("away_team", "")), comp_name, season_name)
            )

    print(f"Partidos objetivo: {len(jobs)} (MAX_MATCHES={MAX_MATCHES})", flush=True)
    all_rows: list[dict[str, Any]] = []
    processed = 0
    total = len(jobs)
    with ThreadPoolExecutor(max_workers=8) as ex:
        futs = {
            ex.submit(_extract_match_snapshots, mid, home, away, cn, sn): mid
            for (mid, home, away, cn, sn) in jobs
        }
        for fut in as_completed(futs):
            try:
                snap = fut.result() or []
            except Exception:
                snap = []
            if snap:
                all_rows.extend(snap)
                processed += 1
            done = processed + 0
            # progreso cada 25 partidos procesados (con filas)
            if processed % 25 == 0 and processed > 0:
                print(f"[{processed}/{total}] filas={len(all_rows)}", flush=True)

    if not all_rows:
        raise RuntimeError("No se extrajeron snapshots de StatsBomb.")

    df = pd.DataFrame(all_rows)
    df.to_parquet(OUTPUT_PATH, index=False)
    print(f"Partidos procesados: {processed}")
    print(f"Filas totales guardadas: {len(df)} en {OUTPUT_PATH}")
    print(f"Tasa base de +1 gol restante: {df['target_gol_mas'].mean():.4f}", flush=True)


if __name__ == "__main__":
    main()
