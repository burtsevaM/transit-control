"use client";

import {
  Map as MapLibreMap,
  setWorkerUrl,
  type ExpressionSpecification,
  type GeoJSONSource,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type {
  Feature,
  FeatureCollection,
  LineString,
  Point as GeoPoint,
} from "geojson";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  analyze,
  coordinate,
  eventPosition,
  eventVehicle,
  getRoute,
  isActive,
  labels,
  lastPoint,
  observedEvent,
  plannedStops,
  trackSegments,
  type Coordinate,
  type PlaybackPoint,
} from "@/lib/telemetry";
import {
  sampleSimBusPose,
  SIM_FLAG_DEVIATION,
} from "@/lib/sim-adapter";
import { reliableSamples } from "@/lib/vehicle-status";
import type { AtmospherePreset } from "@/lib/sim-types";
import { useSession } from "./session";
import { usePanels } from "./panels";
import {
  applyAtmosphereToMap,
  ATMOSPHERE_PALETTES,
  createMapStyle,
} from "./map-style";
import {
  addGpsLayers,
  altitudeToZoom,
  blendPose,
  createDroneChaseState,
  diagnostics,
  followCamera,
  sampleTruth,
  zoomToAltitude,
} from "./map-motion";
import {
  SURGUT_ORIGIN,
  ThreeSurgutLayer,
  type CorridorPayload,
  type RenderBusState,
} from "./three-surgut-layer";
import type { BusHudTone } from "./hud-atlas";

const PREFERRED_PITCH = 52;
const CLICK_HIT_RADIUS_PX = 26;

const widthFor = (base: number): ExpressionSpecification => [
  "interpolate",
  ["linear"],
  ["zoom"],
  11,
  base * 0.35,
  14,
  base * 0.65,
  17,
  base,
  20,
  base * 1.45,
];

const emptyCollection: FeatureCollection = {
  type: "FeatureCollection",
  features: [],
};

const lineFeature = (
  coordinates: Coordinate[],
  kind: string,
): Feature<LineString> => ({
  type: "Feature",
  properties: { kind },
  geometry: { type: "LineString", coordinates },
});

const pointFeature = (
  coordinates: Coordinate,
  properties: Record<string, string | number>,
): Feature<GeoPoint> => ({
  type: "Feature",
  properties,
  geometry: { type: "Point", coordinates },
});

function hasWebGL2(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2"));
  } catch {
    return false;
  }
}

function addOverlayLayers(
  map: MapLibreMap,
  preset: AtmospherePreset,
  threeLayer: ThreeSurgutLayer,
) {
  const palette = ATMOSPHERE_PALETTES[preset];

  map.addSource("routes", { type: "geojson", data: emptyCollection });
  map.addSource("telemetry", { type: "geojson", data: emptyCollection });

  map.addLayer({
    id: "route-casing",
    type: "line",
    source: "routes",
    filter: ["in", ["get", "kind"], ["literal", ["plan", "actual", "deviation", "traffic"]]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": palette.routeCasing,
      "line-opacity": 0.65,
      "line-width": widthFor(10.5),
    },
  });

  const routeSpecs: ReadonlyArray<[string, string, number, number]> = [
    ["plan", palette.routePlan, 6.2, 0.72],
    ["actual", palette.routeActual, 4.2, 0.9],
    ["traffic", palette.routeTraffic, 8.2, 0.85],
    ["deviation", palette.routeDeviation, 5.8, 0.95],
  ];

  for (const [kind, color, width, opacity] of routeSpecs) {
    map.addLayer({
      id: `route-${kind}`,
      type: "line",
      source: "routes",
      filter: ["==", ["get", "kind"], kind],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": color,
        "line-opacity": opacity,
        "line-width": widthFor(width),
      },
    });
  }

  map.addLayer({
    id: "route-qa-truth",
    type: "line",
    source: "routes",
    filter: ["==", ["get", "kind"], "qa-truth"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": palette.routeQaTruth,
      "line-width": widthFor(3.6),
      "line-dasharray": [3, 2],
      "line-opacity": 0.9,
    },
  });

  map.addLayer({
    id: "route-stops",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "stop"],
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 2.5, 16, 4.5, 19, 6],
      "circle-color": palette.stopFill,
      "circle-stroke-width": 2,
      "circle-stroke-color": palette.stopStroke,
    },
  });

  map.addLayer({
    id: "route-events",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "event"],
    paint: {
      "circle-radius": 8,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 2.5,
      "circle-stroke-color": "#ffffff",
    },
  });

  map.addLayer({
    id: "event-labels",
    type: "symbol",
    source: "telemetry",
    filter: ["all", ["==", ["get", "kind"], "event"], ["!=", ["get", "label"], ""]],
    layout: {
      "text-field": ["get", "label"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 12,
      "text-offset": [0, -1.4],
      "text-anchor": "bottom",
      "text-allow-overlap": true,
    },
    paint: {
      "text-color": "#ffffff",
      "text-halo-color": "#0f172a",
      "text-halo-width": 2,
    },
  });

  addGpsLayers(map);

  // Add native Three.js WebGL2 3D layer on top (861 shadow-casting buildings, instanced GLB fleet,
  // Park za Saymoy shelter, animated glowing 3D route corridors, and single-draw-call GPU HUD billboards)
  map.addLayer(threeLayer);
}

function sampleLocalPose(
  rows: PlaybackPoint[],
  second: number,
): PlaybackPoint | undefined {
  if (!rows.length) return undefined;
  const before = lastPoint(rows, second);
  if (!before) return undefined;
  const idx = rows.indexOf(before);
  const after = idx >= 0 && idx + 1 < rows.length ? rows[idx + 1] : undefined;
  if (!after) return before;
  const dt = after.second - before.second;
  if (dt <= 0 || dt > 18) return before;
  const frac = Math.min(1, Math.max(0, (second - before.second) / dt));
  return blendPose(before, after, frac);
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
  const mapRef = useRef<MapLibreMap | null>(null);
  const threeLayerRef = useRef<ThreeSurgutLayer | null>(null);
  const droneStateRef = useRef(createDroneChaseState());
  const activeBusesRef = useRef<RenderBusState[]>([]);
  const lastFocusRef = useRef<object | null>(null);
  const lastPageRef = useRef("");
  const lastAltitudeRef = useRef<number | null>(null);
  const savedCameraRef = useRef<{
    center: [number, number];
    zoom: number;
    pitch: number;
    bearing: number;
  } | null>(null);
  const cursorSyncRef = useRef({ baseCursor: 0, syncedAt: 0 });

  const [ready, setReady] = useState(false);
  const [startup, setStartup] = useState("");

  const { active: panel } = usePanels();
  const {
    run,
    draft,
    selected,
    altitude,
    cameraMode,
    setCameraMode,
    focus,
    report,
    cursor,
    duration,
    status,
    eventId,
    transport,
    simBundle,
    cartography,
    atmosphere,
    showQaTruth,
    playbackRate,
    setFps,
  } = useSession();

  const mode3d = cameraMode !== "2D";
  const following = cameraMode === "3F" && page !== "/trips";
  const simulation = page === "/simulator";
  const diagnostic = panel === "diagnostics" || panel === "telemetry";

  // Keep sub-frame clock anchor synchronized with React cursor updates
  useEffect(() => {
    cursorSyncRef.current = {
      baseCursor: cursor,
      syncedAt: performance.now(),
    };
  }, [cursor]);

  const latestRef = useRef({
    onVehicleSelect,
    onMapClear,
    setCameraMode,
    setFps,
    atmosphere,
    mode3d,
    following,
    page,
    selected,
    run,
    simBundle,
    cursor,
    duration,
    playing: transport.playing,
    activeRate: simBundle ? playbackRate : draft.rate,
    showQaTruth,
  });

  useEffect(() => {
    latestRef.current = {
      onVehicleSelect,
      onMapClear,
      setCameraMode,
      setFps,
      atmosphere,
      mode3d,
      following,
      page,
      selected,
      run,
      simBundle,
      cursor,
      duration,
      playing: transport.playing,
      activeRate: simBundle ? playbackRate : draft.rate,
      showQaTruth,
    };
  }, [
    onVehicleSelect,
    onMapClear,
    setCameraMode,
    setFps,
    atmosphere,
    mode3d,
    following,
    page,
    selected,
    run,
    simBundle,
    cursor,
    duration,
    transport.playing,
    playbackRate,
    draft.rate,
    showQaTruth,
  ]);

  const runScenario = run.scenario;
  const mapScenario = page === "/simulator" ? draft : runScenario;
  const localRoute = useMemo(() => {
    try {
      return getRoute(mapScenario.route);
    } catch {
      return getRoute("12");
    }
  }, [mapScenario.route]);

  const selectedRows = run.fleet[selected];
  const truthRows = simulation ? run.truth?.[selected] : undefined;
  const displayedReport = useMemo(
    () =>
      truthRows
        ? analyze(observedEvent(truthRows, cursor), run.scenario)
        : report,
    [truthRows, cursor, run.scenario, report],
  );
  const shownEvent = run.scenario.events.find(
    (event) => event.id === eventId && eventVehicle(event) === selected,
  );
  const mapCursor =
    page === "/trips" && run.source !== "simulation" ? Infinity : cursor;
  const preview =
    !simBundle &&
    page === "/simulator" &&
    (run.source !== "simulation" || draft.route !== runScenario.route);

  // Build routes GeoJSON + Three.js glowing 3D corridor payloads
  const { linesGeoJson, corridors } = useMemo<{
    linesGeoJson: FeatureCollection;
    corridors: CorridorPayload;
  }>(() => {
    const features: Feature[] = [];
    const planned: Coordinate[][] = [];
    const actual: Coordinate[][] = [];
    const deviations: Coordinate[][] = [];
    const jam: Coordinate[][] = [];
    const qaTruth: Coordinate[][] = [];

    if (simBundle) {
      // Planned routes from real Surgut SIM v2 bundle
      const selectedBus = simBundle.buses.find((b) => b.vehicle_id === selected);
      const selectedRouteId = selectedBus?.route_id;

      for (const r of simBundle.routes) {
        if (r.coordinates.length >= 2) {
          features.push(lineFeature(r.coordinates, "plan"));
          // Highlight active route (or all routes if <= 3) as elevated 3D glowing corridor
          if (!selectedRouteId || r.route_id === selectedRouteId || simBundle.routes.length <= 2) {
            planned.push(r.coordinates);
          }
        }
      }

      // Active traffic jam corridor on 30 let Pobedy
      const jamActive = simBundle.jam_corridor.windows.some(
        ([wStart, wEnd]) => cursor >= wStart && cursor <= wEnd,
      );
      if (jamActive) {
        for (const seg of simBundle.jam_corridor.coordinates) {
          if (seg.length >= 2) {
            features.push(lineFeature(seg, "traffic"));
            jam.push(seg);
          }
        }
      }

      // Selected bus actual GPS track up to cursor
      if (selectedBus) {
        const trackPts: Coordinate[] = [];
        for (let i = 0; i < selectedBus.rx.length; i++) {
          if (selectedBus.rx[i] > mapCursor) break;
          if (selectedBus.mx[i] <= mapCursor) {
            trackPts.push([selectedBus.lon[i], selectedBus.lat[i]]);
          }
        }
        if (trackPts.length >= 2) {
          features.push(lineFeature(trackPts, "actual"));
          actual.push(trackPts);
        }

        // Optional QA ground truth ribbon (opt-in toggle only)
        if (showQaTruth && selectedBus.qa_truth && selectedBus.qa_truth.t.length >= 2) {
          const qaPts: Coordinate[] = [];
          const qa = selectedBus.qa_truth;
          for (let i = 0; i < qa.t.length; i++) {
            if (qa.t[i] > mapCursor) break;
            qaPts.push([qa.lon[i], qa.lat[i]]);
          }
          if (qaPts.length >= 2) {
            features.push(lineFeature(qaPts, "qa-truth"));
            qaTruth.push(qaPts);
          }
        }
      }

      // Confirmed MATH route deviations across visible buses (never leaking future deviations)
      const busesForDeviations =
        page === "/trips" && selectedBus ? [selectedBus] : simBundle.buses;
      for (const bus of busesForDeviations) {
        for (const dev of bus.math?.deviations ?? []) {
          if (dev.start_s > mapCursor || dev.track.length < 2) continue;
          const span = Math.max(1, dev.end_s - dev.start_s);
          const frac = Math.min(1, Math.max(0, (mapCursor - dev.start_s) / span));
          const shownCount = Math.max(
            2,
            Math.ceil(dev.track.length * (page === "/trips" ? 1 : frac)),
          );
          const seg = dev.track.slice(0, shownCount);
          if (seg.length >= 2) {
            features.push(lineFeature(seg, "deviation"));
            deviations.push(seg);
          }
        }
      }
    } else {
      // Local / demo / imported track fallback
      if (localRoute.shape.length >= 2) {
        features.push(lineFeature(localRoute.shape, "plan"));
        planned.push(localRoute.shape);
      }
      if (selectedRows && (!preview || simulation)) {
        const withoutOutliers = new Set(
          report.detected.filter((e) => e.kind === "outlier").map((e) => e.from),
        );
        for (const segment of trackSegments(
          truthRows
            ? observedEvent(truthRows, mapCursor)
            : reliableSamples(selectedRows, mapCursor, report.detected),
          withoutOutliers,
        )) {
          features.push(lineFeature(segment, "actual"));
          actual.push(segment);
        }
        for (const event of displayedReport.detected.filter(
          (e) => e.kind === "deviation",
        )) {
          const until = lastPoint(truthRows ?? selectedRows, mapCursor);
          if (!until || event.from > until.timestamp) continue;
          const spanMs = Math.max(
            1,
            Date.parse(event.to) - Date.parse(event.from),
          );
          const ratio = Math.min(
            1,
            (Date.parse(until.timestamp) - Date.parse(event.from)) / spanMs,
          );
          const shown = event.track.slice(
            0,
            Math.max(1, 1 + Math.floor(ratio * (event.track.length - 1))),
          );
          if (shown.length >= 2) {
            features.push(lineFeature(shown, "deviation"));
            deviations.push(shown);
          }
        }
        if (diagnostic && shownEvent?.kind === "traffic" && truthRows) {
          const section = truthRows
            .filter((p) => p.second <= cursor && isActive(shownEvent, p.second))
            .map(coordinate);
          if (section.length > 1) {
            features.push(lineFeature(section, "traffic"));
            jam.push(section);
          }
        }
      }
    }

    return {
      linesGeoJson: { type: "FeatureCollection", features },
      corridors: { planned, actual, deviations, jam, qaTruth },
    };
  }, [
    simBundle,
    selected,
    cursor,
    mapCursor,
    showQaTruth,
    page,
    localRoute.shape,
    selectedRows,
    preview,
    simulation,
    truthRows,
    report.detected,
    displayedReport.detected,
    diagnostic,
    shownEvent,
  ]);

  // Build stops + deviation/event point features (zero DOM vehicle markers!)
  const pointsGeoJson = useMemo<FeatureCollection>(() => {
    const features: Feature[] = [];

    if (simBundle) {
      const seenStops = new Set<string>();
      for (const r of simBundle.routes) {
        for (const s of r.stops) {
          if (seenStops.has(s.stop_id)) continue;
          seenStops.add(s.stop_id);
          features.push(
            pointFeature(s.position, { kind: "stop", label: s.name }),
          );
        }
      }
      // Confirmed MATH deviation callout markers on /trips or active deviations
      for (const bus of simBundle.buses) {
        if (page === "/trips" && bus.vehicle_id !== selected) continue;
        for (const dev of bus.math?.deviations ?? []) {
          if (dev.start_s > mapCursor || !dev.track.length) continue;
          const peak = dev.track[Math.floor(dev.track.length / 2)];
          features.push(
            pointFeature(peak, {
              kind: "event",
              label: `Сход ${Math.round(dev.max_distance_m)} м`,
              color: "#ff3b4e",
            }),
          );
        }
      }
    } else {
      const stops = plannedStops(mapScenario);
      for (const s of stops) {
        features.push(
          pointFeature(s.position, { kind: "stop", label: s.name }),
        );
      }
      if (page === "/simulator") {
        for (const [index, event] of draft.events.entries()) {
          features.push(
            pointFeature(eventPosition(draft, event), {
              kind: "event",
              label: `${index + 1}. ${labels[event.kind]}`,
              color: "#f59e0b",
            }),
          );
        }
      }
      if (!preview && page !== "/simulator") {
        for (const e of report.detected) {
          if (e.kind === "deviation") {
            features.push(
              pointFeature(e.position, {
                kind: "event",
                label: page === "/trips" ? `${e.distance} м` : "",
                color: "#e64043",
              }),
            );
          }
        }
      }
    }

    return { type: "FeatureCollection", features };
  }, [simBundle, page, selected, mapCursor, mapScenario, draft, preview, report.detected]);

  // 1. Mount MapLibre GL JS + Three.js 3D Surgut custom layer (keyless, zero Mapbox token!)
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    if (!hasWebGL2()) {
      setStartup("Для 3D-карты нужен браузер с поддержкой WebGL 2.");
      return;
    }

    setWorkerUrl("/maplibre-gl-worker.mjs");
    const initialPreset = latestRef.current.atmosphere;
    const initialMode3d = latestRef.current.mode3d;
    const threeLayer = new ThreeSurgutLayer();
    threeLayer.setAtmosphere(initialPreset);
    threeLayer.setMode3D(initialMode3d);
    threeLayerRef.current = threeLayer;

    const map = new MapLibreMap({
      container: el,
      style: createMapStyle(initialPreset, { show3dBuildings: initialMode3d }),
      center: SURGUT_ORIGIN,
      zoom: 16.4,
      pitch: initialMode3d ? PREFERRED_PITCH : 0,
      bearing: -15,
      minZoom: 11,
      maxZoom: 20.5,
      minPitch: 0,
      maxPitch: 75,
      attributionControl: false,
      canvasContextAttributes: {
        antialias: true,
      },
    });
    mapRef.current = map;

    try {
      map.setVerticalFieldOfView(58);
    } catch {
      /* Safe fallback */
    }

    const updateAltitudeAttr = () => {
      const center = map.getCenter();
      const alt = zoomToAltitude(map, map.getZoom(), map.getPitch(), center.lat);
      map.getContainer().dataset.cameraHeight = alt.toFixed(2);
    };

    const detachDroneOnUserInput = (event: { originalEvent?: Event }) => {
      if (!event.originalEvent) return;
      if (latestRef.current.following) {
        droneStateRef.current.initialized = false;
        latestRef.current.setCameraMode("3D");
      }
    };

    map.on("dragstart", detachDroneOnUserInput);
    map.on("rotatestart", detachDroneOnUserInput);
    map.on("pitchstart", detachDroneOnUserInput);
    map.on("wheel", detachDroneOnUserInput);
    map.on("move", updateAltitudeAttr);
    map.on("resize", updateAltitudeAttr);

    map.on("load", () => {
      addOverlayLayers(map, latestRef.current.atmosphere, threeLayer);
      updateAltitudeAttr();
      setReady(true);
      setStartup("");
    });

    map.on("error", (ev) => {
      // Non-fatal tile load hiccups shouldn't block the 3D scene if already loaded
      if (!map.loaded() && ev.error) {
        console.warn("MapLibre warning:", ev.error.message || ev.error);
      }
    });

    // Screen-projected nearest active bus hit test (within CLICK_HIT_RADIUS_PX)
    const findNearestBus = (px: number, py: number): RenderBusState | null => {
      const buses = activeBusesRef.current;
      let best: RenderBusState | null = null;
      let bestDistSq = CLICK_HIT_RADIUS_PX * CLICK_HIT_RADIUS_PX;
      for (let i = 0; i < buses.length; i++) {
        const b = buses[i];
        const pt = map.project([b.lon, b.lat]);
        const dx = pt.x - px;
        const dy = pt.y - py;
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
          bestDistSq = dSq;
          best = b;
        }
      }
      return best;
    };

    map.on("click", (event) => {
      const hit = findNearestBus(event.point.x, event.point.y);
      if (hit) {
        latestRef.current.onVehicleSelect(hit.id);
      } else {
        latestRef.current.onMapClear();
      }
    });

    map.on("mousemove", (event) => {
      const hit = findNearestBus(event.point.x, event.point.y);
      map.getCanvas().style.cursor = hit ? "pointer" : "";
    });

    return () => {
      setReady(false);
      map.remove();
      mapRef.current = null;
      threeLayerRef.current = null;
    };
  }, []);

  // 2. Instant zero-flicker atmosphere & 2D/3D mode sync
  useEffect(() => {
    const map = mapRef.current;
    const layer = threeLayerRef.current;
    if (!map || !layer || !ready) return;
    applyAtmosphereToMap(map, atmosphere, mode3d);
    layer.setAtmosphere(atmosphere);
    layer.setMode3D(mode3d);
  }, [ready, atmosphere, mode3d]);

  // 3. Feed 861 Surgut 3D buildings from SimCartography into Three.js layer
  useEffect(() => {
    const layer = threeLayerRef.current;
    if (!layer || !ready) return;
    layer.setCartography(cartography);
  }, [ready, cartography]);

  // 4. Feed GeoJSON routes/stops & Three.js animated 3D corridors
  useEffect(() => {
    const map = mapRef.current;
    const layer = threeLayerRef.current;
    if (!map || !layer || !ready) return;
    const routeSrc = map.getSource("routes") as GeoJSONSource | undefined;
    const telemetrySrc = map.getSource("telemetry") as GeoJSONSource | undefined;
    routeSrc?.setData(linesGeoJson);
    telemetrySrc?.setData(pointsGeoJson);
    layer.setCorridors(corridors);
  }, [ready, linesGeoJson, pointsGeoJson, corridors]);

  // 5. Diagnostic GPS overlay sync
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;
    const src = map.getSource("diagnostics") as GeoJSONSource | undefined;
    if (!src) return;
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
      : emptyCollection;
    src.setData(detail);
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

  // 6. Camera mode (2D / 3D / 3F), focus jumps, altitude buttons, and page padding
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !ready) return;

    const changingPage = page !== lastPageRef.current;
    const newFocus = Boolean(focus && focus !== lastFocusRef.current);
    const altitudeChanged =
      lastAltitudeRef.current !== null && altitude !== lastAltitudeRef.current;

    if (following) {
      if (!savedCameraRef.current) {
        const c = map.getCenter();
        savedCameraRef.current = {
          center: [c.lng, c.lat],
          zoom: map.getZoom(),
          pitch: map.getPitch(),
          bearing: map.getBearing(),
        };
        map.setPadding({ left: 0, right: 0, top: 0, bottom: 0 });
      }
      droneStateRef.current.initialized = false;
      lastPageRef.current = page;
      lastFocusRef.current = focus;
      lastAltitudeRef.current = altitude;
      return;
    }

    // Leaving 3F drone chase mode: restore smooth elevated overview
    if (savedCameraRef.current) {
      const saved = savedCameraRef.current;
      savedCameraRef.current = null;
      droneStateRef.current.initialized = false;
      if (!changingPage) {
        map.easeTo({
          pitch: mode3d ? PREFERRED_PITCH : 0,
          zoom: Math.min(saved.zoom, 17.2),
          duration: 420,
        });
        lastFocusRef.current = focus;
        lastAltitudeRef.current = altitude;
        return;
      }
    }

    if (changingPage) {
      const viewport = map.getContainer().clientWidth;
      const left =
        viewport >= 850
          ? page === "/trips"
            ? Math.min(620, viewport * 0.45)
            : page === "/simulator"
              ? 305
              : 0
          : 0;
      map.setPadding({ left, right: 0, top: 0, bottom: 0 });
    }

    const targetPitch = mode3d ? PREFERRED_PITCH : 0;
    const currentCenter = map.getCenter();
    const targetCenter: Coordinate = newFocus
      ? focus!.position
      : [currentCenter.lng, currentCenter.lat];

    if (newFocus) {
      const targetZoom = Math.max(
        15.6,
        Math.min(
          17.6,
          altitudeToZoom(map, altitude, targetPitch, targetCenter[1]),
        ),
      );
      map.easeTo({
        center: targetCenter,
        zoom: targetZoom,
        pitch: targetPitch,
        duration: 520,
      });
    } else if (altitudeChanged) {
      const targetZoom = altitudeToZoom(
        map,
        altitude,
        targetPitch,
        targetCenter[1],
      );
      map.easeTo({
        zoom: targetZoom,
        pitch: targetPitch,
        duration: 260,
      });
    } else {
      // 2D <-> 3D toggle
      map.easeTo({
        pitch: targetPitch,
        duration: 360,
      });
    }

    lastPageRef.current = page;
    lastFocusRef.current = focus;
    lastAltitudeRef.current = altitude;
  }, [ready, altitude, mode3d, following, focus, page]);

  // 7. 60 FPS requestAnimationFrame loop: smooth fleet interpolation + 3F Drone Chase + FPS reporting
  useEffect(() => {
    if (!ready) return;
    let rafId = 0;
    let lastFrameMs = performance.now();
    let fpsFrames = 0;
    let fpsWindowStart = lastFrameMs;

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      const map = mapRef.current;
      const layer = threeLayerRef.current;
      if (!map || !layer) return;

      const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameMs) / 1000));
      lastFrameMs = now;

      // Rolling FPS meter reported every ~500ms
      fpsFrames++;
      if (now - fpsWindowStart >= 500) {
        const measured = (fpsFrames * 1000) / (now - fpsWindowStart);
        latestRef.current.setFps(Math.min(120, Math.round(measured)));
        fpsFrames = 0;
        fpsWindowStart = now;
      }

      const st = latestRef.current;

      // Compute smooth sub-frame playback timestamp (true 60 FPS motion between 10 Hz React ticks)
      let t = st.cursor;
      if (st.playing && st.run.source === "simulation") {
        const elapsedSinceSync = Math.max(
          0,
          (now - cursorSyncRef.current.syncedAt) / 1000,
        );
        const maxLead = Math.max(0.2, 0.32 * st.activeRate);
        t = Math.min(
          st.duration,
          cursorSyncRef.current.baseCursor +
            Math.min(maxLead, elapsedSinceSync * st.activeRate),
        );
      }

      const buses: RenderBusState[] = [];
      let selectedBusState: RenderBusState | null = null;

      if (st.page !== "/trips") {
        if (st.simBundle) {
          const jamActive = st.simBundle.jam_corridor.windows.some(
            ([w0, w1]) => t >= w0 && t <= w1,
          );
          for (let i = 0; i < st.simBundle.buses.length; i++) {
            const bus = st.simBundle.buses[i];
            const pose = sampleSimBusPose(bus, t, true);
            if (!pose || !pose.active) continue;

            let tone: BusHudTone = "normal";
            const inMathDev =
              (pose.flags & SIM_FLAG_DEVIATION) !== 0 ||
              Boolean(
                bus.math?.deviations.some(
                  (d) => t >= d.start_s && t <= d.end_s,
                ),
              );
            if (inMathDev) {
              tone = "deviation";
            } else if (pose.quality === "unknown") {
              tone = "gap";
            } else if (jamActive && pose.speedKmh < 14) {
              tone = "jam";
            }

            const isSel = bus.vehicle_id === st.selected;
            const entry: RenderBusState = {
              id: bus.vehicle_id,
              routeLabel: bus.route_label || bus.route_id,
              lon: pose.lon,
              lat: pose.lat,
              headingDeg: pose.headingDeg,
              speedKmh: pose.speedKmh,
              tone,
              selected: isSel,
            };
            buses.push(entry);
            if (isSel) selectedBusState = entry;
          }
        } else {
          // Local simulator / demo / import mode
          const routeLabel = st.run.scenario.route.split("-")[0] || "12";
          for (const [id, rows] of Object.entries(st.run.fleet)) {
            const isSel = id === st.selected;
            const truthList =
              st.page === "/simulator" && isSel ? st.run.truth?.[id] : undefined;
            const pose = truthList
              ? sampleTruth(truthList, t)
              : sampleLocalPose(rows, t);
            if (!pose) continue;

            const age = t - pose.second;
            const tone: BusHudTone = age > 42 ? "gap" : "normal";
            const entry: RenderBusState = {
              id,
              routeLabel,
              lon: pose.longitude,
              lat: pose.latitude,
              headingDeg: pose.course,
              speedKmh: pose.speed_kmh,
              tone,
              selected: isSel,
            };
            buses.push(entry);
            if (isSel) selectedBusState = entry;
          }
        }
      }

      activeBusesRef.current = buses;
      layer.setBuses(buses);

      // Update 3F Tesla FSD Virtual Drone Chase Camera
      if (st.following && selectedBusState) {
        followCamera(
          map,
          {
            lon: selectedBusState.lon,
            lat: selectedBusState.lat,
            headingDeg: selectedBusState.headingDeg,
            speedKmh: selectedBusState.speedKmh,
          },
          droneStateRef.current,
          dt,
        );
      }

      // Drive continuous 60 FPS shader pulses, halos, and live vehicle motion
      map.triggerRepaint();
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [ready]);

  return (
    <>
      <div
        className="map-canvas"
        ref={container}
        data-atmosphere={atmosphere}
        data-engine="maplibre-three"
        aria-label="Интерактивная 3D-карта Сургута"
      />
      {ready && (
        <div className="basemap-status" role="status">
          OpenFreeMap · Three.js WebGL2
        </div>
      )}
      {(startup || !ready) && (
        <div className="glass map-status" role="status">
          {startup || "Загружается 3D-карта Сургута…"}
        </div>
      )}
    </>
  );
}
