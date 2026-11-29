"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  analyze,
  coordinate,
  demo,
  demoCursor,
  distanceToRoute,
  durationFor,
  generateRun,
  getRoute,
  lastPoint,
  observedEvent,
  type Coordinate,
  type Fleet,
  type PlaybackPoint,
  type Report,
  type Scenario,
} from "@/lib/telemetry";
import {
  busStatus,
  classifyStatus,
  freshness,
  reliableSamples,
  routeMeasure,
} from "@/lib/vehicle-status";
import { simBundleToSessionData, simBusToReport } from "@/lib/sim-adapter";
import type { BusModelPreset } from "@/lib/bus-models";
import type {
  AtmospherePreset,
  SimBundle,
  SimBusTrip,
  SimCartography,
  SimDatasetId,
} from "@/lib/sim-types";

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

function computeSimBusStatus(
  bus: SimBusTrip,
  points: PlaybackPoint[],
  cursor: number,
  report: Report,
  routeCoords: Coordinate[],
  threshold: number,
) {
  const observed = observedEvent(points, cursor);
  const accepted = reliableSamples(points, cursor, report.detected);
  const last = accepted.at(-1);
  const previous = accepted.at(-2);
  const raw = observed.at(-1);
  const age = last ? Math.max(0, cursor - last.second) : null;
  const quality = !last
    ? "Нет GPS"
    : age! > freshness
      ? "Данные устарели"
      : raw && raw.timestamp !== last.timestamp
        ? "Позиция не подтверждена"
        : null;
  const hasShape = routeCoords.length >= 2;
  const currentDistance =
    last && hasShape ? distanceToRoute(coordinate(last), routeCoords) : 0;
  const activeMathDeviation = bus.math?.deviations.find(
    (d) => d.start_s <= cursor && cursor <= d.end_s,
  );
  const departure = !quality
    ? activeMathDeviation
      ? Math.max(currentDistance, activeMathDeviation.max_distance_m)
      : last &&
          previous &&
          hasShape &&
          currentDistance > threshold &&
          last.second - previous.second <= freshness &&
          distanceToRoute(coordinate(previous), routeCoords) > threshold
        ? currentDistance
        : null
    : null;
  const now = last
    ? Date.parse(last.timestamp) + (cursor - last.second) * 1000
    : null;
  const progress =
    last && hasShape ? routeMeasure(coordinate(last), routeCoords) : 0;
  const confirmed = report.stops
    .filter(
      (stop) => stop.actual && now !== null && Date.parse(stop.actual) <= now,
    )
    .at(-1);
  const next = report.stops.find(
    (stop) =>
      (!hasShape || routeMeasure(stop.position, routeCoords) > progress + 8) &&
      (!stop.actual || now === null || Date.parse(stop.actual) > now),
  );
  const eta =
    !quality &&
    last &&
    now !== null &&
    next &&
    hasShape &&
    departure === null &&
    last.speed_kmh >= 1
      ? now +
        ((routeMeasure(next.position, routeCoords) - progress) /
          (last.speed_kmh / 3.6)) *
          1000
      : null;
  const delta =
    eta !== null && next
      ? Math.round((eta - Date.parse(next.planned)) / 1000)
      : null;
  return {
    last,
    raw,
    age,
    next,
    eta,
    confirmed,
    departure,
    quality,
    ...classifyStatus(quality, departure, delta),
  };
}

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

  const [datasetId, setDatasetIdState] =
    useState<SimDatasetId>("surgut-showcase");
  const [simBundle, setSimBundle] = useState<SimBundle | null>(null);
  const [cartography, setCartography] = useState<SimCartography | null>(null);
  const [atmosphere, setAtmosphere] = useState<AtmospherePreset>("day");
  const [showQaTruth, setShowQaTruth] = useState(false);
  const [showDevTools, setShowDevTools] = useState(false);
  const [simLoading, setSimLoading] = useState(false);
  const [simError, setSimError] = useState("");
  const [playbackRate, setPlaybackRate] = useState(2);
  const [fps, setFps] = useState(0);

  const [defaultBusModelId, setDefaultBusModelId] =
    useState("procedural-liaz");
  const [busModelOverrides, setBusModelOverrides] = useState<
    Record<string, string>
  >({});
  const [customBusModels, setCustomBusModels] = useState<BusModelPreset[]>([]);
  const customModelUrls = useRef<string[]>([]);

  useEffect(() => {
    const urls = customModelUrls.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  const setBusModelForVehicle = useCallback(
    (vehicleId: string, modelId: string | null) => {
      setBusModelOverrides((prev) => {
        if (modelId === null) {
          if (!(vehicleId in prev)) return prev;
          const next = { ...prev };
          delete next[vehicleId];
          return next;
        }
        return { ...prev, [vehicleId]: modelId };
      });
    },
    [],
  );

  const registerCustomBusModel = useCallback(
    (file: File, targetVehicleId?: string) => {
      const url = URL.createObjectURL(file);
      customModelUrls.current.push(url);
      const cleanName =
        file.name.replace(/\.(glb|gltf)$/i, "").trim() || "Своя 3D-модель";
      const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const preset: BusModelPreset = {
        id,
        name: cleanName,
        url,
        description: `Загружено из Blender (${file.name})`,
        isCustom: true,
      };
      setCustomBusModels((prev) => [...prev, preset]);
      if (targetVehicleId) {
        setBusModelForVehicle(targetVehicleId, id);
      } else {
        setDefaultBusModelId(id);
      }
      return id;
    },
    [setBusModelForVehicle],
  );

  const bundleCache = useRef<Partial<Record<SimDatasetId, SimBundle>>>({});

  // Sync atmosphere dataset attribute & color-scheme on <html>
  useEffect(() => {
    document.documentElement.dataset.atmosphere = atmosphere;
    document.documentElement.style.colorScheme =
      atmosphere === "day" ? "light" : "dark";
  }, [atmosphere]);

  // Fetch Surgut 3D cartography once on mount
  useEffect(() => {
    const controller = new AbortController();
    fetch("/sim-data/surgut-cartography.json", { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<SimCartography>;
      })
      .then((data) => {
        if (!controller.signal.aborted) setCartography(data);
      })
      .catch(() => {
        // Cartography is optional enhancement; ignore abort or offline fallback
      });
    return () => controller.abort();
  }, []);

  const applySimBundle = useCallback((bundle: SimBundle) => {
    const data = simBundleToSessionData(bundle);
    setSimBundle(bundle);
    setRun({
      scenario: data.scenario,
      fleet: data.fleet,
      truth: data.truth,
      start: data.start,
      end: data.end,
      source: "simulation",
    });
    setSelected(data.initialSelected);
    setTransport({ seconds: data.initialCursor, playing: true });
    setFocus({ position: data.initialFocus });
    setSimError("");
    setSimLoading(false);
  }, []);

  // Load real SIM v2 Surgut bundle on mount and whenever datasetId changes
  useEffect(() => {
    if (datasetId === "local") return;
    const cached = bundleCache.current[datasetId];
    if (cached) {
      applySimBundle(cached);
      return;
    }
    const controller = new AbortController();
    setSimLoading(true);
    setSimError("");
    fetch(`/sim-data/${datasetId}.json`, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`Не удалось загрузить ${datasetId} (HTTP ${res.status})`);
        return res.json() as Promise<SimBundle>;
      })
      .then((bundle) => {
        if (controller.signal.aborted) return;
        bundleCache.current[datasetId] = bundle;
        applySimBundle(bundle);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setSimLoading(false);
        setSimError(
          error instanceof Error
            ? error.message
            : "Ошибка загрузки данных симуляции.",
        );
      });
    return () => controller.abort();
  }, [datasetId, applySimBundle]);

  const setDatasetId = useCallback((id: SimDatasetId) => {
    setDatasetIdState(id);
    if (id === "local") {
      setSimBundle(null);
      setSimLoading(false);
      setSimError("");
      const generated = generateRun(demo);
      setRun({ scenario: demo, ...generated, source: "demo" });
      setSelected("V01");
      setTransport({ seconds: 0, playing: false });
      const point = lastPoint(generated.fleet.V01, demoCursor);
      setFocus(point ? { position: coordinate(point) } : null);
    }
  }, []);

  const duration =
    run.end === undefined
      ? durationFor(run.scenario.schedule)
      : Math.max(1, Math.ceil((run.end - run.start!) / 1000));
  const cursor =
    run.source === "demo"
      ? demoCursor
      : run.source === "import"
        ? duration
        : transport.seconds;
  const fleetIds = useMemo(() => Object.keys(run.fleet), [run.fleet]);
  const selectedRows = run.fleet[selected];
  const reportVehicleId = selectedRows ? selected : fleetIds[0];
  const reportRows = selectedRows ?? run.fleet[fleetIds[0]];
  const reportCursor = run.source === "simulation" ? cursor : Infinity;

  const simBusById = useMemo(() => {
    const map = new Map<string, SimBusTrip>();
    if (simBundle) {
      for (const bus of simBundle.buses) map.set(bus.vehicle_id, bus);
    }
    return map;
  }, [simBundle]);

  const selectedSimBus = reportVehicleId
    ? simBusById.get(reportVehicleId) ?? null
    : null;

  const report = useMemo<Report>(() => {
    if (simBundle && selectedSimBus) {
      return simBusToReport(selectedSimBus, reportCursor);
    }
    return analyze(
      observedEvent(reportRows ?? [], reportCursor),
      run.scenario,
      run.start,
    );
  }, [simBundle, selectedSimBus, reportRows, run.scenario, run.start, reportCursor]);

  const status = useMemo(() => {
    if (simBundle && selected) {
      const bus = simBusById.get(selected);
      if (bus) {
        const routeGeom =
          simBundle.routes.find((r) => r.route_id === bus.route_id) ??
          simBundle.routes[0];
        return computeSimBusStatus(
          bus,
          selectedRows ?? [],
          cursor,
          report,
          routeGeom?.coordinates ?? [],
          run.scenario.threshold,
        );
      }
    }
    return busStatus(selectedRows ?? [], cursor, report, run.scenario);
  }, [simBundle, simBusById, selected, selectedRows, cursor, report, run.scenario]);

  const activeRate = simBundle ? playbackRate : draft.rate;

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
          previous.seconds + elapsed * activeRate,
        );
        return { seconds, playing: seconds < duration };
      });
    }, 100);
    return () => window.clearInterval(timer);
  }, [transport.playing, activeRate, duration, run.source]);

  const start = useCallback(() => {
    const scenario = {
      ...draft,
      events: draft.events.map((event) => ({ ...event })),
    };
    setDatasetIdState("local");
    setSimBundle(null);
    setSimLoading(false);
    setSimError("");
    setRun({ scenario, ...generateRun(scenario), source: "simulation" });
    setSelected("V01");
    setTransport({ seconds: 0, playing: true });
    setFocus({ position: getRoute(scenario.route).shape[0] });
  }, [draft]);

  function importRun(
    data: { fleet: Fleet; start: number; end: number },
    route: string,
  ) {
    setDatasetIdState("local");
    setSimBundle(null);
    setSimLoading(false);
    setSimError("");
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
    datasetId,
    setDatasetId,
    simBundle,
    cartography,
    atmosphere,
    setAtmosphere,
    showQaTruth,
    setShowQaTruth,
    showDevTools,
    setShowDevTools,
    simLoading,
    simError,
    playbackRate,
    setPlaybackRate,
    fps,
    setFps,
    defaultBusModelId,
    setDefaultBusModelId,
    busModelOverrides,
    setBusModelForVehicle,
    customBusModels,
    registerCustomBusModel,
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
