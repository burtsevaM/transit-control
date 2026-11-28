"use client";

import Link from "next/link";
import { FileDown, Pencil, Pause, Play, Plus, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import {
  demo,
  durationFor,
  eventPosition,
  eventVehicle,
  exportTelemetry,
  labels,
  routes,
  simulationTime,
  type EventKind,
  type Scenario,
  type ScenarioEvent,
} from "@/lib/telemetry";
import { download } from "@/lib/download";
import { Dialog } from "./dialogs";
import { useSession } from "./session";
import { MapPanel, PanelRail, usePanels } from "./panels";
import {
  GpsDetails,
  ScenarioEventsPanel,
  VehiclePanel,
} from "./vehicle-panels";

const rates = [1, 2, 4, 10, 30, 60];
const clock = (value: number) =>
  Math.floor(value / 60) + ":" + String(value % 60).padStart(2, "0");

export function Simulator() {
  const {
    draft,
    setDraft,
    run,
    start,
    transport,
    setTransport,
    setFocus,
    cameraMode,
    selected,
    eventId,
    setEventId,
  } = useSession();
  const { open, close } = usePanels();
  const [editing, setEditing] = useState<ScenarioEvent | null>(null);
  const [error, setError] = useState("");
  const duration = durationFor(draft.schedule);
  const timingDuration =
    run.source === "simulation" ? durationFor(run.scenario.schedule) : duration;
  const isCurrent = run.source === "simulation";
  const time = isCurrent ? transport.seconds : 0;
  const timingScenario = isCurrent ? run.scenario : draft;
  function update<K extends keyof Scenario>(key: K, value: Scenario[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setError("");
  }
  function toggle() {
    if (!isCurrent || transport.seconds >= timingDuration) {
      launch();
      return;
    }
    setTransport({ ...transport, playing: !transport.playing });
  }
  function launch() {
    if (
      draft.events.some(
        (e) => e.vehicle > draft.count || e.second + e.duration > duration,
      )
    ) {
      setError(
        "Проверьте автобусы и время событий. Они должны входить в текущий прогон.",
      );
      open("simulator");
      return;
    }
    setError("");
    start();
    if (cameraMode === "3F") close();
    else open("playback");
  }
  const config = [
    [
      "Автобусы",
      <input
        key="count"
        type="number"
        min={1}
        max={200}
        value={draft.count}
        onChange={(e) =>
          update(
            "count",
            Math.max(1, Math.min(200, Math.trunc(Number(e.target.value)))),
          )
        }
      />,
    ],
    [
      "Маршрут",
      <select
        key="route"
        value={draft.route}
        onChange={(e) => update("route", e.target.value)}
      >
        {routes.map((route) => (
          <option key={route.id} value={route.id}>
            {route.id === "12" ? "12 · Прямой" : "12 · Обратный"}
          </option>
        ))}
      </select>,
    ],
    [
      "Расписание",
      <select
        key="schedule"
        value={draft.schedule}
        onChange={(e) =>
          update("schedule", e.target.value as Scenario["schedule"])
        }
      >
        <option value="weekday">Будний</option>
        <option value="weekend">Выходной</option>
      </select>,
    ],
    [
      "Время старта",
      <input
        type="time"
        key="start"
        value={draft.start}
        required
        onChange={(e) => {
          if (e.target.value) update("start", e.target.value);
        }}
      />,
    ],
    [
      "Seed",
      <input
        type="number"
        key="seed"
        min={0}
        max={2147483647}
        value={draft.seed}
        onChange={(e) =>
          update(
            "seed",
            Math.max(
              0,
              Math.min(2147483647, Math.trunc(Number(e.target.value))),
            ),
          )
        }
      />,
    ],
    [
      "Скорость",
      <select
        key="rate"
        value={draft.rate}
        onChange={(e) => update("rate", Number(e.target.value))}
      >
        {rates.map((rate) => (
          <option key={rate} value={rate}>
            ×{rate}
          </option>
        ))}
      </select>,
    ],
    [
      "Порог схода, м",
      <input
        key="threshold"
        type="number"
        min={20}
        max={1000}
        value={draft.threshold}
        onChange={(e) =>
          update(
            "threshold",
            Math.max(20, Math.min(1000, Number(e.target.value))),
          )
        }
      />,
    ],
  ] as const;
  const playback = (
    <div className="transport">
      <button
        className="primary transport-play"
        aria-label={transport.playing ? "Пауза" : "Воспроизвести"}
        onClick={toggle}
      >
        {transport.playing ? (
          <Pause size={18} fill="currentColor" />
        ) : (
          <Play size={18} fill="currentColor" />
        )}
      </button>
      <div className="transport-time">
        <b>{simulationTime(timingScenario, time)}</b>
        <small>
          {transport.playing
            ? "Идёт прогон"
            : time >= timingDuration
              ? "Завершён"
              : time > 0
                ? "Пауза"
                : "Готов к запуску"}
        </small>
      </div>
      <div className="timeline">
        <input
          aria-label="Положение на шкале времени"
          type="range"
          disabled={!isCurrent}
          min={0}
          max={timingDuration}
          value={time}
          onChange={(e) =>
            setTransport({
              seconds: Number(e.target.value),
              playing: false,
            })
          }
        />
        <div className="timeline-marks">
          {timingScenario.events
            .filter((event) => eventVehicle(event) === selected)
            .map((event) => (
              <button
                type="button"
                key={event.id}
                className={eventId === event.id ? "active" : undefined}
                style={{ left: (event.second / timingDuration) * 100 + "%" }}
                aria-label={
                  labels[event.kind] +
                  " " +
                  simulationTime(timingScenario, event.second)
                }
                onClick={() => {
                  setEventId(event.id);
                  open("scenario-events");
                }}
              />
            ))}
        </div>
        <div className="range-labels">
          <span>{timingScenario.start}</span>
          <span>
            {simulationTime(timingScenario, timingDuration).slice(0, 5)}
          </span>
        </div>
      </div>
      <select
        aria-label="Скорость воспроизведения"
        value={draft.rate}
        onChange={(e) => update("rate", Number(e.target.value))}
      >
        {rates.map((rate) => (
          <option key={rate} value={rate}>
            ×{rate}
          </option>
        ))}
      </select>
      <button
        className="secondary"
        onClick={() => setTransport({ seconds: 0, playing: false })}
      >
        Сброс
      </button>
    </div>
  );
  return (
    <>
      <PanelRail
        ids={
          cameraMode === "3F"
            ? ["simulator", "scenario-events", "diagnostics", "legend"]
            : ["simulator", "playback", "diagnostics", "legend"]
        }
        playing={transport.playing}
      />
      <MapPanel id="simulator">
        <div className="sim-panel">
          <div className="section-heading">
            <p className="muted">Воспроизводимый тест телеметрии</p>
            <span className="pill accent">Seed · {draft.seed}</span>
          </div>
          <div className="config">
            {config.map(([label, control]) => (
              <label key={label}>
                <span>{label}</span>
                {control}
              </label>
            ))}
          </div>
          <div className="section-heading scenario-heading">
            <h2>События сценария</h2>
            <small className="muted">{draft.events.length}</small>
          </div>
          <div className="scenario-list">
            {draft.events.map((event, i) => (
              <article className="scenario-row" key={event.id}>
                <button
                  className="scenario-summary"
                  onClick={() => {
                    setEventId(event.id);
                    setFocus({ position: eventPosition(draft, event) });
                    open("scenario-events");
                  }}
                >
                  <span>{i + 1}</span>
                  <span>
                    <b>{labels[event.kind]}</b>
                    <small>
                      {simulationTime(draft, event.second).slice(0, 5)} ·{" "}
                      {eventVehicle(event)} · {event.duration} сек
                    </small>
                  </span>
                </button>
                <button
                  className="icon-button"
                  aria-label={"Изменить: " + labels[event.kind]}
                  onClick={() => setEditing(event)}
                >
                  <Pencil size={16} />
                </button>
                <button
                  className="icon-button"
                  aria-label={"Удалить: " + labels[event.kind]}
                  onClick={() =>
                    update(
                      "events",
                      draft.events.filter((e) => e.id !== event.id),
                    )
                  }
                >
                  <Trash2 size={16} />
                </button>
              </article>
            ))}
          </div>
          <button
            className="secondary full"
            onClick={() =>
              setEditing({
                id: crypto.randomUUID(),
                kind: "gps",
                vehicle: 1,
                second: 600,
                duration: 60,
                magnitude: 90,
              })
            }
          >
            <Plus size={16} />
            Добавить событие
          </button>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button className="primary full" onClick={launch}>
            {isCurrent ? "Перезапустить симуляцию" : "Запустить симуляцию"}
          </button>
          {isCurrent && (
            <div className="exports">
              <Link href="/monitoring" className="secondary full">
                Открыть мониторинг
              </Link>
              <button
                className="secondary"
                onClick={() =>
                  download(
                    "telemetry.csv",
                    exportTelemetry(run.fleet, "csv"),
                    "text/csv",
                  )
                }
              >
                <FileDown size={15} />
                CSV
              </button>
              <button
                className="secondary"
                onClick={() =>
                  download("telemetry.json", exportTelemetry(run.fleet, "json"))
                }
              >
                JSON
              </button>
              <button
                className="secondary"
                onClick={() =>
                  download(
                    "scenario-events.json",
                    JSON.stringify(run.scenario.events, null, 2),
                  )
                }
              >
                Разметка
              </button>
            </div>
          )}
        </div>
      </MapPanel>
      {cameraMode === "3F" ? (
        <div className="glass chase-playback" aria-label="Воспроизведение">
          {playback}
        </div>
      ) : (
        <MapPanel id="playback">{playback}</MapPanel>
      )}
      <MapPanel id="diagnostics">
        <GpsDetails />
      </MapPanel>
      <VehiclePanel />
      <ScenarioEventsPanel />
      {editing && (
        <EventEditor
          event={editing}
          count={draft.count}
          duration={duration}
          onCancel={() => setEditing(null)}
          onSave={(event) => {
            const exists = draft.events.some((item) => item.id === event.id);
            update(
              "events",
              exists
                ? draft.events.map((item) =>
                    item.id === event.id ? event : item,
                  )
                : [...draft.events, event],
            );
            setFocus({ position: eventPosition(draft, event) });
            setEditing(null);
          }}
        />
      )}
    </>
  );
}

function EventEditor({
  event,
  count,
  duration,
  onCancel,
  onSave,
}: {
  event: ScenarioEvent;
  count: number;
  duration: number;
  onCancel: () => void;
  onSave: (event: ScenarioEvent) => void;
}) {
  const [draft, setDraft] = useState(event);
  const [error, setError] = useState("");
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (draft.second + draft.duration > duration) {
      setError("Событие выходит за пределы прогона.");
      return;
    }
    onSave(draft);
  }
  return (
    <Dialog title="Событие сценария" onClose={onCancel}>
      <form className="event-editor" onSubmit={submit}>
        <label className="dialog-field">
          Тип
          <select
            value={draft.kind}
            onChange={(e) =>
              setDraft({ ...draft, kind: e.target.value as EventKind })
            }
          >
            {Object.entries(labels).map(([kind, label]) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="dialog-field">
          Номер автобуса
          <input
            type="number"
            min={1}
            max={count}
            required
            value={draft.vehicle}
            onChange={(e) =>
              setDraft({ ...draft, vehicle: Number(e.target.value) })
            }
          />
        </label>
        <label className="dialog-field">
          Секунды от старта{" "}
          <small>({clock(Math.min(draft.second, duration))})</small>
          <input
            type="number"
            min={0}
            max={duration - 6}
            required
            value={draft.second}
            onChange={(e) =>
              setDraft({ ...draft, second: Number(e.target.value) })
            }
          />
        </label>
        <label className="dialog-field">
          Длительность, с
          <input
            type="number"
            min={6}
            max={duration}
            required
            value={draft.duration}
            onChange={(e) =>
              setDraft({ ...draft, duration: Number(e.target.value) })
            }
          />
        </label>
        {[
          "outlier",
          "late",
          "early",
          "gps_noise",
          "gps_bias",
          "gps_spoof",
          "delivery_delay",
          "delivery_repeat",
          "departure_offset",
        ].includes(draft.kind) && (
          <label className="dialog-field">
            {["outlier", "gps_noise", "gps_bias", "gps_spoof"].includes(
              draft.kind,
            )
              ? "Величина отклонения, м"
              : ["delivery_delay", "delivery_repeat"].includes(draft.kind)
                ? "Интервал доставки, с"
                : "Сдвиг расписания, с"}
            <input
              type="number"
              min={0}
              max={1500}
              required
              value={draft.magnitude}
              onChange={(e) =>
                setDraft({ ...draft, magnitude: Number(e.target.value) })
              }
            />
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary full" type="submit">
          Сохранить событие
        </button>
      </form>
    </Dialog>
  );
}
