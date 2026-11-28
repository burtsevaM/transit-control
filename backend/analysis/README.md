# MATH · анализ и оценка

Зона работы — `backend/analysis/`. Внутри направления разделите предобработку измерений, прогресс и детекцию, остановки и вердикт. Публичный порт `analyze(request)` принимает план и наблюдения (`AnalysisInput`) и возвращает `AnalysisResult`.

Можно сразу взять [сохранённые GPS-точки](../../contracts/examples/telemetry.json) и [план](../../contracts/examples/trip-plan.json). Текущий адаптер возвращает учебный результат для этого входа:

```bash
python -m backend.analysis
python -m unittest tests.test_foundation.AnalysisContractTest -v
```

Согласуйте вход с SIM и BACK, события и оценку с WEB и QA. Вход анализа содержит только наблюдаемые данные. Пороговые значения и трактовка нехватки GPS требуют согласования с заказчиком. [Общие стыки](../../docs/interfaces/README.md)
