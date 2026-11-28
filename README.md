# Transit Control

Transit Control помогает разработчикам и тестировщикам получать повторяемую автобусную телематику, подключать к ней свои сервисы и проверять обнаружение сходов и зачёт рейса. Основной графический результат проекта — карта 2,5D для разбора экспериментов.

Сейчас готова **общая основа**. Приложение запускается на согласованных тестовых данных. Генерация, анализ, управление экспериментами и проверка качества представлены примерами и точками подключения. Карта 2,5D относится к работе WEB.

[Пять актуальных направлений](https://github.com/burtsevaM/transit-control/issues?q=is%3Aissue+is%3Aopen+label%3Adirection) · [Карта проекта](docs/project-map.md) · [Общие интерфейсы](docs/interfaces/README.md) · [Рабочая спецификация](docs/01_AI_NATIVE_TECHNICAL_SPEC.md)

## Начать работу

Возьмите открытое направление с меткой `direction`, назначьте себя исполнителем и создайте ветку по номеру Issue. До слияния общей основы используйте ветку из [PR общей основы](https://github.com/burtsevaM/transit-control/pull/17) как базу. После слияния берите актуальный `main`. [Порядок работы и согласования](docs/workflow.md)

| Направление | Область | Независимый запуск из корня |
| --- | --- | --- |
| SIM · данные и симуляция | [backend/simulation](backend/simulation/) | `python -m backend.simulation` |
| MATH · телеметрия и оценка | [backend/analysis](backend/analysis/) | `python -m backend.analysis` |
| BACK · приложение и стыки | [backend/app](backend/app/) | `python -m backend.app` |
| WEB · интерфейс и карта | [frontend](frontend/) | `python -m frontend.build`, затем статический сервер из инструкции |
| QA · независимая проверка | [validation](validation/) | `python -m validation` |

## Собрать и проверить

Нужны Python 3.12, Node.js 24 для проверки браузерного кода и `make`. Браузерная сборка не требует установки npm-пакетов.

```bash
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements-dev.txt
make check PYTHON=python
python -m backend.app --web
```

Откройте [локальный пример](http://127.0.0.1:8080/). Сервер без интерфейса запускается командой `python -m backend.app`. Примеры по HTTP доступны на `/api/v1/demo` и `/api/v1/telemetry`. Последний отдаёт сохранённые записи NDJSON для проверки подключения.

Исходный перечень функций — в [кейсе](docs/03_PROJECT_CASE.md). Правила для кодинг-агентов — в [AGENTS.md](AGENTS.md).
