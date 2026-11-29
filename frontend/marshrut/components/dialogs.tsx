"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FileUp, X } from "lucide-react";
import { defaultScenario, parseTelemetry, routes, type Scenario, type ScenarioEvent } from "@/lib/telemetry";
import { useSession } from "./session";

export function Dialog({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="glass dialog"
      ref={dialog}
      onCancel={onClose}
      aria-label={title}
    >
      <div className="section-heading">
        <h2>{title}</h2>
        <button className="icon-button" aria-label="Закрыть" onClick={onClose}>
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function ImportDialog() {
  const { run, importRun, setOverlay, simError } = useSession();
  const [route, setRoute] = useState(run.source === "import" ? run.scenario.route : "12");
  const [fileInfo, setFileInfo] = useState<ReturnType<
    typeof parseTelemetry
  > | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function read(file: File | undefined) {
    if (!file) return;
    setError("");
    setFileInfo(null);
    if (file.size > 20 * 1024 * 1024) {
      setError("Размер файла превышает 20 МБ.");
      return;
    }
    setBusy(true);
    try {
      setFileInfo(parseTelemetry(await file.text(), file.name));
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Загрузить трек" onClose={() => setOverlay(null)}>
      <label className="drop">
        <FileUp size={24} />
        <span>Выберите файл CSV или JSON</span>
        <input
          type="file"
          accept=".csv,.json"
          disabled={busy}
          onChange={(e) => void read(e.target.files?.[0])}
        />
      </label>
      {busy && <p role="status">Обрабатываем телеметрию…</p>}
      {simError && <p className="error" role="alert">{simError}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {fileInfo && (
        <p role="status">
          {fileInfo.count.toLocaleString("ru")} точек ·{" "}
          {Object.keys(fileInfo.fleet).length} ТС
        </p>
      )}
      <label className="dialog-field">
        Плановая трасса
        <select value={route} onChange={(e) => setRoute(e.target.value)}>
          <option value="surgut-10-forward">№ 10 · Посёлок Финский → Университет</option>
          <option value="surgut-10-return">№ 10 · Университет → Посёлок Финский</option>
          <option value="surgut-demo-loop">№ 2 · Кольцо 32-го микрорайона</option>
          {routes.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <button
        className="primary full"
        disabled={!fileInfo || busy}
        onClick={async () => {
          if (!fileInfo) return;
          setBusy(true);
          await importRun(fileInfo, route);
          setBusy(false);
        }}
      >
        Открыть трек
      </button>
    </Dialog>
  );
}

const libraryKey = "marshrut.scenarios.v1";
type Saved = { name: string; scenario: Scenario };
function readLibrary(): Saved[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(libraryKey) ?? "[]");
    return Array.isArray(value)
      ? value.filter((item) => item && typeof item.name === "string" && Array.isArray(item.scenario?.events))
        .map((item) => ({ ...item, scenario: adaptSavedScenario(item.scenario) }))
      : [];
  } catch {
    return [];
  }
}
function adaptSavedScenario(value: Scenario & { count?: number; schedule?: string }): Scenario {
  if (value.motion_profile && value.telemetry_profile) return value;
  const vehicles = Math.min(120, value.count ?? defaultScenario.vehicles);
  const events = value.events.filter((event) => event.vehicle <= vehicles).flatMap<ScenarioEvent>((event) => {
    const old = event as unknown as { kind: string; magnitude: number };
    const m = old.magnitude;
    const mapped: Record<string, Pick<ScenarioEvent, "kind" | "parameters">> = {
      gps: { kind: "gps_loss", parameters: {} },
      deviation: { kind: "route_deviation", parameters: { alternative: "museum", trip_number: 1 } },
      shortcut: { kind: "shortcut", parameters: { alternative: "gazprom", trip_number: 1 } },
      stop: { kind: "breakdown", parameters: {} },
      late: { kind: "departure_offset", parameters: { trip_number: 1, seconds: m } },
      early: { kind: "departure_offset", parameters: { trip_number: 1, seconds: -m } },
      departure_offset: { kind: "departure_offset", parameters: { trip_number: 1, seconds: m } },
      outlier: { kind: "gps_outlier", parameters: { east_m: m, north_m: 0 } },
      gps_bias: { kind: "gps_bias", parameters: { east_m: m, north_m: 0 } },
      gps_noise: { kind: "gps_noise", parameters: { sigma_m: m } },
      gps_spoof: { kind: "gps_spoof", parameters: { position: [73.44 + m / 53400, 61.25] } },
      traffic: { kind: "traffic", parameters: { speed_factor: 0.22 } },
      delivery_delay: { kind: "delivery_delay", parameters: { seconds: m } },
      delivery_repeat: { kind: "delivery_repeat", parameters: { seconds: m } },
      delivery_loss: { kind: "delivery_loss", parameters: {} },
      breakdown: { kind: "breakdown", parameters: {} },
    };
    const migrated = mapped[old.kind];
    return migrated ? [{ id: event.id, vehicle: event.vehicle, second: event.second,
      duration: event.duration, ...migrated }] : [];
  });
  return { ...defaultScenario, vehicles, trips: vehicles, route: "route-10", events,
    seed: value.seed, threshold: value.threshold, start: value.start,
    date: value.schedule === "weekend" ? "2026-11-28" : "2026-11-30" };
}
export function ScenarioLibrary() {
  const { draft, setDraft, setOverlay } = useSession();
  const [items, setItems] = useState(readLibrary);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  function save() {
    const title = name.trim();
    if (!title) return;
    const updated = [
      ...items.filter((item) => item.name !== title),
      { name: title, scenario: draft },
    ];
    try {
      localStorage.setItem(libraryKey, JSON.stringify(updated));
      setItems(updated);
      setName("");
      setError("");
    } catch {
      setError("Не удалось сохранить сценарий в браузере.");
    }
  }
  return (
    <Dialog title="Сценарии" onClose={() => setOverlay(null)}>
      <label className="dialog-field">
        Название текущего сценария
        <input
          maxLength={70}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <button className="primary full" disabled={!name.trim()} onClick={save}>
        Сохранить сценарий
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <ul className="saved">
        {items.map((item) => (
          <li key={item.name}>
            <span>{item.name}</span>
            <button
              className="secondary"
              onClick={() => {
                setDraft(item.scenario);
                setOverlay(null);
              }}
            >
              Открыть
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
