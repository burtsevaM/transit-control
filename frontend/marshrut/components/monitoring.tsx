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
import type { SimBusTrip, SimRouteGeometry } from "@/lib/sim-types";
import { SIM_FLAG_DELAYED, sampleSimBusPose } from "@/lib/sim-adapter";
import { useSession } from "./session";
import { MapPanel, PanelRail, usePanels } from "./panels";
import { GpsDetails, VehiclePanel } from "./vehicle-panels";
import { reliableSamples } from "@/lib/vehicle-status";

const tabs = [
  ["all", "Все"],
  ["events", "События"],
  ["offline", "Офлайн"],
] as const;

function tripLabel(id: string, index: number, simBus?: SimBusTrip) {
  if (simBus?.trip_id) return simBus.trip_id;
  return /^V\d+$/.test(id) ? tripId(Number(id.slice(1))) : tripId(index + 1);
}

function shortRouteBadge(label: string, fallback: string) {
  const match = label.match(/\d+[А-Яа-яA-Za-z]?/);
  return match ? match[0] : fallback.split("-")[0];
}

export function Monitoring() {
  const {
    selected,
    setSelected,
    setFocus,
    cursor,
    run,
    fleetIds,
    report,
    simBundle,
  } = useSession();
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

  const simBusMap = useMemo(() => {
    const map = new Map<string, SimBusTrip>();
    if (simBundle) {
      for (const bus of simBundle.buses) map.set(bus.vehicle_id, bus);
    }
    return map;
  }, [simBundle]);

  const simRouteMap = useMemo(() => {
    const map = new Map<string, SimRouteGeometry>();
    if (simBundle) {
      for (const r of simBundle.routes) map.set(r.route_id, r);
    }
    return map;
  }, [simBundle]);

  // Обновляем сводку парка с шагом 1 с, чтобы 100 автобусов не нагружали 60 FPS сцену.
  const cursorWhole = Math.floor(cursor);
  const fleet = useMemo(() => {
    const fallbackRoute = getRoute(run.scenario.route);
    const inJamWindow = Boolean(
      simBundle?.jam_corridor.windows.some(
        ([startS, endS]) => cursorWhole >= startS && cursorWhole <= endS,
      ),
    );
    return fleetIds.map((id, index) => {
      const simBus = simBusMap.get(id);
      const points = run.fleet[id] ?? [];
      const last = lastPoint(points, cursorWhole);
      const previous = last && lastPoint(points, last.second - 0.001);
      const offline = Boolean(last && cursorWhole - last.second > 42);
      const routeShape =
        (simBus ? simRouteMap.get(simBus.route_id)?.coordinates : undefined) ??
        fallbackRoute.shape;
      const activeMathDev = simBus?.math?.deviations.some(
        (d) => d.start_s <= cursorWhole && cursorWhole <= d.end_s,
      );
      const departure = Boolean(
        !offline &&
        (activeMathDev ||
          (last &&
            previous &&
            last.second - previous.second <= 42 &&
            routeShape.length >= 2 &&
            distanceToRoute(coordinate(last), routeShape) >
              Math.min(run.scenario.threshold, 60) &&
            distanceToRoute(coordinate(previous), routeShape) >
              Math.min(run.scenario.threshold, 60))),
      );
      const simPose = simBus
        ? sampleSimBusPose(simBus, cursorWhole, true)
        : null;
      const late = Boolean(
        !departure &&
          (offline ||
            (simPose &&
              ((simPose.flags & SIM_FLAG_DELAYED) !== 0 ||
                (inJamWindow && simPose.speedKmh < 10)))),
      );
      const routeLabel = simBus?.route_label
        ? /^маршрут/i.test(simBus.route_label)
          ? simBus.route_label
          : "Маршрут " + simBus.route_label
        : "Маршрут " + run.scenario.route.split("-")[0];
      const routeBadge = shortRouteBadge(
        simBus?.route_label || simBus?.route_id || "",
        run.scenario.route,
      );
      return {
        id,
        last,
        offline,
        departure,
        late,
        trip: tripLabel(id, index, simBus),
        routeLabel,
        routeBadge,
      };
    });
  }, [
    fleetIds,
    run.fleet,
    run.scenario.route,
    run.scenario.threshold,
    simBundle,
    simBusMap,
    simRouteMap,
    cursorWhole,
  ]);

  const offline = fleet.filter((entry) => entry.offline).length;
  const visibleFleet = fleet.filter(
    (entry) =>
      (entry.id + " " + entry.trip + " " + entry.routeLabel)
        .toLowerCase()
        .includes(query.trim().toLowerCase()) &&
      (tab === "all" ||
        (tab === "offline"
          ? entry.offline
          : entry.departure || entry.late || entry.offline)),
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

  const simDeviations = useMemo(() => {
    if (!simBundle || run.start === undefined) return [];
    const items: {
      id: string;
      time: string;
      kind: "deviation";
      detail: string;
      position: [number, number];
      second: number;
    }[] = [];
    for (const bus of simBundle.buses) {
      if (bus.vehicle_id === selected) continue;
      for (const dev of bus.math?.deviations ?? []) {
        const pos =
          dev.track[Math.floor(dev.track.length / 2)] ?? simBundle.center;
        items.push({
          id: bus.vehicle_id,
          time: new Date(run.start + dev.start_s * 1000).toISOString(),
          kind: "deviation",
          detail: Math.round(dev.max_distance_m) + " м",
          position: pos,
          second: dev.start_s,
        });
      }
    }
    return items;
  }, [simBundle, run.start, selected]);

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
    ...simDeviations.filter((dev) => dev.second <= cursor),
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
    .slice(0, 6);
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
            placeholder="Найти автобус, маршрут или рейс"
            aria-label="Найти автобус, маршрут или рейс"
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
                    : fleet.filter((e) => e.departure || e.late || e.offline)
                        .length}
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
                <b className="route-icon">{entry.routeBadge}</b>
                <span className="fleet-row-info">
                  <strong>{entry.id}</strong>
                  <small title={`${entry.routeLabel} · ${entry.trip}`}>
                    {entry.routeLabel} · {entry.trip}
                  </small>
                </span>
                <span
                  className={
                    "status-chip " +
                    (entry.departure
                      ? "critical"
                      : entry.late
                        ? "warning"
                        : "blue")
                  }
                  title={entry.offline ? "Нет актуального сигнала GPS" : undefined}
                >
                  <i className="dot" aria-hidden="true" />
                  {entry.departure
                    ? "Сбился с пути"
                    : entry.late
                      ? "Опаздывает"
                      : "Вовремя"}
                </span>
              </button>
            ))}
            {!visibleFleet.length && (
              <p className="empty">Автобусы не найдены.</p>
            )}
          </div>
          <small className="muted">
            {simBundle
              ? "Сургут · маршрутная сеть"
              : run.source === "import"
                ? "Данные из файла"
                : "Учебный сценарий"}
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
