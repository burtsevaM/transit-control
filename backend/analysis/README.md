# MATH · анализ и оценка

Зона работы — `backend/analysis/`. Внутри направления разделите предобработку измерений, прогресс и детекцию, остановки и вердикт. Публичный порт `analyze(request)` принимает план и наблюдения (`AnalysisInput`) и возвращает `AnalysisResult`.

Можно сразу взять [сохранённые GPS-точки](../../contracts/examples/telemetry.json) и [план](../../contracts/examples/trip-plan.json). Текущий адаптер принимает только этот согласованный вход и возвращает заранее заданный учебный результат. Команды из корня после [установки зависимостей](../../README.md#собрать-и-проверить).

```bash
python -m backend.analysis
python -m unittest tests.test_foundation.AnalysisContractTest -v
```

Синтетические и внешние треки используют один вход с планом и наблюдениями. Согласуйте вход с SIM и BACK, события и оценку с WEB и QA. Сопоставляйте пригодные наблюдения с радиусом остановки и окном расписания. Отчёт отдельно объясняет посещения, соблюдение расписания, события и недостаток данных. [Правила и открытые параметры](../../docs/01_AI_NATIVE_TECHNICAL_SPEC.md#trip-rules) · [План реализации MATH](MATH_IMPLEMENTATION_PLAN.md) · [Общие стыки](../../docs/interfaces/README.md)

## Нормализация геометрии маршрута

`normalize_shape` принимает разобранный массив JSON `shape` заказчика из двух или более пар WGS84 `[lat, lon]`. Функция возвращает новый массив `[lon, lat]` для `TripPlan.coordinates` и сохраняет исходный порядок, повторы вершин и входные данные.

```python
from backend.analysis.geometry import normalize_shape

coordinates = normalize_shape([[62.5, 65.6], [62.6, 65.7]])
# [[65.6, 62.5], [65.7, 62.6]]
```

Некорректный массив, пара неверной формы или значение за пределами WGS84 приводят к `ValueError`. Широта допустима от −90 до +90°, долгота от −180 до +180° включительно. Результат остаётся в градусах WGS84. Метрические расчёты относятся к [задаче 1.2](https://github.com/burtsevaM/transit-control/issues/29).

```bash
python -m unittest tests.test_analysis_geometry -v
```
