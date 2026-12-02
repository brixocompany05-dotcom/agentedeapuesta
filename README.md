# Agente Deportivo Vivo

Servicio Node.js de pronósticos de fútbol prepartido y en vivo. ESPN proporciona el contexto de previa y estado del partido; FiveDollarFootballAPI aporta cuotas y estadísticas live. Un motor Poisson/Dixon–Coles deriva 1X2, doble oportunidad, DNB, BTTS y totales de goles desde una sola matriz de marcadores. Las predicciones y su liquidación se guardan en SQLite local o Turso mediante variables `LA_*`.

El servidor expone `GET /health` y `GET /ping`, además de estos endpoints internos protegidos por `x-la-token`:

- `POST /internal/live-analyst/tick`: ciclo de recolección y liquidación.
- `GET /internal/predict/match/:matchId?league=:slug`: veredicto de un partido.
- `GET /internal/predict/today`: análisis de los partidos del día.

Requiere Node.js 22.5 o superior. Ejecutá `npm start` para iniciar, `npm run check` para validar sintaxis y `npm test` para correr la suite.
