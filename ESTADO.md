# Estado real del proyecto

> Documento corto para no perderse. Última actualización: 2026-11-28.

## 1. Qué queremos

Ganarle al mercado de fútbol con un modelo pre-partido. No alcanza con "predecir bien": tiene que superar de forma sostenida el precio de cierre de Pinnacle (menor log-loss), con CLV positivo y yield positivo después del margen de la casa.

## 2. Qué tenemos hoy

- 12.911 partidos de 5 ligas (2019 a 2027) con cuotas de apertura y cierre.
- Modelo Dixon-Coles + regresión logística multinomial.
- Backtest walk-forward y gate automático que bloquea apuestas.
- Producción en Render/Telegram, con el gate cerrado.
- Menú numerado `/partidos` y `/vivo`: el usuario elige el partido por número y la IA analiza solo ese partido.
- Paper agent multi-mercado: escanea todos los mercados con cuota real y MiMo elige o veta; sin dinero real.
- Paper trading desde Telegram: `/paper`, `/paper run`, `/paper cierre`, `/paper calibracion`, `/paper eventos`, `/paper vetadas`, `/paper mercados`, `/paper stats`, `/paper radar`, `/paper radar cierre`.
- Registro de eventos live: penales, rojas, cambios, lesiones, amarillas y VAR en `eventos_vivo`, con minuto, cuota y lambdas. La IA los recibe en el dossier; el impacto no está calibrado.
- Autoanálisis programado dos veces al día (09:00 y 18:00 Argentina, `$0 IA`): analiza partidos próximos y en vivo, guarda todos los candidatos y cierra pendientes sin que el usuario consulte.
- Registro automático: las jugadas finales de `/partidos`, `/vivo`, `/radar` y `/ticket` se guardan en paper; `/hoy` y `/radar` quedaron como legacy fuera del menú principal.
- Fuentes: ESPN y FotMob (gratis, no oficiales), 5Dollar (Pro ~US$5/mes), Open-Meteo (gratis) y SportsAPIPro Free (cliente integrado para piloto; no producción). Inventario completo en [APIS.md](APIS.md).

## 3. Qué medimos y qué pasó

| Prueba | Resultado | Veredicto |
|---|---|---|
| Modelo fundamental vs mercado | 1,00498 vs 0,97115 | Pierde |
| ML base vs cierre | 0,97107 vs 0,96591 | Pierde |
| Contexto (H2H, tabla, congestión) | 0,97632 | No aporta |
| xG histórico (FotMob) | Mejora ~0,004, pero no alcanza al cierre | No alcanza |
| Mezcla xG + mercado 50/50 | 0,94496 vs cierre 0,94115 | Pierde por 0,0038 |
| XI confirmado (SportsAPIPro, 50 partidos) | 100% cobertura; valor del XI correlaciona 0,96 con el mercado | El XI bruto ya está priceado; no aporta |
| Bajas/rotación (señal parcial) | Correlación parcial −0,25 con el mercado | Señal débil; ampliar muestra |
| Modelo sin XI en LaLiga 2025-26 | 0,9345 vs cierre 0,9484; CLV −1,51%; yield +6,32% (IC incluye 0) | No es edge monetizable |
| Paper agent multi-mercado (28–30 nov) | 9 partidos: 3 Over 2.5 con cuota real, 6 vetos | Pendiente de cierre/CLV |
| Calibración live (13 cerradas, 5 con cuota) | Modelo 2,268 vs mercado 1,918; Δ +0,350 | Muestra insuficiente; señal negativa |
| Eventos live registrados | 40 eventos: 21 cambios, 7 amarillas, 3 rojas, 2 lesiones, 1 penal, 1 gol | Registro listo; impacto sin calibrar |
| Historial de vetos IA | 24 vetos registrados; 0 cerrados en la base local | Pendiente de cierre; ya mide modelo vs veto |
| Ranking e historial por mercado | 10 candidatos guardados en Columbus–Miami; 0 cerrados | Separa “más probable” de “mejor valor”; falta muestra |
| Estadísticas del motor (7 días) | 1 partido / 10 candidatos / 0 cerrados | Esperando cierres para acierto y ROI |
| Gate de producción | 0,96554 vs 0,96322; yield −5,34% | Rechazado |

Ninguna prueba dio una ventaja estable. Las que parecían positivas se cayeron al ampliar la muestra.

Se corrigió un fallo que frenaba la calibración: el colector guardaba `live_h/live_d/live_a` y `lambda_vivo` en **null** porque no pasaba `cuotas` ni las lambdas. Ahora las observaciones forward sí guardan el precio y las lambdas del modelo.

## 4. Qué nos falta

**Una ventaja real.** No es una liga, no es más xG, no es más contexto. Es información que el mercado no tenga o que incorpore tarde:

- bajas/suspensiones de último minuto y rotación inesperada (no el valor bruto del XI, que el mercado ya pricea),
- movimiento de cuotas después del anuncio del XI,
- impacto real de eventos live (penal, roja, cambio, lesión) sobre el próximo gol y el resultado,
- cerrar los vetos IA y comparar el acierto del modelo contra el acierto del veto,
- timing de entrada y CLV forward.

Y falta demostrar que esa información mejora el log-loss y el CLV en una muestra forward, no solo en un backtest.

## 5. Por qué una liga (y por qué no Serie A)

Serie A no tiene nada especial. La elegí por una diferencia de 0,0015 de log-loss que es ruido estadístico y no es estable por temporada. **Queda retirada como argumento.**

Una liga sirve para reducir variables y poder auditar: un fixture, un conjunto de equipos, una calibración, un mercado. La liga propuesta es **LaLiga**: 869 partidos de holdout, es la liga que seguís y la podés revisar. No porque tenga edge: hoy no lo tiene. Es el campo de prueba.

## 6. Próximo paso concreto

1. Recolectar **100+ observaciones live con cuota real**. Sin eso no se calibra nada.
2. Acumular **30+ eventos por tipo** (penal, roja, cambio, lesión) con cuota antes/después para medir impacto; hoy hay 40 eventos totales y no alcanza.
3. Cerrar los **vetos IA** y mirar `/paper vetadas`: si el modelo acierta más que el veto, la IA está botando valor; si acierta menos, el veto está protegiendo.
4. Dejar correr el **autoanálisis** dos veces al día y acumular **30+ candidatos cerrados por mercado**; revisar `/paper mercados` y `/paper stats` para ver qué jugada tiene ROI real, no solo cuál parece probable.
5. Cerrar el primer lote del paper agent el 30/11 y medir **CLV/yield**.
6. Si el CLV es positivo, ampliar la muestra forward; si no, se para.
7. El gate sigue cerrado y no se apuesta dinero real.

## 7. Qué no vamos a hacer

- Más backfill de xG.
- Más features de contexto.
- Abrir el gate sin muestra forward.
- Apostar dinero real.
- Declarar edge por una diferencia menor a 0,01 de log-loss.
- Elegir una liga por un resultado que está dentro del ruido.
- Volver a agregar ligas sin holdout.
- Recomendar APIs de pago sin que el usuario lo pida explícitamente.
- Construir una feature de "valor del XI": el mercado ya la pricea (r=0,96).
- Medir CLV con datos históricos sin cuotas T-1h posteriores al XI.
- Calibrar el modelo live con menos de 100 observaciones: sería maquillaje.
