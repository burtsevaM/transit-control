"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Clock3,
  Layers3,
  LocateFixed,
  Minus,
  Plus,
  Upload,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  coordinate,
  eventPosition,
  getRoute,
  lastPoint,
} from "@/lib/telemetry";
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
    cursor,
    selected,
    setSelected,
    setFocus,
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
  function locate() {
    const event = draft.events[0];
    setFocus({
      position:
        page === "/simulator" && event
          ? eventPosition(draft, event)
          : current
            ? coordinate(current)
            : getRoute(run.scenario.route).shape[0],
    });
  }
  return (
    <div className="workspace">
      <MapScene
        page={page}
        onVehicleSelect={selectOnMap}
        onMapClear={clearSelection}
      />
      <header className="topbar">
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
          {page === "/simulator" ? (
            <button
              className="glass capsule"
              onClick={() => setOverlay("library")}
            >
              <Layers3 size={18} />
              Сценарии
            </button>
          ) : page === "/trips" ? (
            <span className="glass capsule">
              <Clock3 size={18} />
              28 ноября 2026
            </span>
          ) : (
            <>
              <button
                className="glass capsule"
                onClick={() => setOverlay("import")}
              >
                <Upload size={18} />
                Загрузить трек
              </button>
              <span className="glass capsule online">
                <i className="dot success" />
                {run.source === "import"
                  ? "Импорт"
                  : run.source === "demo"
                    ? "Демо"
                    : "Симуляция"}
              </span>
            </>
          )}
        </div>
      </header>
      <main className={"page-content " + page.slice(1)}>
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
      <aside className="map-tools" aria-label="Управление картой">
        <CameraPicker
          mode={cameraMode}
          onChange={switchCamera}
          canFollow={
            Boolean(selected && (current || run.truth?.[selected]?.length)) &&
            page !== "/trips"
          }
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
