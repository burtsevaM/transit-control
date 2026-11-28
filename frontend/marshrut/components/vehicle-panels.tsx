"use client";

import Link from "next/link";
import {
  BusFront,
  Clock3,
  MapPin,
  Satellite,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import { usePathname } from "next/navigation";
import {
  coordinate,
  displayTime,
  eventVehicle,
  isActive,
  labels,
  lastPoint,
  meters,
  observedEvent,
  simulationTime,
  tripId,
} from "@/lib/telemetry";
import { useSession } from "./session";
import { MapPanel, usePanels } from "./panels";

export function VehiclePanel() {
  const {
    run,
    selected,
    fleetIds,
    status,
    setCameraMode,
    cameraMode,
    cursor,
    simBundle,
  } = useSession();
  const { open, close } = usePanels();
  const page = usePathname();
  const simBus = simBundle?.buses.find((b) => b.vehicle_id === selected);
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
  const breakdown =
    page === "/simulator" &&
    run.scenario.events.some(
      (event) =>
        event.kind === "breakdown" &&
        eventVehicle(event) === selected &&
        isActive(event, cursor),
    );
  return (
    <MapPanel id="vehicle">
      {selected ? (
        <div className="vehicle">
          <div className="vehicle-heading">
            <span>
              <BusFront size={25} />
            </span>
            <div>
              <h2>{selected}</h2>
              <p className="muted">
                {routeTitle} · Рейс {id}
              </p>
            </div>
          </div>
          <p className={"bus-status-pill " + status.tone}>
            {status.label}
            {status.value ? " · " + status.value : ""}
          </p>
          {simBus?.math && (
            <p className="muted confirmed-arrival">
              MATH:{" "}
              {simBus.math.verdict === "pass" ? "Зачёт" : "Нарушение"} · охват
              остановок {Math.round(simBus.math.stop_coverage * 100)}%
            </p>
          )}
          {breakdown && (
            <p className="vehicle-detail">
              <Wrench size={17} /> Поломка по сценарию
            </p>
          )}
          <div className="vehicle-detail">
            <MapPin size={20} />
            <span>
              Следующая остановка<strong>{status.next?.name ?? "—"}</strong>
            </span>
          </div>
          <div className="arrival-grid">
            <div>
              <small>По графику</small>
              <b>{status.next ? displayTime(status.next.planned) : "—"}</b>
            </div>
            <div>
              <small>Прогноз</small>
              <b>
                {status.eta !== null ? displayTime(status.eta) : "Нет прогноза"}
              </b>
            </div>
          </div>
          <div className="vehicle-detail">
            <Clock3 size={20} />
            <span>
              Последняя надёжная точка
              <strong>
                {status.last ? displayTime(status.last.timestamp) : "—"}
              </strong>
            </span>
          </div>
          {status.confirmed?.actual && (
            <p className="muted confirmed-arrival">
              Факт · {status.confirmed.name} ·{" "}
              {status.confirmed.delta! > 0 ? "+" : ""}
              {status.confirmed.delta} с в{" "}
              {displayTime(status.confirmed.actual)}
            </p>
          )}
          <div className="vehicle-actions">
            <Link
              className="primary full"
              href="/trips"
              onNavigate={() => open("report", "/trips")}
            >
              Открыть рейс
            </Link>
            {cameraMode !== "3F" && (
              <button
                className="secondary full"
                disabled={!status.last && !run.truth?.[selected]?.length}
                onClick={() => {
                  setCameraMode("3F");
                  close();
                }}
              >
                За автобусом
              </button>
            )}
          </div>
        </div>
      ) : (
        <p className="empty">Выберите автобус на карте или в списке.</p>
      )}
    </MapPanel>
  );
}

export function GpsDetails() {
  const { run, selected, cursor, status, report, simBundle, showQaTruth } =
    useSession();
  const simulation = usePathname() === "/simulator";
  const rows = run.fleet[selected] ?? [];
  const points = observedEvent(rows, cursor);
  const simBus = simBundle?.buses.find((b) => b.vehicle_id === selected);
  let simAccuracy: number | null = null;
  if (simBus && simBus.rx.length) {
    let idx = -1;
    for (let i = simBus.rx.length - 1; i >= 0; i--) {
      if (simBus.rx[i] <= cursor) {
        idx = i;
        break;
      }
    }
    if (idx >= 0 && Number.isFinite(simBus.acc[idx]) && simBus.acc[idx] > 0) {
      simAccuracy = Math.round(simBus.acc[idx]);
    }
  }
  const events = simulation
    ? run.scenario.events.filter((event) => eventVehicle(event) === selected)
    : [];
  const noise = events.find(
    (e) => e.kind === "gps_noise" && isActive(e, cursor),
  );
  const outlier = points.findLast(
    (point) =>
      cursor - point.second <= 90 &&
      (events.some(
        (e) =>
          e.kind === "outlier" &&
          point.second >= e.second &&
          point.second < e.second + 6,
      ) ||
        report.detected.some(
          (event) => event.kind === "outlier" && event.from === point.timestamp,
        )),
  );
  const raw = status.raw;
  const reference = outlier
    ? simulation
      ? lastPoint(run.truth?.[selected] ?? [], outlier.second)
      : status.last
    : undefined;
  const deviation =
    reference && outlier
      ? Math.round(meters(coordinate(reference), coordinate(outlier)))
      : null;
  const delivery =
    raw && run.source !== "import"
      ? Math.max(0, Math.round((raw.receivedSecond ?? raw.second) - raw.second))
      : null;
  const repeat = points.filter(
    (point) => point.repeatSecond !== undefined && point.repeatSecond <= cursor,
  ).length;
  return (
    <div className="gps-details">
      <p>
        <BusFront size={18} />
        <b>{selected ? "Автобус " + selected : "Автобус не выбран"}</b>
      </p>
      <p>
        <Satellite size={18} />
        {simBus ? "Точность GPS" : "Шум GPS"}{" "}
        <b>
          {simAccuracy !== null
            ? "±" + simAccuracy + " м"
            : noise
              ? "σ " + (noise.magnitude || 18) + " м"
              : "—"}
        </b>
      </p>
      <p>
        <TriangleAlert size={18} />
        Выброс GPS{" "}
        <b>
          {deviation !== null ? deviation + " м" : outlier ? "Обнаружен" : "—"}
        </b>
      </p>
      <p>
        <Clock3 size={18} />
        Измерение <b>{raw ? displayTime(raw.timestamp) : "—"}</b>
      </p>
      <p>
        Получение{" "}
        <b>
          {delivery !== null && raw
            ? displayTime(Date.parse(raw.timestamp) + delivery * 1000)
            : "—"}
        </b>
      </p>
      <p>
        Задержка доставки <b>{delivery !== null ? delivery + " с" : "—"}</b>
      </p>
      {simulation && repeat > 0 && (
        <p>
          Повторы получены <b>{repeat}</b>
        </p>
      )}
      {simulation &&
        events.some(
          (event) => event.kind === "delivery_loss" && isActive(event, cursor),
        ) && (
          <p>
            Пропуск сообщения <b>По сценарию</b>
          </p>
        )}
      {status.quality && selected && <p className="muted">{status.quality}</p>}
      <div className="gps-key">
        {(simulation || showQaTruth) && (
          <span>
            <i />
            {showQaTruth ? "QA эталон (ground truth)" : "Позиция в симуляции"}
          </span>
        )}
        <span>
          <i />
          Получено по GPS
        </span>
      </div>
    </div>
  );
}

export function ScenarioEventsPanel() {
  const { run, draft, selected, cursor, eventId, setEventId, setTransport } =
    useSession();
  const { open } = usePanels();
  const scenario = run.source === "simulation" ? run.scenario : draft;
  const events = scenario.events.filter(
    (event) => eventVehicle(event) === selected,
  );
  return (
    <MapPanel id="scenario-events">
      {events.length === 0 ? (
        <p className="empty">У выбранного автобуса нет событий сценария.</p>
      ) : (
        events.map((event) => (
          <div
            key={event.id}
            className={
              "scenario-event-detail" +
              (isActive(event, cursor) ? " event-active" : "")
            }
          >
            <button
              className="secondary full"
              type="button"
              aria-expanded={eventId === event.id}
              onClick={() => setEventId(eventId === event.id ? "" : event.id)}
            >
              {labels[event.kind]} ·{" "}
              {simulationTime(scenario, event.second).slice(0, 5)}
            </button>
            {eventId === event.id && (
              <div className="event-description">
                <p>
                  {simulationTime(scenario, event.second)} · {event.duration} с
                  · {selected} · Маршрут {scenario.route}
                </p>
                {event.kind === "traffic" && <p>Скорость сценария · 22%</p>}
                {event.magnitude > 0 && (
                  <p>
                    Параметр сценария · {event.magnitude}{" "}
                    {["outlier", "gps_noise", "gps_bias", "gps_spoof"].includes(
                      event.kind,
                    )
                      ? "м"
                      : "с"}
                  </p>
                )}
                {run.source === "simulation" && (
                  <button
                    className="primary full"
                    onClick={() => {
                      setTransport({ seconds: event.second, playing: false });
                      if (
                        [
                          "gps",
                          "gps_noise",
                          "outlier",
                          "gps_bias",
                          "gps_spoof",
                          "delivery_delay",
                          "delivery_repeat",
                          "delivery_loss",
                          "traffic",
                        ].includes(event.kind)
                      )
                        open("diagnostics");
                    }}
                  >
                    Перейти к событию
                  </button>
                )}
              </div>
            )}
          </div>
        ))
      )}
    </MapPanel>
  );
}
