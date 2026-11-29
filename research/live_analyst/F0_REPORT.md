# F0 — Reporte de implementación y verificación

**Fecha:** 2026-11-29 (America/Lima)  
**Alcance:** solo F0, dentro de `research/live_analyst/`. No se tocó producción.

## 1. Sonda M3 — resultado real

Comando:

```bash
node research/live_analyst/probe_m3.js --max 3
```

Resultado:

- Fixtures recibidos: **228** (3 páginas de 5Dollar).
- Live detectados: **17**.
- Partidos inspeccionados: **3** live:
  - Borussia Dortmund vs Bayer Leverkusen.
  - Arezzo vs Pisa.
  - NEC vs FC Twente.
- Bet365 estaba presente en ambos (`bookmakers[].slug = bet365`).
- Claves reales de Bet365 en `/odds`: `1x2`, `asian_handicap`, `goal_line`, `corner_line`, `corner_asian`, `card_line`, `card_asian`, `asian_handicap_half`, `goal_line_half`, `corner_line_half`, `btts`, `goal_line_fixed`.
- **No aparecieron** claves ni valores de `team_totals`, `team_goal_line` ni `next_goal`.
- `m3_supported: false`, `m3_conclusive: true`.

**Decisión F0:** el MVP sale con **M1 + M2**; **M3 queda desactivado** y solo se registrará en `model_predictions` cuando se implemente la capa de modelo. No se inventa cuota ni se sustituye por 1X2.

Resultado crudo: `data/probe_m3_result.json` (gitignored).

## 2. Colector — corrida real `--once`

Comando:

```bash
node research/live_analyst/collector.js --once
```

Resumen:

```json
{
  "mode": "hot",
  "dry_run": true,
  "active_matches": 2,
  "snapshots_written": 2,
  "markets_written": 2,
  "db_counts": {
    "matches": 2,
    "snapshots": 2,
    "markets": 2,
    "predictions": 0,
    "alerts": 0,
    "runs": 3
  },
  "five_dollar_calls": 5,
  "errors": 0,
  "duration_ms": 6616
}
```

Partidos capturados:

| match_id | Liga | Partido | Período | Calidad | M1 | M2 | M3 |
|---|---|---|---|---|---|---:|---:|---:|
| 401841333 | bra.1 | Coritiba vs Flamengo | 2H 62' | complete | 1 | 0 | 0 |
| 401841332 | bra.1 | Vitoria vs Santos | 2H 65' | complete | 1 | 0 | 0 |

Mercados escritos (Bet365):

| Partido | Mercado | Línea | Cuota | Implícita |
|---|---|---:|---:|---:|
| Coritiba vs Flamengo | `OVER_CURRENT_PLUS_0_5` | 2.5 | 1.444 | 69.25% |
| Vitoria vs Santos | `OVER_CURRENT_PLUS_0_5` | 3.5 | 1.571 | 63.65% |

Notas de esta corrida:

- **M1 funcionó** con línea exacta `total_actual + 0.5` y cuota Bet365.
- **M2 no se escribió** porque los dos partidos elegibles ya estaban en 2H con goles; M2 solo aplica a 0-0 entre 20' y 32'. No es una conclusión de cobertura: el extractor exige `goal_line_half.inplay.line === 0.5` y se validará en F1 con partidos 0-0.
- **M3 no se escribió** por la sonda negativa.
- `delta_quality: missing` en esta primera foto (no había baseline de 8–12 min). La segunda corrida, 10 minutos después, calcula exactos/escalados.
- `LA_DRY_RUN=1` por defecto: **no se envió nada a Telegram**.

## 3. Tests

Comando:

```bash
node --test --experimental-test-isolation=none \
  research/live_analyst/tests/metrics.test.js \
  research/live_analyst/tests/settlement.test.js \
  research/live_analyst/tests/db.test.js \
  research/live_analyst/tests/market.test.js
```

Resultado: **23/23 pass, 0 fail**.

Cubren:

- idempotencia de snapshots y mercados (mismo `match_id/period/minute`);
- rollback transaccional;
- deltas exact (10 min), scaled (8 min), missing y nunca cruce 1H→2H;
- presión por z-scores y nulabilidad;
- liquidación M1/M2/M3, void por abandono y por `ft90` no reconstruible;
- extracción de M1 exacta, M2 solo con línea 0.5, M3 nunca inventado;
- selección de Bet365 y no Pinnacle;
- matching de fixture live.

## 4. Archivos F0

```text
research/live_analyst/
  MVP_DESIGN.md
  F0_REPORT.md
  schema.sql
  db.js
  collector.js
  five_dollar_raw.js
  metrics.js
  settlement.js
  probe_m3.js
  tests/
    metrics.test.js
    settlement.test.js
    db.test.js
    market.test.js
  data/                 # gitignored: SQLite, probe result
```

## 5. Aislamiento

- DB local: `research/live_analyst/data/live_analyst.sqlite`.
- No se escribió en `base_datos_quant.sqlite` ni en tablas de producción.
- No se importó `ia/recolector_ml.js` ni `base_datos_quant.js`.
- No se modificaron `centinela_quant.js`, `package.json`, `render.yaml`, workflows, crons ni tests existentes.
- `research/live_analyst/data/` está en `.gitignore`.
- `LA_ENABLED=0` funciona como kill switch; `LA_DRY_RUN=1` es el default.
