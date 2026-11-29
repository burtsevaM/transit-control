"use client";

import Link from "next/link";
import { useRef, useState, type ChangeEvent } from "react";
import {
  Box,
  BusFront,
  Clock3,
  MapPin,
  RotateCcw,
  Satellite,
  TriangleAlert,
  Upload,
  Wrench,
} from "lucide-react";
import { usePathname } from "next/navigation";
import { DEFAULT_BUS_MODELS, type BusModelPreset } from "@/lib/bus-models";
import { SIM_FLAG_DELAYED, sampleSimBusPose } from "@/lib/sim-adapter";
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

function shortModelLabel(preset: BusModelPreset): string {
  if (preset.id === "procedural-liaz") return "Детальный 3D";
  if (preset.id === "surgut-glb") return "Сургут GLB";
  return preset.name;
}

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
    defaultBusModelId,
    setDefaultBusModelId,
    busModelOverrides,
    setBusModelForVehicle,
    customBusModels,
    registerCustomBusModel,
  } = useSession();
  const { open, close } = usePanels();
  const page = usePathname();
  const [modelScope, setModelScope] = useState<"vehicle" | "fleet">("vehicle");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const simBus = simBundle?.buses.find((b) => b.vehicle_id === selected);
  const simPose = simBus ? sampleSimBusPose(simBus, cursor, true) : null;
  const inJamWindow = Boolean(
    simBundle?.jam_corridor.windows.some(
      ([startS, endS]) => cursor >= startS && cursor <= endS,
    ),
  );
  const isSimDelayed = Boolean(
    simPose &&
      ((simPose.flags & SIM_FLAG_DELAYED) !== 0 ||
        (inJamWindow && simPose.speedKmh < 10)),
  );

  // Clean 3-color status pill: Синяя (Вовремя), Оранжевая (Опаздывает), Красная (Сбился с пути)
  const pill =
    status.departure !== null
      ? {
          tone: "critical",
          label: "Сбился с пути",
          detail: `${Math.round(status.departure)} м`,
        }
      : status.tone === "warning" ||
          status.tone === "critical" ||
          isSimDelayed ||
          Boolean(status.quality)
        ? {
            tone: "warning",
            label: "Опаздывает",
            detail: status.value || "",
          }
        : {
            tone: "blue",
            label: "Вовремя",
            detail: status.value || "",
          };

  const allModels = [...DEFAULT_BUS_MODELS, ...customBusModels];
  const hasOverride = Boolean(selected && busModelOverrides[selected]);
  const activeModelId =
    (selected ? busModelOverrides[selected] : undefined) ?? defaultBusModelId;
  const activeModel =
    allModels.find((m) => m.id === activeModelId) ?? allModels[0];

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

  function handleSelectModel(modelId: string) {
    if (!selected) return;
    if (modelScope === "fleet") {
      setDefaultBusModelId(modelId);
      setBusModelForVehicle(selected, null);
    } else {
      setBusModelForVehicle(selected, modelId);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    registerCustomBusModel(
      file,
      modelScope === "vehicle" && selected ? selected : undefined,
    );
    event.target.value = "";
  }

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
          <p className={"bus-status-pill " + pill.tone}>
            <i className="dot" aria-hidden="true" />
            <span>
              {pill.label}
              {pill.detail ? " · " + pill.detail : ""}
            </span>
          </p>
          {status.quality && (
            <p className="muted confirmed-arrival">
              Сигнал GPS: {status.quality}
            </p>
          )}
          {simBus?.math && (
            <p className="muted confirmed-arrival">
              Оценка рейса:{" "}
              {simBus.math.verdict === "pass"
                ? "без нарушений"
                : "есть отклонения"}{" "}
              · пройдено {Math.round(simBus.math.stop_coverage * 100)}%
              остановок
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
              Последняя отметка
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

          <div className="bus-model-section">
            <div className="bus-model-header">
              <span className="bus-model-title">
                <Box size={15} aria-hidden="true" />
                <b>3D-модель автобуса</b>
              </span>
              {hasOverride && (
                <button
                  type="button"
                  className="model-reset-btn"
                  title="Вернуть модель по умолчанию для парка"
                  onClick={() => setBusModelForVehicle(selected, null)}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>Сбросить</span>
                </button>
              )}
            </div>
            <div
              className="segmented model-scope"
              role="group"
              aria-label="Применить 3D-модель"
            >
              <button
                type="button"
                aria-pressed={modelScope === "vehicle"}
                onClick={() => setModelScope("vehicle")}
              >
                Этот автобус
              </button>
              <button
                type="button"
                aria-pressed={modelScope === "fleet"}
                onClick={() => setModelScope("fleet")}
              >
                Весь парк
              </button>
            </div>
            <div
              className="model-pills"
              role="group"
              aria-label="Выбор 3D-модели автобуса"
            >
              {allModels.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="model-pill"
                  title={preset.name}
                  aria-pressed={activeModelId === preset.id}
                  onClick={() => handleSelectModel(preset.id)}
                >
                  {shortModelLabel(preset)}
                </button>
              ))}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".glb,.gltf"
              className="sr-only"
              aria-label="Загрузить .glb модель из Blender"
              onChange={handleFileChange}
            />
            <button
              type="button"
              className="secondary full model-upload-btn"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} aria-hidden="true" />
              <span>Загрузить .glb из Blender</span>
            </button>
            {activeModel && (
              <small className="muted bus-model-caption">
                {activeModel.description}
                {hasOverride ? " · выбрано для этого автобуса" : ""}
              </small>
            )}
          </div>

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
                type="button"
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
            {showQaTruth ? "Эталонная траектория" : "Позиция по сценарию"}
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
