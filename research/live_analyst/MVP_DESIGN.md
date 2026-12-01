# MVP — Analista de Eventos en Vivo (Paper)

**Estado:** diseño únicamente. No implementa nada, no toca producción, no crea rutas, crons, tablas ni credenciales del sistema actual.

**Objetivo:** emitir alertas claras y auditables para 3 mercados de goles/presión en vivo, desde el primer día, en modo PAPER; acumular un track record de 300–500 alerts y habilitar dinero real solo si se superan los gates de calibración y ROI definidos acá.

**No es:** un bot de 1X2, un cazador de cuotas, un arbitrajista, un sistema de apuestas automáticas ni una promesa de rentabilidad.

---

## 0. Decisiones cerradas de este diseño

| Tema | Decisión |
|---|---|
| Mercados | 3: `OVER_CURRENT_PLUS_0_5`, `HT_UNDER_0_5`, `TEAM_OVER_CURRENT_PLUS_0_5`; M3 condicional a que 5Dollar publique team totals/next goal |
| Ligas | Universo P1/P2 del repo (22 competiciones) + elegibilidad por partido según cobertura real |
| Frecuencia | cold 15 min · warm 5 min · hot 2 min · HT 5 min · FT cierre único |
| Scheduler | Cron externo gratis cada 2 min; **no** GitHub Actions (repo privado, 5.400 min/mes) |
| Datos | ESPN + FotMob/Opta live + 5Dollar (Bet365 live) — sin API nueva |
| Modelo | Baseline Poisson/empírico simple, sin LLM, sin odds como feature |
| Precio | `ENTRAR` solo si `cuota_actual >= cuota_justa × 1.05`; si no, `NO ENTRAR - mal precio` |
| Storage | DB Turso separada (o SQLite local) `live_analyst_paper`; sin writes a DB de producción |
| Telegram | Bot/chat separado, mensajes con prefijo `[PAPER]` |
| Dinero real | Solo después de 300 alerts settled + 100 holdout + gates G1–G7 |
| Aislamiento | Proceso standalone; si se hostea, servicio separado; nunca dentro de `/collect` |

---

## 1. Alcance, ligas y mercados

### 1.1 Los 3 mercados exactos

#### M1 — `OVER_CURRENT_PLUS_0_5`
**Definición:** al menos un gol más en el resto del partido, sobre el marcador actual.

- Si el marcador es 0-0: equivale a **Over 0.5 FT**.
- Si está 1-0: equivale a **Over 1.5 FT**.
- Si está 2-1: equivale a **Over 3.5 FT**.

`line = score_home + score_away + 0.5`.
`selection = over`.
Liquidación: gana si `ft90_home + ft90_away > line`; pierde si es igual.
Ventana de alerta: minuto 15–85.
Disparador: pico de presión reciente + probabilidad alta + precio justo.

#### M2 — `HT_UNDER_0_5`
**Definición:** el primer tiempo termina 0-0.

`line = 0.5`.
`selection = under`.
Liquidación: gana si `ht_home == 0 and ht_away == 0`; pierde si hay gol antes del descanso.
Ventana de alerta: minuto 20–32, con marcador 0-0.
Disparador: ambos equipos sin llegadas claras ni peligro real + precio justo.

#### M3 — `TEAM_OVER_CURRENT_PLUS_0_5`
**Definición:** el equipo dominante anota al menos un gol más, sobre su marcador actual.

- Si el equipo va 0-0: equivale a **Team Over 0.5**.
- Si va 1-0: equivale a **Team Over 1.5**.
- Si va 2-0: equivale a **Team Over 2.5**.

`line = team_goals_current + 0.5`.
`selection = home | away`.
Liquidación: gana si `ft90_team_goals > line`; pierde si es igual.
Ventana de alerta: minuto 15–80.
Disparador: asedio extremo de un solo equipo + probabilidad alta + precio justo.

> El “próximo gol” se usa como **contexto interno** (`p_next`), no como mercado separado en el MVP. Así la liquidación es inequívoca y no hay pushes por 0-0 final.

> **Dependencia real de M3:** el parser actual de `five_dollar_cliente.js` expone totales de partido, BTTS, handicap y córners/tarjetas, pero **no** team totals ni next goal. Antes de habilitar M3 hay que verificar el JSON crudo de 5Dollar (`team_goal_line`, `next_goal` o equivalente). Si no existe, M3 queda como `model_predictions` sin alerta y **no se inventa una cuota**. M1 y M2 no tienen esta dependencia.

### 1.2 Universo de ligas

Basado en las prioridades reales de `ia/recolector_ml.js` y en la cobertura de `5Dollar`/FotMob/ESPN. Son 22 competiciones:

**P1 — siempre candidatas (8):**

```text
eng.1, esp.1, ita.1, ger.1, fra.1,
uefa.champions, uefa.europa, uefa.europa.conf
```

**P2 — candidatas si la cobertura del partido es limpia (14):**

```text
ned.1, por.1, eng.2,
bra.1, arg.1, mex.1, usa.1, col.1, chi.1,
conmebol.libertadores, conmebol.sudamericana,
bel.1, tur.1, sco.1
```

No se alerta “por liga”: se alerta **por partido con cobertura completa**. La liga solo define prioridad de polling y cupo.

### 1.3 Regla de elegibilidad por partido

Un partido es elegible para M1/M3 solo si en el snapshot actual hay:

- marcador, minuto, período y rojas;
- cuota live de **Bet365** para el mercado objetivo;
- `xgot` de ambos equipos (obligatorio para alertar; si solo hay `xg`, se guarda como `partial` y **no** se alerta);
- `touches_box` y `shots_in_box` de ambos equipos;
- snapshot baseline de 8–12 minutos atrás para calcular deltas;
- estado `live` y calidad `complete` (si es `partial` o `missing`, se registra pero no se alerta).

M2 es elegible con:

- 0-0, minuto 20–32;
- cuota live de Bet365 para `HT_UNDER_0_5`;
- `xgot` + `shots_in_box` + `big_chances` de ambos equipos;
- delta de 8–12 minutos obligatorio; si no hay baseline, no se alerta M2 (queda `partial`/`missing` para auditoría).

**Exclusiones:** juveniles, reservas, universitarios, amistosos, partidos con mercado suspendido, partidos sin cuota Bet365, partidos con menos de 20 minutos de datos, partidos abandonados.

**Cobertura dinámica:** `league_coverage` se recalcula semanalmente. Una liga entra si acumula ≥20 partidos con ≥90% de snapshots completos en 30 días; sale si baja de 80% en 14 días.

---

## 2. Arquitectura y frecuencia

### 2.1 Componentes aislados

```text
research/live_analyst/
  MVP_DESIGN.md          # este documento
  collector.js           # futuro: proceso standalone; no se importa desde producción
  model_baseline.js      # futuro: fórmulas M1/M2/M3
  alerts.js              # futuro: formato y envío Telegram PAPER
  schema.sql             # futuro: DDL de este documento
  data/                  # futuro: SQLite local / backups (gitignored)
```

El collector puede reutilizar en **modo lectura** los clientes existentes:

- `ia/vivo/espn_cliente.js` → `summary`, stats, minuto, rojas.
- `ia/vivo/fotmob_cliente.js` → `xgot`, `touches_box`, `shots_in_box`, `big_chances`.
- `ia/vivo/five_dollar_cliente.js` → cuotas live multi-mercado.

No se importa `ia/recolector_ml.js`, `ia/vivo/selector_vivo.js`, `ia/tiempo_real`, `ia_turso_sync` ni nada que escriba en la DB de producción.

### 2.2 Modos de polling

| Modo | Cuándo | Frecuencia | Qué hace |
|---|---|---:|---|
| `cold` | Sin partidos en ventana ±30 min | 15 min | Solo lista de fixtures; no snapshots |
| `warm` | Kickoff en los próximos 30 min | 5 min | Precalienta cuotas/cobertura; no alerta |
| `hot` | Partido `live` en liga elegible | **2 min** | Snapshots + deltas + evaluaciones + alerts |
| `ht` | Período `HT` | 5 min | Cierra M2; no genera alerts nuevas |
| `ft` | Partido finalizado | 1 sola pasada | Snapshot final, liquidación, cierre |

Reglas:

- Máximo **8 partidos hot** por ciclo para no reventar la cuota de 5Dollar.
- Si hay más de 8, priorizar P1 y luego P2; rotar por `last_polled_at`.
- Un partido no se pollea más de una vez cada 2 minutos.
- Si no hay partidos activos, el endpoint responde `204` y no escribe nada.
- Lock de collector: si el ciclo anterior sigue corriendo, el nuevo responde `409` y no duplica.

### 2.3 Scheduler realista y $0

El colector actual no corre cada 15 minutos: el workflow `recolector_ml.yml` corre a **:07 y :37 (cada 30 min)** y `/collect` usa `maxEnVivo = 6`. Además, el `keepalive.yml` está desactivado porque un schedule de GitHub Actions consumía ~5.400 min/mes en repo privado.

Por eso el MVP **no usa GitHub Actions** para el polling de 2 minutos. Usa:

- **Cron externo gratuito** (cron-job.org, Cloudflare Cron Trigger o similar) cada 2 minutos;
- llama a un endpoint del **proceso standalone** (o servicio separado) con token `LA_COLLECT_TOKEN`;
- si no hay partidos activos, el endpoint retorna 204 sin gastar API;
- si el host es local, el mismo proceso puede tener un loop interno de 2 minutos; el cron externo es solo para hosting.

Ventana de cron recomendada: `10:00–03:00 UTC` cada 2 min; fuera de esa ventana, cada 15 min. Ajustar según calendario real.

### 2.4 Presupuesto de APIs por ciclo hot

Con 8 partidos:

| Fuente | Llamadas por ciclo | Ritmo | Límite |
|---|---:|---:|---:|
| 5Dollar odds | 8 (1 por partido) | 4/min | 9/min seguro |
| 5Dollar fixtures | 1 cada 10 min | — | 9/min |
| 5Dollar stats fallback | máximo 2 por ciclo | 1/min | 9/min |
| ESPN summary | 8 | 4/min | sin límite duro documentado |
| FotMob | 8 (caché 90s) | ≤4/min | usar caché |

Si un partido no tiene Bet365 en 5Dollar, no se alerta; se registra `no_bet365_price` y se sigue con el siguiente.

### 2.5 Mapeo exacto de fuentes

| Campo destino | Fuente | Campo origen |
|---|---|---|
| minuto, período, marcador, rojas | ESPN summary | `status.clock`, `status.period`, `header.competitions[].competitors[].score`, `redCards` |
| `last_goal_ts_utc`, `last_red_ts_utc` | ESPN commentary/keyEvents | último evento de gol/roja del partido |
| `xgot_home/away` | FotMob liveStats | `expected_goals_on_target` (L/V) |
| `xg_home/away` | FotMob liveStats | `expected_goals` (fallback, no alerta si falta xGOT) |
| `shots_in_box_home/away` | FotMob liveStats | `shots_in_box` / `shotsInBoxL/V` |
| `touches_box_home/away` | FotMob liveStats | `touches_in_box` / `touchesBoxL/V` |
| `big_chances_home/away` | FotMob liveStats | `big_chances` |
| `sot_home/away`, `shots_home/away`, `corners`, `possession` | ESPN summary | `boxscore` / `statistics` |
| cuota Bet365 del mercado | 5Dollar | `obtenerCuotasMatch(...).live` + bloque `goal_line_fixed` / `totalesPorLinea`; seleccionar `bookmaker='Bet365'` |
| cuota HT Under 0.5 | 5Dollar | `goal_line_half` / `htTotalesPorLinea` en `live`; seleccionar Bet365 |
| cuota Team Over | 5Dollar | mercado de totales por equipo si está publicado; si no está, no se alerta |

**Regla de línea exacta:** si 5Dollar no publica exactamente la línea que necesita el mercado (`total_actual + 0.5` o `goles_equipo + 0.5`), **no se alerta**. No se interpola, no se inventa cuota, no se usa otra línea como si fuera la pedida.

---

## 3. Esquema de datos

DB separada `live_analyst_paper` (Turso) o `research/live_analyst/data/live_analyst.sqlite` (local). Todas las fechas en UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`).

### 3.1 DDL exacto

```sql
-- 1. Partidos
CREATE TABLE IF NOT EXISTS matches (
  match_id          TEXT PRIMARY KEY,
  league_id         TEXT NOT NULL,
  league_name       TEXT,
  season            TEXT,
  kickoff_utc       TEXT NOT NULL,
  home_team         TEXT NOT NULL,
  away_team         TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'scheduled', -- scheduled|live|ht|ft|abandoned
  ht_home           INTEGER,
  ht_away           INTEGER,
  ft90_home         INTEGER,
  ft90_away         INTEGER,
  ft_home           INTEGER,                           -- incluye prórroga si hubo
  ft_away           INTEGER,
  first_goal_minute INTEGER,
  last_snapshot_at  TEXT,
  closed_at         TEXT,
  coverage_json     TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 2. Snapshot de telemetría
CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id               TEXT PRIMARY KEY,           -- sha1(match_id|period|minute)
  match_id                  TEXT NOT NULL REFERENCES matches(match_id),
  league_id                 TEXT NOT NULL,
  league_name               TEXT,
  season                    TEXT,
  kickoff_utc               TEXT NOT NULL,
  captured_at_utc           TEXT NOT NULL,              -- hora de ingesta
  source_ts_utc             TEXT,                       -- hora del feed de stats
  period                    TEXT NOT NULL,              -- 1H|HT|2H|FT
  minute                    INTEGER NOT NULL,
  is_final                  INTEGER NOT NULL DEFAULT 0,
  status                    TEXT NOT NULL,              -- live|ht|ft|abandoned
  score_home                INTEGER NOT NULL,
  score_away                INTEGER NOT NULL,
  red_home                  INTEGER NOT NULL DEFAULT 0,
  red_away                  INTEGER NOT NULL DEFAULT 0,
  last_goal_ts_utc          TEXT,                       -- para cooldown post-gol
  last_red_ts_utc           TEXT,                       -- para cooldown post-roja

  xg_home                   REAL,
  xg_away                   REAL,
  xgot_home                 REAL,
  xgot_away                 REAL,
  shots_home                INTEGER,
  shots_away                INTEGER,
  sot_home                  INTEGER,
  sot_away                  INTEGER,
  shots_in_box_home         INTEGER,
  shots_in_box_away         INTEGER,
  big_chances_home          INTEGER,
  big_chances_away          INTEGER,
  big_chances_missed_home   INTEGER,
  big_chances_missed_away   INTEGER,
  touches_box_home          INTEGER,
  touches_box_away          INTEGER,
  corners_home              INTEGER,
  corners_away              INTEGER,
  possession_home           REAL,
  possession_away           REAL,
  dangerous_attacks_home    INTEGER,
  dangerous_attacks_away    INTEGER,

  delta_window_min          REAL,                       -- ventana real usada
  delta_baseline_snapshot_id TEXT,
  delta_quality             TEXT,                       -- exact|scaled|missing
  delta_xgot_home_10        REAL,
  delta_xgot_away_10        REAL,
  delta_shots_in_box_home_10 REAL,
  delta_shots_in_box_away_10 REAL,
  delta_touches_box_home_10 REAL,
  delta_touches_box_away_10 REAL,
  delta_sot_home_10         REAL,
  delta_sot_away_10         REAL,
  delta_big_chances_home_10 REAL,
  delta_big_chances_away_10 REAL,
  delta_corners_home_10     REAL,
  delta_corners_away_10     REAL,
  delta_dangerous_attacks_home_10 REAL,
  delta_dangerous_attacks_away_10 REAL,

  pressure_home             REAL,
  pressure_away             REAL,
  data_quality              TEXT NOT NULL,              -- complete|partial|missing
  raw_json                  TEXT,                       -- opcional, retención 30 días
  created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (match_id, period, minute)
);

-- 3. Cuotas de los 3 mercados en el snapshot
CREATE TABLE IF NOT EXISTS snapshot_markets (
  snapshot_id     TEXT NOT NULL REFERENCES snapshots(snapshot_id) ON DELETE CASCADE,
  match_id        TEXT NOT NULL,
  market_key      TEXT NOT NULL,   -- OVER_CURRENT_PLUS_0_5|HT_UNDER_0_5|TEAM_OVER_CURRENT_PLUS_0_5
  selection       TEXT NOT NULL,   -- over|under|home|away
  line            REAL NOT NULL,   -- total+0.5 o team_goals+0.5
  price           REAL,
  bookmaker       TEXT NOT NULL DEFAULT 'Bet365', -- Bet365|Pinnacle|...
  suspended       INTEGER NOT NULL DEFAULT 0,
  implied_prob    REAL,
  source_ts_utc   TEXT,
  PRIMARY KEY (snapshot_id, market_key, selection, bookmaker)
);

-- 4. Predicciones del modelo para TODOS los snapshots elegibles
--    (no solo alerts): evita sesgo de selección al calibrar.
CREATE TABLE IF NOT EXISTS model_predictions (
  prediction_id   TEXT PRIMARY KEY,
  snapshot_id     TEXT NOT NULL REFERENCES snapshots(snapshot_id) ON DELETE CASCADE,
  match_id        TEXT NOT NULL,
  market_key      TEXT NOT NULL,
  selection       TEXT NOT NULL,
  line            REAL NOT NULL,
  minute          INTEGER NOT NULL,
  score_home      INTEGER NOT NULL,
  score_away      INTEGER NOT NULL,
  p_model         REAL NOT NULL,
  fair_odds       REAL NOT NULL,
  min_odds        REAL NOT NULL,
  market_odds     REAL,
  edge_pct        REAL,
  passes_context  INTEGER NOT NULL,
  passes_price    INTEGER NOT NULL,
  verdict         TEXT NOT NULL,   -- NO_ALERTA|NO ENTRAR - mal precio|ENTRAR
  model_version   TEXT NOT NULL,
  context_json    TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

-- 5. Alertas efectivamente emitidas (subset de predicciones)
CREATE TABLE IF NOT EXISTS alerts (
  alert_id          TEXT PRIMARY KEY,
  prediction_id     TEXT NOT NULL,   -- sin FK: alerts sobreviven a la purga de predictions
  snapshot_id       TEXT NOT NULL,
  match_id          TEXT NOT NULL,
  league_id         TEXT NOT NULL,
  market_key        TEXT NOT NULL,
  selection         TEXT NOT NULL,
  line              REAL NOT NULL,
  minute            INTEGER NOT NULL,
  period            TEXT NOT NULL,
  score_home        INTEGER NOT NULL,
  score_away        INTEGER NOT NULL,
  p_model           REAL NOT NULL,
  fair_odds         REAL NOT NULL,
  min_odds          REAL NOT NULL,
  market_odds       REAL,
  bookmaker         TEXT,
  edge_pct          REAL,
  verdict           TEXT NOT NULL CHECK (verdict IN ('ENTRAR','NO ENTRAR - mal precio')),
  confidence        TEXT NOT NULL,  -- ALTA|MEDIA|BAJA
  context_json      TEXT NOT NULL,
  reason_codes      TEXT,
  model_version     TEXT NOT NULL,
  data_quality      TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  valid_until       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'open', -- open|won|lost|void
  settled_at        TEXT,
  settlement_basis  TEXT,           -- HT_0_0|FT90_TOTAL_GT_LINE|FT90_TEAM_GT_LINE
  profit_1u         REAL,
  sent_at           TEXT,           -- null = pendiente de envío
  send_attempts     INTEGER NOT NULL DEFAULT 0,
  send_error        TEXT
);

-- 6. Salud operativa
CREATE TABLE IF NOT EXISTS collector_runs (
  run_id            TEXT PRIMARY KEY,
  started_at        TEXT NOT NULL,
  finished_at       TEXT,
  mode              TEXT NOT NULL,  -- cold|warm|hot|ht|ft
  active_matches    INTEGER DEFAULT 0,
  snapshots_written INTEGER DEFAULT 0,
  markets_written   INTEGER DEFAULT 0,
  predictions       INTEGER DEFAULT 0,
  alerts_entrar     INTEGER DEFAULT 0,
  alerts_no_entrar  INTEGER DEFAULT 0,
  five_dollar_calls INTEGER DEFAULT 0,
  errors            INTEGER DEFAULT 0,
  duration_ms       INTEGER,
  notes             TEXT
);

-- 7. Cobertura por liga
CREATE TABLE IF NOT EXISTS league_coverage (
  league_id         TEXT PRIMARY KEY,
  league_name       TEXT,
  priority          INTEGER NOT NULL, -- 1|2|3
  has_bet365_live   INTEGER NOT NULL DEFAULT 0,
  has_xgot_live     INTEGER NOT NULL DEFAULT 0,
  has_espn_telemetry INTEGER NOT NULL DEFAULT 0,
  eligible          INTEGER NOT NULL DEFAULT 0,
  matches_30d       INTEGER DEFAULT 0,
  complete_rate_30d REAL DEFAULT 0,
  last_success_at   TEXT,
  updated_at        TEXT
);

-- 8. Registro de modelos
CREATE TABLE IF NOT EXISTS model_registry (
  model_version     TEXT PRIMARY KEY,
  created_at        TEXT NOT NULL,
  train_n           INTEGER,
  params_json       TEXT NOT NULL,
  brier             REAL,
  bss               REAL,
  calibration_json  TEXT,
  active            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_snap_match_time
  ON snapshots(match_id, captured_at_utc DESC);
CREATE INDEX IF NOT EXISTS idx_snap_period
  ON snapshots(match_id, period, minute);
CREATE INDEX IF NOT EXISTS idx_pred_market
  ON model_predictions(market_key, created_at);
CREATE INDEX IF NOT EXISTS idx_alert_status
  ON alerts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_alert_match
  ON alerts(match_id, market_key, created_at);
CREATE INDEX IF NOT EXISTS idx_matches_kickoff
  ON matches(kickoff_utc, status);
```

**Orden de escritura por ciclo (una transacción):**
`matches` (upsert) → `snapshots` → `snapshot_markets` → `model_predictions` → `alerts` (si corresponde) → `collector_runs`.
Si falla una parte, se hace rollback del ciclo; no se envía Telegram de una alerta que no quedó persistida.

**Envío Telegram:** después del commit, con 3 reintentos y backoff (1s, 5s, 15s). Se marca `sent_at`; si falla, queda pendiente con `send_error` y no se reenvía si `valid_until` ya venció. Así una caída de Telegram no pierde la alerta ni duplica el mensaje.

**Idempotencia:** `snapshot_id` es determinístico por `match_id|period|minute`; si el cron reintenta el mismo minuto, se hace `UPSERT` del snapshot y no se duplican mercados, predicciones ni alerts. El lock del collector evita dos ciclos simultáneos.

### 3.2 Cálculo exacto de deltas de 10 minutos

Para cada snapshot `S` de un partido:

1. Buscar `B` = snapshot más cercano a `S.captured_at_utc - 10 min`, dentro de `[S-12 min, S-8 min]`, mismo `match_id` y mismo `period`.
2. `delta_window_min = (S.source_ts_utc - B.source_ts_utc) / 60`.
3. Para cada stat:
   `delta_10 = (S.stat - B.stat) * 10 / delta_window_min`.
4. Si no hay `B`, `delta_quality='missing'` y todos los delta quedan `NULL`.
5. Si `delta_window_min` está en `[9,11]`, `delta_quality='exact'`; en `[8,9)` o `(11,12]`, `scaled`; fuera, `missing`.
6. Nunca comparar entre `1H` y `2H`; al cambiar de período, el baseline se reinicia.

Stats obligatorios para M1/M3:

```text
delta_xgot_home_10, delta_xgot_away_10
delta_shots_in_box_home_10, delta_shots_in_box_away_10
delta_touches_box_home_10, delta_touches_box_away_10
delta_sot_home_10, delta_sot_away_10
delta_big_chances_home_10, delta_big_chances_away_10
```

`pressure_home` y `pressure_away` se calculan así:

```text
z_xgot   = (delta_xgot_10 - mu_league_xgot) / sd_league_xgot
z_touch  = (delta_touches_box_10 - mu_league_touch) / sd_league_touch
z_box    = (delta_shots_in_box_10 - mu_league_box) / sd_league_box
z_sot    = (delta_sot_10 - mu_league_sot) / sd_league_sot

pressure = 0.40*z_xgot + 0.25*z_touch + 0.20*z_box + 0.15*z_sot
pressure = clip(pressure, -2, +3)
```

**Cold start** (no hay historia de deltas): usar `mu=0` y escalas fijas auditables:

| Stat | sd inicial |
|---|---:|
| `delta_xgot` | 0.35 |
| `delta_touches_box` | 5.0 |
| `delta_shots_in_box` | 2.0 |
| `delta_sot` | 1.5 |

Después de 300 snapshots, recalcular `mu/sd` por liga con esos datos y congelar la versión `baseline-v1`.

### 3.3 Cierre HT/FT y liquidación

- **HT:** al detectar `period='HT'`, escribir un snapshot con `minute=45`, `is_final=0`; guardar `matches.ht_home/away`; liquidar todas las alerts M2 abiertas:
  - `settlement_basis='HT_0_0'`
  - `won` si `ht_home=0 y ht_away=0`; `lost` si no.
- **FT90:** al detectar `period='FT'` o `status='ft'`, escribir snapshot final `is_final=1`, `minute=90`; guardar `ft90_home/away` y `ft_home/away`; liquidar M1 y M3:
  - M1: `won` si `ft90_total > line`; `lost` si `== line`.
  - M3: `won` si `ft90_team_goals > line`; `lost` si `== line`.
- **Abandonado:** `status='abandoned'`; todas las alerts abiertas pasan a `void`, `profit_1u=0`; no cuentan para ROI (sí para tasa de voids).
- **Prórroga/copas:** el MVP liquida a **90 minutos reglamentarios** (`settlement_scope='90'`). Si el partido va a prórroga, se liquida con `ft90_*` y se deja de pollear. No se alerta después del minuto 85. Si no se puede reconstruir el 90' exacto (solo hay resultado final con prórroga), las alerts de ese partido pasan a `void`; nunca se usa el resultado con ET como si fuera 90'.

### 3.4 Volumen y retención

Presupuesto conservador: **8 partidos concurrentes**, 2 min, 6 horas hot/día. El techo de 8 horas/día se usa como cota superior.

| Concepto | Cálculo | 6 h/día | Techo 8 h/día |
|---|---:|---:|---:|
| Snapshots | 8 × 30/h × horas × 30 | 43.200/mes | 57.600/mes |
| Filas `snapshot_markets` | ~7 por snapshot | ~302.000 | ~403.000 |
| Predicciones | 3 por snapshot | ~130.000 | ~173.000 |
| Alerts | ~1–3% de snapshots | ~500–1.300 | ~600–1.700 |
| Filas totales escritas | — | **< 500.000/mes** | **< 700.000/mes** |

Storage estimado (techo 8 h/día):

- snapshot normalizado (1,5 KB): ~86 MB/mes;
- raw JSON (3 KB, retención 30 días): ~173 MB;
- markets + predictions + índices: ~350 MB/mes;
- **90 días < 1,5 GB**, muy por debajo del free tier de Turso (hoy 5 GB) y dentro del cap interno de 2 GB.

Retención:

Retención:

- `raw_json`: 30 días.
- `snapshots`: 180 días.
- `model_predictions`: 365 días.
- `alerts`, `matches`, `model_registry`: permanentes (son chicos).
- `collector_runs`: 90 días.
- Job semanal de purga; si el storage supera 2 GB, borrar `raw_json` primero.

---

## 4. Baseline inicial por mercado

Nada de XGBoost, LLM ni odds como feature. Tres fórmulas simples, versionadas y auditables.

### 4.1 Parámetros comunes

Por liga, desde `partidos_entrenamiento` (o fallback):

```text
mu_league_total = promedio de goles FT por partido      # fallback 2.60
home_share      = goles local / goles totales           # fallback 0.54
mu_1H_share     = goles 1T / goles FT                   # fallback 0.45
```

Para un partido en minuto `m`:

```text
remaining = max(0, 90 - m + 2.0)      # 2 min de descuento estimado
state_mult = 1 + 0.05*min(abs(score_home-score_away), 2)
             + 0.08*(red_home + red_away)
state_mult = min(state_mult, 1.30)
base_total = mu_league_total * (remaining/90) * state_mult

lambda_home = base_total * home_share
              * exp(0.18 * clip(pressure_home, -2, +3))
lambda_away = base_total * (1-home_share)
              * exp(0.18 * clip(pressure_away, -2, +3))
```

### 4.2 M1 — `OVER_CURRENT_PLUS_0_5`

```text
p_m1 = 1 - exp(-(lambda_home + lambda_away))
fair_m1 = 1 / p_m1
min_m1  = fair_m1 * 1.05
```

Contexto obligatorio:

```text
minute between 15 and 85
delta_quality != missing
delta_xgot_total_10 >= 0.30
delta_shots_in_box_total_10 >= 2
pressure_home + pressure_away >= 1.0
p_m1 >= 0.62
no goal/red card in the last 2 minutes
```

`ENTRAR` si además `market_odds >= min_m1` y `1.10 <= market_odds <= 6.00`.
Si `p_m1 >= 0.62` y contexto OK pero `market_odds < min_m1`: `NO ENTRAR - mal precio`.
Si `p_m1 < 0.62` o contexto incompleto: no se envía alerta; queda `model_predictions.verdict='NO_ALERTA'`.

### 4.3 M2 — `HT_UNDER_0_5`

```text
remaining_ht = max(0, 45 - minute)
base_ht = mu_league_total * mu_1H_share * (remaining_ht/45)

lambda_ht = base_ht * exp(0.20 * clip(pressure_home + pressure_away, -2, +2))
p_m2 = exp(-lambda_ht)
fair_m2 = 1 / p_m2
min_m2  = fair_m2 * 1.05
```

Contexto obligatorio:

```text
score_home == 0 and score_away == 0
minute between 25 and 35
delta_quality in (exact, scaled)
delta_xgot_total_10 <= 0.20            # o xG por texto ESPN si falta xGOT
delta_shots_in_box_total_10 <= 2       # o tiros al área ESPN
delta_big_chances_total_10 == 0        # FotMob o ocasión clara/palo/penal ESPN
pressure_home + pressure_away <= 0.50  # presión con deltas monótonos es >= 0
red_home == 0 and red_away == 0
p_m2 >= 0.60
```

`ENTRAR` si `market_odds >= min_m2` y `1.10 <= market_odds <= 6.00`.
Si no, `NO ENTRAR - mal precio` (si p y contexto pasan).
Liquidación al HT.

### 4.4 M3 — `TEAM_OVER_CURRENT_PLUS_0_5`

```text
dominance = pressure_home - pressure_away
if dominance >= 0:
    team = home; team_share = home_share
else:
    team = away; team_share = 1 - home_share

lambda_dom = base_total * team_share
             * exp(0.22 * clip(abs(dominance), 0, 2.5))
lambda_opp = base_total * (1-team_share)
             * exp(-0.10 * clip(abs(dominance), 0, 2.5))

p_m3   = 1 - exp(-lambda_dom)
p_next = lambda_dom / (lambda_dom + lambda_opp)   # contexto
fair_m3 = 1 / p_m3
min_m3  = fair_m3 * 1.05
```

Contexto obligatorio:

```text
minute between 15 and 80
abs(dominance) >= 1.5
delta_quality != missing
delta_xgot_dom_10 >= 0.30
delta_touches_box_dom_10 >= 6
delta_shots_in_box_dom_10 >= 2
p_m3 >= 0.60
team_red_cards == 0
abs(score_home - score_away) <= 2
no goal/red card in the last 2 minutes
```

`ENTRAR` si `market_odds >= min_m3` y `1.10 <= market_odds <= 6.00`.
Si no, `NO ENTRAR - mal precio`.

### 4.5 Evolución del modelo (sin sobreingeniería)

- `baseline-v0`: fórmulas de arriba, sin calibración, primeras 200 alerts.
- `baseline-v1`: después de 200 alerts settled, ajustar **Platt scaling** (`p_cal = sigmoid(a*logit(p)+b)`) solo con las primeras 200; congelar para el holdout.
- `baseline-v2`: solo si G1–G7 pasan y hay ≥500 alerts; reemplazar tasas base por empíricas por franja de minuto y estado de marcador. Nada de ML hasta tener ≥1.000 alerts.
- Cada versión se guarda en `model_registry` con `params_json` y `train_n`.
- **Las odds no son feature.** Solo se usan para el gate de precio.

---

## 5. Formato exacto de alerta en Telegram

### 5.1 Reglas de emisión

- Un mensaje por alerta; nada de resúmenes ambiguos.
- Prefijo obligatorio `[PAPER]`.
- Solo alerts con `data_quality != missing` y `snapshot.captured_at_utc` ≤ 120 s.
- `valid_until = created_at + 120 s`; si el usuario no entra en esa ventana, la alerta caduca.
- Cooldown: 5 min por `match_id + market_key`; máximo 3 alerts por partido.
- `ENTRAR` se envía siempre; `NO ENTRAR - mal precio` se envía por defecto para auditar el precio (si molesta, `LA_SEND_NO_ENTRAR=0`).
- Sin LLM, sin texto generativo: todo son campos determinísticos.
- Chat/bot separado del bot de producción; nunca usar `BOT_TOKEN`/`CHAT_ID` de producción.

### 5.2 Template canónico

```html
<b>[PAPER] 🚨 ALERTA LIVE</b>
<b>{league_name}</b> · {home_team} {score_home}-{score_away} {away_team} · {minute}' ({period})

<b>MERCADO:</b> {market_label} · línea {line}
<b>CONTEXTO 10':</b>
• xGOT {xgot_h}-{xgot_v} | Tiros área {sib_h}-{sib_v} | Toques área {tb_h}-{tb_v}
• SOT {sot_h}-{sot_v} | Córners {cor_h}-{cor_v} | Presión {pressure_h:+.1f}/{pressure_v:+.1f}
• Dominio {dominance:+.1f} · Calidad {data_quality} · Delta {delta_window_min:.0f} min

<b>PROB MODELO:</b> {p:.0%} (IC bootstrap {p_lo:.0%}-{p_hi:.0%})
<b>CUOTA JUSTA:</b> {fair:.2f} · <b>MÍNIMA:</b> {min_odds:.2f} · <b>ACTUAL:</b> {market_odds:.2f} ({bookmaker})
<b>EDGE:</b> {edge:+.1%}

<b>VEREDICTO:</b> {ENTRAR|NO ENTRAR - mal precio}
{stake_line}
{expiry_line}

<i>Alert {alert_id} · Snapshot {snapshot_id} · Modelo {model_version} · Latencia {latency_ms} ms</i>
```

Campos:

- `market_label`:
  - M1 → `Over {line} goles FT (al menos un gol más)`
  - M2 → `Under 0.5 goles 1T`
  - M3 → `{team} Over {line} goles FT (marca al menos un gol más)`
- `stake_line`:
  - `ENTRAR` → `💰 Stake paper: 1u · No perseguir: si la cuota baja de {min_odds:.2f}, NO ENTRAR.`
  - `NO ENTRAR` → `⛔ No se apuesta. Predicción registrada para track record.`
- `expiry_line`: `⏳ Válida hasta {valid_until} UTC (120 s).`
- `confidence`:
  - `ALTA` si `p >= 0.70` y `delta_quality='exact'`.
  - `MEDIA` si `p >= 0.62` y delta exact/scaled.
  - `BAJA` si `p` entre threshold y 0.62 o delta scaled.
- `edge = p * market_odds - 1`; puede ser negativo en `NO ENTRAR`.
- `p_lo/p_hi`: IC bootstrap 90% de calibración histórica; si no hay muestra, mostrar `n/d`.

### 5.3 Ejemplos exactos

**M1 — ENTRAR**

```text
[PAPER] 🚨 ALERTA LIVE
LaLiga · Real Betis 1-0 Rayo Vallecano · 34' (1H)

MERCADO: Over 1.5 goles FT (al menos un gol más) · línea 1.5
CONTEXTO 10':
• xGOT 0.42-0.18 | Tiros área 5-2 | Toques área 11-4
• SOT 3-1 | Córners 4-1 | Presión +1.8/+0.2
• Dominio +1.6 · Calidad complete · Delta 10 min

PROB MODELO: 68% (IC bootstrap 62%-74%)
CUOTA JUSTA: 1.47 · MÍNIMA: 1.54 · ACTUAL: 1.62 (Bet365)
EDGE: +10.2%

VEREDICTO: ENTRAR
💰 Stake paper: 1u · No perseguir: si la cuota baja de 1.54, NO ENTRAR.
⏳ Válida hasta 2026-11-29T20:32:00Z UTC (120 s).

Alert 8f3c1a · Snapshot 91b2e0 · Modelo baseline-v0 · Latencia 41000 ms
```

**M2 — ENTRAR**

```text
[PAPER] 🚨 ALERTA LIVE
LaLiga · Getafe 0-0 Osasuna · 27' (1H)

MERCADO: Under 0.5 goles 1T · línea 0.5
CONTEXTO 10':
• xGOT 0.08-0.05 | Tiros área 0-1 | Toques área 2-3
• SOT 0-0 | Córners 1-0 | Presión -0.9/-0.4
• Dominio -0.5 · Calidad complete · Delta 10 min

PROB MODELO: 64% (IC bootstrap 58%-70%)
CUOTA JUSTA: 1.56 · MÍNIMA: 1.64 · ACTUAL: 1.78 (Bet365)
EDGE: +13.9%

VEREDICTO: ENTRAR
💰 Stake paper: 1u · No perseguir: si la cuota baja de 1.64, NO ENTRAR.
⏳ Válida hasta 2026-11-29T20:25:00Z UTC (120 s).

Alert 7a2d11 · Snapshot 4c9f02 · Modelo baseline-v0 · Latencia 38000 ms
```

**M3 — NO ENTRAR - mal precio**

```text
[PAPER] 🚨 ALERTA LIVE
Premier League · Arsenal 1-0 Everton · 58' (2H)

MERCADO: Arsenal Over 1.5 goles FT (marca al menos un gol más) · línea 1.5
CONTEXTO 10':
• xGOT 0.51-0.09 | Tiros área 7-1 | Toques área 16-3
• SOT 4-1 | Córners 6-2 | Presión +2.2/-0.6
• Dominio +2.8 · Calidad complete · Delta 10 min

PROB MODELO: 61% (IC bootstrap 55%-67%)
CUOTA JUSTA: 1.64 · MÍNIMA: 1.72 · ACTUAL: 1.66 (Bet365)
EDGE: +1.3%

VEREDICTO: NO ENTRAR - mal precio
⛔ No se apuesta. Predicción registrada para track record.
⏳ Válida hasta 2026-11-29T20:55:00Z UTC (120 s).

Alert 2b6e90 · Snapshot 1d7a33 · Modelo baseline-v0 · Latencia 40000 ms
```

> El caso M3 muestra la disciplina: la probabilidad es alta, pero el precio no paga el riesgo. Se registra, no se apuesta.

---

## 6. Métricas de corte para pasar de paper a dinero real

### 6.1 Muestras mínimas

| Requisito | Umbral |
|---|---:|
| Alerts `ENTRAR` settled totales | **≥ 300** |
| Alerts `ENTRAR` settled por mercado | ≥ 100 |
| Holdout cronológico de `ENTRAR` (últimos) | **≥ 100** |
| Holdout por mercado | ≥ 30 |
| Partidos distintos | ≥ 60 |
| Matchdays distintos | ≥ 15 |
| Ligas distintas | ≥ 2 |
| Alerts por partido | ≤ 3 |
| Voids | ≤ 5% |

El holdout son los **últimos 100 alerts** por fecha de creación. No se calibra ni se toca el modelo después de empezar el holdout.

### 6.2 Gates exactos

| Gate | Métrica | Umbral | Se calcula sobre |
|---|---|---|---|
| **G1 — Muestra** | n total / por mercado / holdout | 300 / 100 / 100 | alerts settled |
| **G2 — Calibración** | Brier Skill Score (BSS) | **≥ 0.03** global y por mercado | `model_predictions` completas |
| | Pendiente de calibración | **0.80–1.20** | logística `y ~ logit(p)` |
| | Error por bucket | **≤ 7 pp** en buckets 50-60, 60-70, 70-80, 80+ (n≥25) | predicciones |
| **G3 — ROI** | ROI neto a cuota Bet365 capturada | **≥ +3.0%** global; **≥ 0%** por mercado | alerts `ENTRAR` |
| | IC95% bootstrap del ROI | límite inferior **> 0** | 2.000 remuestreos |
| | p-value one-sided ROI>0 | **< 0.0167** (Bonferroni 3 mercados) | alerts `ENTRAR` |
| | Profit factor | **≥ 1.10** | alerts `ENTRAR` |
| **G4 — Holdout** | ROI holdout | **> 0** | últimos 100 |
| | BSS holdout | **> 0** | últimos 100 |
| | Pendiente holdout | **0.70–1.30** | últimos 100 |
| | Error por bucket holdout | **≤ 10 pp** | últimos 100 |
| **G5 — Riesgo** | Max drawdown flat 1u | **≤ 15u** | alerts `ENTRAR` |
| | Concentración por liga | **≤ 40%** de picks | alerts `ENTRAR` |
| | Concentración por mercado | **≤ 50%** de picks | alerts `ENTRAR` |
| **G6 — Operación** | Latencia p95 snapshot→Telegram | **≤ 120 s** | logs |
| | Frescura p95 de datos | **≤ 180 s** | snapshots |
| | Duplicados de alerta | **0** | alerts |
| | Errores de liquidación | **0** | alerts settled |
| | Errores 5Dollar/429 | **< 5%** de ciclos | collector_runs |
| **G7 — Gobierno** | Modelo congelado en holdout | sí | model_registry |
| | Parámetros pre-registrados | sí | `params_json` |
| | Sin cambios post-holdout | sí | auditoría |

### 6.3 Fórmulas

**Brier Skill Score:**

```text
Brier_model = mean((p_model - y)^2)
Brier_base  = mean((p_bar - y)^2)     # p_bar = frecuencia base del mercado
BSS         = 1 - Brier_model / Brier_base
```

**ROI neto:**

```text
profit_i = (odds_i - 1) si gana
         = -1            si pierde
         = 0             si void
ROI_net  = sum(profit_i) / n_settled
```

Se usa la **cuota Bet365 capturada en el snapshot** (`market_odds`), no la mejor cuota histórica ni la cuota mínima. La cuota mínima solo filtra la entrada; el ROI se mide con el precio real registrado. No hay line shopping.

**Pendiente de calibración:** regresión logística `y ~ a*logit(p) + b`; se reporta `a` (slope) y `b` (intercept). Un modelo perfectamente calibrado tiene `a≈1`, `b≈0`.

**ECE por bucket:**

```text
ECE = sum_b (n_b/n) * |mean(p_b) - mean(y_b)|
```

### 6.4 Decisión paper → real money

1. Si **todos** los gates G1–G7 pasan para un mercado, ese mercado se habilita para real money.
2. Si un mercado falla, sigue en paper; no se “compensa” con otro mercado.
3. Primer tramo real: **0.25u por pick**, máximo 1% del bankroll por pick.
4. Después de 100 picks reales:
   - si ROI < 0 o drawdown > 10u → volver a paper;
   - si ROI > 0 y gates siguen → subir a **0.5u**.
5. Después de 200 picks reales positivos → revisar 1u, nunca martingala.
6. Si a los **500 alerts settled** no se pasa G1–G7: **matar la tesis de apuestas** o rediseñar; no seguir agregando reglas.

---

## 7. Restricciones de costo $0 y aislamiento total

### 7.1 Presupuesto de costo

| Recurso | Uso | Costo incremental |
|---|---|---:|
| 5DollarFootballAPI | cuotas live Bet365; plan Pro existente (10 req/min) | **$0 incremental** si el plan Pro ya está activo; si no, son **$5/mes** y el MVP deja de ser $0 total |
| ESPN | scoreboard/summary/stats | $0 |
| FotMob | xGOT, toques área, tiros área, big chances | $0 |
| Turso | DB separada `live_analyst_paper` | $0 (free tier) |
| Render | proceso standalone o servicio separado; **no** un servicio always-on nuevo | $0 |
| Telegram | bot/chat separado | $0 |
| LLM | no se usa | $0 |

Límites internos conservadores (muy por debajo del free tier actual de Turso):

```text
storage         <= 2.0 GB
rows written    <= 2.0 M/mes
rows read       <= 20 M/mes
raw_json TTL    <= 30 días
snapshots TTL   <= 180 días
```

Si se supera cualquiera, se purga `raw_json` y se bajan los snapshots a 90 días; nunca se pasa a un plan pago.

### 7.2 Aislamiento total

**Reglas duras:**

1. Todo el código nuevo vive en `research/live_analyst/`.
2. DB separada: `live_analyst_paper` (Turso) o `research/live_analyst/data/live_analyst.sqlite` (local). **No** se escribe en `base_datos_quant.sqlite` ni en las tablas `observaciones_vivo`, `eventos_vivo`, `predicciones_ia`, `decisiones_ia`, `candidatos_jugadas`, `tickets_historial`.
3. Bot/chat de Telegram separado (`LA_BOT_TOKEN`, `LA_CHAT_ID`). Nunca usar `BOT_TOKEN`/`CHAT_ID` de producción.
4. Prefijo `[PAPER]` obligatorio; no hay comandos `/banca`, `/ticket`, `/paper` ni integración con el bot de producción.
5. No se modifica `centinela_quant.js`, `base_datos_quant.js`, `analitica_futbol.js`, `index.js`, `package.json`, `render.yaml`, workflows, tests ni crons existentes.
6. No se agrega una ruta a `/collect` de producción. El collector corre como **proceso standalone**.
7. Si se hostea, se usa un **servicio separado** (o el proceso local); no se despliega dentro del servicio `agente-deportivo-vivo`.
8. Variables de entorno propias: `LA_ENABLED`, `LA_DRY_RUN`, `LA_COLLECT_TOKEN`, `LA_DB_URL`, `LA_DB_TOKEN`, `LA_BOT_TOKEN`, `LA_CHAT_ID`, `LA_SEND_NO_ENTRAR`.
9. `LA_DRY_RUN=1` por defecto: genera alerts en DB pero no envía Telegram hasta validar.
10. Kill switch: `LA_ENABLED=0` detiene polling y envío sin tocar producción.
11. Sin API de bookmaker, sin colocación automática de apuestas, sin credenciales de Bet365.

**Lectura permitida:** los clientes `espn_cliente.js`, `fotmob_cliente.js` y `five_dollar_cliente.js` se pueden importar en modo lectura (sin writes). Si su carga arrastra configuración de producción, se copia la función mínima a `research/live_analyst/` en la implementación.

### 7.3 Deployment $0

**Opción recomendada (aislamiento total):**

- Proceso local/standalone en una máquina del analista:
  ```bash
  node research/live_analyst/collector.js --loop
  ```
- Cron externo solo si se hostea en un servicio separado.
- Telegram envía al chat PAPER.

**Opción hosting gratuito:** servicio separado (no el de producción) con cron externo cada 2 min. Antes de crearlo, verificar las 750 h/mes del free tier; si no alcanzan, quedarse en local/standalone. **No** agregar un servicio always-on nuevo sin revisar eso.

**Prohibido:** usar GitHub Actions cada 2 min (repo privado; el keepalive ya se desactivó por 5.400 min/mes), agregar un cron a producción o meter el collector en `/collect`.

---

## 8. Plan de implementación (sin tocar producción)

| Fase | Duración | Entregable | Criterio de salida |
|---|---|---|---|
| F0 | 2–3 días | `schema.sql`, collector dry-run, DB separada, sonda de cobertura M3 (team totals/next goal) | 1 día de snapshots sin errores, 0 writes a producción |
| F1 | 1 semana | Baseline M1/M2/M3 + `model_predictions` | 50 alerts paper, liquidación HT/FT correcta |
| F2 | 3–6 semanas | Alertas Telegram PAPER + calibración | 150 alerts settled, BSS preliminar |
| F3 | 2–3 meses | Track record | 300 alerts, 100 por mercado |
| F4 | 1–2 meses | Holdout + gates | 400–500 alerts, G1–G7 |
| F5 | Solo si pasa | Real money 0.25u | 100 picks reales, revisión |

Si la sonda de F0 confirma que 5Dollar no publica team totals/next goal, el MVP sale con **M1 + M2** y M3 queda en `model_predictions` sin alertas. No se bloquea el lanzamiento por M3 ni se inventa su cuota.

Reglas de implementación:

- Primero `LA_DRY_RUN=1`; no Telegram hasta validar parser y liquidación.
- Cada alerta debe ser reproducible desde `snapshot_id` + `model_version`.
- No cambiar fórmulas ni thresholds durante el holdout.
- Cualquier cambio de modelo crea una versión nueva; no se sobrescribe la anterior.

---

## 9. Riesgos y decisiones abiertas

1. **Cobertura Bet365:** si 5Dollar no trae Bet365 para un partido, no hay alerta; se registra `no_bet365_price`. Fallback Pinnacle solo para paper, no para real money sin aprobación.
2. **Cobertura M3:** el parser actual no expone team totals/next goal. Si 5Dollar no los publica, M3 queda sin alertas; no se reemplaza por 1X2 ni por una cuota sintética.
3. **Sincronización stats/odds:** no es el mismo segundo; se guarda `source_ts_utc` e `ingest_ts_utc`, y se exige snapshot ≤120 s. La latencia se mide, no se asume.
4. **Sesgo de selección:** la calibración se mide sobre `model_predictions` (todos los snapshots elegibles), no solo sobre alerts `ENTRAR`.
5. **Muestra inicial:** 300 alerts pueden tardar; si hay pocos partidos elegibles, ampliar ligas P2 antes que bajar thresholds.
6. **Deriva de liga/temporada:** revalidar `mu_league` y escalas cada 90 días; no cambiar durante holdout.
7. **Límites de 5Dollar:** 9 req/min; si hay más de 8 partidos hot, rotar y priorizar P1. No aumentar el cupo sin medir 429.
8. **Costo oculto:** 5Dollar Pro es $5/mes; si se cae la suscripción, el MVP no tiene cuota live. El resto es $0.
9. **Riesgo financiero:** incluso pasando los gates, el riesgo de pérdida existe. Stakes chicos, stop-loss y revisión humana.
10. **Legal/ToS:** usar solo APIs y datos permitidos; no scrapear Bet365; no redistribuir cuotas.
11. **Definición de “acertar”:** el MVP mide calibración + ROI, no solo hit rate. Un 70% de acierto a cuota 1.30 sigue siendo pérdida.

---

## 10. Resumen de una línea

**El MVP es un analista de eventos en vivo que convierte presión reciente + estado de partido en 3 alertas concretas, las registra en paper desde el día uno y solo habilita dinero real si 300+ alerts demuestran calibración y ROI positivo respetando una cuota mínima justa; todo corre aislado, con DB y bot propios, y costo incremental $0.**
