# Agente Deportivo Quant — Documentación Real (`v2_puro`)

Motor cuantitativo de análisis futbolístico en **pre-partido** (`/hoy`, `/ticket`) y **en vivo** (`/radar`, consultas por partido), ejecutado en Node.js puro (`node:sqlite` nativo), persistido en **Turso (libSQL)** y auditado en tiempo real por **Xiaomi MiMo (`mimo-v2.6-flash`)**.

> **Filosofía del proyecto:** cero cuotas inventadas en tickets; si no hay precio real, no se arma ticket. Los precios derivados de 1X2 se usan solo como referencia y se etiquetan como derivados. Medición empírica de cada decisión contra el resultado real y contra la cuota de cierre (**CLV**).

> **Estado en lenguaje simple:** [ESTADO.md](ESTADO.md).
> **Inventario de APIs:** [APIS.md](APIS.md).

---

## Arquitectura actual (lo que corre hoy)

| Capa | Módulos principales | Qué hace exactamente |
|---|---|---|
| **Fuentes reales ($0 / bajo presupuesto)** | [espn_cliente.js](ia/vivo/espn_cliente.js), [fotmob_cliente.js](ia/vivo/fotmob_cliente.js), [five_dollar_cliente.js](ia/vivo/five_dollar_cliente.js), [odds_feed.js](ia/odds_feed.js), [clima_estadio.js](ia/vivo/clima_estadio.js), [plantilla_xg.js](ia/vivo/plantilla_xg.js) | ESPN (`scoreboard`, `summary`, `/standings`, `roster` xG), FotMob (árbitro + tarjetas/penales, lesionados/suspendidos pre-XI, `expected_goals` y toques en área en vivo), 5DollarFootballAPI (cuotas multi-mercado pre + live y `dangerousAttacks`) y Open-Meteo (clima del estadio). |
| **Modelo matemático (`v2_puro`)** | [modelo_estado.js](ia/vivo/modelo_estado.js), [selector_previa.js](ia/vivo/selector_previa.js), [selector_vivo.js](ia/vivo/selector_vivo.js), [banca_kelly.js](ia/vivo/banca_kelly.js), [armador_tickets.js](ia/vivo/armador_tickets.js) | Bivariante Dixon-Coles, fuerza por sede (casa/visita), ajuste por lesiones/portero/rotación, ajustes heurísticos de momentum/game-state en vivo (no son un Hawkes/Markov ajustado formalmente), anti-trampas (vestuario, partidos juveniles, vuelta decidida), Kelly fraccional y armador de tickets (`1.45+` por pata, sin relleno). |
| **Auditoría IA en tiempo real** | [llm_cliente.js](ia/llm_cliente.js), [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js) | Proveedor único: **Xiaomi MiMo (`mimo-v2.6-flash`)** sobre `api.xiaomimimo.com/v1`. Opera con **thinking completo (`sinThinking: false`)** y hasta **16.384 tokens** de salida (fallback 8.192) tanto en `/hoy` como en `/radar` y `/ticket`, con timeout duro de seguridad, manejo de HTTP `429` con cooldown y circuito abierto ante `401`/`402`. |
| **Guard post-thinking en vivo** | [selector_vivo.js](ia/vivo/selector_vivo.js) (`revalidarCuotasPostThinkingVivo`) | En `/radar` y consultas en vivo, re-consulta la cuota y marcador justo después del análisis de MiMo; si cayó gol, cerró el mercado o la cuota cayó más de ~8 pp implícitos / perdió EV, invalida la jugada antes de enviarla. |
| **Transparencia ante fallo IA** | [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js), [selector_previa.js](ia/vivo/selector_previa.js), [selector_vivo.js](ia/vivo/selector_vivo.js), [formato_telegram.js](ia/vivo/formato_telegram.js) | Si MiMo falla tras el reintento o entra en cooldown `429`, la respuesta avisa explícitamente: `Respondido sin auditoría IA`. |
| **Auditoría empírica + CLV + Memoria** | [auditoria_ia.js](ia/auditoria_ia.js), [previa_aprendizaje.js](ia/previa_aprendizaje.js), [recolector_ml.js](ia/recolector_ml.js), [turso_sync.js](ia/turso_sync.js) | `decisiones_ia` guarda el estado oficial deduplicado por partido/fase/clave y se liquida contra resultado final y `cuota_cierre` (`clv_pct`); `decisiones_ia_log` es un log append-only de cada veredicto IA. Aplica criterio pre-registrado (`CRITERIO_DECISION_IA`) e inyecta memoria propia cerrada (`generarMemoriaParaPrompt`) solo con muestra mínima suficiente (excluyendo ruido por tarjetas rojas). |

---

## Criterio pre-registrado para evaluar la capa IA ([auditoria_ia.js](ia/auditoria_ia.js))

Para evitar racionalizar resultados a posteriori, los umbrales están fijados antes de acumular muestra. **Este indicador es estrictamente diagnóstico (el bot nunca desactiva ni modifica la IA por sí solo; tú decides):**

- **Acumulación (`n < 50` vetos y `n < 100` decisiones cerradas):** estado `RECOLECTANDO_MUESTRA` (hoy arrancando desde `n=0`).
- **Umbral de retiro / ajuste (`n >= 50` vetos o `>= 100` decisiones):** si `unidadesNetas < 0`, o si habiendo **`>= 20` vetos** su acierto es `< 45%`, marca `QUITAR_O_AFLOJAR_IA` como alerta para revisión humana.
- **Umbral de validación positiva:** `>= 20` vetos, `pctAcierto >= 55%` **y** unidades netas `> 0`.
- **CLV en `decisiones_ia`:** se calcula **exclusivamente sobre filas `PREVIA`** (comparar cuotas en vivo tras varios minutos de partido contra el cierre previo no mide edge de precio).

---

## Comandos principales (Telegram y diagnóstico)

- **Menú Telegram:** `/partidos` (lista pre-partido numerada), `/vivo` (lista en vivo numerada), `/paper` (paper trading multi-mercado), `/start` (ayuda).
- **Extras (se escriben a mano):** `/ticket` (combinado), `/banca`, `/encurso`, `/historial`, `/historialdoc`, `/vetos` / `/ia`, `/aprendizaje`.
- **Legacy:** `/hoy` y `/radar` siguen funcionando, pero no se muestran. El flujo recomendado es `/partidos`/`/vivo` + `/paper`.

### Selección por número

El flujo recomendado es no analizar todo:

1. `/partidos` → lista los próximos 24 h, 10 por página.
2. Enviás el número del partido (ej. `3`).
3. El bot analiza **solo ese partido**.

Igual con `/vivo` para partidos en curso. La lista queda guardada por chat 15 minutos; si el partido ya arrancó o terminó, el bot avisa antes de analizar. `/partidos 2` pasa a la página siguiente. La lista vive en memoria: si Render reinicia entre la lista y la selección, hay que pedirla de nuevo.

### Paper trading desde Telegram

- `/paper` — estado del paper pre-partido y live.
- `/paper lista` — últimas jugadas, resultados y vetos.
- `/paper run` — analiza **1 partido nuevo** de LaLiga con el agente multi-mercado.
- `/paper cierre` — liquida resultados, profit y CLV.
- `/paper calibracion` — muestra la calibración live real y su veredicto.
- `/paper eventos` - eventos live registrados (penales, rojas, cambios, lesiones, VAR) y su impacto preliminar.
- `/paper vetadas` - historial de vetos IA: si el modelo acertaba y si el veto fue correcto.
- `/paper mercados` - historial por mercado: acierto y ROI de todos los candidatos, no solo del elegido.
- `/paper stats` - resumen de los últimos 7 días: partidos, candidatos, cierres, aciertos, ROI, vetos y eventos.
- `/paper radar` — corre el radar live en paper.
- `/paper radar cierre` — liquida el live por resultado final (sin CLV).

Las jugadas finales de `/partidos`, `/vivo`, `/radar` y `/ticket` se registran **automáticamente** en paper (deduplicado por partido). Los análisis sin revisión de IA no se mezclan. `/paper run` y `/paper radar` sirven para forzar una corrida.

La IA en modo cambios se activa **solo durante esa corrida** y se restaura al terminar; producción sigue en modo veto. No hay dinero real.
- **Automatización (`0` tokens IA):** [recolector_ml.yml](.github/workflows/recolector_ml.yml) llama cada 20 min a `/collect` en Render para capturar telemetría en vivo (`observaciones_vivo` y `eventos_vivo`) y cerrar partidos/vetos en Turso.
- **Autoanálisis (`0` tokens IA):** [autoanalisis.yml](.github/workflows/autoanalisis.yml) llama a las 09:00 y 18:00 (Argentina) a `/autoanalisis` para analizar partidos próximos y en vivo, guardar todos los candidatos y cerrar pendientes.

```bat
node --test test_vivo_global.js test_rentabilidad_kelly.js
npm run scorecard
```

---

## Calidad y operación

- **CI obligatorio** en cada push/PR (`.github/workflows/ci.yml`): `npm ci`, chequeo de sintaxis y los 157 tests.
- **Chequeo local:** `npm run check` revisa la sintaxis de todos los `.js`.
- **Backup consistente:** `npm run backup` usa `VACUUM INTO` y conserva los últimos 14 backups en `backups/`.
- **Registro de modelos:** `ia/registro_modelos.js` guarda un SHA-256 del candidato y del activo para detectar artefactos cambiados sin gate.
- **`/status` observable:** incluye frescura de datos, estado del circuito IA, sync de Turso, conteos de `decisiones_ia`, `decisiones_ia_log`, predicciones y tickets, gate y `apuestasPermitidas`.

## Fase 0: qué probamos y qué descartamos (gratis)

`npm run experimento:contexto` agrega H2H, casa/fuera, tabla y congestión. Resultado en 9.360 filas walk-forward: el contexto **no mejoró** el log-loss (ML base 0,97107; con contexto 0,97632; mercado cierre 0,96591) y se descartó.

El xG histórico se probó con un backfill temporal de FotMob y **se descartó**: no cerró el gap contra el cierre de Pinnacle. Se borraron los datos descargados y los scripts de backfill para no arrastrar complejidad; no queda ninguna dependencia de esa rama.

### Diagnóstico por liga (holdout 2425–2627, misma metodología)

| Liga | N | ML | Cierre | Mezcla 50/50 | Δ mezcla−cierre |
|---|---:|---:|---:|---:|---:|
| Serie A | 860 | 0,95736 | 0,95534 | **0,95385** | **−0,00149** |
| LaLiga | 869 | 0,94796 | 0,94029 | 0,94248 | +0,00219 |
| Premier League | 760 | 0,98592 | 0,97391 | 0,97941 | +0,00550 |
| Bundesliga | 612 | 0,98379 | 0,96602 | 0,97167 | +0,00565 |
| Ligue 1 | 612 | 0,98010 | 0,95643 | 0,96593 | +0,00950 |

Serie A fue la única con señal positiva, pero por solo 0,0015 y sin estabilidad por temporada: es ruido. **No hay edge estable en ninguna liga.** La liga no es la ventaja; es una decisión operativa para reducir variables. Propuesta: **LaLiga** por volumen (869 partidos de holdout) y familiaridad, no por señal. El piloto de XI ya se hizo: el valor del XI está priceado por el mercado. El próximo foco es bajas/rotación y timing forward; no más backfill de xG.

### Piloto XI (SportsAPIPro Free)

`npm run piloto:xi` usó 50 partidos de LaLiga 2025-26 con XI confirmado y valor de mercado:

- 50/50 con XI, **100% de cobertura**, 72 requests.
- El valor del XI correlaciona **0,96** con la probabilidad del mercado: ya está priceado.
- Agregar el XI al modelo no mejora el log-loss; el CV con 50 partidos es inestable y empeora.
- Las **bajas** tienen correlación parcial **−0,25** con el mercado: señal débil, no concluyente.
- El modelo sin XI en LaLiga 2025-26: log-loss **0,9345** vs cierre **0,9484**, pero **CLV −1,51%** y yield **+6,32%** (IC incluye 0). No es edge monetizable.
- El CLV histórico real no se puede medir sin cuotas T-1h posteriores al XI; requiere forward.

**Conclusión:** no construir una feature de valor del XI. El mercado ya la tiene. El siguiente foco es **bajas/rotación y timing forward**, no más XI bruto.

### Calibración live (muestra real)

`npm run calibracion:vivo` mide el 1X2 del modelo contra la cuota live y la probabilidad de “al menos un gol más” sobre `observaciones_vivo`.

Estado actual: **13 observaciones cerradas, 5 con cuota live**.

- Modelo 1X2: log-loss **2,268** vs mercado **1,918** (Δ +0,350; el modelo está peor).
- Veredicto: **muestra insuficiente (5/100); no se calibra ni se apuesta**.
- El colector ahora pide cuota live real a 5Dollar (antes solo usaba caché), para que la muestra crezca.

No se ajusta ningún parámetro con esta muestra. `/paper calibracion` muestra el reporte en Telegram.

También se corrigió un fallo del colector: las observaciones guardaban `live_h/live_d/live_a` y `lambda_vivo` en **null** porque no pasaba el objeto `cuotas` ni las lambdas. Ahora sí se guardan; sin eso la muestra con cuota no podía crecer.

### Eventos live (registro, no calibración)

`ia/eventos_vivo.js` registra los eventos que ve ESPN en cada partido:

- **Qué:** gol, penal, roja, amarilla, cambio, lesión y VAR.
- **Dónde:** tabla `eventos_vivo` en SQLite/Turso, con minuto, equipo, texto, cuota live, lambdas y marcador.
- **IA:** el dossier live incluye `enVivo.eventos`; el prompt aclara que un penal o una roja **no son señal automática** porque el mercado también los ve.
- **Vista:** `/paper eventos` muestra el conteo y el impacto preliminar (movimiento de cuota y gol en los 10 minutos siguientes).

Estado actual: **40 eventos capturados** en la primera corrida real (21 cambios, 7 amarillas, 3 rojas, 2 lesiones, 1 penal, 1 gol). La muestra por tipo es insuficiente para concluir nada. No se calibró ningún multiplicador de evento.

Límite honesto: registrar el evento no crea edge. El edge solo existiría si el modelo cuantifica mejor que el mercado cuánto cambia la probabilidad, y eso todavía no está demostrado.

### Historial de vetos IA (sin apuesta)

Cuando la IA veta, la jugada original del modelo no se pierde. `decisiones_ia` guarda:

- mercado y clave original,
- cuota y probabilidad del modelo,
- minuto y marcador al momento del veto,
- razón del veto.

Al cerrar el partido, el centinela calcula `outcome_original` (si el modelo tenía razón) y `veto_acertado` (si la IA hizo bien en vetar). `/paper vetadas` muestra ambos:

- **Modelo acertó/falló**: mide la calidad del pronóstico.
- **Veto correcto/falló**: mide si la IA evitó una pérdida o botó un ganador.
- **ROI hipotético del modelo**: retorno medio por pronóstico con la cuota original. No es una apuesta ni dinero real.

Además, si la IA veta después de que el modelo ya había guardado el snapshot en `predicciones_ia`, se corrige a `aprobado=0` y `prediccion_vetada=1`, para que el cierre no lo confunda con una apuesta aprobada.

Estado local: **24 vetos registrados, pendientes de cierre**. La muestra todavía no permite concluir si el modelo o el veto son mejores. No son apuestas y no tocan el gate.

### Ranking de jugadas e historial por mercado

Cada análisis (pre-partido y vivo) ahora devuelve cuatro líneas:

1. **Recomendada:** la jugada oficial del agente o `SIN JUGADA`.
2. **Más probable:** la que más chance tiene de salir, aunque no sea rentable.
3. **Mejor valor:** la de mayor EV, aunque sea poco probable.
4. **Alternativa:** segunda opción razonable.

Además, `candidatos_jugadas` guarda **todos** los mercados evaluados, no solo el elegido: 1X2, doble oportunidad, DNB, totales, BTTS, 1T, hándicap, etc. Al cerrar el partido se evalúa cada uno con el resultado real y se calcula acierto y ROI.

`/paper mercados` muestra qué mercados están funcionando. Con menos de 30 casos por mercado no se concluye nada.

`/paper stats` resume los últimos 7 días: partidos analizados, candidatos guardados, cerrados, aciertos, ROI medio, vetos IA y eventos live. La tabla `candidatos_jugadas` se sincroniza con Turso/Firebase y se hidrata al arrancar Render, así el historial no se pierde cuando el servicio se reinicia.

El **autoanálisis** corre dos veces al día (09:00 y 18:00 Argentina) sin usar IA: analiza partidos próximos y en vivo, guarda todos los candidatos y cierra los pendientes. No necesitás consultar partidos para que el historial crezca.

Esto separa dos cosas que antes se confundían:

- **Qué es más probable que pase** (Over 1.5, 87%).
- **Qué conviene apostar** (solo si tiene EV positivo y cuota suficiente).

Hoy, en Columbus–Miami, el ranking real dio:

- Recomendada: **SIN JUGADA**.
- Más probable: **Más de 1.5 goles** (87%, cuota 1.10).
- Mejor valor: **Menos de 2.5 goles** (31%, cuota 3.10, EV −3.5%).
- Alternativa: **Menos de 3.5 goles** (53%, cuota 1.83).

Ninguna supera el filtro. El mercado ya las tiene priceadas.

### Paper agent multi-mercado (sin dinero real)

`npm run paper:agente` analiza los próximos partidos de LaLiga, escanea **todos los mercados con cuota real** y deja que MiMo elija entre los candidatos o vete. `npm run paper:cierre` liquida resultados, profit y CLV.

Primer lote (28–30 nov 2026): **9 partidos, 3 jugadas Over 2.5 con cuota real y 6 vetadas**. Resultados pendientes de cierre. El agente no apuesta dinero real y no toca el gate.

## Seguridad operativa

- **`/collect` protegido:** requiere `COLECTA_TOKEN` por header `x-collect-token` o `Authorization: Bearer ...`. Sin token configurado responde `503`; token inválido `403`; recolección concurrente `409`. Configurá el mismo valor en Render y en GitHub Secrets (`COLECTA_TOKEN`).
- **Apuestas bloqueadas por defecto:** si el gate no está aprobado, `/hoy`, `/ticket` y `/radar` no arman tickets ni muestran stake. Para paper trading/manual existe el override explícito `PERMITIR_APUESTAS_SIN_GATE=1`; no lo uses para dinero real.
- **IA en modo veto:** por defecto MiMo solo puede vetar. Cambiar de jugada o rescatar requiere `IA_PERMITIR_CAMBIOS=1`, y no debería habilitarse hasta demostrar valor incremental con CLV/ROI.
- **Combinados sin familia repetida:** dos patas de la misma familia (dos Over, dos DNB, etc.) están correlacionadas y no se combinan por defecto.
- **Scorecard único:** `npm run scorecard` muestra gate, log-loss vs Pinnacle, yield, ligas con holdout, muestra IA y conteos reales de la base.

---

## Limitaciones reales declaradas (al día de hoy)

1. **Gate rechazado:** el holdout de 3.910 partidos dio log-loss **0.96554** vs Pinnacle **0.96322** y yield **-5,34%** (IC95 **[-12,51 ; +1,83]**) con 1.470 apuestas. El modelo **no tiene edge demostrado**. Por defecto, `/hoy`, `/ticket` y `/radar` **no arman apuestas** si el gate no está aprobado; solo muestran análisis. La única excepción es `PERMITIR_APUESTAS_SIN_GATE=1` (paper/manual). No usar dinero real con este estado.
2. **Ablación pre-partido:** `npm run ablation` con 12.911 partidos mostró que el modelo fundamental (sin cuotas) tiene log-loss **1,00498** vs mercado **0,97115**; apostarlo dio yield **-11,94%** y CLV **-3,77%**. La señal fundamental actual no le gana al mercado. El xG histórico tampoco cierra el gap (ver Fase 0). El edge no existe con estos datos; el XI confirmado por sí solo tampoco alcanza (ver Piloto XI). Hay que buscar bajas/rotación o timing de cuotas, o no apostar.
3. **Muestra de producción casi nula:** `decisiones_ia`, `predicciones_ia` y las capas de calibración/ML están en fase inicial (`iaVetosCerrados: 0`). Con 0–100 decisiones cerradas no se puede afirmar nada sobre la IA ni sobre el motor en vivo; se necesita muestra real y CLV.
4. **Cobertura de validación parcial:** solo 5 de las 15 ligas (`E0, SP1, I1, D1, F1`) tienen holdout. Las 10 extra se ajustaron en el pasado sin re-ejecutar el gate; el script de expansión se eliminó para no seguir agregando ligas sin validación. [validar_real.js](ia/validar_real.js) solo evalúa jugadas con cuota real y no incluye forma histórica ni commentary; no es un backtest completo del motor en vivo.
5. **Latencia en vivo con thinking completo:** al priorizar `sinThinking: false` y hasta 16.384 tokens, `/radar` tarda ~40–80 s; existe `revalidarCuotasPostThinkingVivo` y un timeout duro de seguridad antes de entregar el precio al usuario.
6. **Riesgo financiero:** este software es una herramienta estadística experimental; apostar dinero conlleva riesgo real de pérdida.
7. **Paper en Render es efímero:** las decisiones de `/paper` se guardan en JSON locales. Si Render reinicia o se redeploya, el historial de paper se pierde; no está en Turso. Para persistencia real hay que moverlo a la base.
