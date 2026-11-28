"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { FileUp, X } from "lucide-react";
import { parseTelemetry, routes, type Scenario } from "@/lib/telemetry";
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
  const { run, importRun, setOverlay } = useSession();
  const [route, setRoute] = useState(run.scenario.route);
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
      {busy && <p role="status">Читаем телеметрию…</p>}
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
        onClick={() => {
          if (fileInfo) importRun(fileInfo, route);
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
      ? value.filter(
          (item) =>
            item &&
            typeof item.name === "string" &&
            Array.isArray(item.scenario?.events),
        )
      : [];
  } catch {
    return [];
  }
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
