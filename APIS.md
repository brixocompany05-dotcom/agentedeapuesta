# APIs y fuentes de datos

> Inventario real al 2026-11-27. Solo figura lo que se usa o se tiene disponible.
> Las APIs descartadas quedan al final, con el motivo, para no volver a evaluarlas sin necesidad.

## Activas en producción

| API | Qué aporta | Costo / límite | Key |
|---|---|---|---|
| **ESPN** | Scoreboard, estadísticas, alineaciones, tablas, búsqueda de equipos | Gratis, sin key, no oficial | No |
| **FotMob** | Árbitro, tarjetas, bajas/suspendidos, xG y toques en área en vivo | Gratis, sin key, no oficial | No |
| **5DollarFootballAPI** | Cuotas multi-mercado pre y live, `dangerousAttacks`, stats | Plan Pro ~US$5/mes, 10 req/min (el cliente usa 9) | `FIVE_DOLLAR_API_KEY` |
| **TheOddsAPI** | Cuotas Pinnacle/Betfair/Bet365 como respaldo | Free: 500 req/mes; el cliente limita a 14/día y cachea 4 h | `THE_ODDS_API_KEY` |
| **Open-Meteo** | Clima del estadio: lluvia, viento, código meteorológico | Gratis, sin key | No |

## IA e infraestructura

| Servicio | Qué aporta | Key |
|---|---|---|
| **Xiaomi MiMo** (`mimo-v2.6-flash`) | Auditoría/veto de jugadas, thinking | `MIMO_API_KEY` |
| **Turso (libSQL)** | Base de datos principal | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` |
| **Firebase Firestore** | Sincronización/respaldo | `FIREBASE_SERVICE_ACCOUNT_JSON` |
| **Telegram Bot API** | Interfaz del bot | `BOT_TOKEN`, `CHAT_ID` |

## Datos históricos

| Fuente | Qué aporta | Costo |
|---|---|---|
| **football-data.co.uk** | Resultados, tiros, córners, rojas y cuotas Bet365/Pinnacle de las 5 ligas (2019–2027) | Gratis (CSV) |

## Con key, pendiente de integrar

| API | Qué aporta | Límite | Estado |
|---|---|---|---|
| **SportsAPIPro** | XI confirmado, shotmap con xG/xGOT, estadísticas por jugador, cuotas V4 | Free: 100 req/día | Key en `.env` local; **no** está en el código ni en Render |

## Descartadas

| API | Motivo real | Estado |
|---|---|---|
| **API-Football** | No hay cuenta ni pago. No se usa. | Descartada |
| **Understat** | Bloquea scraping / devuelve página de error. Es gratis, pero no es accesible. | Descartada |
| **FBref** | Responde 403. Es gratis, pero no es accesible. | Descartada |

No se compran APIs de pago para este proyecto.

## Política de APIs de pago

- **No se recomiendan APIs de pago de forma proactiva.**
- Solo se evalúa o recomienda una API de pago **cuando el usuario lo pide explícitamente**.
- Mientras no lo pida, se trabaja con las APIs gratuitas y con las keys que ya existen.
- Si una fuente gratuita se bloquea, se documenta y se sigue con otra; no se propone pagar como primera opción.
