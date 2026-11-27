# Estado real del proyecto

> Documento corto para no perderse. Última actualización: 2026-11-27.

## 1. Qué queremos

Ganarle al mercado de fútbol con un modelo pre-partido. No alcanza con "predecir bien": tiene que superar de forma sostenida el precio de cierre de Pinnacle (menor log-loss), con CLV positivo y yield positivo después del margen de la casa.

## 2. Qué tenemos hoy

- 12.911 partidos de 5 ligas (2019 a 2027) con cuotas de apertura y cierre.
- Modelo Dixon-Coles + regresión logística multinomial.
- Backtest walk-forward y gate automático que bloquea apuestas.
- Producción en Render/Telegram, con el gate cerrado.
- Menú numerado `/partidos` y `/vivo`: el usuario elige el partido por número y la IA analiza solo ese partido.
- Fuentes: ESPN y FotMob (gratis, no oficiales), 5Dollar (Pro ~US$5/mes), TheOddsAPI (free con tope), Open-Meteo (gratis) y SportsAPIPro Free (key local, aún no integrada). Inventario completo en [APIS.md](APIS.md).

## 3. Qué medimos y qué pasó

| Prueba | Resultado | Veredicto |
|---|---|---|
| Modelo fundamental vs mercado | 1,00498 vs 0,97115 | Pierde |
| ML base vs cierre | 0,97107 vs 0,96591 | Pierde |
| Contexto (H2H, tabla, congestión) | 0,97632 | No aporta |
| xG histórico (FotMob) | Mejora ~0,004, pero no alcanza al cierre | No alcanza |
| Mezcla xG + mercado 50/50 | 0,94496 vs cierre 0,94115 | Pierde por 0,0038 |
| Gate de producción | 0,96554 vs 0,96322; yield −5,34% | Rechazado |

Ninguna prueba dio una ventaja estable. Las que parecían positivas se cayeron al ampliar la muestra.

## 4. Qué nos falta

**Una ventaja real.** No es una liga, no es más xG, no es más contexto. Es información que el mercado no tenga o que incorpore tarde:

- alineación confirmada (XI real, no solo la lista de bajas),
- lesiones o suspensiones de último minuto,
- movimiento de cuotas desde la apertura hasta el cierre,
- timing de entrada.

Y falta demostrar que esa información mejora el log-loss y el CLV en una muestra forward, no solo en un backtest.

## 5. Por qué una liga (y por qué no Serie A)

Serie A no tiene nada especial. La elegí por una diferencia de 0,0015 de log-loss que es ruido estadístico y no es estable por temporada. **Queda retirada como argumento.**

Una liga sirve para reducir variables y poder auditar: un fixture, un conjunto de equipos, una calibración, un mercado. La liga propuesta es **LaLiga**: 869 partidos de holdout, es la liga que seguís y la podés revisar. No porque tenga edge: hoy no lo tiene. Es el campo de prueba.

## 6. Próximo paso concreto

Piloto de 50 partidos de LaLiga:

1. Bajar XI confirmado y cuotas en dos momentos (T-24h y T-1h) con SportsAPIPro Free. Con 100 requests/día alcanza para ~50 partidos si usamos 2 requests por partido.
2. Medir si el XI confirmado mejora el log-loss del modelo base.
3. Medir el CLV de apuestas simuladas contra la cuota de cierre.
4. Si no mejora, se descarta y no se apuesta.

## 7. Qué no vamos a hacer

- Más backfill de xG.
- Más features de contexto.
- Abrir el gate sin muestra forward.
- Apostar dinero real.
- Declarar edge por una diferencia menor a 0,01 de log-loss.
- Elegir una liga por un resultado que está dentro del ruido.
- Volver a agregar ligas sin holdout.
- Recomendar APIs de pago sin que el usuario lo pida explícitamente.
