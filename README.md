# Agente Deportivo Quant — `v2_puro`

Motor cuantitativo de análisis futbolístico en **pre-partido** (`/partidos`, `/ticket`) y **en vivo** (`/vivo`, `/radar`), ejecutado en Node.js puro (`node:sqlite` nativo), persistido en **Turso (libSQL)** y auditado por **Xiaomi MiMo (`mimo-v2.6-flash`)**.

> **Filosofía del proyecto:** cero cuotas inventadas en tickets; si no hay precio real, no se arma ticket. Medición empírica de cada decisión contra el resultado real y contra la cuota de cierre (**CLV**).
>
> **Filosofía de evidencia:** aquí NO se guardan conclusiones ni resultados históricos en documentos. Ningún número de este repo es una verdad heredada: toda conclusión se **re-mide** corriendo los scripts de validación. Un documento con resultados viejos se borra, no se cita. Si querés saber cómo está el modelo HOY, corré el script, no leas un archivo.

## Evidencia: scripts, no documentos

Cada veredicto se reproduce con un comando. Si el script no puede regenerar una conclusión, esa conclusión no existe.

| Comando | Qué mide ahora mismo |
|---|---|
| `npm run scorecard` | Gate completo: log-loss vs Pinnacle cierre, yield, IC95, muestra IA, conteos reales |
| `npm run ablation` | Aporte del modelo fundamental sin cuotas (walk-forward) |
| `npm run experimento:contexto` | Si H2H/tabla/congestión agregan algo (agrega y descarta por sí solo) |
| `npm run diagnostico:ligas` | Log-loss por liga vs cierre de mercado |
| `npm run piloto:xi` | Si el XI confirmado aporta sobre el precio (requiere re-descargar datos) |
| `npm run calibracion:vivo` | Calibración 1X2 live del modelo contra cuota live real |
| `npm run eventos:vivo` | Registro de eventos live (penal, roja, cambio, lesión) e impacto preliminar |
| `npm run paper:cierre` / `npm run paper:radar:cierre` | Liquidación de paper: profit, CLV |
| `npm run validar:real` | Evaluación de jugadas con cuota real |
| `/paper stats`, `/paper mercados`, `/paper vetadas` (Telegram) | Estado actual de la muestra de producción |

Reglas de este repo derivadas de esa filosofía:

1. **No se guardan documentos de "estado del proyecto"** con resultados congelados.
2. **No se declaran conclusiones que un script no pueda reproducir.**
3. **Un cambio de veredicto sin re-medición es maquillaje.**
4. La IA (y las personas) citan datos de corridas recientes, no de archivos viejos.

---

## Arquitectura actual

| Capa | Módulos principales | Qué hace exactamente |
|---|---|---|
| **Fuentes reales ($0 / bajo presupuesto)** | [espn_cliente.js](ia/vivo/espn_cliente.js), [fotmob_cliente.js](ia/vivo/fotmob_cliente.js), [five_dollar_cliente.js](ia/vivo/five_dollar_cliente.js), [odds_feed.js](ia/odds_feed.js), [clima_estadio.js](ia/vivo/clima_estadio.js), [plantilla_xg.js](ia/vivo/plantilla_xg.js) | ESPN (`scoreboard`, `summary`, `/standings`, `roster` xG), FotMob (árbitro + tarjetas/penales, lesionados/suspendidos pre-XI, `expected_goals` y toques en área en vivo), 5DollarFootballAPI (cuotas multi-mercado pre + live y `dangerousAttacks`) y Open-Meteo (clima del estadio). |
| **Modelo matemático (`v2_puro`)** | [modelo_estado.js](ia/vivo/modelo_estado.js), [selector_previa.js](ia/vivo/selector_previa.js), [selector_vivo.js](ia/vivo/selector_vivo.js), [banca_kelly.js](ia/vivo/banca_kelly.js), [armador_tickets.js](ia/vivo/armador_tickets.js) | Bivariante Dixon-Coles (fit MLE en [fit_dixon_coles.js](ia/fit_dixon_coles.js)), fuerza por sede (casa/visita), ajuste por lesiones/portero/rotación, ajustes heurísticos de momentum/game-state en vivo (no son un Hawkes/Markov ajustado formalmente), anti-trampas (vestuario, partidos juveniles, vuelta decidida), Kelly fraccional y armador de tickets (`1.45+` por pata, sin relleno). |
| **Auditoría IA en tiempo real** | [llm_cliente.js](ia/llm_cliente.js), [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js) | Proveedor único: **Xiaomi MiMo (`mimo-v2.6-flash`)** sobre `api.xiaomimimo.com/v1`. Thinking completo en `/vivo` y `/partidos`, hasta 16.384 tokens de salida, timeout duro, manejo de HTTP `429` con cooldown y circuito abierto ante `401`/`402`. La IA juzga con TODOS los candidatos EV+ con cuota real, no solo los que el modelo aprobó. |
| **Guard post-thinking en vivo** | [selector_vivo.js](ia/vivo/selector_vivo.js) (`revalidarCuotasPostThinkingVivo`) | Re-consulta la cuota y marcador justo después del análisis de MiMo; si cayó gol, cerró el mercado o la cuota cayó más de ~8 pp implícitos / perdió EV, invalida la jugada antes de enviarla. |
| **Transparencia ante fallo IA** | [ia_tiempo_real.js](ia/vivo/ia_tiempo_real.js), [formato_telegram.js](ia/vivo/formato_telegram.js) | Si MiMo falla tras el reintento o entra en cooldown `429`, la respuesta avisa explícitamente: `Respondido sin auditoría IA`. |
| **Auditoría empírica + CLV + Memoria** | [auditoria_ia.js](ia/auditoria_ia.js), [previa_aprendizaje.js](ia/previa_aprendizaje.js), [recolector_ml.js](ia/recolector_ml.js), [turso_sync.js](ia/turso_sync.js) | `decisiones_ia` guarda el estado oficial deduplicado por partido/fase/clave y se liquida contra resultado final y `cuota_cierre` (`clv_pct`); `decisiones_ia_log` es un log append-only de cada veredicto IA. `candidatos_jugadas` guarda TODOS los mercados evaluados y se cierra con resultado real. |

## Criterio pre-registrado para evaluar la capa IA ([auditoria_ia.js](ia/auditoria_ia.js))

Para evitar racionalizar resultados a posteriori, los umbrales están fijados antes de acumular muestra. **Este indicador es estrictamente diagnóstico (el bot nunca desactiva ni modifica la IA por sí solo; vos decidís):**

- **Acumulación (`n < 50` vetos y `n < 100` decisiones cerradas):** estado `RECOLECTANDO_MUESTRA`.
- **Umbral de retiro / ajuste (`n >= 50` vetos o `>= 100` decisiones):** si `unidadesNetas < 0`, o si habiendo **`>= 20` vetos** su acierto es `< 45%`, marca `QUITAR_O_AFLOJAR_IA` como alerta para revisión humana.
- **Umbral de validación positiva:** `>= 20` vetos, `pctAcierto >= 55%` **y** unidades netas `> 0`.
- **CLV en `decisiones_ia`:** se calcula **exclusivamente sobre filas `PREVIA`** (comparar cuotas en vivo tras varios minutos de partido contra el cierre previo no mide edge de precio).

---

## Comandos principales (Telegram y diagnóstico)

- **Menú Telegram:** `/partidos` (lista pre-partido numerada), `/vivo` (lista en vivo numerada), `/paper` (paper trading multi-mercado), `/start` (ayuda).
- **Extras (se escriben a mano):** `/ticket` (combinado), `/banca`, `/encurso`, `/historial`, `/historialdoc`, `/vetos` / `/ia`, `/aprendizaje`, `/status`.
- **Legacy:** `/hoy` y `/radar` siguen funcionando, pero no se muestran. El flujo recomendado es `/partidos`/`/vivo` + `/paper`.

### Selección por número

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
- `/paper eventos` — eventos live registrados (penales, rojas, cambios, lesiones, VAR) y su impacto preliminar.
- `/paper vetadas` — historial de vetos IA: si el modelo acertaba y si el veto fue correcto.
- `/paper mercados` — historial por mercado: acierto y ROI de todos los candidatos, no solo del elegido.
- `/paper stats` — resumen de los últimos 7 días: partidos, candidatos, cierres, aciertos, ROI, vetos y eventos.
- `/paper radar` — corre el radar live en paper.
- `/paper radar cierre` — liquida el live por resultado final (sin CLV).

Las jugadas finales de `/partidos`, `/vivo`, `/radar` y `/ticket` se registran **automáticamente** en paper (deduplicado por partido). Los análisis sin revisión de IA no se mezclan. `/paper run` y `/paper radar` sirven para forzar una corrida.

La IA en modo cambios se activa **solo durante esa corrida** y se restaura al terminar; producción sigue en modo veto. No hay dinero real.

### Automatización (0 tokens IA)

- [recolector_ml.yml](.github/workflows/recolector_ml.yml) llama cada 20 min a `/collect` en Render para capturar telemetría en vivo (`observaciones_vivo` y `eventos_vivo`) y cerrar partidos/vetos en Turso.
- [autoanalisis.yml](.github/workflows/autoanalisis.yml) llama a las 09:00 y 18:00 (Argentina) a `/autoanalisis` para analizar partidos próximos y en vivo, guardar todos los candidatos y cerrar pendientes.

```bat
node --test test_vivo_global.js test_rentabilidad_kelly.js
npm run scorecard
```

---

## Calidad y operación

- **CI obligatorio** en cada push/PR (`.github/workflows/ci.yml`): `npm ci`, chequeo de sintaxis y los tests.
- **Chequeo local:** `npm run check` revisa la sintaxis de todos los `.js`.
- **Backup consistente:** `npm run backup` usa `VACUUM INTO` y conserva los últimos backups en `backups/`.
- **Registro de modelos:** `ia/registro_modelos.js` guarda un SHA-256 del candidato y del activo para detectar artefactos cambiados sin gate.
- **`/status` observable:** incluye frescura de datos, estado del circuito IA, sync de Turso, conteos de `decisiones_ia`, `decisiones_ia_log`, predicciones y tickets, gate y `apuestasPermitidas`.

## Seguridad operativa

- **`/collect` protegido:** requiere `COLECTA_TOKEN` por header `x-collect-token` o `Authorization: Bearer ...`. Sin token configurado responde `503`; token inválido `403`; recolección concurrente `409`. Configurá el mismo valor en Render y en GitHub Secrets (`COLECTA_TOKEN`).
- **Apuestas bloqueadas por defecto:** si el gate no está aprobado, `/partidos`, `/ticket` y `/vivo` no arman tickets ni muestran stake. Para paper trading/manual existe el override explícito `PERMITIR_APUESTAS_SIN_GATE=1`; no lo uses para dinero real.
- **IA en modo veto:** por defecto MiMo solo puede vetar. Cambiar de jugada o rescatar requiere `IA_PERMITIR_CAMBIOS=1`, y no debería habilitarse hasta demostrar valor incremental con CLV/ROI.
- **Combinados sin familia repetida:** dos patas de la misma familia (dos Over, dos DNB, etc.) están correlacionadas y no se combinan por defecto.
- **Gate observable:** `npm run scorecard` muestra gate, log-loss vs Pinnacle, yield, muestra IA y conteos reales de la base. Las reglas del gate (`umbral_aceptacion.json`) son pre-registradas.

---

## Limitaciones reales declaradas

Los números concretos de estas limitaciones **no se congelan en este documento**: se leen del scorecard (`npm run scorecard`) y del `/status`, que corren sobre la base real. Lo que sí es estable al día de hoy:

1. **El gate está rechazado y bloquea apuestas.** El modelo no ha demostrado edge contra el cierre de Pinnacle. Por defecto no se arman apuestas; la única excepción es `PERMITIR_APUESTAS_SIN_GATE=1` (paper/manual). No usar dinero real con este estado.
2. **La muestra de producción es inicial.** `decisiones_ia`, `predicciones_ia`, la calibración live y el ML están en fase de recolección. Con menos de 100 decisiones cerradas no se puede afirmar nada; se necesita muestra real y CLV.
3. **Cobertura de validación parcial:** solo 5 de las 15 ligas tienen holdout. Las 10 extra se ajustaron en el pasado sin re-ejecutar el gate. [validar_real.js](ia/validar_real.js) solo evalúa jugadas con cuota real y no incluye forma histórica ni commentary; no es un backtest completo del motor en vivo.
4. **Latencia en vivo con thinking completo:** `/vivo` tarda ~40–80 s; existe `revalidarCuotasPostThinkingVivo` y un timeout duro de seguridad antes de entregar el precio.
5. **Paper en Render es efímero:** las decisiones de `/paper` se guardan en JSON locales. Si Render reinicia o se redeploya, el historial de paper se pierde; no está en Turso. Para persistencia real hay que moverlo a la base.
6. **Riesgo financiero:** este software es una herramienta estadística experimental; apostar dinero conlleva riesgo real de pérdida.
