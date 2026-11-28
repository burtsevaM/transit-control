"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  analyze,
  coordinate,
  demo,
  demoCursor,
  durationFor,
  generateRun,
  getRoute,
  lastPoint,
  observedEvent,
  type Coordinate,
  type Fleet,
  type Scenario,
} from "@/lib/telemetry";
import { busStatus } from "@/lib/vehicle-status";

type Run = {
  scenario: Scenario;
  fleet: Fleet;
  truth?: Fleet;
  start?: number;
  end?: number;
  source: "demo" | "simulation" | "import";
};
export type CameraMode = "2D" | "3D" | "3F";
type Transport = { seconds: number; playing: boolean };
type Focus = { position: Coordinate };
function useSessionState() {
  const [draft, setDraft] = useState(demo);
  const [run, setRun] = useState<Run>(() => ({
    scenario: demo,
    ...generateRun(demo),
    source: "demo",
  }));
  const [selected, setSelected] = useState("V01");
  const [transport, setTransport] = useState<Transport>({
    seconds: 0,
    playing: false,
  });
  const [focus, setFocus] = useState<Focus | null>(() => {
    const point = lastPoint(run.fleet.V01, demoCursor);
    return point ? { position: coordinate(point) } : null;
  });
  const [cameraMode, setCameraMode] = useState<CameraMode>("3D");
  const [eventId, setEventId] = useState("");
  const [altitude, setAltitude] = useState(90);
  const [overlay, setOverlay] = useState<"import" | "library" | null>(null);
  const duration =
    run.end === undefined
      ? durationFor(run.scenario.schedule)
      : Math.ceil((run.end - run.start!) / 1000);
  const cursor =
    run.source === "demo"
      ? demoCursor
      : run.source === "import"
        ? duration
        : transport.seconds;
  const fleetIds = useMemo(() => Object.keys(run.fleet), [run.fleet]);
  const selectedRows = run.fleet[selected];
  const reportRows = selectedRows ?? run.fleet[fleetIds[0]];
  const reportCursor = run.source === "simulation" ? cursor : Infinity;
  const report = useMemo(
    () =>
      analyze(
        observedEvent(reportRows ?? [], reportCursor),
        run.scenario,
        run.start,
      ),
    [reportRows, run.scenario, run.start, reportCursor],
  );
  const status = useMemo(
    () => busStatus(selectedRows ?? [], cursor, report, run.scenario),
    [selectedRows, cursor, report, run.scenario],
  );

  // Таймер один на все страницы. Прогон продолжается при переходе в мониторинг.
  useEffect(() => {
    if (!transport.playing || run.source !== "simulation") return;
    let last = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now(),
        elapsed = (now - last) / 1000;
      last = now;
      setTransport((previous) => {
        if (!previous.playing) return previous;
        const seconds = Math.min(
          duration,
          previous.seconds + elapsed * draft.rate,
        );
        return { seconds, playing: seconds < duration };
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [transport.playing, draft.rate, duration, run.source]);

  const start = useCallback(() => {
    const scenario = {
      ...draft,
      events: draft.events.map((event) => ({ ...event })),
    };
    setRun({ scenario, ...generateRun(scenario), source: "simulation" });
    setSelected("V01");
    setTransport({ seconds: 0, playing: true });
    setFocus({ position: getRoute(scenario.route).shape[0] });
  }, [draft]);

  function importRun(
    data: { fleet: Fleet; start: number; end: number },
    route: string,
  ) {
    setRun({
      ...data,
      scenario: { ...draft, route, events: [] },
      source: "import",
    });
    const id = Object.keys(data.fleet)[0];
    setSelected(id);
    const first = data.fleet[id][0];
    setFocus({ position: [first.longitude, first.latitude] });
    setTransport({ seconds: 0, playing: false });
    setOverlay(null);
  }
  return {
    draft,
    setDraft,
    run,
    selected,
    setSelected,
    report,
    focus,
    setFocus,
    cameraMode,
    setCameraMode,
    eventId,
    setEventId,
    status,
    altitude,
    setAltitude,
    overlay,
    setOverlay,
    duration,
    cursor,
    fleetIds,
    transport,
    setTransport,
    start,
    importRun,
  };
}

const Session = createContext<ReturnType<typeof useSessionState> | null>(null);
export function SessionProvider({ children }: { children: ReactNode }) {
  const state = useSessionState();
  return <Session.Provider value={state}>{children}</Session.Provider>;
}
export function useSession() {
  const value = useContext(Session);
  if (!value) throw new Error("Компонент должен быть внутри SessionProvider.");
  return value;
}
