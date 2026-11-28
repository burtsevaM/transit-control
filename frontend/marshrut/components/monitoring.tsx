"use client";

import { ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import {
  analyze,
  coordinate,
  displayTime,
  distanceToRoute,
  getRoute,
  labels,
  lastPoint,
  observedEvent,
  tripId,
} from "@/lib/telemetry";
import { useSession } from "./session";
import { MapPanel, PanelRail, usePanels } from "./panels";
import { GpsDetails, VehiclePanel } from "./vehicle-panels";
import { reliableSamples } from "@/lib/vehicle-status";

const tabs = [
  ["all", "Все"],
  ["events", "События"],
  ["offline", "Офлайн"],
] as const;
function tripLabel(id: string, index: number) {
  return /^V\d+$/.test(id) ? tripId(Number(id.slice(1))) : tripId(index + 1);
}
export function Monitoring() {
  const { selected, setSelected, setFocus, cursor, run, fleetIds, report } =
    useSession();
  const { close, preferences, updatePreferences } = usePanels();
  const [expandedEvent, setExpandedEvent] = useState("");
  const { query, fleetFilter: tab } = preferences;
  const rows = run.fleet[selected];
  const thisRow = lastPoint(rows ?? [], cursor);
  const visibleReport = useMemo(
    () =>
      run.source === "demo"
        ? analyze(observedEvent(rows ?? [], cursor), run.scenario)
        : report,
    [run.source, run.scenario, report, rows, cursor],
  );
  // Для общего потока сверяем ранее известные точки с текущим временем.
  const route = getRoute(run.scenario.route);
  const fleet = fleetIds.map((id, index) => {
    const points = run.fleet[id],
      last = lastPoint(points, cursor);
    const previous = last && lastPoint(points, last.second - 0.001);
    const offline = Boolean(last && cursor - last.second > 42);
    const departure = Boolean(
      !offline &&
      last &&
      previous &&
      last.second - previous.second <= 42 &&
      distanceToRoute(coordinate(last), route.shape) > run.scenario.threshold &&
      distanceToRoute(coordinate(previous), route.shape) >
        run.scenario.threshold,
    );
    return { id, last, offline, departure, trip: tripLabel(id, index) };
  });
  const offline = fleet.filter((entry) => entry.offline).length;
  const visibleFleet = fleet.filter(
    (entry) =>
      (entry.id + " " + entry.trip)
        .toLowerCase()
        .includes(query.trim().toLowerCase()) &&
      (tab === "all" ||
        (tab === "offline" ? entry.offline : entry.departure || entry.offline)),
  );
  const gaps = useMemo(
    () =>
      Object.entries(run.fleet).flatMap(([id, points]) =>
        points.flatMap((point, i) => {
          const previous = points[i - 1];
          return previous && point.second - previous.second > 42
            ? [
                {
                  id,
                  time: previous.timestamp,
                  kind: "gps" as const,
                  detail: "Разрыв телеметрии",
                  position: coordinate(previous),
                  second: point.second,
                },
              ]
            : [];
        }),
      ),
    [run.fleet],
  );
  const history = [
    ...visibleReport.detected
      .filter((e) => e.kind !== "gps")
      .map((e) => ({
        id: selected,
        time: e.from,
        kind: e.kind,
        detail: e.distance ? e.distance + " м" : "",
        position: e.position,
      })),
    ...fleet
      .filter((entry) => entry.offline && entry.last)
      .map((entry) => ({
        id: entry.id,
        time: entry.last!.timestamp,
        kind: "gps" as const,
        detail: "Последняя позиция сохранена",
        position: coordinate(entry.last!),
      })),
    ...gaps.filter((gap) => gap.second <= cursor),
  ]
    .sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
    .slice(0, 4);
  let throughput = 0;
  for (const points of Object.values(run.fleet)) {
    const current = lastPoint(points, cursor);
    if (current && current.second > cursor - 6) throughput++;
  }
  function choose(id: string) {
    setSelected(id);
    const point = reliableSamples(run.fleet[id] ?? [], cursor).at(-1);
    if (point) setFocus({ position: coordinate(point) });
  }
  return (
    <>
      <PanelRail
        ids={["fleet", "vehicle", "telemetry", "events", "legend"]}
        alert={fleet.some((entry) => entry.departure || entry.offline)}
      />
      <MapPanel id="fleet">
        <div className="fleet">
          <div className="fleet-meta muted">
            <span>
              <i className="dot success" />
              {fleet.length - offline} в сети
            </span>
            <span className={offline ? "danger" : ""}>{offline} без GPS</span>
          </div>
          <input
            className="search"
            type="search"
            placeholder="Найти автобус или рейс"
            aria-label="Найти автобус или рейс"
            value={query}
            onChange={(e) => updatePreferences({ query: e.target.value })}
          />
          <div className="segmented" aria-label="Фильтр автобусов">
            {tabs.map(([kind, label]) => (
              <button
                key={kind}
                aria-pressed={tab === kind}
                onClick={() => updatePreferences({ fleetFilter: kind })}
              >
                {label}{" "}
                {kind === "all"
                  ? fleet.length
                  : kind === "offline"
                    ? offline
                    : fleet.filter((e) => e.departure || e.offline).length}
              </button>
            ))}
          </div>
          <div className="fleet-list">
            {visibleFleet.map((entry) => (
              <button
                className={
                  "fleet-row " + (entry.id === selected ? "selected" : "")
                }
                key={entry.id}
                onClick={() => choose(entry.id)}
              >
                <b className="route-icon">{run.scenario.route.split("-")[0]}</b>
                <span>
                  <strong>{entry.id}</strong>
                  <small>
                    Маршрут {run.scenario.route.split("-")[0]} · {entry.trip}
                  </small>
                </span>
                <small
                  className={
                    entry.offline
                      ? "amber"
                      : entry.departure
                        ? "danger"
                        : "teal"
                  }
                >
                  <i className="dot" />
                  {entry.offline
                    ? "Нет GPS"
                    : entry.departure
                      ? "Сход"
                      : "В пути"}
                </small>
              </button>
            ))}
            {!visibleFleet.length && (
              <p className="empty">Автобусы не найдены.</p>
            )}
          </div>
          <small className="muted">
            {run.source === "import" ? "Данные из файла" : "Данные симулятора"}
          </small>
        </div>
      </MapPanel>
      <MapPanel id="telemetry">
        <div className="stream">
          <b>Поток телеметрии</b>
          <div className="muted">
            <span>
              <i className="dot success" />
              {(throughput / 6).toFixed(1)} точек/с
            </span>
            <span>
              {thisRow
                ? "Возраст точки " +
                  Math.max(0, cursor - thisRow.second).toFixed(1) +
                  " с"
                : "Задержка —"}
            </span>
          </div>
        </div>
        <GpsDetails />
      </MapPanel>
      <VehiclePanel />
      <MapPanel id="events">
        <div className="events-feed">
          <div className="section-heading">
            <span className="muted">Новые события сверху</span>
          </div>
          {history.length ? (
            history.map((evt) => {
              const key = evt.id + evt.time + evt.kind;
              return (
                <div
                  key={key}
                  className={
                    "feed-item " +
                    (evt.kind === "deviation" ? "feed-danger" : "")
                  }
                >
                  <button
                    className="feed-row"
                    type="button"
                    aria-expanded={expandedEvent === key}
                    onClick={() =>
                      setExpandedEvent(expandedEvent === key ? "" : key)
                    }
                  >
                    <i
                      className={
                        "dot " + (evt.kind === "deviation" ? "red" : "warn")
                      }
                    />
                    <span>{displayTime(evt.time)}</span>
                    <b>{evt.id}</b>
                    <span>
                      {labels[evt.kind]}
                      {evt.detail ? " · " + evt.detail : ""}
                    </span>
                  </button>
                  <button
                    className="feed-focus"
                    type="button"
                    onClick={() => {
                      setSelected(evt.id);
                      setFocus({ position: evt.position });
                      close();
                    }}
                  >
                    Показать участок <ArrowRight size={13} />
                  </button>
                  {expandedEvent === key && (
                    <p className="muted feed-details">
                      Рейс {fleet.find((bus) => bus.id === evt.id)?.trip ?? "—"}{" "}
                      · {displayTime(evt.time)}
                      {evt.detail ? " · " + evt.detail : ""}
                    </p>
                  )}
                </div>
              );
            })
          ) : (
            <p className="empty">Здесь появятся обнаруженные события.</p>
          )}
        </div>
      </MapPanel>
    </>
  );
}
