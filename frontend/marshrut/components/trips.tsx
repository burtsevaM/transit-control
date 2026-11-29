"use client";

import { useMemo } from "react";
import {
  coordinate,
  displayTime,
  eventPosition,
  eventVehicle,
  labels,
  lastPoint,
  tripId,
  type Detected,
  type ScenarioEvent,
} from "@/lib/telemetry";
import { download } from "@/lib/download";
import { useSession } from "./session";
import { MapPanel, PanelRail, usePanels } from "./panels";

function compare(expected: ScenarioEvent[], actual: Detected[], base: number) {
  const matches = new Set<Detected>();
  const rows = expected.map((event) => {
    const matched = actual.find(
      (item) =>
        item.kind === event.kind &&
        !matches.has(item) &&
        (Date.parse(item.from) - base) / 1000 <=
          event.second + event.duration + 30 &&
        (Date.parse(item.to) - base) / 1000 >= event.second - 30,
    );
    if (matched) matches.add(matched);
    return {
      name: labels[event.kind],
      plan: 1,
      actual: matched ? 1 : 0,
      code: matched ? "yes" : "miss",
      position: matched?.position,
      event,
    };
  });
  return [
    ...rows,
    ...actual
      .filter((e) => !matches.has(e))
      .map((e) => ({
        name: labels[e.kind],
        plan: 0,
        actual: 1,
        code: "extra",
        position: e.position,
        event: undefined,
      })),
  ];
}
export function Trips() {
  const {
    run,
    report,
    selected: selectedId,
    setSelected,
    fleetIds,
    cursor,
    duration,
    setFocus,
    simBundle,
    showDevTools,
  } = useSession();
  const selected = selectedId || fleetIds[0];
  const { close, preferences, updatePreferences } = usePanels();
  const { reportTab: tab, departureIndex: entry } = preferences;
  const simBusMap = useMemo(() => {
    const map = new Map(
      (simBundle?.buses ?? []).map((b) => [b.vehicle_id, b] as const),
    );
    return map;
  }, [simBundle]);
  const simBus = selected ? simBusMap.get(selected) : undefined;
  const tripEnd = simBus?.rx.at(-1) ?? duration;
  const unfinished = run.source === "simulation" && cursor < tripEnd;
  const rows = run.fleet[selected] ?? [];
  const id = simBus?.trip_id
    ? simBus.trip_id
    : /^V\d+$/.test(selected)
      ? tripId(Number(selected.slice(1)))
      : tripId(Math.max(0, fleetIds.indexOf(selected)) + 1);
  const routeTitle = simBus?.route_label
    ? /^маршрут/i.test(simBus.route_label)
      ? simBus.route_label
      : "Маршрут " + simBus.route_label
    : "Маршрут " + run.scenario.route.split("-")[0];
  const departures = report.detected.filter(
    (event) => event.kind === "deviation",
  );
  const peak = departures.reduce<Detected | undefined>(
    (best, event) => (event.distance > (best?.distance ?? 0) ? event : best),
    undefined,
  );
  const chosen = departures[entry] ?? peak;
  const passedStops = report.stops.filter((stop) => stop.actual).length;
  const expected = simBundle
    ? []
    : run.scenario.events.filter((e) => eventVehicle(e) === selected);
  const base = run.start ?? Date.parse(rows[0]?.timestamp ?? "");
  const comparison = useMemo(
    () => compare(expected, report.detected, base),
    [expected, report.detected, base],
  );
  const first = rows[0],
    last = unfinished ? lastPoint(rows, cursor) : rows.at(-1);
  const name = unfinished ? "Проверяется" : report.passed ? "Зачёт" : "Незачёт";
  const timing =
    first && last
      ? displayTime(first.timestamp).slice(0, 5) +
        "–" +
        displayTime(last.timestamp).slice(0, 5)
      : "—";
  function locate() {
    close();
    const target =
      chosen?.position ??
      (first ? coordinate(first) : report.stops[0]?.position) ??
      simBundle?.center;
    if (target) setFocus({ position: target });
  }
  function save() {
    download(
      id + ".json",
      JSON.stringify(
        {
          trip_id: id,
          vehicle_id: selected,
          route_id: simBus?.route_id ?? run.scenario.route,
          route_label: simBus?.route_label,
          seed:
            simBundle?.meta.seed ??
            (run.source === "import" ? null : run.scenario.seed),
          verdict: unfinished ? null : report.passed,
          reasons: report.reasons,
          threshold_m: run.scenario.threshold,
          plan_to_actual: comparison,
          stops: report.stops,
          detected: report.detected,
        },
        null,
        2,
      ),
    );
  }
  return (
    <>
      <PanelRail ids={["report", "summary", "legend"]} />
      <MapPanel id="report">
        <div className="trip-panel">
          <div className="section-heading">
            <select
              className="trip-select"
              aria-label="Все рейсы"
              value={selected}
              onChange={(event) => {
                setSelected(event.target.value);
                updatePreferences({ departureIndex: 0 });
                const points = run.fleet[event.target.value] ?? [],
                  lastPt = points.at(-1);
                if (lastPt) setFocus({ position: coordinate(lastPt) });
              }}
            >
              {fleetIds.map((vehicle, i) => {
                const bus = simBusMap.get(vehicle);
                const labelTrip =
                  bus?.trip_id ??
                  tripId(
                    /^V\d+$/.test(vehicle) ? Number(vehicle.slice(1)) : i + 1,
                  );
                return (
                  <option key={vehicle} value={vehicle}>
                    {vehicle === selected ? "Все рейсы · " : ""}
                    {labelTrip} · {vehicle}
                  </option>
                );
              })}
            </select>
            <span
              className={
                "pill " +
                (unfinished
                  ? "accent"
                  : report.passed
                    ? "positive"
                    : "critical")
              }
            >
              {name}
            </span>
          </div>
          <h1>Рейс {id}</h1>
          <p className="muted">
            Автобус {selected} &nbsp; / &nbsp; {routeTitle}
          </p>
          <small className="muted">
            {timing} ·{" "}
            {simBundle
              ? showDevTools
                ? `Сургут · seed ${simBundle.meta.seed}`
                : "Сургут · городская сеть"
              : run.source === "import"
                ? "Загруженный трек"
                : "Сценарий " + run.scenario.seed}{" "}
            · Порог {run.scenario.threshold} м
          </small>
          <div className="trip-metrics">
            <div>
              <strong>
                {passedStops} из {report.stops.length}
              </strong>
              <small>Остановки пройдены</small>
            </div>
            <div>
              <strong className={peak ? "danger" : ""}>
                {peak?.distance ?? 0} м
              </strong>
              <small>Максимальное отклонение при сходе</small>
            </div>
          </div>
          <p className="trip-reason">
            {unfinished
              ? "Идёт прогон. Отчёт обновляется по поступившим точкам."
              : report.reasons.join(". ") || "Маршрут и расписание соблюдены."}
          </p>
          <div className="segmented trip-tabs" aria-label="Детали рейса">
            <button
              aria-pressed={tab === "events"}
              onClick={() => updatePreferences({ reportTab: "events" })}
            >
              События
            </button>
            <button
              aria-pressed={tab === "stops"}
              onClick={() => updatePreferences({ reportTab: "stops" })}
            >
              Остановки
            </button>
          </div>
          <div className="table-frame">
            {tab === "events" ? (
              <>
                <h2>
                  {run.source === "import" || simBundle
                    ? "Обнаруженные события"
                    : "Сверка событий"}
                </h2>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Событие</th>
                        <th>План</th>
                        <th>Факт</th>
                        <th>Результат</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>Начало рейса</td>
                        <td>1</td>
                        <td>{first ? 1 : 0}</td>
                        <td>
                          <span
                            className={
                              "pill " + (first ? "positive" : "warning")
                            }
                          >
                            {first ? "Совпало" : "Ожидается"}
                          </span>
                        </td>
                      </tr>
                      <tr>
                        <td>Завершение рейса</td>
                        <td>1</td>
                        <td>
                          {!unfinished && report.stops.at(-1)?.actual ? 1 : 0}
                        </td>
                        <td>
                          <span
                            className={
                              "pill " +
                              (!unfinished && report.stops.at(-1)?.actual
                                ? "positive"
                                : "warning")
                            }
                          >
                            {unfinished
                              ? "В процессе"
                              : report.stops.at(-1)?.actual
                                ? "Совпало"
                                : "Пропущено"}
                          </span>
                        </td>
                      </tr>
                      {comparison.map((row, i) => (
                        <tr key={row.name + i}>
                          <td>
                            {row.position || row.event ? (
                              <button
                                className="text-button"
                                onClick={() => {
                                  const position =
                                    row.position ??
                                    (row.event
                                      ? eventPosition(run.scenario, row.event)
                                      : undefined);
                                  if (position) setFocus({ position });
                                }}
                              >
                                {row.name}
                              </button>
                            ) : (
                              row.name
                            )}
                          </td>
                          <td>
                            {run.source === "import" || simBundle
                              ? "—"
                              : row.plan}
                          </td>
                          <td>{row.actual}</td>
                          <td>
                            <span
                              className={
                                "pill " +
                                (row.code === "yes"
                                  ? "positive"
                                  : row.code === "miss"
                                    ? "warning"
                                    : run.source === "import" || simBundle
                                      ? "accent"
                                      : "critical")
                              }
                            >
                              {run.source === "import" || simBundle
                                ? "Обнаружено"
                                : row.code === "yes"
                                  ? "Совпало"
                                  : row.code === "miss"
                                    ? unfinished
                                      ? "Ожидается"
                                      : "Пропущено"
                                    : "Ложное срабатывание"}
                            </span>
                          </td>
                        </tr>
                      ))}
                      <tr>
                        <td>Остановки</td>
                        <td>{report.stops.length}</td>
                        <td>{passedStops}</td>
                        <td>
                          <span
                            className={
                              "pill " +
                              (report.stops.length > 0 &&
                              passedStops === report.stops.length
                                ? "positive"
                                : "warning")
                            }
                          >
                            {unfinished
                              ? "В процессе"
                              : report.stops.length === 0
                                ? "Нет данных"
                                : passedStops === report.stops.length
                                  ? "Совпало"
                                  : report.stops.length -
                                    passedStops +
                                    " пропущено"}
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </>
            ) : (
              <>
                <h2>Остановки</h2>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Остановка</th>
                        <th>План</th>
                        <th>Факт</th>
                        <th>Разница</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.stops.map((stop, index) => (
                        <tr key={`${stop.name}-${index}`}>
                          <td>
                            <button
                              className="text-button"
                              onClick={() =>
                                setFocus({ position: stop.position })
                              }
                            >
                              {stop.name}
                            </button>
                          </td>
                          <td>{displayTime(stop.planned)}</td>
                          <td>
                            {stop.actual ? displayTime(stop.actual) : "—"}
                          </td>
                          <td
                            className={
                              stop.delta === null
                                ? "muted"
                                : Math.abs(stop.delta) > 180
                                  ? "danger"
                                  : ""
                            }
                          >
                            {stop.delta === null
                              ? "—"
                              : (stop.delta > 0 ? "+" : "") + stop.delta + " с"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
          {departures.length > 1 && (
            <select
              aria-label="Выбрать сход"
              value={entry}
              onChange={(e) =>
                updatePreferences({ departureIndex: Number(e.target.value) })
              }
            >
              {departures.map((departure, i) => (
                <option key={departure.from + i} value={i}>
                  {displayTime(departure.from)} · {departure.distance} м
                </option>
              ))}
            </select>
          )}
          {chosen && (
            <div className="deviation-card">
              <span>
                <b>Сход с маршрута</b>
                <small>
                  {displayTime(chosen.from)}–{displayTime(chosen.to)} ·{" "}
                  {(
                    (Date.parse(chosen.to) - Date.parse(chosen.from)) /
                    1000
                  ).toFixed(0)}{" "}
                  с
                </small>
              </span>
              <b>Отклонение {chosen.distance} м</b>
            </div>
          )}
          <div className="trip-actions">
            <button className="primary" onClick={locate}>
              Показать на карте
            </button>
            <button className="secondary" onClick={save}>
              Экспорт отчёта
            </button>
          </div>
        </div>
      </MapPanel>
      <MapPanel id="summary">
        <div className="trip-summary">
          <span>
            <b>{id}</b>
            <small>
              {selected} · {routeTitle}
            </small>
          </span>
          <span>
            <b>
              {passedStops} / {report.stops.length}
            </b>
            <small>остановок</small>
          </span>
          <span>
            <b>
              {run.source === "import" || simBundle
                ? report.detected.length
                : comparison.length}
            </b>
            <small>
              {run.source === "import" || simBundle
                ? "обнаружено событий"
                : "событий сверено с планом"}
            </small>
          </span>
        </div>
      </MapPanel>
    </>
  );
}
