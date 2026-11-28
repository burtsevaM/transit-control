# MATH · анализ и оценка

Зона работы — `backend/analysis/`. Внутри направления разделите предобработку измерений, прогресс и детекцию, остановки и вердикт. Публичный порт `analyze(request)` принимает план и наблюдения (`AnalysisInput`) и возвращает `AnalysisResult`.

Можно сразу взять [сохранённые GPS-точки](../../contracts/examples/telemetry.json) и [план](../../contracts/examples/trip-plan.json). Текущий адаптер возвращает учебный результат для этого входа:

```bash
python -m backend.analysis
python -m unittest tests.test_foundation.AnalysisContractTest -v
```

## Импорт геометрии заказчика

Распакуйте `case2-data.zip` и передайте путь к `data/routes.json`.

```bash
python -m backend.analysis --routes "/путь/к/data/routes.json"
python -m unittest tests.test_analysis_customer_routes -v
```

Команда читает `routes[].variants[].shape` в порядке `[latitude, longitude]` и выводит JSON-массив всех вариантов. Для каждого варианта результат содержит `route_number`, `route_variant_id` и `coordinates` в порядке `[longitude, latitude]`, принятом в `TripPlan`. Вершины сохраняют исходную последовательность и проходят без дополнительного округления. Импорт охватывает геометрию. Запуск без `--routes` показывает анализ учебного рейса с `mode: fixture`.

Согласуйте вход с SIM и BACK, события и оценку с WEB и QA. Вход анализа одинаков для синтетических и внешних треков и содержит план и наблюдения. Используйте общий выход для сравнения методов. Отделяйте неопределённость при потере данных от подтверждённых событий. [План реализации MATH](MATH_IMPLEMENTATION_PLAN.md) · [Общие стыки](../../docs/interfaces/README.md)
