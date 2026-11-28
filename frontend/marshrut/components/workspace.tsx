"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Clock3,
  Layers3,
  LocateFixed,
  Minus,
  Moon,
  Pause,
  Play,
  Plus,
  Sun,
  Sunset,
  Upload,
  Video,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  coordinate,
  displayTime,
  eventPosition,
  getRoute,
  lastPoint,
  simulationTime,
  type Coordinate,
} from "@/lib/telemetry";
import type { AtmospherePreset, SimBundle, SimDatasetId } from "@/lib/sim-types";
import { SessionProvider, useSession, type CameraMode } from "./session";
import { CameraPicker } from "./camera-picker";
import { ImportDialog, ScenarioLibrary } from "./dialogs";
import { MapPanel, PanelProvider, usePanels } from "./panels";

const MapScene = dynamic(() => import("./map-scene"), { ssr: false });
const navigation = [
  ["/monitoring", "Мониторинг"],
  ["/simulator", "Симулятор"],
  ["/trips", "Рейсы"],
] as const;

const datasetOptions: readonly [SimDatasetId, string][] = [
  ["surgut-showcase", "SIM 4 авт."],
  ["surgut-100", "SIM 100 авт."],
  ["local", "Локальный"],
];

const atmosphereOptions: readonly [AtmospherePreset, string, typeof Sun][] = [
  ["day", "День", Sun],
  ["dusk", "Сумерки FSD", Sunset],
  ["night", "Ночь FSD", Moon],
];

const speedPresets = [1, 5, 15, 30] as const;

type ShowcaseJump = {
  id: string;
  label: string;
  second: number;
  vehicleId?: string;
  focus?: Coordinate;
};

function showcaseJumps(bundle: SimBundle): ShowcaseJump[] {
  const jamWindow = bundle.jam_corridor.windows[0];
  const jamLine = bundle.jam_corridor.coordinates[0];
  const jamFocus = jamLine?.length
    ? jamLine[Math.floor(jamLine.length / 2)]
    : bundle.center;
  let trafficEventSecond: number | undefined;
  let trafficVehicleId: string | undefined;
  for (const bus of bundle.buses) {
    const evt = bus.qa_truth?.events.find((e) => /traffic|jam/i.test(e.kind));
    if (evt) {
      trafficEventSecond = Math.round(evt.start_s + 15);
      trafficVehicleId = bus.vehicle_id;
      break;
    }
  }
  const jamSecond = jamWindow
    ? Math.min(bundle.meta.duration_s, Math.round(jamWindow[0] + 15))
    : trafficEventSecond !== undefined
      ? Math.min(bundle.meta.duration_s, trafficEventSecond)
      : Math.min(bundle.meta.duration_s, Math.round(bundle.meta.first_event_s));

  let gpsEvent: { vehicleId: string; second: number; focus?: Coordinate } | null =
    null;
  for (const bus of bundle.buses) {
    const evt = bus.qa_truth?.events.find((e) =>
      /gps|drift|loss|outage|outlier|spoof|bias|delay/i.test(e.kind),
    );
    if (evt) {
      const idx = bus.rx.findIndex((t) => t >= evt.start_s);
      const pos: Coordinate | undefined =
        idx >= 0 ? [bus.lon[idx], bus.lat[idx]] : undefined;
      gpsEvent = {
        vehicleId: bus.vehicle_id,
        second: Math.min(bundle.meta.duration_s, Math.round(evt.start_s + 10)),
        focus: pos,
      };
      break;
    }
  }

  let bestDev: {
    vehicleId: string;
    second: number;
    distanceM: number;
    focus?: Coordinate;
  } | null = null;
  for (const bus of bundle.buses) {
    for (const dev of bus.math?.deviations ?? []) {
      if (!bestDev || dev.max_distance_m > bestDev.distanceM) {
        const mid = dev.track.length
          ? dev.track[Math.floor(dev.track.length / 2)]
          : undefined;
        bestDev = {
          vehicleId: bus.vehicle_id,
          second: Math.min(
            bundle.meta.duration_s,
            Math.round((dev.start_s + dev.end_s) / 2),
          ),
          distanceM: Math.round(dev.max_distance_m),
          focus: mid,
        };
      }
    }
  }

  return [
    {
      id: "jam",
      label: "Пробка",
      second: jamSecond,
      vehicleId: trafficVehicleId ?? bundle.buses[0]?.vehicle_id,
      focus: jamFocus,
    },
    {
      id: "gps",
      label: "Камера GPS",
      second: gpsEvent?.second ?? Math.round(bundle.meta.first_event_s),
      vehicleId: gpsEvent?.vehicleId ?? bundle.buses[0]?.vehicle_id,
      focus: gpsEvent?.focus ?? bundle.center,
    },
    {
      id: "detour",
      label: bestDev ? `Объезд ${bestDev.distanceM}м` : "Объезд 526м",
      second: bestDev?.second ?? Math.round(bundle.meta.peak_at_s),
      vehicleId: bestDev?.vehicleId ?? bundle.buses[1]?.vehicle_id,
      focus: bestDev?.focus ?? bundle.center,
    },
  ];
}

export function Workspace({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <PanelProvider>
        <Shell>{children}</Shell>
      </PanelProvider>
    </SessionProvider>
  );
}
function Shell({ children }: { children: ReactNode }) {
  const page = usePathname();
  const { close } = usePanels();
  const {
    cameraMode,
    setCameraMode,
    altitude,
    setAltitude,
    setOverlay,
    overlay,
    run,
    draft,
    setDraft,
    cursor,
    duration,
    selected,
    setSelected,
    setFocus,
    transport,
    setTransport,
    datasetId,
    setDatasetId,
    simBundle,
    atmosphere,
    setAtmosphere,
    showQaTruth,
    setShowQaTruth,
    simLoading,
    simError,
    playbackRate,
    setPlaybackRate,
    fps,
  } = useSession();
  const selectOnMap = useCallback(
    (id: string) => {
      setSelected(id);
    },
    [setSelected],
  );
  const clearSelection = useCallback(() => {
    if (cameraMode !== "3F" && page !== "/trips") setSelected("");
  }, [cameraMode, page, setSelected]);
  const overview = useRef<CameraMode>("3D");
  useEffect(() => {
    if (cameraMode !== "3F") overview.current = cameraMode;
    if (cameraMode === "3F" && page === "/trips")
      setCameraMode(overview.current);
  }, [cameraMode, page, setCameraMode]);
  function switchCamera(mode: CameraMode) {
    if (mode === "3F") {
      if (cameraMode !== "3F") overview.current = cameraMode;
      close();
    }
    setCameraMode(mode);
  }
  const current = lastPoint(run.fleet[selected] ?? [], cursor);
  const canFollow =
    Boolean(selected && (current || run.truth?.[selected]?.length)) &&
    page !== "/trips";

  function locate() {
    const event = draft.events[0];
    setFocus({
      position:
        page === "/simulator" && event && !simBundle
          ? eventPosition(draft, event)
          : current
            ? coordinate(current)
            : simBundle
              ? simBundle.center
              : getRoute(run.scenario.route).shape[0],
    });
  }

  const jumps = useMemo(
    () =>
      simBundle && simBundle.id === "surgut-showcase"
        ? showcaseJumps(simBundle)
        : [],
    [simBundle],
  );

  const currentClock = useMemo(() => {
    if (run.start !== undefined) {
      return displayTime(run.start + cursor * 1000);
    }
    return simulationTime(run.scenario, cursor);
  }, [run.start, run.scenario, cursor]);

  const activeRate = simBundle ? playbackRate : draft.rate;
  const showMonitoringDock =
    page === "/monitoring" &&
    (Boolean(simBundle) || run.source === "simulation");

  const modeLabel = simLoading
    ? "Загрузка SIM…"
    : simBundle
      ? simBundle.id === "surgut-100"
        ? "SIM 100"
        : "SIM v2"
      : run.source === "import"
        ? "Импорт"
        : run.source === "demo"
          ? "Локальный"
          : "Симуляция";

  const tripDateLabel = useMemo(() => {
    if (!simBundle?.meta.start_at) return "28 ноября 2026";
    const parsed = Date.parse(simBundle.meta.start_at);
    if (!Number.isFinite(parsed)) return "28 ноября 2026";
    return new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Asia/Yekaterinburg",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date(parsed));
  }, [simBundle]);

  function togglePlayback() {
    if (transport.playing) {
      setTransport({ ...transport, playing: false });
      return;
    }
    const nextSeconds = cursor >= duration ? 0 : cursor;
    setTransport({ seconds: nextSeconds, playing: true });
  }

  function selectSpeed(rate: number) {
    setPlaybackRate(rate);
    if (!simBundle) {
      setDraft((prev) => ({ ...prev, rate }));
    }
  }

  return (
    <div className="workspace">
      <MapScene
        page={page}
        onVehicleSelect={selectOnMap}
        onMapClear={clearSelection}
      />
      <header className="topbar">
        <div className="top-controls">
          <div
            className="glass pill-switch"
            role="group"
            aria-label="Источник данных"
          >
            {datasetOptions.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={datasetId === id}
                disabled={simLoading && datasetId === id}
                onClick={() => setDatasetId(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div
            className="glass pill-switch atmosphere-switch"
            role="group"
            aria-label="Атмосфера карты"
          >
            {atmosphereOptions.map(([preset, label, Icon]) => (
              <button
                key={preset}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={atmosphere === preset}
                onClick={() => setAtmosphere(preset)}
              >
                <Icon size={13} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
        <nav
          className="glass navigation"
          aria-label="Разделы"
          style={
            {
              "--active-tab": Math.max(
                0,
                navigation.findIndex(([href]) => href === page),
              ),
            } as CSSProperties
          }
        >
          <span className="navigation-capsule" aria-hidden="true" />
          {navigation.map(([href, title]) => (
            <Link
              key={href}
              href={href}
              aria-current={page === href ? "page" : undefined}
            >
              {title}
            </Link>
          ))}
        </nav>
        <div className="top-actions">
          {canFollow && (
            <button
              type="button"
              className={
                "glass capsule drone-btn" +
                (cameraMode === "3F" ? " active" : "")
              }
              aria-pressed={cameraMode === "3F"}
              onClick={() =>
                switchCamera(cameraMode === "3F" ? overview.current : "3F")
              }
            >
              <Video size={15} aria-hidden="true" />
              <span>3F Дрон</span>
            </button>
          )}
          {page === "/simulator" ? (
            <button
              className="glass capsule"
              onClick={() => setOverlay("library")}
            >
              <Layers3 size={17} />
              <span>Сценарии</span>
            </button>
          ) : page === "/trips" ? (
            <span className="glass capsule">
              <Clock3 size={17} />
              <span>{tripDateLabel}</span>
            </span>
          ) : (
            <button
              className="glass capsule"
              onClick={() => setOverlay("import")}
            >
              <Upload size={16} />
              <span>Трек</span>
            </button>
          )}
          <span
            className="glass capsule online live-badge"
            title={simError || undefined}
          >
            <i
              className={
                "dot " +
                (simError ? "red" : simLoading ? "warn" : "success")
              }
            />
            <span>{modeLabel}</span>
            {fps > 0 && (
              <span className="fps-readout">{Math.round(fps)} FPS</span>
            )}
          </span>
        </div>
      </header>
      <main
        className={
          "page-content " +
          page.slice(1) +
          (showMonitoringDock ? " has-sim-dock" : "")
        }
      >
        {children}
        <MapPanel id="legend">
          <div className="legend" aria-label="Обозначения маршрута">
            <span>
              <i />
              План
            </span>
            <span>
              <i />
              Факт
            </span>
            <span>
              <i />
              Сход
            </span>
          </div>
        </MapPanel>
      </main>
      {showMonitoringDock && (
        <section
          className="glass sim-dock"
          aria-label="Управление воспроизведением SIM"
        >
          <div className="sim-dock-main">
            <button
              type="button"
              className="primary sim-dock-play"
              aria-label={transport.playing ? "Пауза" : "Воспроизвести"}
              onClick={togglePlayback}
            >
              {transport.playing ? (
                <Pause size={16} fill="currentColor" />
              ) : (
                <Play size={16} fill="currentColor" />
              )}
            </button>
            <div className="sim-dock-clock">
              <b>{currentClock}</b>
              <small>
                {simBundle
                  ? `${simBundle.meta.vehicles} авт. · Сургут`
                  : "Симуляция"}
              </small>
            </div>
            <div className="sim-dock-scrubber">
              <input
                type="range"
                aria-label="Положение на шкале времени SIM"
                min={0}
                max={duration}
                step={1}
                value={Math.min(duration, Math.round(cursor))}
                onChange={(e) =>
                  setTransport({
                    seconds: Number(e.target.value),
                    playing: false,
                  })
                }
              />
            </div>
            <div
              className="sim-dock-speeds"
              role="group"
              aria-label="Скорость воспроизведения"
            >
              {speedPresets.map((rate) => (
                <button
                  key={rate}
                  type="button"
                  aria-pressed={activeRate === rate}
                  onClick={() => selectSpeed(rate)}
                >
                  ×{rate}
                </button>
              ))}
            </div>
            <label className="sim-dock-qa" title="Показать эталонную траекторию QA">
              <input
                type="checkbox"
                checked={showQaTruth}
                onChange={(e) => setShowQaTruth(e.target.checked)}
              />
              <span>QA эталон</span>
            </label>
          </div>
          {(jumps.length > 0 || simError) && (
            <div className="sim-dock-sub">
              {jumps.length > 0 && (
                <div className="sim-dock-jumps" role="group" aria-label="Ключевые моменты">
                  {jumps.map((jump) => (
                    <button
                      key={jump.id}
                      type="button"
                      className="sim-jump-chip"
                      onClick={() => {
                        if (jump.vehicleId) setSelected(jump.vehicleId);
                        if (jump.focus) setFocus({ position: jump.focus });
                        setTransport({ seconds: jump.second, playing: true });
                      }}
                    >
                      {jump.label}
                    </button>
                  ))}
                </div>
              )}
              {simError && (
                <span className="sim-dock-error" role="alert">
                  {simError}
                </span>
              )}
            </div>
          )}
        </section>
      )}
      <aside className="map-tools" aria-label="Управление картой">
        <CameraPicker
          mode={cameraMode}
          onChange={switchCamera}
          canFollow={canFollow}
        />
        {cameraMode === "3F" && (
          <button
            type="button"
            className="glass back-to-map"
            onClick={() => switchCamera(overview.current)}
          >
            К карте
          </button>
        )}
        <div className="glass tool-pair">
          <button
            className="tool"
            disabled={cameraMode === "3F" || altitude <= 30}
            onClick={() => setAltitude(Math.max(30, altitude - 15))}
            aria-label="Приблизить"
          >
            <Plus size={20} />
          </button>
          <button
            className="tool"
            disabled={cameraMode === "3F" || altitude >= 90}
            onClick={() => setAltitude(Math.min(90, altitude + 15))}
            aria-label="Отдалить"
          >
            <Minus size={20} />
          </button>
        </div>
        <button
          className="glass tool"
          onClick={locate}
          disabled={cameraMode === "3F"}
          aria-label="Показать выбранное на карте"
        >
          <LocateFixed size={20} />
        </button>
        {cameraMode !== "3F" && (
          <output className="altitude" aria-label="Высота камеры">
            {altitude} м
          </output>
        )}
      </aside>
      {overlay === "import" && <ImportDialog />}
      {overlay === "library" && <ScenarioLibrary />}
    </div>
  );
}
