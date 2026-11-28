# SIM · симуляция и данные

Зона работы — `backend/simulation/` и источники городских наборов в [data/](../../data/). Публичный порт `simulate(request)` принимает город, список планов и настройки (`SimulationInput`). Выход `SimulationResult` разделяет доставленные наблюдения и эталон по рейсам с фактически исполненными событиями.

Начните с [учебного города и сценария](../../contracts/README.md). Для запуска текущей заглушки и проверок из корня:

```bash
python -m backend.simulation
python -m unittest tests.test_foundation.SimulationContractTest -v
```

Движение, измерение и доставка ведутся отдельно. Согласуйте географию с WEB, план с MATH, формат наблюдений с BACK и MATH, эталон с QA. [Общие стыки](../../docs/interfaces/README.md)
