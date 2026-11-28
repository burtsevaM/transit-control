# QA · независимая проверка

Зона работы — `validation/`. [Контрольный случай](scenarios/detour-with-gap.json) задаёт вручную ожидаемые тип и количество событий и вердикт. Публичный порт `verify(request)` принимает отдельно эталон и результат анализатора (`ValidationInput`), выдаёт `ValidationResult`.

Можно начать с [согласованных данных](../contracts/README.md) без SIM и MATH:

```bash
python -m validation
python -m unittest tests.test_foundation.ValidationContractTest -v
```

Текущий запуск печатает независимое ожидание и учебный ответ. Проверка сверяет согласованность примеров. Измерение качества алгоритма и нагрузки относится к работе QA. Согласуйте эталон с SIM, результаты с MATH, получение и отображение метрик с BACK и WEB. [Общие стыки](../docs/interfaces/README.md)
