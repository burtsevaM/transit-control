"use client";

import Link from "next/link";
import { FileDown, Pencil, Pause, Play, Plus, Trash2 } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import {
  displayTime, eventVehicle, exportTelemetry, labels, simulationTime,
  type Scenario, type ScenarioEvent, type ScenarioKind,
} from "@/lib/telemetry";
import { download } from "@/lib/download";
import { Dialog } from "./dialogs";
import { useSession } from "./session";
import { MapPanel, PanelRail, usePanels } from "./panels";
import { GpsDetails, ScenarioEventsPanel, VehiclePanel } from "./vehicle-panels";

const rates = [1, 2, 4, 10, 30, 60];
type Field = [name: string, label: string, initial?: number, min?: number, max?: number];
const eventFields: Record<ScenarioKind, Field[]> = {
  traffic: [["speed_factor", "Доля исходной скорости", 0.35, 0.01, 0.99]],
  breakdown: [],
  route_deviation: [["trip_number", "Номер подходящего рейса автобуса", 1, 1, 240]],
  shortcut: [["trip_number", "Номер подходящего рейса автобуса", 1, 1, 240]],
  stop_pass_through: [["trip_number", "Номер рейса автобуса", 1, 1, 240], ["stop_index", "Номер остановки после отправления", 1, 1]],
  departure_offset: [["trip_number", "Номер рейса автобуса", 1, 1, 240], ["seconds", "Сдвиг отправления, с", 120]],
  gps_noise: [["sigma_m", "Разброс σ, м", 12, 0], ["reported_accuracy_m", "Точность в сообщении, м", undefined, 0]],
  gps_drift: [["sigma_m", "Разброс σ, м", 6, 0], ["tau_s", "Время корреляции, с", 30, 0.01], ["reported_accuracy_m", "Точность в сообщении, м", undefined, 0]],
  gps_bias: [["east_m", "Смещение на восток, м", 18], ["north_m", "Смещение на север, м", 0]],
  gps_outlier: [["east_m", "Смещение на восток, м", 120], ["north_m", "Смещение на север, м", 90],
    ["speed_kmh", "Подмена скорости, км/ч", undefined, 0], ["heading_deg", "Подмена курса, °", undefined, 0, 359.99]],
  gps_spoof: [["speed_kmh", "Подмена скорости, км/ч", undefined, 0], ["heading_deg", "Подмена курса, °", undefined, 0, 359.99]],
  gps_loss: [],
  delivery_delay: [["seconds", "Задержка, с", 30, 0]],
  delivery_outage: [["flush_step_s", "Интервал выгрузки буфера, с", 1, 0]],
  delivery_repeat: [["seconds", "Задержка повтора, с", 12, 0]],
  delivery_loss: [],
};

function defaultEventParams(kind: ScenarioKind): ScenarioEvent["parameters"] {
  const params: ScenarioEvent["parameters"] = {};
  for (const [name, , initial] of eventFields[kind]) {
    if (initial !== undefined) params[name] = initial;
  }
  if (kind === "route_deviation") params.alternative = "museum";
  if (kind === "shortcut") params.alternative = "gazprom";
  if (kind === "gps_spoof") params.position = [73.44, 61.25];
  return params;
}

function NumberField({
  label, value, min, max, step = "any", onChange, optional = false,
}: {
  label: string; value: number | undefined | null; min?: number; max?: number;
  step?: number | "any"; optional?: boolean; onChange: (value: number | undefined) => void;
}) {
  return (
    <label className="dialog-field">
      <span>{label}</span>
      <input
        type="number" min={min} max={max} step={step} value={value ?? ""}
        required={!optional}
        onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.valueAsNumber)}
      />
    </label>
  );
}

export function Simulator() {
  const {
    draft, setDraft, run, simBundle, start, transport, setTransport, togglePlayback, duration,
    cameraMode, selected, eventId, setEventId, playbackRate, setPlaybackRate, simLoading, simError, setSelected, setFocus,
  } = useSession();
  const { open, close } = usePanels();
  const [editing, setEditing] = useState<ScenarioEvent | null>(null);
  const active = run.source === "simulation" && Boolean(simBundle);
  const scenario = active ? run.scenario : draft;
  const time = active ? transport.seconds : 0;
  const timing = (second: number) => active && run.start !== undefined
    ? displayTime(run.start + second * 1000) : simulationTime(scenario, second);
  function update<K extends keyof Scenario>(key: K, value: Scenario[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
  }
  async function launch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!await start()) return;
    if (cameraMode === "3F") close();
    else open("playback");
  }
  function numeric(
    key: "vehicles" | "trips" | "headway_s" | "sample_interval_s" | "seed" | "threshold",
    label: string, min: number, max: number, step?: number,
  ) {
    return <NumberField label={label} value={draft[key]} min={min} max={max} step={step}
      onChange={(value) => update(key, value ?? 0)} />;
  }
  function selectEvent(event: ScenarioEvent) {
    setEventId(event.id);
    if (event.vehicle > 0) setSelected(eventVehicle(event));
    const observation = simBundle?.buses.find((trip) =>
      trip.vehicle_id === eventVehicle(event) && trip.start_s <= event.second && trip.end_s >= event.second);
    const packet = observation?.packets.find((_, i) => observation.rx[i] >= event.second);
    if (packet) setFocus({ position: packet.observation.position });
    open("scenario-events");
  }
  const playback = (
    <div className="transport">
      <button className="primary transport-play" disabled={!active}
        aria-label={transport.playing ? "Пауза" : "Воспроизвести"} onClick={togglePlayback}>
        {transport.playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}
      </button>
      <div className="transport-time">
        <b>{timing(Math.floor(time))}</b>
        <small>{transport.playing ? "Воспроизведение" : active ? "Пауза" : "Готов к запуску"}</small>
      </div>
      <div className="timeline">
        <input aria-label="Положение на шкале времени" type="range" disabled={!active}
          min={0} max={duration} value={Math.floor(time)}
          onChange={(event) => setTransport({ seconds: event.target.valueAsNumber, playing: false })} />
        <div className="timeline-marks">
          {active && scenario.events.filter((e) => (e.vehicle === 0 || eventVehicle(e) === selected) && e.second <= duration)
            .map((event) => (
              <button type="button" key={event.id} className={eventId === event.id ? "active" : undefined}
                style={{ left: (event.second / Math.max(1, duration)) * 100 + "%" }}
                aria-label={labels[event.kind] + " " + timing(event.second)}
                onClick={() => selectEvent(event)} />
            ))}
        </div>
        <div className="range-labels"><span>{timing(0).slice(0, 5)}</span><span>{timing(duration).slice(0, 5)}</span></div>
      </div>
      <select aria-label="Скорость воспроизведения" value={playbackRate}
        onChange={(event) => setPlaybackRate(Number(event.target.value))}>
        {[...new Set([...rates, playbackRate])].sort((a, b) => a - b).map((rate) => <option key={rate} value={rate}>×{rate}</option>)}
      </select>
      <button className="secondary" disabled={!active} onClick={() => setTransport({ seconds: 0, playing: false })}>Сброс</button>
    </div>
  );
  return (
    <>
      <PanelRail ids={cameraMode === "3F"
        ? ["simulator", "scenario-events", "diagnostics", "legend"]
        : ["simulator", "playback", "diagnostics", "legend"]} playing={transport.playing} />
      <MapPanel id="simulator">
        <form className="sim-panel" onSubmit={launch}>
          <div className="config">
            <label className="dialog-field sim-wide">
              <span>Маршруты</span>
              <select aria-label="Маршруты" value={draft.route} onChange={(event) => update("route", event.target.value)}>
                <option value="mixed">№ 10 и № 2</option>
                <option value="route-10">№ 10 · в обе стороны</option>
                <option value="route-2">№ 2 · кольцевой</option>
              </select>
            </label>
            {numeric("vehicles", "Автобусы", 1, 120, 1)}
            {numeric("trips", "Рейсы", draft.vehicles, 240, 1)}
            {numeric("headway_s", "Интервал выпуска, с", 1, 1800)}
            {numeric("sample_interval_s", "Шаг телеметрии, с", 1, 600)}
            <label className="dialog-field"><span>Дата</span>
              <input type="date" required value={draft.date} onChange={(e) => update("date", e.target.value)} />
            </label>
            <label className="dialog-field"><span>Начало шкалы</span>
              <input type="time" required value={draft.start} onChange={(e) => update("start", e.target.value)} />
            </label>
          </div>
          <details className="sim-details">
            <summary>Движение и телеметрия</summary>
            <div className="config">
              {([
                ["acceleration_m_s2", "Разгон, м/с²"],
                ["deceleration_m_s2", "Торможение, м/с²"],
                ["max_speed_m_s", "Макс. скорость, м/с"],
              ] as const).map(([key, label]) => (
                <NumberField key={key} label={label} value={draft.motion_profile[key]} min={0.01}
                  onChange={(value) => update("motion_profile", { ...draft.motion_profile, [key]: value ?? 0 })} />
              ))}
              {([
                ["moving_interval_s", "Шаг в движении, с"],
                ["stopped_interval_s", "Шаг на стоянке, с"],
                ["default_accuracy_m", "Точность приёмника, м"],
              ] as const).map(([key, label]) => (
                <NumberField key={key} label={label} value={draft.telemetry_profile[key]} optional
                  min={key === "default_accuracy_m" ? 0 : 1} max={key === "default_accuracy_m" ? undefined : 600}
                  onChange={(value) => update("telemetry_profile", {
                    ...draft.telemetry_profile, [key]: value ?? (key === "default_accuracy_m" ? null : undefined),
                  })} />
              ))}
              {numeric("seed", "Seed", 0, 2147483647, 1)}
              {numeric("threshold", "Порог схода, м", 1, 2000)}
            </div>
          </details>
          <div className="section-heading scenario-heading"><h2>События сценария</h2></div>
          {draft.events.length > 0 && <div className="scenario-list">
            {draft.events.map((event) => (
              <article className="scenario-row" key={event.id}>
                <button type="button" className="scenario-summary" onClick={() => selectEvent(event)}>
                  <span><b>{labels[event.kind]}</b>
                    <small>{simulationTime(draft, event.second).slice(0, 5)} · {event.vehicle === 0 ? "Все автобусы" : eventVehicle(event)} · {event.duration} с</small>
                  </span>
                </button>
                <button type="button" className="icon-button" aria-label={"Изменить: " + labels[event.kind]}
                  onClick={() => setEditing(event)}><Pencil size={16} /></button>
                <button type="button" className="icon-button" aria-label={"Удалить: " + labels[event.kind]}
                  onClick={() => update("events", draft.events.filter((item) => item.id !== event.id))}><Trash2 size={16} /></button>
              </article>
            ))}
          </div>}
          <button type="button" className="secondary full" onClick={() =>
            setEditing({
              id: crypto.randomUUID(), kind: "gps_noise", vehicle: 1, second: 180, duration: 60,
              parameters: defaultEventParams("gps_noise"),
            })}>
            <Plus size={16} /> Добавить событие
          </button>
          {simError && <p className="error" role="alert">{simError}</p>}
          <button className="primary full" type="submit" disabled={simLoading}>
            {simLoading ? "Рассчитываем…" : simBundle?.id === "local" ? "Пересчитать симуляцию" : "Запустить симуляцию"}
          </button>
          {active && (
            <div className="exports">
              <Link href="/monitoring" className="secondary full">Открыть мониторинг</Link>
              <button type="button" className="secondary"
                onClick={() => download("telemetry.csv", exportTelemetry(run.fleet, "csv"), "text/csv")}>
                <FileDown size={15} /> CSV
              </button>
              <button type="button" className="secondary" onClick={() => download("telemetry.json", exportTelemetry(run.fleet, "json"))}>
                <FileDown size={15} /> JSON
              </button>
              <button type="button" className="secondary" onClick={() => download("deliveries.ndjson", simBundle!.deliveries.map((packet) => JSON.stringify(packet)).join("\n") + "\n", "application/x-ndjson")}>
                Журнал доставок
              </button>
              <button type="button" className="secondary" onClick={() => download("scenario-events.json", JSON.stringify(run.scenario.events, null, 2))}>
                Разметка
              </button>
            </div>
          )}
        </form>
      </MapPanel>
      {cameraMode === "3F"
        ? <div className="glass chase-playback" aria-label="Воспроизведение">{playback}</div>
        : <MapPanel id="playback">{playback}</MapPanel>}
      <MapPanel id="diagnostics"><GpsDetails /></MapPanel>
      <VehiclePanel />
      <ScenarioEventsPanel />
      {editing && <EventEditor event={editing} count={draft.vehicles}
        onCancel={() => setEditing(null)}
        onSave={(event) => {
          update("events", draft.events.some((item) => item.id === event.id)
            ? draft.events.map((item) => item.id === event.id ? event : item)
            : [...draft.events, event]);
          setEditing(null);
        }} />}
    </>
  );
}

function EventEditor({ event, count, onCancel, onSave }: {
  event: ScenarioEvent; count: number; onCancel: () => void; onSave: (event: ScenarioEvent) => void;
}) {
  const [draft, setDraft] = useState(event);
  function parameter(name: string, value: ScenarioEvent["parameters"][string] | undefined) {
    setDraft((previous) => {
      const parameters = { ...previous.parameters };
      if (value === undefined) delete parameters[name];
      else parameters[name] = value;
      return { ...previous, parameters };
    });
  }
  const numeric: ReactNode[] = eventFields[draft.kind].map(([name, label, initial, min, max]) => (
    <NumberField key={name} label={label} min={min} max={max}
      step={name.endsWith("_index") || name === "trip_number" ? 1 : "any"}
      optional={initial === undefined} value={draft.parameters[name] as number | undefined}
      onChange={(value) => parameter(name, value)} />
  ));
  const stopGo = draft.parameters.stop_go as { move_s: number; stop_s: number } | undefined;
  const spoof = draft.parameters.position as number[] | undefined;
  return (
    <Dialog title="Событие сценария" onClose={onCancel}>
      <form className="event-editor" onSubmit={(e) => { e.preventDefault(); onSave(draft); }}>
        <label className="dialog-field"><span>Тип события</span>
          <select aria-label="Тип события" value={draft.kind} onChange={(e) => {
            const kind = e.target.value as ScenarioKind;
            setDraft({ ...draft, kind, vehicle: draft.vehicle || 1, parameters: defaultEventParams(kind) });
          }}>
            {(Object.keys(eventFields) as ScenarioKind[]).map((kind) => <option key={kind} value={kind}>{labels[kind]}</option>)}
          </select>
        </label>
        <div className="config">
          <label className="dialog-field sim-wide"><span>Автобус события</span>
            <select aria-label="Автобус события" value={draft.vehicle} onChange={(e) => setDraft({ ...draft, vehicle: Number(e.target.value) })}>
              {draft.kind === "traffic" && <option value={0}>Все автобусы</option>}
              {Array.from({ length: Math.min(120, count) }, (_, index) => (
                <option key={index + 1} value={index + 1}>{eventVehicle({ ...draft, vehicle: index + 1 })}</option>
              ))}
            </select>
          </label>
          <NumberField label="Начало от нуля, с" value={draft.second} min={0} max={172800}
            onChange={(value) => setDraft({ ...draft, second: value ?? 0 })} />
          <NumberField label="Длительность, с" value={draft.duration} min={0.001} max={86400}
            onChange={(value) => setDraft({ ...draft, duration: value ?? 0 })} />
          {numeric}
          {spoof && draft.kind === "gps_spoof" && (
            <>
              <NumberField label="Долгота, °" value={spoof[0]} min={-180} max={180}
                onChange={(value) => parameter("position", [value ?? 0, spoof[1]])} />
              <NumberField label="Широта, °" value={spoof[1]} min={-90} max={90}
                onChange={(value) => parameter("position", [spoof[0], value ?? 0])} />
            </>
          )}
          {(draft.kind === "shortcut" || draft.kind === "route_deviation") && (
            <label className="dialog-field sim-wide"><span>Вариант маршрута № 10</span>
              <select value={String(draft.parameters.alternative)} onChange={(e) => parameter("alternative", e.target.value)}>
                {draft.kind === "route_deviation" && <option value="museum">Объезд у Музейного центра</option>}
                <option value="gazprom">Минуя остановку «Газпром»</option>
              </select>
            </label>
          )}
        </div>
        {draft.kind === "traffic" && <>
          <label className="sim-checkbox"><input type="checkbox" checked={Boolean(draft.parameters.shared_corridor)}
            onChange={(e) => parameter("shared_corridor", e.target.checked || undefined)} /> Коридор улицы 30 лет Победы</label>
          <label className="sim-checkbox"><input type="checkbox" checked={Boolean(stopGo)}
            onChange={(e) => parameter("stop_go", e.target.checked ? { move_s: 12, stop_s: 8 } : undefined)} /> Цикл «едем – стоим»</label>
          {stopGo && <div className="config">
            <NumberField label="Движение, с" value={stopGo.move_s} min={0.01}
              onChange={(value) => parameter("stop_go", { ...stopGo, move_s: value ?? 0 })} />
            <NumberField label="Стоянка, с" value={stopGo.stop_s} min={0.01}
              onChange={(value) => parameter("stop_go", { ...stopGo, stop_s: value ?? 0 })} />
          </div>}
        </>}
        <button className="primary full" type="submit">Сохранить событие</button>
      </form>
    </Dialog>
  );
}
