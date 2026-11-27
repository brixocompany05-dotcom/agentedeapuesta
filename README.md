# Agente Deportivo Quant — Documentación Real (`v2_puro`)

Motor cuantitativo de análisis futbolístico en **pre-partido** (`/hoy`, `/ticket`) y **en vivo** (`/radar`, consultas por partido), ejecutado en Node.js puro (`node:sqlite` nativo), persistido en **Turso (libSQL)** y auditado en tiempo real por **Xiaomi MiMo (`mimo-v2.6-flash`)**.

> **Filosofía del proyecto:** cero cuotas sintéticas o simuladas, cero relleno de tickets por debajo de `1.45` o `-EV`, y medición empírica de cada decisión contra el resultado real y contra la cuota de cierre (**CLV**).

---

## Arquitectura actual (lo que corre hoy)

| Capa | Módulos principales | Qué hace exactamente |
|---|---|---|
| **Fuentes reales ($0 / bajo presupuesto)** | [espn_cliente.js](ia/vivo/espn_cliente.js), [fotmob_cliente.js](ia/vivo/fotmob_cliente.js), [five_dollar_cliente.js](ia/vivo/five_dollar_cliente.js), [odds_feed.js](ia/odds_feed.js), [clima_estadio.js](ia/vivo/clima_estadio.js), [plantilla_xg.js](ia/vivo/plantilla_xg.js) | ESPN (`scoreboard`, `summary`, `/standings`, `roster` xG), FotMob (árbitro + tarjetas/penales, lesionados/suspendidos pre-XI, `expected_goals` y toques en área en vivo), 5DollarFootballAPI (cuotas multi-mercado pre + live y `dangerousAttacks`), TheOddsAPI (`eu` Pinnacle/Betfair/Bet365 como respaldo con caché 4h/liga y tope diario) y Open-Meteo (clima del estadio). |
| **Modelo matemático (`v2_puro`)** | [modelo_estado.js](ia/vivo/modelo_estado.js), [selector_previa.js](ia/vivo/selector_previa.js), [selector_vivo.js](ia/vivo/selector_vivo.js), [banca_kelly.js](ia/vivo/banca_kelly.js), [armador_tickets.js](ia/vivo/armador_tickets.js) | Bivariante Dixon-Coles, fuerza por sede (casa/visita), ajuste por lesiones/portero/rotación, proceso de Hawkes/Markov en vivo, anti-trampas (vestuario, partidos juveniles, vuelta decidida), Kelly fraccional y armador de tickets (`1.45+` por pata, sin relleno). |
| **Auditoría IA en tiempo real** | [llm_cliente.js](ia/llm_cliente.js), [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js) | Proveedor único: **Xiaomi MiMo (`mimo-v2.6-flash`)** sobre `api.xiaomimimo.com/v1`. Opera con **thinking completo (`sinThinking: false`)** y **`8192` tokens** tanto en `/hoy` como en `/radar` y `/ticket` (1 reintento automático ante fallo transitorio, manejo de HTTP `429` con cooldown y circuito abierto ante `401`/`402`). |
| **Guard post-thinking en vivo** | [selector_vivo.js](ia/vivo/selector_vivo.js) (`revalidarCuotasPostThinkingVivo`) | En `/radar` y consultas en vivo, re-consulta la cuota y marcador justo después del análisis de MiMo; si cayó gol, cerró el mercado o la cuota cayó más de ~8 pp implícitos / perdió EV, invalida la jugada antes de enviarla. |
| **Transparencia ante fallo IA** | [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js), [selector_previa.js](ia/vivo/selector_previa.js), [selector_vivo.js](ia/vivo/selector_vivo.js), [formato_telegram.js](ia/vivo/formato_telegram.js) | Si MiMo falla tras el reintento o entra en cooldown `429`, la respuesta avisa explícitamente: `Respondido sin auditoría IA`. |
| **Auditoría empírica + CLV + Memoria** | [auditoria_ia.js](ia/auditoria_ia.js), [previa_aprendizaje.js](ia/previa_aprendizaje.js), [recolector_ml.js](ia/recolector_ml.js), [turso_sync.js](ia/turso_sync.js) | Registra cada `VETO`, `CAMBIO` y `APROBADA` en `decisiones_ia` (SQLite + Turso), liquida contra resultado final y `cuota_cierre` (`clv_pct`), aplica criterio pre-registrado (`CRITERIO_DECISION_IA`), e inyecta memoria propia cerrada (`generarMemoriaParaPrompt`) solo cuando existe muestra mínima suficiente (excluyendo ruido por tarjetas rojas). |

---

## Criterio pre-registrado para evaluar la capa IA ([auditoria_ia.js](ia/auditoria_ia.js))

Para evitar racionalizar resultados a posteriori, los umbrales están fijados antes de acumular muestra. **Este indicador es estrictamente diagnóstico (el bot nunca desactiva ni modifica la IA por sí solo; tú decides):**

- **Acumulación (`n < 50` vetos y `n < 100` decisiones cerradas):** estado `RECOLECTANDO_MUESTRA` (hoy arrancando desde `n=0`).
- **Umbral de retiro / ajuste (`n >= 50` vetos o `>= 100` decisiones):** si `unidadesNetas < 0`, o si habiendo **`>= 20` vetos** su acierto es `< 45%`, marca `QUITAR_O_AFLOJAR_IA` como alerta para revisión humana.
- **Umbral de validación positiva:** `>= 20` vetos, `pctAcierto >= 55%` **y** unidades netas `> 0`.
- **CLV en `decisiones_ia`:** se calcula **exclusivamente sobre filas `PREVIA`** (comparar cuotas en vivo tras varios minutos de partido contra el cierre previo no mide edge de precio).

---

## Comandos principales (Telegram y diagnóstico)

- **Telegram:** `/hoy` (tickets pre-partido), `/radar` (jugadas en vivo), `/ticket` (combinado automático o revisión manual de patas con cuotas), `/encurso`, `/historial`, `/historialdoc` (exporta HTML/CSV por día o mes), `/vetos` / `/ia` (scorecard real de vetos, cambios, ROI y CLV), `/aprendizaje`, `/banca`.
- **Automatización (`0` tokens IA):** [recolector_ml.yml](.github/workflows/recolector_ml.yml) llama cada 20 min a `/collect` en Render para capturar telemetría en vivo (`observaciones_vivo`) y cerrar partidos/vetos en Turso.

```bat
node --test test_vivo_global.js test_rentabilidad_kelly.js
```

---

## Limitaciones reales declaradas (al día de hoy)

1. **Muestra acumulada inicial en producción:** tanto el modelo walk-forward en vivo (`observaciones_vivo`) como `decisiones_ia` están en fase temprana de recolección (`iaVetosCerrados: 0`). Hasta superar `n >= 50-100` decisiones cerradas y medir **CLV** + unidades salvadas, no se puede afirmar ventaja neta de la capa IA.
2. **Latencia en vivo con thinking completo:** al priorizar `sinThinking: false` y `8192` tokens en todas las jugadas, `/radar` tarda ~40–80 s; por eso existe `revalidarCuotasPostThinkingVivo` antes de entregar el precio al usuario.
3. **MLE histórico:** [ampliar_mle_ligas.js](ia/ampliar_mle_ligas.js) cubre 15 ligas gratuitas de `football-data.co.uk`; el resto del mundo combina prior global + estadísticas reales de temporada de ESPN + xG de plantilla + FotMob.
4. **Riesgo financiero:** este software es una herramienta estadística experimental; apostar dinero conlleva riesgo real de pérdida.
