# BACK · приложение и интеграция

Зона работы — `backend/app/`. `assemble_demo()` вызывает порты SIM, MATH и QA. Сервис выдаёт `DemoSnapshot` и сохранённый NDJSON для тестирования клиента без открытой карты. Входы адаптеров и ответы описаны в [общих интерфейсах](../../docs/interfaces/README.md).

```bash
python -m backend.app
curl -fsS http://127.0.0.1:8080/api/v1/health
curl -fsS http://127.0.0.1:8080/api/v1/telemetry
```

Проверки работают на выделенном локальном порту:

```bash
python -m unittest tests.test_foundation.AssemblyContractTest tests.test_foundation.HttpContractTest -v
```

Начинайте с текущих заглушек. BACK координирует общую схему, время, сборку и переключение на реальные порты. Поток из живого эксперимента, команды и повтор по ключу относятся к дальнейшей работе направления.
