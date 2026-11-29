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
  applyRightHandLaneOffset,
  blendPose,
  classifySimBusTone,
  compileRoutePath,
  createDroneChaseState,
  diagnostics,
  extractForwardPath,
  extractOffRouteForwardPath,
  followCamera,
  projectOntoRoute,
  resolveBusHeadwaySpacing,
  RIGHT_HAND_LANE_OFFSET_M,
  sampleRouteAtArcLength,
  sampleSmoothSimBusPose,
  sampleTruth,
  zoomToAltitude,
  type BusMotionCache,
  type CompiledRoutePath,
  type HeadwayAdjustableBus,
} from "./map-motion";
import { smoothPolyline } from "./road-infrastructure";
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
    filter: [
      "in",
      ["get", "kind"],
      ["literal", ["plan", "actual", "deviation"]],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": palette.routeCasing,
      "line-opacity": 0.34,
      "line-width": widthFor(8.4),
    },
  });

  const routeSpecs: ReadonlyArray<[string, string, number, number]> = [
    ["plan", palette.routePlan, 5.2, 0.38],
    ["actual", palette.routeActual, 3.4, 0.62],
    ["traffic", "#f59e0b", 6.2, 0.24],
    ["deviation", palette.routeDeviation, 5.4, 0.92],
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
      "line-width": widthFor(3.2),
      "line-dasharray": [3, 2],
      "line-opacity": 0.88,
    },
  });

  map.addLayer({
    id: "route-stops",
    type: "circle",
    source: "telemetry",
    filter: ["==", ["get", "kind"], "stop"],
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        12,
        2.5,
        16,
        4.5,
        19,
        6,
      ],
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
      "circle-radius": 7.5,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 2.2,
      "circle-stroke-color": "#ffffff",
    },
  });

  map.addLayer({
    id: "event-labels",
    type: "symbol",
    source: "telemetry",
    filter: [
      "all",
      ["==", ["get", "kind"], "event"],
      ["!=", ["get", "label"], ""],
    ],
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
      "text-halo-color": "#1e293b",
      "text-halo-width": 2,
    },
  });

  addGpsLayers(map);

  // Native Three.js WebGL2 3D layer (buildings, asphalt roads & markings, trees,
  // swappable instanced bus models, dynamic 45m forward path ribbon, GPU HUD pills)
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

type FrameBusEntry = RenderBusState & HeadwayAdjustableBus;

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
  const busMotionCacheRef = useRef<BusMotionCache>(new Map());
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
    showDevTools,
    playbackRate,
    setFps,
    defaultBusModelId,
    busModelOverrides,
    customBusModels,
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

  const runScenario = run.scenario;
  const mapScenario = page === "/simulator" ? draft : runScenario;
  const localRoute = useMemo(() => {
    try {
      return getRoute(mapScenario.route);
    } catch {
      return getRoute("12");
    }
  }, [mapScenario.route]);

  // Precompute smoothly rounded arc-length route paths (for corner-smooth motion & 45m forward ribbon)
  const compiledSimRoutes = useMemo(() => {
    const map = new Map<string, CompiledRoutePath>();
    if (!simBundle) return map;
    for (const r of simBundle.routes) {
      const compiled = compileRoutePath(r.coordinates, SURGUT_ORIGIN);
      if (compiled) map.set(r.route_id, compiled);
    }
    return map;
  }, [simBundle]);

  const compiledLocalRoute = useMemo(
    () => compileRoutePath(localRoute.shape, SURGUT_ORIGIN),
    [localRoute.shape],
  );

  // Extract static world route lines + stop coordinates for 3D road infrastructure (rebuilt only on dataset change)
  const worldRoadContext = useMemo(() => {
    const routeLines: Coordinate[][] = [];
    const stops: Coordinate[] = [];
    if (simBundle) {
      const seenStops = new Set<string>();
      for (const r of simBundle.routes) {
        if (r.coordinates.length >= 2) {
          routeLines.push(smoothPolyline(r.coordinates, 2, 0.25));
        }
        for (const s of r.stops) {
          if (seenStops.has(s.stop_id)) continue;
          seenStops.add(s.stop_id);
          stops.push(s.position);
        }
      }
    } else {
      if (localRoute.shape.length >= 2) {
        routeLines.push(smoothPolyline(localRoute.shape, 2, 0.25));
      }
      for (const s of plannedStops(mapScenario)) {
        stops.push(s.position);
      }
    }
    return { routeLines, stops };
  }, [simBundle, localRoute.shape, mapScenario]);

  const simBundleStartMs = useMemo(
    () => (simBundle ? Date.parse(simBundle.meta.start_at) : NaN),
    [simBundle],
  );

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
    simBundleStartMs,
    compiledSimRoutes,
    compiledLocalRoute,
    reportDetected: report.detected,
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
      simBundleStartMs,
      compiledSimRoutes,
      compiledLocalRoute,
      reportDetected: report.detected,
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
    simBundleStartMs,
    compiledSimRoutes,
    compiledLocalRoute,
    report.detected,
    cursor,
    duration,
    transport.playing,
    playbackRate,
    draft.rate,
    showQaTruth,
  ]);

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

  // Build smoothed GeoJSON lines + clean matte Three.js corridor payloads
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
      const selectedBus = simBundle.buses.find((b) => b.vehicle_id === selected);
      const selectedRouteId = selectedBus?.route_id;

      for (const r of simBundle.routes) {
        if (r.coordinates.length >= 2) {
          const rounded = smoothPolyline(r.coordinates, 2, 0.25);
          features.push(lineFeature(rounded, "plan"));
          if (
            !selectedRouteId ||
            r.route_id === selectedRouteId ||
            simBundle.routes.length <= 2
          ) {
            planned.push(rounded);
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
            const rounded = smoothPolyline(seg, 2, 0.25);
            features.push(lineFeature(rounded, "traffic"));
            jam.push(rounded);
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
          const rounded = smoothPolyline(trackPts, 1, 0.25);
          features.push(lineFeature(rounded, "actual"));
          actual.push(rounded);
        }

        // Optional QA ground truth ribbon (opt-in toggle only)
        if (
          showQaTruth &&
          selectedBus.qa_truth &&
          selectedBus.qa_truth.t.length >= 2
        ) {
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
          const seg = smoothPolyline(dev.track.slice(0, shownCount), 2, 0.25);
          if (seg.length >= 2) {
            features.push(lineFeature(seg, "deviation"));
            deviations.push(seg);
          }
        }
      }
    } else {
      if (localRoute.shape.length >= 2) {
        const rounded = smoothPolyline(localRoute.shape, 2, 0.25);
        features.push(lineFeature(rounded, "plan"));
        planned.push(rounded);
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
          const rounded = smoothPolyline(segment, 1, 0.25);
          features.push(lineFeature(rounded, "actual"));
          actual.push(rounded);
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
          const shown = smoothPolyline(
            event.track.slice(
              0,
              Math.max(1, 1 + Math.floor(ratio * (event.track.length - 1))),
            ),
            2,
            0.25,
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
            const rounded = smoothPolyline(section, 2, 0.25);
            features.push(lineFeature(rounded, "traffic"));
            jam.push(rounded);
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

  // Build stops + deviation/event point features (zero DOM vehicle markers)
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
      for (const bus of simBundle.buses) {
        if (page === "/trips" && bus.vehicle_id !== selected) continue;
        for (const dev of bus.math?.deviations ?? []) {
          if (dev.start_s > mapCursor || !dev.track.length) continue;
          const peak = dev.track[Math.floor(dev.track.length / 2)];
          features.push(
            pointFeature(peak, {
              kind: "event",
              label: `Сход ${Math.round(dev.max_distance_m)} м`,
              color: "#dc2626",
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
              color: "#ea580c",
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
                color: "#dc2626",
              }),
            );
          }
        }
      }
    }

    return { type: "FeatureCollection", features };
  }, [
    simBundle,
    page,
    selected,
    mapCursor,
    mapScenario,
    draft,
    preview,
    report.detected,
  ]);

  // 1. Mount MapLibre GL JS + Three.js 3D Surgut custom layer (keyless, zero Mapbox token)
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

  // 3. Feed Surgut buildings, realistic roads & markings, and greenery into Three.js layer
  useEffect(() => {
    const layer = threeLayerRef.current;
    if (!layer || !ready) return;
    layer.setWorldContext(
      cartography,
      worldRoadContext.routeLines,
      worldRoadContext.stops,
    );
  }, [ready, cartography, worldRoadContext]);

  // 4. Instant hot-swap of global + per-bus 3D bus models & custom Blender .glb uploads
  useEffect(() => {
    const layer = threeLayerRef.current;
    if (!layer || !ready) return;
    layer.setBusModels({
      defaultModelId: defaultBusModelId,
      overrides: busModelOverrides,
      customModels: customBusModels,
    });
  }, [ready, defaultBusModelId, busModelOverrides, customBusModels]);

  // 5. Feed GeoJSON routes/stops & clean matte Three.js corridors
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

  // 6. Diagnostic GPS overlay sync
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

  // 7. Camera mode (2D / 3D / 3F), focus jumps, altitude buttons, and page padding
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
      map.easeTo({
        pitch: targetPitch,
        duration: 360,
      });
    }

    lastPageRef.current = page;
    lastFocusRef.current = focus;
    lastAltitudeRef.current = altitude;
  }, [ready, altitude, mode3d, following, focus, page]);

  // 8. 60 FPS animation loop:
  //    - Arc-length path-constrained motion along rounded curves
  //    - +2.2m right-hand lane offset & logical anti-overlap headway spacing
  //    - 45m dynamic Tesla-style forward path ribbon
  //    - Close 3rd-person 3F drone chase camera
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

      // Smooth sub-frame playback timestamp between 10 Hz React ticks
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

      const frameBuses: FrameBusEntry[] = [];
      let selectedEntry: FrameBusEntry | null = null;
      const motionCache = busMotionCacheRef.current;

      if (st.page !== "/trips") {
        if (st.simBundle) {
          const jamActive = st.simBundle.jam_corridor.windows.some(
            ([w0, w1]) => t >= w0 && t <= w1,
          );
          for (let i = 0; i < st.simBundle.buses.length; i++) {
            const bus = st.simBundle.buses[i];
            const routePath = st.compiledSimRoutes.get(bus.route_id);
            const pose = sampleSmoothSimBusPose(
              bus,
              t,
              routePath,
              dt,
              motionCache,
              RIGHT_HAND_LANE_OFFSET_M,
            );
            if (!pose || !pose.active) continue;

            const tone: BusHudTone = classifySimBusTone(
              bus,
              pose,
              t,
              st.simBundleStartMs,
              jamActive,
            );

            const isSel = bus.vehicle_id === st.selected;
            const entry: FrameBusEntry = {
              id: bus.vehicle_id,
              routeLabel: bus.route_label || bus.route_id,
              lon: pose.lon,
              lat: pose.lat,
              headingDeg: pose.headingDeg,
              speedKmh: pose.speedKmh,
              tone,
              selected: isSel,
              onRoute: pose.onRoute,
              routeS: pose.routeS,
              routePath: pose.routePath,
            };
            frameBuses.push(entry);
            if (isSel) selectedEntry = entry;
          }
        } else {
          // Local simulator / demo / import mode
          const routeLabel = st.run.scenario.route.split("-")[0] || "12";
          const localRoutePath = st.compiledLocalRoute;
          const runStartMs = st.run.start ?? NaN;

          for (const [id, rows] of Object.entries(st.run.fleet)) {
            const isSel = id === st.selected;
            const truthList =
              st.page === "/simulator" && isSel ? st.run.truth?.[id] : undefined;
            const rawPose = truthList
              ? sampleTruth(truthList, t)
              : sampleLocalPose(rows, t);
            if (!rawPose) continue;

            let lon = rawPose.longitude;
            let lat = rawPose.latitude;
            let headingDeg = rawPose.course;
            let onRoute = false;
            let routeS: number | null = null;
            let distToRoute = 0;

            if (localRoutePath) {
              const prevMem = motionCache.get(id);
              const proj = projectOntoRoute(
                localRoutePath,
                lon,
                lat,
                headingDeg,
                prevMem?.lastS,
              );
              distToRoute = proj.distanceM;
              if (proj.distanceM <= 35) {
                const curved = sampleRouteAtArcLength(
                  localRoutePath,
                  proj.s,
                  RIGHT_HAND_LANE_OFFSET_M,
                );
                lon = curved.lon;
                lat = curved.lat;
                headingDeg = curved.headingDeg;
                onRoute = true;
                routeS = proj.s;
              } else {
                const shifted = applyRightHandLaneOffset(
                  lon,
                  lat,
                  headingDeg,
                  RIGHT_HAND_LANE_OFFSET_M,
                );
                lon = shifted[0];
                lat = shifted[1];
              }
              motionCache.set(id, {
                lastS: routeS,
                smoothHeadingDeg: headingDeg,
                holdBackM: prevMem?.holdBackM ?? 0,
                lastSimTime: t,
              });
            } else {
              const shifted = applyRightHandLaneOffset(
                lon,
                lat,
                headingDeg,
                RIGHT_HAND_LANE_OFFSET_M,
              );
              lon = shifted[0];
              lat = shifted[1];
            }

            const age = t - rawPose.second;
            const currentMs = Number.isFinite(runStartMs)
              ? runStartMs + t * 1000
              : Date.parse(rawPose.timestamp);
            const activeLocalDev =
              isSel &&
              st.reportDetected.some(
                (d) =>
                  d.kind === "deviation" &&
                  Date.parse(d.from) <= currentMs &&
                  currentMs <= Date.parse(d.to),
              );

            let tone: BusHudTone = "on_time";
            if (activeLocalDev || distToRoute > 60) {
              tone = "deviation";
            } else if (age > 42 || rawPose.speed_kmh < 10) {
              tone = "late";
            }

            const entry: FrameBusEntry = {
              id,
              routeLabel,
              lon,
              lat,
              headingDeg,
              speedKmh: rawPose.speed_kmh,
              tone,
              selected: isSel,
              onRoute,
              routeS,
              routePath: localRoutePath,
            };
            frameBuses.push(entry);
            if (isSel) selectedEntry = entry;
          }
        }
      }

      // Resolve anti-overlap headway spacing before rendering so 12m buses never intersect
      resolveBusHeadwaySpacing(frameBuses, dt, motionCache);

      activeBusesRef.current = frameBuses;
      layer.setBuses(frameBuses);

      // Interactive Dynamic Forward Path Ribbon (45m ahead of selected bus!)
      if (selectedEntry) {
        let forwardPath: Coordinate[] = [];
        if (
          selectedEntry.onRoute &&
          selectedEntry.routePath &&
          selectedEntry.routeS !== null
        ) {
          forwardPath = extractForwardPath(
            selectedEntry.routePath,
            selectedEntry.routeS + 5.5,
            45,
            2.25,
            RIGHT_HAND_LANE_OFFSET_M,
          );
        } else {
          forwardPath = extractOffRouteForwardPath(
            selectedEntry.lon,
            selectedEntry.lat,
            selectedEntry.headingDeg,
            45,
            12,
          );
        }
        layer.setForwardRibbon(forwardPath, selectedEntry.tone);
      } else {
        layer.setForwardRibbon([], "on_time");
      }

      // Update close 3rd-person Tesla Drone Chase Camera (3F)
      if (st.following && selectedEntry) {
        followCamera(
          map,
          {
            lon: selectedEntry.lon,
            lat: selectedEntry.lat,
            headingDeg: selectedEntry.headingDeg,
            speedKmh: selectedEntry.speedKmh,
          },
          droneStateRef.current,
          dt,
        );
      }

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
      {ready && showDevTools && (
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
