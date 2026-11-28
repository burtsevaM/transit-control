"use client";

import mapboxgl, {
  type GeoJSONSource,
  type Map as MapboxMap,
  type ModelSourceSpecification,
  type StyleSpecification,
} from "mapbox-gl";
import type {
  Feature,
  FeatureCollection,
  LineString,
  Point as GeoPoint,
} from "geojson";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Clock3, Satellite, TriangleAlert } from "lucide-react";
import {
  coordinate,
  analyze,
  eventPosition,
  getRoute,
  labels,
  lastPoint,
  observedEvent,
  plannedStops,
  trackSegments,
  meters,
  isActive,
  eventVehicle,
  type Coordinate,
  type PlaybackPoint,
} from "@/lib/telemetry";
import { useSession } from "./session";
import { usePanels } from "./panels";
import { addYandexBasemap, type Basemap } from "./yandex-basemap";
import {
  busStatus,
  classifyStatus,
  reliableSamples,
} from "@/lib/vehicle-status";
import {
  sampleTruth,
  addGpsLayers,
  diagnostics,
  followCamera,
  blendPose,
} from "./map-motion";

const widthFor = (base: number) =>
  [
    "interpolate",
    ["linear"],
    ["zoom"],
    15,
    base * 0.65,
    18,
    base,
    21,
    base * 1.55,
    24,
    base * 2.1,
  ] as import("mapbox-gl").ExpressionSpecification;

const endpoint = process.env.NEXT_PUBLIC_MAPBOX_STYLE_URL;
const token = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN;
const yandexKey = process.env.NEXT_PUBLIC_YANDEX_TILES_API_KEY?.trim();
const initial: Coordinate = [73.4005, 61.2523];
const bus = "selected-bus";
const busSource = "selected-bus-source";
const shelter: Coordinate = [73.439824, 61.248417];
const preferredPitch = 50;
const defaultStyle: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [],
  imports: [
    {
      id: "basemap",
      url: "mapbox://styles/mapbox/standard",
      config: {
        lightPreset: "day",
        theme: "faded",
        show3dObjects: true,
        show3dBuildings: true,
        show3dTrees: true,
        showPointOfInterestLabels: false,
        showTransitLabels: false,
        showRoadLabels: true,
        colorLand: "#e9ebe1",
        colorWater: "#bfdde1",
        colorGreenspace: "#dae4d1",
        colorBuildings: "#e4e7df",
        colorRoads: "#fbfbf6",
        colorMotorways: "#fafbf7",
        colorRoadLabels: "#7b9296",
      },
    },
  ],
};
const empty: FeatureCollection = { type: "FeatureCollection", features: [] };
const line = (
  coordinates: Coordinate[],
  kind: string,
): Feature<LineString> => ({
  type: "Feature",
  properties: { kind },
  geometry: { type: "LineString", coordinates },
});
const point = (
  coordinates: Coordinate,
  properties: Record<string, string | number>,
): Feature<GeoPoint> => ({
  type: "Feature",
  properties,
  geometry: { type: "Point", coordinates },
});

function addLayers(map: MapboxMap) {
  map.addSource("routes", { type: "geojson", data: empty });
  map.addSource("telemetry", { type: "geojson", data: empty });
  map.addLayer({
    id: "route-casing",
    type: "line",
    source: "routes",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "white",
      "line-width": widthFor(11),
      "line-emissive-strength": 0.85,
    },
  });
  for (const [kind, color, width] of [
    ["plan", "#2162f3", 8],
    ["actual", "#0d6570", 4.5],
    ["deviation", "#e64043", 6],
    ["traffic", "#e6a326", 9],
  ] as const) {
    map.addLayer({
      id: "route-" + kind,
      type: "line",
      source: "routes",
      filter: ["==", ["get", "kind"], kind],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": color,
        "line-width": widthFor(width),
        "line-emissive-strength": 0.88,
      },
    });
  }
  map.addSource("shelter", {
    type: "model",
    models: {
      shelter: {
        uri: "/models/park-za-saymoy-shelter.glb",
        position: shelter,
        orientation: [0, 0, 76],
      },
    },
  } as ModelSourceSpecification);
  map.addLayer({
    id: "shelter-3d",
    type: "model",
    source: "shelter",
    paint: {
      "model-type": "common-3d",
      "model-cast-shadows": true,
      "model-translation": [0, 0, 0.035],
    },
  });
  map.addLayer({
    id: "route-stops",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "stop"],
    paint: {
      "circle-radius": 4.5,
      "circle-color": "white",
      "circle-stroke-width": 2,
      "circle-stroke-color": "#2162f3",
      "circle-emissive-strength": 0.9,
    },
  });
  map.addLayer({
    id: "route-events",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "event"],
    paint: {
      "circle-radius": 8.5,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 3,
      "circle-stroke-color": "white",
      "circle-emissive-strength": 0.9,
    },
  });
  map.addLayer({
    id: "vehicle-points",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "vehicle"],
    paint: {
      "circle-radius": ["case", ["==", ["get", "selected"], 1], 7, 4],
      "circle-color": ["get", "color"],
      "circle-stroke-color": "white",
      "circle-stroke-width": 1.5,
      "circle-emissive-strength": 0.9,
    },
  });
  map.addLayer({
    id: "vehicle-labels",
    type: "symbol",
    source: "telemetry",
    filter: ["any", ["==", ["get", "kind"], "event"]],
    layout: {
      "text-field": ["get", "label"],
      "text-size": 13,
      "text-offset": [0, -1.35],
      "text-anchor": "bottom",
      "text-allow-overlap": true,
    },
    paint: {
      "text-color": "#162b39",
      "text-halo-color": "#ffffff",
      "text-halo-width": 2,
      "text-emissive-strength": 0.9,
    },
  });
  addGpsLayers(map);
}

function cameraTo(
  map: MapboxMap,
  focus: Coordinate,
  altitude: number,
  mode3d: boolean,
) {
  const pitch = mode3d ? preferredPitch : 0;
  const bearing = map.getBearing();
  const target = mapboxgl.MercatorCoordinate.fromLngLat(focus, 0);
  const scale = target.meterInMercatorCoordinateUnits();
  const angle = (bearing * Math.PI) / 180;
  const offset = altitude * Math.tan((pitch * Math.PI) / 180) * scale;
  const camera = map.getFreeCameraOptions();
  camera.position = new mapboxgl.MercatorCoordinate(
    target.x - Math.sin(angle) * offset,
    target.y + Math.cos(angle) * offset,
    altitude * scale,
  );
  camera.setPitchBearing(pitch, bearing);
  map.setFreeCameraOptions(camera);
}

export default function MapScene({
  page,
  onVehicleSelect,
  onMapClear,
}: {
  page: string;
  onVehicleSelect: (id: string) => void;
  onMapClear: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<MapboxMap | null>(null);
  const lastFocus = useRef<object | null>(null);
  const lastPage = useRef("");
  const [ready, setReady] = useState(false);
  const [startup, setStartup] = useState("");
  const [badgeTarget, setBadgeTarget] = useState<HTMLDivElement | null>(null);
  const presented = useRef<PlaybackPoint | undefined>(undefined);
  const savedCamera = useRef<{
    camera: ReturnType<MapboxMap["getFreeCameraOptions"]>;
    padding: ReturnType<MapboxMap["getPadding"]>;
    pitch: number;
  } | null>(null);
  const followDistance = useRef(14);
  const playbackPosition = useRef<number | null>(null);
  const { active: panel, open } = usePanels();
  const basemapRef = useRef<Basemap>("mapbox");
  const [basemap, setBasemap] = useState<Basemap>("mapbox");
  const {
    run,
    draft,
    selected,
    altitude,
    setAltitude,
    cameraMode,
    focus,
    report,
    cursor,
    status,
    eventId,
    transport,
  } = useSession();
  const mode3d = cameraMode !== "2D";
  const following = cameraMode === "3F" && page !== "/trips";
  const latest = useRef({
    onVehicleSelect,
    onMapClear,
    altitude,
    setAltitude,
    mode3d,
    following,
  });
  useEffect(() => {
    latest.current = {
      onVehicleSelect,
      onMapClear,
      altitude,
      setAltitude,
      mode3d,
      following,
    };
  }, [onVehicleSelect, onMapClear, altitude, setAltitude, mode3d, following]);
  const runScenario = run.scenario;
  const mapScenario = page === "/simulator" ? draft : runScenario;
  const route = getRoute(mapScenario.route);
  const stops = useMemo(() => plannedStops(mapScenario), [mapScenario]);
  const selectedRows = run.fleet[selected];
  const simulation = page === "/simulator";
  const truthRows = simulation ? run.truth?.[selected] : undefined;
  const truth = useMemo(
    () => sampleTruth(truthRows, cursor),
    [truthRows, cursor],
  );
  const selectedStatus = useMemo(() => {
    if (!truth) return status;
    const next = busStatus(
      selectedRows ?? [],
      cursor,
      report,
      run.scenario,
      truth,
    );
    const lost = run.scenario.events.some(
      (event) =>
        event.kind === "gps" &&
        eventVehicle(event) === selected &&
        isActive(event, cursor),
    );
    return lost
      ? {
          ...next,
          ...classifyStatus("Нет GPS", null, null),
          quality: "Нет GPS",
        }
      : next;
  }, [truth, selectedRows, cursor, report, run.scenario, status, selected]);
  const active = truth ?? status.last;
  const displayedReport = useMemo(
    () =>
      truthRows
        ? analyze(observedEvent(truthRows, cursor), run.scenario)
        : report,
    [truthRows, cursor, run.scenario, report],
  );
  const diagnostic = panel === "diagnostics" || panel === "telemetry";
  const shownEvent = run.scenario.events.find(
    (event) => event.id === eventId && eventVehicle(event) === selected,
  );
  const reference = useRef<Coordinate>(initial);
  useEffect(() => {
    const departure = report.detected.find(
      (event) => event.kind === "deviation",
    );
    const planned =
      draft.events.find((event) => event.kind === "deviation") ??
      draft.events[0];
    reference.current =
      page === "/simulator" && (active || planned)
        ? active
          ? coordinate(active)
          : eventPosition(draft, planned!)
        : page === "/trips" && departure
          ? departure.position
          : active
            ? coordinate(active)
            : route.shape[0];
  }, [page, draft, report.detected, active, route.shape]);
  const mapCursor =
    page === "/trips" && run.source !== "simulation" ? Infinity : cursor;
  const preview =
    page === "/simulator" &&
    (run.source !== "simulation" || draft.route !== runScenario.route);
  const lines = useMemo<FeatureCollection>(() => {
    const features: Feature[] = [line(route.shape, "plan")];
    if (selectedRows && (!preview || simulation)) {
      const withoutOutliers = new Set(
        report.detected.filter((e) => e.kind === "outlier").map((e) => e.from),
      );
      for (const segment of trackSegments(
        truthRows
          ? observedEvent(truthRows, mapCursor)
          : reliableSamples(selectedRows, mapCursor, report.detected),
        withoutOutliers,
      ))
        features.push(line(segment, "actual"));
      for (const event of displayedReport.detected.filter(
        (e) => e.kind === "deviation",
      )) {
        const until = lastPoint(truthRows ?? selectedRows, mapCursor);
        if (!until || event.from > until.timestamp) continue;
        const seconds = Math.max(
          0.001,
          Date.parse(event.to) - Date.parse(event.from),
        );
        const ratio = Math.min(
          1,
          (Date.parse(until.timestamp) - Date.parse(event.from)) / seconds,
        );
        const shown = event.track.slice(
          0,
          Math.max(1, 1 + Math.floor(ratio * (event.track.length - 1))),
        );
        if (shown.length >= 2) features.push(line(shown, "deviation"));
      }
      if (diagnostic && shownEvent?.kind === "traffic" && truthRows) {
        const section = truthRows
          .filter((p) => p.second <= cursor && isActive(shownEvent, p.second))
          .map(coordinate);
        if (section.length > 1) features.push(line(section, "traffic"));
      }
    }
    return { type: "FeatureCollection", features };
  }, [
    route.shape,
    selectedRows,
    preview,
    simulation,
    truthRows,
    report.detected,
    displayedReport.detected,
    mapCursor,
    diagnostic,
    shownEvent,
    cursor,
  ]);
  const points = useMemo<FeatureCollection>(() => {
    const features: Feature[] = stops.map((s) =>
      point(s.position, { kind: "stop", label: s.name }),
    );
    if (page === "/simulator")
      for (const [index, event] of draft.events.entries()) {
        features.push(
          point(eventPosition(draft, event), {
            kind: "event",
            label: index + 1 + ". " + labels[event.kind],
            color: "#e6a326",
          }),
        );
      }
    if (page !== "/trips")
      for (const [id, rows] of Object.entries(run.fleet)) {
        const p =
          id === selected
            ? active
            : preview
              ? undefined
              : lastPoint(rows, cursor);
        if (p)
          features.push(
            point(coordinate(p), {
              kind: "vehicle",
              id,
              label: id,
              selected: id === selected ? 1 : 0,
              color: cursor - p.second > 42 ? "#8292a0" : "#2162f3",
            }),
          );
      }
    if (!preview && page !== "/simulator")
      for (const e of report.detected) {
        if (
          e.kind === "deviation" &&
          (page === "/trips" || (active && e.from <= active.timestamp))
        ) {
          const shown =
            page === "/trips" || (active && active.timestamp >= e.to)
              ? e.position
              : active
                ? coordinate(active)
                : e.position;
          features.push(
            point(shown, {
              kind: "event",
              label: page === "/trips" ? e.distance + " м" : "",
              color: "#e64043",
            }),
          );
        }
      }
    return { type: "FeatureCollection", features };
  }, [
    stops,
    page,
    draft,
    run.fleet,
    cursor,
    selected,
    preview,
    report.detected,
    active,
  ]);

  useEffect(() => {
    if (!container.current || !token) return;
    if (!mapboxgl.supported()) {
      setStartup("Для 3D-карты нужен браузер с WebGL 2.");
      return;
    }
    let fallback = false;
    let loaded = false;
    const map = new mapboxgl.Map({
      container: container.current,
      accessToken: token,
      style: endpoint || defaultStyle,
      center: initial,
      zoom: 18,
      pitch: preferredPitch,
      bearing: -15,
      projection: "mercator",
      language: "ru",
      antialias: true,
      maxZoom: 24,
      minZoom: 14,
      minPitch: 0,
      maxPitch: 85,
      scrollZoom: false,
      boxZoom: false,
      doubleClickZoom: false,
      touchZoomRotate: false,
      touchPitch: false,
      keyboard: false,
      dragRotate: false,
    });
    instance.current = map;
    // Широкий угол показывает больше квартала при той же физической высоте.
    map.setVerticalFieldOfView(58);
    function keepPhysicalHeight() {
      if (!loaded) return;
      const actual = map.getFreeCameraOptions().position?.toAltitude();
      if (actual !== undefined)
        map.getContainer().dataset.cameraHeight = actual.toFixed(2);
      if (latest.current.following) return;
      const height = latest.current.altitude;
      if (actual === undefined || Math.abs(actual - height) > 0.2) {
        cameraTo(map, map.getCenter().toArray(), height, latest.current.mode3d);
      }
    }
    map.on("resize", keepPhysicalHeight);
    map.on("moveend", keepPhysicalHeight);
    map.on("style.load", () => {
      if (yandexKey) {
        addYandexBasemap(
          map,
          yandexKey,
          (next) => {
            basemapRef.current = next;
            setBasemap(next);
          },
          () => latest.current.mode3d,
        );
      }
      addLayers(map);
      loaded = true;
      setReady(true);
      setStartup("");
    });
    map.on("error", (event) => {
      if (loaded) return;
      if (endpoint && !fallback) {
        fallback = true;
        map.setStyle(defaultStyle);
        return;
      }
      setStartup("Карта недоступна. Проверьте соединение и настройки Mapbox.");
      console.warn("Ошибка загрузки базовой карты", event.error.name);
    });
    map.on("click", (event) => {
      if (!map.getLayer("vehicle-points")) return;
      const id = map.queryRenderedFeatures(event.point, {
        layers: ["vehicle-points"],
      })[0]?.properties?.id;
      if (typeof id === "string") latest.current.onVehicleSelect(id);
      else latest.current.onMapClear();
    });
    const canvas = map.getCanvas();
    function wheel(event: WheelEvent) {
      event.preventDefault();
      if (!event.deltaY || latest.current.following) return;
      const { altitude, setAltitude } = latest.current;
      setAltitude(
        Math.min(90, Math.max(30, altitude + Math.sign(event.deltaY) * 15)),
      );
    }
    canvas.addEventListener("wheel", wheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", wheel);
      map.remove();
      instance.current = null;
    };
  }, []);

  useEffect(() => {
    const map = instance.current;
    if (!map || !ready) return;
    const changingPage = page !== lastPage.current;
    const newFocus = focus && focus !== lastFocus.current && !changingPage;
    const next = changingPage
      ? reference.current
      : newFocus
        ? focus.position
        : map.getCenter().toArray();
    if (map.getLayer("shelter-3d"))
      map.setLayoutProperty(
        "shelter-3d",
        "visibility",
        mode3d ? "visible" : "none",
      );
    if (
      basemapRef.current !== "yandex" &&
      map.getConfig("basemap")?.show3dObjects != null
    ) {
      map.setConfigProperty("basemap", "show3dObjects", mode3d);
    }
    if (following) {
      if (!savedCamera.current) {
        savedCamera.current = {
          camera: map.getFreeCameraOptions(),
          padding: map.getPadding(),
          pitch: map.getPitch(),
        };
        map.setPadding({ left: 0, right: 0, top: 0, bottom: 0 });
        map.dragPan.disable();
      }
      return;
    }
    if (savedCamera.current) {
      const saved = savedCamera.current;
      savedCamera.current = null;
      map.dragPan.enable();
      map.setPadding(saved.padding);
      map.setFreeCameraOptions(saved.camera);
      if (!changingPage && (mode3d ? saved.pitch > 0 : saved.pitch === 0)) {
        lastFocus.current = focus;
        return;
      }
    }
    if (changingPage) {
      const viewport = map.getContainer().clientWidth;
      const left =
        viewport >= 850
          ? page === "/trips"
            ? Math.min(650, viewport * 0.47)
            : page === "/simulator"
              ? 305
              : 0
          : 0;
      map.setPadding({ left, right: 0, top: 0, bottom: 0 });
    }
    lastPage.current = page;
    lastFocus.current = focus;
    cameraTo(map, next, altitude, mode3d);
  }, [altitude, mode3d, following, focus, ready, page]);

  useEffect(() => {
    const map = instance.current;
    if (!map || !ready) return;
    (map.getSource("routes") as GeoJSONSource).setData(lines);
    (map.getSource("telemetry") as GeoJSONSource).setData(points);
  }, [ready, lines, points]);

  useEffect(() => {
    if (!ready || !instance.current) return;
    const map = instance.current;
    const detail = diagnostic
      ? diagnostics(
          selectedRows ?? [],
          truthRows,
          cursor,
          status.last,
          new Set(
            report.detected
              .filter((event) => event.kind === "outlier")
              .map((event) => event.from),
          ),
          simulation
            ? run.scenario.events.filter(
                (event) => eventVehicle(event) === selected,
              )
            : [],
        )
      : empty;
    (map.getSource("diagnostics") as GeoJSONSource).setData(detail);
  }, [
    ready,
    diagnostic,
    selectedRows,
    truthRows,
    cursor,
    status.last,
    report.detected,
    simulation,
    run.scenario.events,
    selected,
  ]);

  useEffect(() => {
    if (!instance.current || !ready) return;
    const map: MapboxMap = instance.current;
    const node = document.createElement("div");
    node.className = "bus-callout-marker";
    map.getContainer().append(node);
    setBadgeTarget(node);
    function reposition() {
      const body = node.firstElementChild as HTMLElement | null;
      if (!body || !presented.current) return;
      const canvas = map.getContainer().getBoundingClientRect();
      const at = map.project(coordinate(presented.current), 3.25);
      const x = at.x + canvas.left,
        y = at.y + canvas.top - 13;
      const width = body.offsetWidth,
        height = body.offsetHeight;
      const blocked = Array.from(
        document.querySelectorAll(
          ".topbar > *, .map-tools, .panel-rail, .map-panel[data-open=true]",
        ),
      ).map((el) => el.getBoundingClientRect());
      const shift = [0, 64, -64, 120, -120].find((dx) => {
        const left = x + dx - width / 2,
          right = left + width,
          top = y - height;
        return (
          left >= canvas.left + 6 &&
          right <= canvas.right - 6 &&
          top >= canvas.top &&
          !blocked.some(
            (rect) =>
              left < rect.right &&
              right > rect.left &&
              top < rect.bottom &&
              y > rect.top,
          )
        );
      });
      node.style.visibility =
        shift === undefined ||
        at.y > canvas.height ||
        at.x < 0 ||
        at.x > canvas.width
          ? "hidden"
          : "visible";
      body.style.setProperty("--badge-shift", (shift ?? 0) + "px");
      node.style.transform =
        "translate3d(" + at.x + "px," + (at.y - 13) + "px,0)";
    }
    map.on("render", reposition);
    return () => {
      map.off("render", reposition);
      node.remove();
    };
  }, [ready]);

  useEffect(() => {
    if (!instance.current || !ready) return;
    const map: MapboxMap = instance.current;
    if (!active || page === "/trips") {
      if (map.getLayer(bus)) map.setLayoutProperty(bus, "visibility", "none");
      presented.current = undefined;
      return;
    }
    const previous = presented.current;
    const lastCursor = playbackPosition.current;
    playbackPosition.current = cursor;
    const smooth =
      previous &&
      previous.vehicle_id === active.vehicle_id &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      meters(coordinate(previous), coordinate(active)) < 32 &&
      (simulation
        ? transport.playing &&
          lastCursor !== null &&
          cursor >= lastCursor &&
          cursor - lastCursor < 25
        : !selectedStatus.quality);
    function draw(pose: PlaybackPoint) {
      presented.current = pose;
      if (following)
        followDistance.current = followCamera(
          map!,
          pose,
          followDistance.current,
        );
      const models = {
        bus: {
          uri: "/models/surgut-bus.glb",
          position: coordinate(pose),
          orientation: [0, 0, pose.course - 90] as [number, number, number],
        },
      };
      if (!map.getSource(busSource)) {
        map.addSource(busSource, {
          type: "model",
          models,
        } as ModelSourceSpecification);
        map.addLayer({
          id: bus,
          source: busSource,
          type: "model",
          paint: { "model-type": "common-3d", "model-cast-shadows": true },
        });
      } else {
        // Источник model обновляет положение без пересоздания загруженного GLB.
        const source = map.getSource(
          busSource,
        ) as import("mapbox-gl").ModelSource;
        source.setModels(models);
        map.setLayoutProperty(bus, "visibility", "visible");
      }
    }
    if (
      !smooth ||
      !previous ||
      (active.longitude === previous.longitude &&
        active.latitude === previous.latitude &&
        active.course === previous.course)
    ) {
      draw(active);
      return;
    }
    let frame = 0;
    const started = performance.now();
    function animate(now: number) {
      const t = Math.min(1, (now - started) / 220);
      draw(blendPose(previous!, active!, 1 - (1 - t) ** 2));
      if (t < 1) frame = requestAnimationFrame(animate);
    }
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [
    ready,
    active,
    page,
    following,
    simulation,
    selectedStatus.quality,
    cursor,
    transport.playing,
  ]);

  return (
    <>
      <div
        className="map-canvas"
        ref={container}
        data-basemap={basemap}
        aria-label="Интерактивная карта Сургута"
      />
      {ready &&
        (basemap === "yandex" ? (
          <a
            className="yandex-attribution"
            href="https://yandex.ru/maps/"
            aria-label="Открыть в Яндекс Картах"
          >
            <img
              src="/yandex-tiles-logo.svg"
              alt="Яндекс Карты"
              width={88}
              height={48}
            />
          </a>
        ) : (
          <div className="basemap-status" role="status">
            Подложка Mapbox{basemap === "unavailable" && " · Яндекс недоступен"}
          </div>
        ))}
      {badgeTarget &&
        active &&
        page !== "/trips" &&
        createPortal(
          <button
            type="button"
            className={"bus-callout " + selectedStatus.tone}
            aria-label={
              selected +
              " · " +
              selectedStatus.label +
              (selectedStatus.value ? " · " + selectedStatus.value : "")
            }
            onClick={(event) => {
              event.stopPropagation();
              open("vehicle");
            }}
          >
            {selectedStatus.tone === "critical" ? (
              <TriangleAlert size={16} />
            ) : selectedStatus.tone === "neutral" ? (
              <Satellite size={16} />
            ) : (
              <Clock3 size={16} />
            )}
            <span>
              <strong>{selectedStatus.value || selectedStatus.label}</strong>
              <small>
                {selectedStatus.value ? selectedStatus.label + " · " : ""}
                {selected}
              </small>
            </span>
          </button>,
          badgeTarget,
        )}
      {(!token || startup || !ready) && (
        <div className="glass map-status" role="status">
          {!token
            ? "Для карты задайте публичный токен Mapbox."
            : startup || "Загружается карта Сургута…"}
        </div>
      )}
    </>
  );
}
