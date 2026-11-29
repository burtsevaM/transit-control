# QA · 5 — независимая проверка сравнения методов

Расширение [#68](https://github.com/burtsevaM/transit-control/issues/68) использует пакет отложенных прогнозов MATH [#81](https://github.com/burtsevaM/transit-control/issues/81). Прежний `validation.report` с двумя ручными случаями сохранён. Новый модуль не обучает модели и не подбирает пороги: он проверяет подсчёт метрик и уже сохранённый пакет.

## Проверка метрик без ML-окружения

После установки `requirements-dev.txt`:

```bash
python -m validation.comparison
python -m unittest tests.test_validation_comparison -v
```

[Семь ручных контрольных случаев](scenarios/comparison-metrics.json) задают интервалы и прогнозы в секундах, ожидаемые пары и результаты, рассчитанные независимо от анализатора. Проверены неоднозначное сопоставление один к одному, лишний прогноз, пропущенное событие, частичный и полностью скрытый эпизоды, приоритет наблюдаемого эпизода перед частичным, IoU ровно 0,5 и ниже, нулевые знаменатели, две ложные тревоги на одном штатном рейсе. Для смешанного случая вручную заданы средние знаковые/абсолютные ошибки и число доступных границ: скрытый край частичного события не превращается в нулевую ошибку.

Калибровка вызывает действующий scorer MATH, а не его копию. Ошибка любого счётчика или ожидаемой пары даёт код 1 и конкретное расхождение. Без пакета отчёт явно ограничен `metric_calibration_only`: это не результат проверки моделей.

## Проверить готовый пакет

```bash
python -m validation.comparison --predictions data/generated/qa-heldout-new/comparison/predictions --qa-inputs data/generated/qa-heldout-new/comparison/qa-inputs --output data/generated/qa-heldout-new/qa-audit.json
```

Нужны только базовые зависимости и готовые JSON-файлы. Отдельное ML-окружение требуется для создания прогнозов, а не для их оценки. Для `--output` выбирать новый файл. Код 0 означает, что калибровка и проверки согласованности пакета прошли; качество конкретной модели не сравнивается с произвольно заданным порогом приёмки.

Scorer проверяет хеши пакета, неизменные входы, замороженный протокол и соответствие рейсов независимому справочнику. QA дополнительно проверяет `AnalysisResult` по общей схеме, уникальность ID событий, ссылки `assessment.event_ids`, принадлежность evidence исходным GPS, общие остановки/долю посещений/версию правил. Для каждого среза и метода независимо сверяются знаменатели precision/recall/F1 и частота ложных событий на штатных рейсах. Полностью наблюдаемые, частичные и скрытые события сверяются с количеством независимых ожиданий. Срезы пересекаются, поэтому их нельзя складывать для получения общего итога.

Пары событий определяются действующим протоколом `heldout-route-events-1`, IoU ≥ 0,5. Полностью наблюдаемые эпизоды входят в TP/FN; частичные найденные/ненайденные и скрытые учитываются отдельно. Прогноз на полностью скрытом эпизоде не получает подтверждения только из физического эталона. Подробный отчёт MATH сохраняет ошибки физических и наблюдаемых границ и примеры событий без пары.

## Повторить весь эксперимент

В отдельном Python 3.12 окружении установить закреплённые зависимости:

```bash
python -m pip install -r backend/analysis/requirements-gru.txt
```

Далее из корня, каждый раз выбирая новые каталоги:

```bash
python -m backend.analysis.sim_corpus --output-dir data/generated/qa-heldout-new/corpus
python -m backend.analysis.sim_labels --corpus-manifest data/generated/qa-heldout-new/corpus/manifest.json --output-dir data/generated/qa-heldout-new/labels
python -m backend.analysis.ml_features --corpus-manifest data/generated/qa-heldout-new/corpus/manifest.json --labels-manifest data/generated/qa-heldout-new/labels/manifest.json --output-dir data/generated/qa-heldout-new/features
python -m backend.analysis.ml_random_forest train --features-manifest data/generated/qa-heldout-new/features/manifest.json --labels-manifest data/generated/qa-heldout-new/labels/manifest.json --output-dir data/generated/qa-heldout-new/rf
python -m backend.analysis.ml_gru train --features-manifest data/generated/qa-heldout-new/features/manifest.json --labels-manifest data/generated/qa-heldout-new/labels/manifest.json --output-dir data/generated/qa-heldout-new/gru
python -m backend.analysis.ml_heldout --corpus-manifest data/generated/qa-heldout-new/corpus/manifest.json --rf-model data/generated/qa-heldout-new/rf --gru-model data/generated/qa-heldout-new/gru --output-dir data/generated/qa-heldout-new/comparison
python -m backend.analysis.ml_compare --predictions data/generated/qa-heldout-new/comparison/predictions --qa-inputs data/generated/qa-heldout-new/comparison/qa-inputs --report data/generated/qa-heldout-new/math-report.json > data/generated/qa-heldout-new/math-table.tsv
python -m validation.comparison --predictions data/generated/qa-heldout-new/comparison/predictions --qa-inputs data/generated/qa-heldout-new/comparison/qa-inputs --output data/generated/qa-heldout-new/qa-audit.json
```

Для проверки повторного расчёта прогнозов повторить `ml_heldout` с теми же сохранёнными моделями в другую новую папку, затем `validation.comparison` с новым путём отчёта. Сверить все относительные имена и байты файлов и байты QA-отчёта. Это повтор инференса, не повторное обучение. Веса моделей и полный корпус остаются в игнорируемой `data/generated/`.

## Проверенный результат

[Сохранённая сводка](results/heldout-audit-summary.json): Windows 11 x64, Python 3.12.14, scikit-learn 1.9.1, PyTorch 2.15.0 CPU, seed 42. Источник — `main` `8168d3d`; хеши scorer и QA-кода, каждого входа, моделей и протокола записаны в сводке. RF-порог 0,6956579604, GRU-порог 0,3695559204 выбраны штатным обучением на validation, до расчёта test.

Корпус: 27 рейсов, train 13, validation 7, test 7. Сравнение использует 7 test-рейсов и 2 дополнительных контроля, всего 9 рейсов на одной отложенной геометрии. В них 2 полностью наблюдаемых события, 2 частичных и 1 скрытое.

| Метод | TP / FP / FN | Precision | Recall | F1 |
| --- | --- | --- | --- | --- |
| MATH | 2 / 0 / 0 | 2/2 | 2/2 | 1,00 |
| RF | 2 / 1 / 0 | 2/3 | 2/2 | 0,80 |
| GRU | 2 / 0 / 0 | 2/2 | 2/2 | 1,00 |
| Гибрид | 2 / 1 / 0 | 2/3 | 2/2 | 0,80 |
| GPS без ML | 2 / 2 / 0 | 2/4 | 2/2 | 0,67 |

Каждый метод нашёл один частичный эпизод, второй остался без пары. Скрытый эпизод не включён в FN. Ложные тревоги RF и гибрида относятся к контролю со смещением GPS. Частота ложных событий на штатных рейсах равна 0 на одном штатном рейсе — этот знаменатель слишком мал для широких выводов. Повтор инференса с сохранёнными моделями дал одинаковые **29 файлов** и побайтово одинаковый QA-отчёт. В сводке приведены ошибки границ/удаления и конкретные ложные события.

Это независимая проверка контрольных ожиданий и отчётности на сохранённых синтетических входах. Она не доказывает перенос на реальные рейсы, отсутствие всех видов утечки при обучении или готовность потокового режима. Аудит обучающих выборок относится к новой QA-задаче 8, задержка по фактическим доставкам — к #82. Данные и веса другой платформы могут иметь иные хеши; при повторе фиксировать своё окружение и результаты.
