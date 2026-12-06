# Agente Deportivo Vivo

Servicio Node.js de pronósticos de fútbol prepartido y en vivo. ESPN proporciona el contexto de previa y estado del partido; FiveDollarFootballAPI aporta cuotas y estadísticas live. Un motor Poisson/Dixon–Coles deriva 1X2, doble oportunidad, DNB, BTTS y totales de goles desde una sola matriz de marcadores. Las predicciones y su liquidación se guardan en SQLite local o Turso mediante variables `LA_*`.

El servidor expone `GET /health` y `GET /ping`, además de estos endpoints internos protegidos por `x-la-token`:

- `POST /internal/live-analyst/tick`: ciclo de recolección y liquidación.
- `GET /internal/predict/match/:matchId?league=:slug`: veredicto de un partido.
- `GET /internal/predict/today`: análisis de los partidos del día.

Requiere Node.js 22.5 o superior. Ejecutá `npm start` para iniciar, `npm run check` para validar sintaxis y `npm test` para correr la suite.

## Salto cuantitativo (Fases 1–3)

- **Ratings históricos (Fase 1):** `historical_matches` + `team_ratings` con solver iterativo ajustado por rival sobre goles/xG/xGOT, decaimiento temporal y Elo propio. Importación Football-Data: `node --env-file=.env scripts/import_football_data.js --division ENG --season 2324 --refresh --use-turso`. Backtest walk-forward: `node --env-file=.env scripts/backtest_ratings.js --competition eng.1 --use-turso`.
- **Alineaciones y bajas (Fase 2):** impacto acotado (±12% por λ) desde onces/lesiones ESPN+365Scores cruzados con `player_profiles` (xG+xA/rating). Sin perfiles clave no hay ajuste inventado.
- **ML calibrado (Fase 3):** regresión logística regularizada por familia, validación walk-forward y registro en `model_registry`. Entrenamiento en sombra: `node --env-file=.env scripts/train_ml_shadow.js --kind prematch --use-turso` (o `--kind live`). El runtime solo pasa a activo con compuerta Log Loss/RPS/CLV + `LA_ML_ACTIVE_ENABLED=1` + kill switch apagado; por defecto corre en sombra sin mutar probabilidades.
- **Refresco programado (opt-in):** `LA_RATINGS_REFRESH_ENABLED=1` recalcula ratings desde los históricos ya persistidos dentro del scheduler interno.
