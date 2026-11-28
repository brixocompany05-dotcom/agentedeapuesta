# -*- coding: utf-8 -*-
"""
EVALUADOR PRE-REGISTRADO DE ASIMETRÍA EN VIVO · CÓRNERS
=======================================================
scripts/eval_inplay_corners.py
Lee datos/snapshots_inplay_settled.jsonl y evalúa 3 hipótesis FIJAS
(pre-registradas antes de acumular muestra; no se ajustan post-hoc):

  H1 (Desesperación → Over): favorito pre-match (1x2.opening.home <= 2.10
      o away <= 2.10) empatando o perdiendo al momento del snapshot.
      Apuesta: OVER a corner_line.inplay.
  H2 (Liquidado → Under): |goals_now.home - goals_now.away| >= 2
      (subgrupo >= 3 también). Apuesta: UNDER a corner_line.inplay.
  H3 (Sobrerreacción → Under): en ventana HT,
      (corner_line.inplay.line - corners_now_total) > 0.55 * corner_line.opening.line.
      Apuesta: UNDER a corner_line.inplay.

Reporte por hipótesis: n, aciertos/pushes/perdidas, Yield%, IC95%, cuota media
y Gate (INSUFICIENTE si n < 200). Sanity sin selección: Over a TODOS vs
Under a TODOS (el yield plano debe rondar el vig de bet365, ~ -5% a -8%).

La liquidación se re-implementa aquí de forma independiente (líneas .5,
enteras y cuartos) y se cruza contra el settlement del capturador JS.

Uso: python scripts/eval_inplay_corners.py
Salida: tablas en consola + scripts/eval_inplay_resultado.json
"""

import sys, os, math, json

RAIZ = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SETTLED = os.path.join(RAIZ, "datos", "snapshots_inplay_settled.jsonl")
FAV_UMBRAL = 2.10
H2_UMBRAL = 2
H3_RATIO = 0.55
GATE_MIN_N = 200

# ----------------------------------------------------------------------------
# Liquidación independiente (cross-check contra el JS)
# ----------------------------------------------------------------------------

def partes_linea(linea):
    f = round((abs(linea) % 0.5) * 100) / 100
    if abs(f - 0.25) < 1e-6:
        b = math.floor(linea * 2) / 2
        return [(b, 0.5), (b + 0.5, 0.5)]
    return [(linea, 1.0)]

def liquidar(total, linea, precio, lado):
    ret, win, push = 0.0, 0.0, 0.0
    for h, w in partes_linea(linea):
        adj = (total - h) if lado == "over" else (h - total)
        if adj > 1e-9:
            ret += w * (precio - 1); win += w
        elif adj < -1e-9:
            ret += w * (-1)
        else:
            push += w
    return round(ret, 4), win, push

def legible(ret, win, push):
    if win >= 1:
        return "ganada"
    if win > 0:
        return "media_ganada" if ret > 1e-9 else ("media_perdida" if ret < -1e-9 else "nula")
    if push >= 1:
        return "nula"
    if push > 0:
        return "media_perdida"
    return "perdida"

# ----------------------------------------------------------------------------
# EVALUADOR
# ----------------------------------------------------------------------------

def evaluar_bloque(nombre, filas, lado):
    """filas: lista de (precio, retorno). Devuelve dict de métricas."""
    n = len(filas)
    rets = [r for _, r in filas]
    cuotas = [p for p, _ in filas]
    ganadas = sum(1 for r in rets if r > 1e-9)
    perdidas = sum(1 for r in rets if r < -1e-9)
    pushes = sum(1 for r in rets if abs(r) <= 1e-9)
    media = (sum(rets) / n) if n else 0.0
    sd = (sum((x - media) ** 2 for x in rets) / (n - 1)) ** 0.5 if n > 1 else 0.0
    ic = 1.96 * sd / math.sqrt(n) if n else 0.0
    gate = "INSUFICIENTE" if n < GATE_MIN_N else "EVALUABLE (pre-registrado, sin decisión automática)"
    return {
        "hipotesis": nombre, "lado": lado, "n": n,
        "ganadas": ganadas, "pushes": pushes, "perdidas": perdidas,
        "yield_pct": round(100 * media, 2), "ic95": round(100 * ic, 2),
        "cuota_media": round(sum(cuotas) / n, 3) if n else None,
        "gate": gate
    }

def main():
    print("=== EVALUADOR PRE-REGISTRADO · ASIMETRÍA EN VIVO EN CÓRNERS ===\n")
    if not os.path.exists(SETTLED):
        print("Sin datos/snapshots_inplay_settled.jsonl todavía: nada que evaluar.")
        return 0
    filas = []
    with open(SETTLED, encoding="utf-8") as f:
        for linea in f:
            if linea.strip():
                try:
                    filas.append(json.loads(linea))
                except json.JSONDecodeError:
                    pass
    print(f"Snapshots liquidados: {len(filas)}")

    # ---- cross-check de liquidación JS vs Python
    mismatch = 0
    chequeados = 0
    for r in filas:
        st = r.get("corner_settlement")
        if not st:
            continue
        chequeados += 1
        ret_py, _, _ = liquidar(st["total_final"], st["line"], st["over_price"], "over")
        if abs(ret_py - st["over"]["retorno"]) > 1e-6:
            mismatch += 1
            print(f"  [!] mismatch over fixture {r.get('fixture_id')}: py={ret_py} js={st['over']['retorno']}")
    print(f"Cross-check liquidación JS vs Python: {chequeados - mismatch}/{chequeados} coinciden\n")

    # ---- construir apuestas por hipótesis (solo filas con precio in-play)
    apostables = []
    for r in filas:
        cl = r.get("corner_line_inplay") or {}
        if not cl or not cl.get("line") or not cl.get("over") or not cl.get("under"):
            continue
        openings = r.get("prematch_opening") or {}
        o1x2 = openings.get("1x2") or {}
        ocl = openings.get("corner_line") or {}
        goals = r.get("goals_now") or {}
        gh, ga = goals.get("home"), goals.get("away")
        corners = r.get("corners_now") or {}
        total_now = (corners.get("home") or 0) + (corners.get("away") or 0)
        total_final = r.get("corner_total_final")
        if total_final is None:
            fc = r.get("final_corners") or {}
            total_final = (fc.get("home") or 0) + (fc.get("away") or 0)
        apostables.append({
            "r": r, "line": cl["line"], "over": cl["over"], "under": cl["under"],
            "p_home": o1x2.get("home"), "p_away": o1x2.get("away"),
            "opening_line": ocl.get("line"),
            "gh": gh, "ga": ga, "total_now": total_now, "total_final": total_final,
            "ventana": r.get("ventana")
        })

    hipotesis = {"H1": [], "H2": [], "H2_ge3": [], "H3": []}
    for a in apostables:
        if a["p_home"] is None or a["p_away"] is None or a["gh"] is None or a["ga"] is None:
            continue
        fav = "home" if a["p_home"] <= FAV_UMBRAL else ("away" if a["p_away"] <= FAV_UMBRAL else None)
        if fav:
            marcador_fav = a["gh"] if fav == "home" else a["ga"]
            marcador_otro = a["ga"] if fav == "home" else a["gh"]
            if marcador_fav <= marcador_otro:  # empatando o perdiendo
                ret, _, _ = liquidar(a["total_final"], a["line"], a["over"], "over")
                hipotesis["H1"].append((a["over"], ret))
        if abs(a["gh"] - a["ga"]) >= H2_UMBRAL:
            ret, _, _ = liquidar(a["total_final"], a["line"], a["under"], "under")
            hipotesis["H2"].append((a["under"], ret))
            if abs(a["gh"] - a["ga"]) >= 3:
                hipotesis["H2_ge3"].append((a["under"], ret))
        if a["ventana"] == "HT" and a["opening_line"] and a["line"] is not None:
            if (a["line"] - a["total_now"]) > H3_RATIO * a["opening_line"]:
                ret, _, _ = liquidar(a["total_final"], a["line"], a["under"], "under")
                hipotesis["H3"].append((a["under"], ret))

    # ---- sanity sin selección
    sanity = {
        "Over_a_todos": [(a["over"], liquidar(a["total_final"], a["line"], a["over"], "over")[0]) for a in apostables],
        "Under_a_todos": [(a["under"], liquidar(a["total_final"], a["line"], a["under"], "under")[0]) for a in apostables],
    }

    orden = [("H1", "H1 Desesperación → Over"), ("H2", "H2 Liquidado → Under"),
             ("H2_ge3", "H2 subgrupo |dif|>=3 → Under"), ("H3", "H3 Sobrerreacción HT → Under")]
    hdr = f"{'hipótesis':<34} | {'n':>4} | {'G/P/Pu':>9} | {'Yield%':>8} | {'IC95':>6} | {'cuota media':>11} | Gate"
    print(hdr)
    print("-" * len(hdr))
    resultados_json = {}
    for clave, nombre in orden:
        m = evaluar_bloque(nombre, hipotesis[clave], "over" if clave == "H1" else "under")
        cuota_txt = f"{m['cuota_media']:>11.3f}" if m["cuota_media"] is not None else f"{'n/d':>11}"
        print(f"{nombre:<34} | {m['n']:>4} | {m['ganadas']}/{m['perdidas']}/{m['pushes']:>2} | {m['yield_pct']:>+8.2f} | ±{m['ic95']:>5.2f} | {cuota_txt} | {m['gate']}")
        resultados_json[clave] = m
    print("-" * len(hdr))

    print("\n--- SANITY SIN SELECCIÓN (yield plano esperado ≈ vig bet365: −5% a −8%) ---")
    for clave, nombre in [("Over_a_todos", "Over a TODOS"), ("Under_a_todos", "Under a TODOS")]:
        m = evaluar_bloque(nombre, sanity[clave], "over" if clave == "Over_a_todos" else "under")
        print(f"  {nombre:<14}: n={m['n']} · Yield={m['yield_pct']:+.2f}% · IC95=±{m['ic95']:.2f} · cuota media={m['cuota_media']}")
        resultados_json[clave] = m

    resumen = {
        "generado_en": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
        "filas_settled": len(filas),
        "cruce_liquidacion": {"chequeados": chequeados, "mismatches": mismatch},
        "hipotesis": resultados_json,
        "pre_registrado": {
            "H1": f"fav(1x2.opening <= {FAV_UMBRAL}) empatando/perdiendo → Over",
            "H2": f"|dif goles| >= {H2_UMBRAL} → Under (subgrupo >= 3)",
            "H3": f"HT y (line_inplay − corners_now) > {H3_RATIO} * line_opening → Under",
            "gate": f"INSUFICIENTE si n < {GATE_MIN_N}"
        }
    }
    ruta = os.path.join(RAIZ, "scripts", "eval_inplay_resultado.json")
    with open(ruta, "w", encoding="utf-8") as f:
        json.dump(resumen, f, ensure_ascii=False, indent=1)
    print(f"\nResumen guardado en {ruta}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
