# Backtest pre-partido (`research/backtest_prematch/`)

Investigación **aislada** para medir si un modelo pre-partido tiene ventaja real
(edge) contra las cuotas de cierre de Bet365 y Pinnacle en 13 ligas y 3 mercados.

> **Regla de aislamiento:** esta carpeta no importa ni modifica nada del sistema
> en vivo (`/collect`, Turso, crons, modelos productivos, `package.json` ni los
> tests existentes). Todo lo que genera vive en `data/` y `output/`, ignorados
> por git. El único cambio fuera de la carpeta es la entrada de `.gitignore`.

## Contenido

| Archivo | Rol |
|---|---|
| `fetch_data.py` | Descarga con caché desde football-data.co.uk y normaliza fechas, equipos, goles, cuotas 1X2 / O-U 2.5 / DNB (apertura y cierre). |
| `markets.py` | De-vig multiplicativo y Shin, reconstrucción DNB, matriz Dixon-Coles y liquidación de apuestas. |
| `model.py` | Dixon-Coles con decaimiento temporal y walk-forward estricto (refit cada 14 días). |
| `evaluate.py` | Log-Loss, CLV, ROI, intervalos bootstrap, p-values, FDR y tablas por liga/mercado/casa. |
| `run_backtest.py` | Orquestador: entrena, evalúa, guarda artefactos y escribe `REPORTE.md`. |
| `report.py` | Genera el informe Markdown. |
| `tests/test_core.py` | 16 tests unitarios (de-vig, DNB, gradiente DC, leakage, liquidación, CLV). |

## Datos

- Fuente: `https://football-data.co.uk/mmz4281/<temporada>/<división>.csv`
- Temporadas: 2017/18 a 2026/27 (10; la última en curso).
- Ligas top: E0, SP1, D1, I1, F1.
- Ligas secundarias: E1, E2, D2, N1, T1, P1, B1, SC0.
- Evaluación out-of-sample desde 2019/20 (Bet365 publica cierre y O/U desde ahí).
- 2017/18 y 2018/19 se usan para entrenamiento/validación.

## Uso

```bash
cd research/backtest_prematch
python -m pip install -r requirements.txt
python fetch_data.py            # descarga + normaliza (usa caché)
python run_backtest.py          # backtest completo + REPORTE.md
```

Smoke test:

```bash
python run_backtest.py --quick --skip-shin --bootstrap 300
```

Tests:

```bash
python -m unittest discover -s tests -v
```

## Metodología (resumen)

- **Modelo:** Dixon-Coles con ataque/defensa por equipo, ventaja local, corrección
  de marcadores bajos (`ρ`) y decaimiento exponencial (semivida 365 días, ridge 2.0).
- **Sin fuga:** cada bloque de 14 días se predice con un modelo ajustado solo con
  partidos de fecha estrictamente anterior. Las cuotas nunca son features.
- **Benchmark:** cuota de cierre sin vig (multiplicativo; Shin como sensibilidad).
- **Apuestas simuladas:** EV ≥ 5%, cuota 1.30–4.50, stake plano 1u, un pick por
  partido. DNB con empate = push.
- **Inferencia:** p-value t bilateral, IC95% bootstrap, binomial para CLV y
  Benjamini-Hochberg sobre las 78 combinaciones liga×mercado×casa.

## Resultado de la corrida completa

- 34.048 partidos out-of-sample, 13 ligas, 3 mercados, 1.719 ajustes walk-forward
  (609 fechas de corte únicas).
- El modelo pierde log-loss contra el cierre en **78/78** combinaciones (todas
  significativas tras FDR).
- **0/78** combinaciones con ROI positivo en la muestra completa.
- Sin nicho que pase los 8 criterios (ROI, significancia, CLV y holdout).
- Conclusión: no hay evidencia de edge explotable. Ver `REPORTE.md` para tablas,
  matices (O/U Pinnacle mueve la línea levemente a favor pero el vig se come todo)
  y limitaciones.

## Artefactos

- `data/raw/` y `data/processed/`: CSVs crudos, parquet normalizado y cobertura.
- `output/`: predicciones, apuestas, tablas CSV y `metrics.json`.
- `REPORTE.md`: informe final (sí versionado).
- `data/` y `output/` están en `.gitignore`.
