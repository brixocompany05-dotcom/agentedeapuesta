# ⚽ Agente Deportivo Quant — documentación honesta

> **Modo de operación vigente: PRONÓSTICO PRE-PARTIDO, sin cuotas.**
> El bot responde **solo con el pronóstico**: partido y ganador estimado por
> Dixon-Coles (`ia/prediccion.js`). No muestra cuotas, EV, stake ni retorno.
> Motivo: sin un feed de cuotas **en vivo** verificado, mezclar una probabilidad
> con un precio de apertura/cierre produce un EV falso (p. ej. 99 % de probabilidad
> con @1.741 cuando el precio real en vivo sería ~1.02–1.05). Las secciones
> históricas de abajo se conservan como registro, pero describen el modo anterior.

---

## Modo PREDICCIÓN (decisión del usuario, 2026-11-10)

El usuario fue explícito: **el agente NO debe mirar cuotas; su trabajo es predecir
quién gana, no ser casa de apuestas**. Tenía razón: habíamos acoplado la
probabilidad del modelo a precios de apertura de ESPN, y de ahí salía el disparate
«96 % de probabilidad con @1.741 cuando el partido ya iba 2-0». La predicción y el
precio son dos cosas distintas y ahora están **separadas**.

Configuración en `ia/config.js` → `MODO`:

| Campo | Valor | Efecto |
|---|---|---|
| `emitirJugadas` | `true` | Siempre se entrega el pronóstico |
| `gateBloquea` | `false` | El gate no es interruptor |
| `salidaMinima` | `true` | **Solo el pronóstico**, sin explicaciones |
| `numPiernas` | `3` | Partidos por respuesta |
| `usaCuotas` | `false` | **No se leen cuotas** |
| `modoPrediccion` | `pre-partido` | Se predice antes de que el marcador lo haga obvio |

**`ia/prediccion.js`** es la capa nueva. Calcula P(local)/P(empate)/P(visita) con
el modelo Dixon-Coles cuyos parámetros (μ, localía, ρ, ataque/defensa) se
**estimaron por MLE sobre 12.911 partidos reales**. No calcula cuotas, EV, edge,
overround, vig, stake ni retorno.

- Ligas entrenadas (E0, SP1, I1, D1, F1): ratings por equipo estimados por MLE.
- Otras ligas: **prior global** = promedio de los parámetros estimados, más la
  **media de goles real** de esa liga (marcadores finalizados de ESPN) y una
  señal de forma por equipo con shrinkage. Sin datos históricos no se inventan
  ratings; se declara el origen en el resultado.
- Predicción **pre-partido**: no mira marcador ni minuto, así que un 2-0 en el
  minuto 80 no convierte el pronóstico en una obviedad.
- Se persiste para auto-alimentación (par pronóstico → resultado real) con
  `cuotas: null`.

**Salida exacta** (`formatearPronosticos`):

```
🎫 PRONÓSTICO

1. Cerro Largo vs Progreso
   Gana Cerro Largo · 42.8%  (L 42.8% · E 26.6% · V 30.6%)
2. Leganés vs Burgos
   Gana Empate · 44.8%  (L 31.1% · E 44.8% · V 24.1%)
3. Montevideo City Torque vs Racing (Montevideo)
   Gana Montevideo City Torque · 42.8%  (L 42.8% · E 26.6% · V 30.6%)
```

Verificado: **0 cuotas, 0 dinero** en la salida; los pronósticos varían entre
partidos según datos reales de cada liga. `responderConTablero()` responde en
local con 0 tokens de LLM. Las alertas proactivas siguen desactivadas.

> Limitación honesta: el MLE solo entrenó 5 ligas con histórico en el repo. Para
> el resto se usa el prior derivado de esos mismos parámetros y de los goles
> reales de la liga; no hay ratings por equipo hasta acumular más histórico.
> Ampliar cobertura exige descargar más temporadas/ligas y re-entrenar.

## Qué es realmente

Node.js puro (cero dependencias externas, `node:sqlite` nativo). Tres capas:

| Capa | Qué es | Estado |
|---|---|---|
| **Datos** | 12.911 partidos reales de football-data.co.uk + ESPN en vivo + cuotas reales | ✅ Real |
| **Modelo** | Dixon-Coles con parámetros estimados por **máxima verosimilitud** + regresión logística calibrada + matriz de densidad cuántico-inspirada (POVM / Lüders) | ✅ Real, pero **sin ventaja demostrada** |
| **Decisión** | Gate walk-forward contra la cuota de cierre de Pinnacle; puede abstenerse | ✅ Real |

Ya **no** hay: cuotas sintéticas vendidas como precios de mercado, `confianza = edge×10`,
`Math.random()` fabricando predicciones, lecciones precargadas a mano,
constantes `ρ=-0.11 / λ=1.25 / factor_local=1.15` sin estimar,
ni un prompt que prohíba decir «no apuestes».

---

## La verdad (mediciones reales, `ia/informe_validacion.json`)

Walk-forward sobre **holdout intacto** (temporadas 2425/2526/2627, nunca usadas para elegir hiperparámetros):

| Métrica | Modelo | Pinnacle (cierre) |
|---|---|---|
| Log-loss 1X2 | **0.9655** | **0.9632** |
| Brier | 0.5743 | 0.5726 |
| Yield (EV≥3%) | **−5,34 %** · IC95 [−12,51 %, +1,83 %] | — |

- Dixon-Coles solo: 0.9990. Cuotas de apertura: ~0.9555.
- 1.470 apuestas simuladas, 37,28 % de acierto.
- **El modelo es ligeramente PEOR que la cuota de cierre** y el yield puntual es negativo.

### ¿Vamos a lograr que sea acertivo o solo estamos llenando datos?

**Ahora mismo, honestamente, estamos acumulando datos.** Concretamente:

1. Lo que sí está probado es que un modelo **pre-partido** con 12.911 partidos históricos
   **no bate a la línea de cierre**. Eso es esperable: el mercado ya incorpora toda esa información.
2. El agente opera **en vivo** (minuto, marcador, tiros, rojas), que es donde podría existir
   una ineficiencia. **No existe ni un solo histórico de datos en-juego** en el repositorio:
   los CSV solo tienen el resultado final. Por tanto **la precisión en vivo no está validada
   y no se puede afirmar que exista**.
3. Lo que acabamos de construir (`predicciones_ia`) es exactamente el mecanismo para
   salir de ahí: guardar cada predicción en vivo junto a su resultado real y
   re-estimar el modelo con esos pares. Hoy esa tabla tiene **0 filas con resultado**.
   Hasta acumular miles de pares, cualquier afirmación de acierto en vivo sería fe, no dato.
4. Incluso con esos datos, el resultado más probable sigue siendo **no encontrar edge**.
   Para demostrar un yield de +2 % con significancia estadística hacen falta decenas de
   miles de apuestas, no unas pocas semanas.

### ¿Por qué debería creer que me hará ganar dinero?

**No deberías.** Nadie puede garantizarlo y cualquier sistema que lo prometa está
vendiendo precisamente el «acto de fe» que querés evitar. Las razones concretas:

- La casa de apuestas cobra margen (vig): partís de −3 % a −6 %.
- La cuota de cierre de Pinnacle es el mejor estimador público conocido; nuestro
  log-loss es **0.9655 vs 0.9632**.
- El gate lo único que puede decir con honestidad hoy es **«sin ventaja demostrada»**.

Lo que sí ganás es un sistema **falsable**: mide, compara, y se abstiene cuando no
puede justificar una apuesta. Eso es lo opuesto a jugar en fe.

---

## Arquitectura (`ia/`)

| Archivo | Función |
|---|---|
| `feature_store.js` | 12.911 partidos → features rolling **sin lookahead** (ni intra-jornada) |
| `fit_dixon_coles.js` | MLE con decaimiento temporal: μ, localía, **ρ**, ataque/defensa por equipo y liga |
| `modelo_ml.js` | Regresión logística multinomial (descenso por lote completo) + calibración por temperatura |
| `cerebro_cuantico.js` | Matriz de densidad 6×6 sobre `H_resultado ⊗ H_totales`, POVM en base rotada, actualización de Lüders |
| `algebra_compleja.js` | Álgebra compleja: Cholesky hermítico, PSD, unitarias de Givens, POVM |
| `entrenar.js` | Rejillas elegidas **por validación** + walk-forward final + gate |
| `validar.js` / `promover.js` | Auditoría y promoción solo si se supera el benchmark |
| `auto_alimentacion.js` | Guarda (predicción, resultado real), **re-estima el modelo por MLE**, descubre lecciones por test estadístico |
| `integracion.js` | API de predicción en vivo; solo cuotas reales; entrega jugadas (gate informativo) |
| `llm_cliente.js` | **Un** LLM, **una** llamada, **solo cuando el usuario escribe** |

### Sobre el «cerebro cuántico»

Es **cuántico-INSPIRADO**: mecánica cuántica como álgebra lineal (matriz de densidad,
interferencia, POVM, regla de Lüders), ejecutado en **CPU, sin qubits ni QPU**.
Las coherencias y los ángulos de la base de medición se **estiman de datos**.
Es real y medible (rotar la base cambia el marginal 1X2; la evidencia en vivo
cambia el estado con KL > 0), **pero la validación le asignó peso 0 en pre-partido**
porque no mejora el log-loss. Se usa como motor de actualización de estado en vivo,
donde aún no puede validarse por falta de histórico en-juego. No se le atribuye
ninguna propiedad mágica.

### Sobre la «IA que aprende»

Un LLM **no cambia sus pesos** al conversar: no se vuelve consciente ni aprende por
hablar. Lo que sí es real acá:

1. El **modelo estadístico** se re-estima con cada resultado real (MLE) → cambia λ, ρ y la localía.
2. El **LLM recibe ese estado medido como contexto** (grounding/RAG), no frases de marketing.
3. El **gate** impide que el LLM recomiende si no hay ventaja demostrada.

Cambiar los pesos del LLM exigiría fine-tuning con datos etiquetados y un proveedor
que lo soporte. No se finge.

---

## Nivel 0 · Cableado en vivo (hecho)

El motor entrenado ya **no es solo una biblioteca**: está conectado al bot real.

| Punto | Archivo | Qué hace |
|---|---|---|
| Auditoría | `motor_cuantico.js` | Llama a `integracion.predecirPartido()` cuando hay `partidoId` y añade `suite.modeloIA`. Si falla, la suite clásica sigue intacta. |
| Identidad | `analitica_futbol.js:692` | Pasa `partidoId` para poder unir snapshot ↔ marcador final. |
| Decisión | `centinela_quant.js` | Exige `gateAprobado` **y** cuota real antes de cualquier alerta. Hoy el gate está rechazado → **cero recomendaciones**. |
| Snapshot | `auto_alimentacion.js` | Guarda **un registro por minuto** (`PRED_{id}_{minuto}`) con probabilidades, cuota real, stats de cancha y lambdas. |
| Cierre | `centinela_quant.js` | Al finalizar, `registrarResultadoReal()` etiqueta **todos** los snapshots del partido con el marcador real. Idempotente. |
| Re-estimación | `auto_alimentacion.js` | El MLE de la liga se recalcula con los resultados reales (dedup por `partido_id`) y escribe `factor_local / promedio_goles / rho`. |

**A/B acumulativo de la capa cuántica en vivo.** Cada snapshot guarda además `pVivo`
(estado tras Lüders) marcado como **`noValidado`**: no existe ningún histórico en-juego,
así que no sustituye a la predicción validada. Al cerrar el partido se calcula
`log_loss(p)` vs `log_loss(pVivo)` y se acumula en `abCuanticoEnVivo`
(`npm run estado`). Solo cuando `n` sea grande y la diferencia sea significativa
se podrá afirmar si esa capa aporta algo. **Hoy `n=0` y no se afirma nada.**

> Verificado de extremo a extremo: auditoría → 3 snapshots → resultado real →
> re-estimación MLE → idempotencia → gate bloqueando. Los datos de prueba se borraron;
> la BD quedó en 0 predicciones, lista para datos reales.

## Nivel 1 · Feed de cuotas REALES (hecho, con una limitación declarada)

`ia/odds_feed.js` extrae **todos** los precios que ESPN entrega de verdad
(verificado contra una respuesta real el 2026-11-09), de **los 2 proveedores**
(DraftKings + Bet365):

| Precio | Campo real de ESPN | Antes |
|---|---|---|
| 1X2 | `homeTeamOdds/awayTeamOdds/drawOdds.moneyLine` | solo se usaba si `min<=10 && 0-0` |
| Over/Under (línea real: 2.5 **o 3.5**) | `overOdds` / `underOdds` + `overUnder` | **no se usaba** |
| Apertura / cierre | `moneyline.*` y `total.*` `.open/.close.odds` | **no se usaba** |
| Movimiento (steam) | diferencia de prob. implícita apertura→cierre | **no existía** |
| 1X / X2 / DNB | derivados algebraicamente de 1X2 real (fórmulas del backtest) | se fabricaban |

Ejemplo real (`npm run odds`): en `eng.1` la línea es **2.5** → `1X2 = 1.80/3.90/4.20`,
`Over/Under = 1.69/2.20`, apertura `2.00/3.60/3.40`, movimiento local **+5,56 pp**.
En `esp.1` la línea es **3.5** → los mismos campos se etiquetan `Over 3.5 / Under 3.5`
y se comparan con `probOver35/probUnder35`, **nunca** con las de 2.5. Detectado y
corregido durante la verificación: llamar «Over 2.5» a un precio de línea 3.5 habría
sido maquillaje nuevo.

`ia/odds_feed.js` devuelve `Over`/`Under` genéricos + `lineaTotales`, y solo expone
los alias `Over25/Over35` cuando la línea coincide.

Corregido además:
- `modelo_avanzado.js` **ya no usa la línea de goles `2.5` como si fuera una cuota**
  ni los campos inexistentes `underUnder` / `btts` / `overUnderNext`.
- `calcularEV` ya no sustituye una cuota inválida por `1.50` inventado.
- Los mercados que ESPN **no cotiza** (BTTS, Over 1.5, Under 3.5, líneas de gol
  dinámicas) se **abstienen**: `tieneValor=false` con motivo explícito.
- `3_mercado_ev.js` acepta precio real en **cualquier minuto**, no solo al inicio.
- Cada snapshot guarda el paquete completo de precios, apertura/cierre, movimiento
  y proveedor.

### ⚠️ La limitación que NO se oculta

**ESPN no entrega ticks de cuota por minuto.** Verificado: dos llamadas seguidas
devolvieron el mismo `-125` y no hay ningún campo temporal en `odds`. Lo que da es
la **línea de apertura / cierre / actual del corredor**, no un precio in-play.

Por eso:

- `esPrecioEnVivoVerificado = false` por defecto. **No se afirma que sea en vivo.**
- Si `min > 0`, cada mercado queda marcado `precioEsPreMatch` / `evNoValidoInPlay`
  y el `centinela` **bloquea cualquier recomendación en vivo** con precio no
  verificado. Comparar una probabilidad del minuto 70 contra un precio de
  apertura producía un **EV falso de +54 %**; eso ya no puede generar una señal.
- El sistema **mide** si el feed se actualiza: `guardarPrediccion` compara el
  precio con el snapshot anterior del mismo partido y cuenta los cambios
  (`preciosReales` en `npm run estado`). Solo si se observa un cambio real se
  marca `esFeedEnVivoVerificado: true`.
- Para tener precios **genuinamente in-play** haría falta un proveedor de odds
  en vivo de pago / exchange. Eso es un dato nuevo, no algo que se pueda simular.

## Agente de predicción por mercados y tickets (`npm run prediccion`)

`ia/mercados.js` produce un **tablero de 13 mercados** y un **armador de tickets**
con varias jugadas:

- quién gana (local / visita), **empate**, doble oportunidad 1X/X2, DNB,
  Over/Under de la **línea real** (2.5 o 3.5), **próximo gol** (local / visita /
  ninguno) y marcador exacto más probable;
- probabilidad, cuota real, prob. implícita, EV y edge por mercado;
- `armarTicket(claves)` combina varias piernas calculando la probabilidad
  conjunta por **intersección de celdas de la matriz de marcadores** (correlación
  real), no asumiendo independencia;
- muestra el **overround real del 1X2 y el vig compuesto** por pierna.

Todo sale de la matriz Dixon-Coles con parámetros estimados por MLE. Los mercados
que ESPN **no cotiza** (próximo gol, marcador exacto) se muestran con probabilidad
pero **sin cuota, sin EV y marcados como no apostables**.

En Telegram: **`/tablero`** devuelve el tablero resuelto localmente, **0 tokens de LLM**.

> ⚠️ **El EV positivo que aparece en algunos mercados NO es una ventaja.**
> Es la distancia entre la probabilidad del modelo y el precio del mercado, y el
> análisis de discrepancia midió que justo ahí el modelo **pierde**
> (0.9863 vs 0.9852). El yield cae monótonamente al subir el EV (+0,28 % → −7,90 %).
> Por eso el ticket dice `MODO SIN EDGE — ANÁLISIS, NO RECOMENDACIÓN` y
> `recomendable: false`: el gate sigue rechazado. Las combinadas además
> **multiplican el vig** (ej. 3 piernas ≈ 15,6 % de margen compuesto).

## Proveedor LLM: NVIDIA NIM / Nemotron 3 Ultra 550B (esfuerzo alto)

**Meta quedó descartada**: devolvió **HTTP 402 (sin crédito)** en las 2 llamadas reales
registradas en `ia/consumo_tokens.json`. No se le va a meter dinero. Proveedor activo:
**NVIDIA NIM**, configurado en `llm_config.json` (la clave se lee de `nvidia_config.json`,
no se duplica).

- **Solo se consume cuando el usuario escribe.** Sin `setInterval`, sin alertas proactivas.
- **Un solo modelo y una sola llamada por mensaje**. El cliente legado de doble llamada
  (Muse + Nemotron) quedó desactivado permanentemente.
- **Filtro de tema local**: fuera de apuestas/fútbol/estado → **0 tokens**.
- **Sin fabricación**: si la API falla o devuelve solo razonamiento interno, se devuelve
  error explícito y se degrada al tablero de datos locales. Nunca prosa inventada.
- Cada llamada real queda en `ia/consumo_tokens.json` con su proveedor, modelo y tokens.

### Modelo elegido (verificado, no adivinado)

| Dato | Valor |
|---|---|
| Endpoint | `https://integrate.api.nvidia.com/v1/chat/completions` |
| Catálogo | `GET /v1/models` → **HTTP 200, 84 modelos** (0 tokens) |
| Modelo | **`nvidia/nemotron-3-ultra-550b-a55b`** — flagship de NVIDIA: 550B parámetros (55B activos), 1M de contexto, razonamiento frontera, "state-of-the-art accuracy and reasoning performance" |
| Esfuerzo alto | `reasoning_effort: "high"` (Ultra admite `none / medium / high`) |
| Límite | `max_tokens` (NIM) — no `max_completion_tokens` (Meta) |
| Rol de reglas | `system` (NIM **no acepta** `developer`; causaría HTTP 400) |

### PRUEBAS REALES DE INFERENCIA (2026-11-09, autorizadas explícitamente)

| Caso | Resultado |
|---|---|
| «¿Hay ventaja demostrada para apostar hoy?» | ✅ NVIDIA, **1.022 tokens**, ~32 s → «**sin edge / no apostar**. Gate RECHAZADO: log-loss 0.9655 > 0.9632; yield −5,34 % (IC95 cruza cero)» |
| Análisis de probabilidades y precios reales | ✅ NVIDIA, **1.018 tokens**, ~20 s → «**sin edge / no apostar**. Aunque la cuota visitante implica EV teórico +24,3 %, el sistema prohíbe operar sin validación global» |
| «cuéntame un chiste sobre gatos» | ✅ **0 tokens**, filtro local → «Fuera de tema» |

El modelo **razonó sobre los datos medidos sin inventar cifras y sin recomendar apuestas**.
Se corrigió además un bug real detectado en la prueba: el filtro de tema rechazaba
«apost**ar**» por exigir `\b` tras tallos (`apost`); ahora usa `\w*`.

> ⚠️ **El LLM razona sobre los datos, no crea información.** No entrena, no cambia sus
> pesos, no mejora el log-loss (sigue 0.9655 vs 0.9632), no hace rentable al agente y el
> gate sigue **RECHAZADO**. La verdad son los datos de ESPN, los precios reales y las
> métricas medidas; el modelo es un analista/redactor, no una fuente de verdad.
> Latencia observada: ~20–32 s por respuesta con `reasoning_effort: high`.

```bat
npm run llm          :: catálogo + payload exacto, 0 tokens
npm run llm:probar   :: UNA llamada de inferencia real
```

---

## Modo de respuesta: el tablero SIEMPRE (0 tokens, instantáneo)

> **Actualización (modo vigente):** esta sección describe el modo anterior con
> tablero y EV. Hoy `responderConTablero()` usa `ia/prediccion.js`: devuelve solo
> el pronóstico pre-partido, sin cuotas ni EV. Los partidos en vivo o ya empezados
> se excluyen; si la liga no tiene modelo entrenado, la probabilidad se marca
> como «prior global» y **no** es una señal de apuesta.

Diagnosticado sobre el historial real de conversaciones: el usuario pedía
«dame jugadas / a quién le apuesto / quién gana / /radar» y el bot respondía
`sin edge / no apostar` tras 20-32 s de LLM, o un estado explícito vacío.
**Eso no respondía lo que se pedía.**

Ahora, en `centinela_quant.js`, toda consulta de apuestas que no sea un comando
de estado (`/partidos`, `/bankroll`, `/historial`, `/tickets`, `/ratings`, etc.)
se resuelve con `responderConTablero()`:

- devuelve el **tablero completo** — quién gana, empate, doble oportunidad, DNB,
  Over/Under de la línea real, próximo gol, marcador exacto — con probabilidades,
  **precios reales** y EV por mercado;
- si el usuario nombra un equipo/partido, usa ese; si no, prioriza el partido en vivo;
- **local, 0 tokens de LLM, sin latencia**;
- mantiene una única línea honesta: *«el gate NO aprueba recomendar una apuesta
  (log-loss 0.9655 vs 0.9632 de Pinnacle). Con estos datos decides tú; no hay
  promesa de ganancia»*.

Es un cambio de **forma, no de fondo**: se responde lo que se pide, sin afirmar
que gana dinero y sin volver a las cuotas/probabilidades inventadas de la mañana.
El LLM queda solo para preguntas meta que no sean de jugadas.

Verificado con las 15 frases reales del historial (`cual es la mas segura`,
`que apuesyo`, `wari degla vs kahraba ismalia quien ?`, `habra proximo gol...`,
`/radar`, `/tablero`, …): todas → tablero. Los 9 comandos de estado → su
respuesta local de siempre.

> El historial viejo (`historial_conversaciones.json`) conserva las respuestas
> inventadas de la mañana, pero ya no contamina estas respuestas: las peticiones
> de jugadas no pasan por el LLM. Si quieres borrarlo: `/clear` en Telegram.

## Solución de problemas: «le escribo y no responde»

Diagnosticado el 2026-11-09. Causas reales encontradas y corregidas:

1. **Meta Model API devolvió HTTP 402 (Payment Required)** — la cuenta no tenía
   crédito. Registrado en `ia/consumo_tokens.json` (2 intentos, 18:49 y 19:10).
   **Resuelto cambiando de proveedor a NVIDIA NIM** (sin meter dinero a Meta):
   catálogo HTTP 200 con 84 modelos y 3 inferencias reales correctas.
2. El bot devolvía ese error crudo y el `catch` del poller era **silencioso**, así
   que no quedaba rastro en el log.
3. Corregido:
   - **Circuito abierto**: si hay 402/401 reciente, `llm_cliente.js` **no intenta
     ninguna petición** (0 tokens, respuesta instantánea).
   - **Degradación local**: cuando el LLM falla, `centinela_quant.js` responde con
     el **tablero de mercados** generado por los motores reales y dice
     explícitamente por qué no habló el modelo. Nunca inventa una respuesta.
    - El `catch` del poller ahora registra el error en `centinela.log`.
    - **Prosa inventada eliminada**: el fallback devolvia texto fluido sobre "jugadas con mayor probabilidad de ganar" sin ningun dato cuando fallaba el LLM. Ahora, sin modelo, solo hay **datos locales** o un estado explicito. Cada respuesta lleva `fuente` (`LLM_NVIDIA_REDACCION` / `FILTRO_TEMA_LOCAL` / `CIRCUITO_ABIERTO`).
    - El saludo ya no promete recomendar apuestas con ventaja real: muestra el gate RECHAZADO y los comandos que funcionan.

> ⚠️ **Node carga los módulos al arrancar.** Si el bot ya estaba corriendo,
> hay que reiniciarlo para que tome los cambios:
> `DETENER_BOT.bat` → `iniciar.bat` (o `node index.js`).
> `DETENER_BOT.bat` solo mata procesos `centinela_quant.js`; no toca nada más.

Comprueba el estado con `npm run llm` (muestra `circuitoAbierto` y `ultimoError`)
y `npm run estado`.

## Comandos

```bat
npm run entrenar     :: ingestión + MLE + rejillas + walk-forward + gate (~30 s)
npm run validar      :: auditoría del último informe (sin reentrenar)
npm run analizar     :: calibración, IC95 pareado y análisis de discrepancia
npm run odds         :: diagnóstico real del feed de cuotas de ESPN (0 tokens)
npm run prediccion   :: tablero de 13 mercados + ticket de varias jugadas (0 tokens)
npm run promover     :: promueve solo si el gate aprueba
npm run estado       :: estado real del sistema
npm run llm          :: diagnóstico del LLM, 0 tokens
npm run llm:probar   :: UNA llamada real (sos vos quien la dispara)
npm start            :: centinela (ingesta de datos, sin LLM en bucles)
```

**Benchmark innegociable** (`ia/config.js`): superar `log-loss 0.9691` de Pinnacle
cierre, `n ≥ 3000` e `IC95(yield) ≥ 0`. Si no se cumple, el agente no recomienda.

---

## Limitaciones conocidas (declaradas, no escondidas)

- Los CSV `*_2627.csv` no traen cuotas de cierre de Pinnacle: esas filas no entran
  en la comparación justa (por eso un fold muestra «s/d»).
- Los nombres de equipos ESPN vs football-data no siempre coinciden: `integracion.js`
  los empareja por similitud; si no hay match usa forma neutra y lo declara.
- `public/` sigue vacío: el servidor HTTP sirve una tarjeta de estado, no la UI de
  3 pestañas que prometía el README viejo. **No se va a prometer una UI que no existe.**
- Jugar apostando dinero implica riesgo de pérdida. Este software no es asesoramiento financiero.
