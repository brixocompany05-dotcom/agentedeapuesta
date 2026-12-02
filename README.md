# Agente Deportivo Vivo

Servicio Node.js para recopilar contexto y estadísticas de fútbol en vivo con ESPN y FiveDollarFootballAPI, generar alertas y auditar resultados en una base SQLite local o Turso configurada con variables `LA_*`.

El servidor HTTP expone `GET /health`, `GET /ping` y `POST /internal/live-analyst/tick` (autenticado con `x-la-token`). Se ejecuta con Node.js 22.5 o superior mediante `npm start`; `npm run check` valida sintaxis y `npm test` ejecuta la suite.
