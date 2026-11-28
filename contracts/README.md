# Общие контракты

- [JSON Schema v1](foundation-v1.schema.json) описывает общие формы и единицы. [Соединения и владельцы](../docs/interfaces/README.md) задают публичные точки подключения и порядок изменений.
- [Общая проверка](../tests/test_foundation.py) проверяет примеры, работу портов и отсутствие эталона на входе анализа.

## Один учебный рейс

Учебный город, расписание и результаты заданы вручную для проверки стыков. Автобус проходит обе остановки, уходит в объезд, пропускает одно GPS-измерение и возвращается. Один сход и незачёт относятся к условному строгому правилу этого примера. В базовом случае кейсодателя объезд при всех подтверждённых вовремя остановках даёт событие и зачёт. [Правила контроля рейса](../docs/01_AI_NATIVE_TECHNICAL_SPEC.md#trip-rules)

| Вход или результат | Файл |
| --- | --- |
| География, дороги и здания | [cartography.json](examples/cartography.json) |
| Маршрут и расписание | [trip-plan.json](examples/trip-plan.json) |
| Настройки и состояние, которые соединяет сборка | [experiment-config.json](examples/experiment-config.json), [experiment-state.json](examples/experiment-state.json) |
| Доставка и измерения для MATH и BACK | [telemetry.json](examples/telemetry.json) |
| Обработанные данные, события, отчёт для WEB и QA | [analysis-result.json](examples/analysis-result.json) |
| Исполненные события и истинное движение для QA | [ground-truth.json](examples/ground-truth.json) |
| Отдельное ожидание QA и пример результатов | [Контрольный случай](../validation/scenarios/detour-with-gap.json), [validation-result.json](examples/validation-result.json) |

WEB собирает `DemoSnapshot` из этих файлов. BACK собирает тот же снимок через публичные порты. Ни один из путей не требует внешних сервисов. Примеры обновляются вместе с общей схемой, поэтому своим модулем достаточно читать действующий контракт.
