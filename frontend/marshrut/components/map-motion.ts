import type { Map as MapLibreMap } from "maplibre-gl";
import type { FeatureCollection } from "geojson";
import {
  coordinate,
  lastPoint,
  meters,
  observedEvent,
  isActive,
  trackSegments,
  type Coordinate,
  type PlaybackPoint,
  type ScenarioEvent,
} from "@/lib/telemetry";

const EARTH_CIRCUMFERENCE_M = 40075016.686;
const DEFAULT_FOV_DEG = 58;

export function blendPose(
  a: PlaybackPoint,
  b: PlaybackPoint,
  fraction: number,
): PlaybackPoint {
  const angle = ((b.course - a.course + 540) % 360) - 180;
  return {
    ...b,
    longitude: a.longitude + (b.longitude - a.longitude) * fraction,
    latitude: a.latitude + (b.latitude - a.latitude) * fraction,
    speed_kmh: a.speed_kmh + (b.speed_kmh - a.speed_kmh) * fraction,
    course: (a.course + angle * fraction + 360) % 360,
  };
}

export function sampleTruth(rows: PlaybackPoint[] | undefined, second: number) {
  if (!rows?.length) return;
  const before = lastPoint(rows, second);
  const after = rows[Math.floor(second / 6) + 1];
  if (!before || !after) return before;
  return {
    ...blendPose(
      before,
      after,
      (second - before.second) / Math.max(0.001, after.second - before.second),
    ),
    second,
    timestamp: new Date(
      Date.parse(before.timestamp) + (second - before.second) * 1000,
    ).toISOString(),
  };
}

function offsetMeters(
  origin: Coordinate,
  bearingDeg: number,
  distanceM: number,
): Coordinate {
  const rad = (bearingDeg * Math.PI) / 180;
  const cosLat = Math.max(0.1, Math.cos((origin[1] * Math.PI) / 180));
  return [
    origin[0] + (Math.sin(rad) * distanceM) / (111195 * cosLat),
    origin[1] + (Math.cos(rad) * distanceM) / 111195,
  ];
}

export function altitudeToZoom(
  map: MapLibreMap,
  altitudeMeters: number,
  pitchDeg: number,
  latDeg: number,
  fovDeg = DEFAULT_FOV_DEG,
): number {
  const h = Math.max(240, map.getContainer().clientHeight || 800);
  const dPx = h / 2 / Math.tan(((fovDeg / 2) * Math.PI) / 180);
  const cosPitch = Math.max(0.16, Math.cos((pitchDeg * Math.PI) / 180));
  const dMeters = Math.max(10, altitudeMeters) / cosPitch;
  const cosLat = Math.max(0.1, Math.cos((latDeg * Math.PI) / 180));
  const zoom = Math.log2(
    (EARTH_CIRCUMFERENCE_M * cosLat * dPx) / (512 * dMeters),
  );
  return Math.min(20.5, Math.max(11, zoom));
}

export function zoomToAltitude(
  map: MapLibreMap,
  zoom: number,
  pitchDeg: number,
  latDeg: number,
  fovDeg = DEFAULT_FOV_DEG,
): number {
  const h = Math.max(240, map.getContainer().clientHeight || 800);
  const dPx = h / 2 / Math.tan(((fovDeg / 2) * Math.PI) / 180);
  const cosPitch = Math.max(0.16, Math.cos((pitchDeg * Math.PI) / 180));
  const cosLat = Math.max(0.1, Math.cos((latDeg * Math.PI) / 180));
  const mpp = (EARTH_CIRCUMFERENCE_M * cosLat) / (512 * Math.pow(2, zoom));
  return mpp * dPx * cosPitch;
}

export type DroneChaseState = {
  initialized: boolean;
  bearing: number;
  pitch: number;
  altitude: number;
  centerLon: number;
  centerLat: number;
};

export function createDroneChaseState(): DroneChaseState {
  return {
    initialized: false,
    bearing: 0,
    pitch: 60,
    altitude: 48,
    centerLon: 73.4398,
    centerLat: 61.2523,
  };
}

/**
 * Tesla FSD Virtual Drone Chase Camera:
 * - Pitch 58-62 deg, altitude 38-62 m behind the bus
 * - Spring-smoothed bearing along the shortest angular arc
 * - Forward look-ahead frames the selected bus in the lower third of the screen
 */
export function followCamera(
  map: MapLibreMap,
  pose: {
    lon: number;
    lat: number;
    headingDeg: number;
    speedKmh: number;
  },
  state: DroneChaseState,
  dtSeconds: number,
): DroneChaseState {
  const dt = Math.min(0.12, Math.max(0.004, dtSeconds));
  const speedRatio = Math.min(1, Math.max(0, pose.speedKmh / 55));

  const targetPitch = 58.5 + speedRatio * 3.5; // 58.5..62 deg
  const targetAlt = 40 + speedRatio * 20; // 40..60 m
  const lookAheadM = 20 + speedRatio * 18; // Bus framed cleanly in lower third

  if (!state.initialized) {
    const ahead = offsetMeters([pose.lon, pose.lat], pose.headingDeg, lookAheadM);
    state.initialized = true;
    state.bearing = pose.headingDeg;
    state.pitch = targetPitch;
    state.altitude = targetAlt;
    state.centerLon = ahead[0];
    state.centerLat = ahead[1];
  } else {
    // Shortest-arc exponential bearing smoothing
    const deltaAngle = ((pose.headingDeg - state.bearing + 540) % 360) - 180;
    const bearingAlpha = 1 - Math.exp(-dt * 4.2);
    state.bearing = (state.bearing + deltaAngle * bearingAlpha + 360) % 360;

    const scalarAlpha = 1 - Math.exp(-dt * 3.2);
    state.pitch += (targetPitch - state.pitch) * scalarAlpha;
    state.altitude += (targetAlt - state.altitude) * scalarAlpha;

    const ahead = offsetMeters([pose.lon, pose.lat], state.bearing, lookAheadM);
    const posAlpha = 1 - Math.exp(-dt * 8.5);
    state.centerLon += (ahead[0] - state.centerLon) * posAlpha;
    state.centerLat += (ahead[1] - state.centerLat) * posAlpha;
  }

  const zoom = altitudeToZoom(
    map,
    state.altitude,
    state.pitch,
    state.centerLat,
  );

  map.jumpTo({
    center: [state.centerLon, state.centerLat],
    zoom,
    pitch: state.pitch,
    bearing: state.bearing,
  });

  return state;
}

export function addGpsLayers(map: MapLibreMap) {
  if (!map.getSource("diagnostics")) {
    map.addSource("diagnostics", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("gps-tether")) {
    map.addLayer({
      id: "gps-tether",
      type: "line",
      source: "diagnostics",
      filter: ["==", ["get", "kind"], "tether"],
      paint: {
        "line-color": "#a855f7",
        "line-width": 2,
        "line-dasharray": [2, 2],
      },
    });
  }
  if (!map.getLayer("gps-bias-trace")) {
    map.addLayer({
      id: "gps-bias-trace",
      type: "line",
      source: "diagnostics",
      filter: ["==", ["get", "kind"], "bias"],
      paint: {
        "line-color": "#9333ea",
        "line-width": 2.5,
        "line-opacity": 0.72,
      },
    });
  }
  if (!map.getLayer("gps-observations")) {
    map.addLayer({
      id: "gps-observations",
      type: "circle",
      source: "diagnostics",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": [
          "case",
          ["==", ["get", "kind"], "outlier"],
          7,
          ["==", ["get", "kind"], "truth"],
          6,
          4,
        ],
        "circle-color": [
          "case",
          ["==", ["get", "kind"], "truth"],
          "#10b981",
          "#fbf4ff",
        ],
        "circle-opacity": ["get", "alpha"],
        "circle-stroke-color": [
          "case",
          ["==", ["get", "kind"], "truth"],
          "#d1fae5",
          "#9333ea",
        ],
        "circle-stroke-opacity": ["get", "alpha"],
        "circle-stroke-width": 2,
      },
    });
  }
  if (!map.getLayer("gps-text")) {
    map.addLayer({
      id: "gps-text",
      type: "symbol",
      source: "diagnostics",
      filter: ["==", ["get", "kind"], "outlier"],
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Regular"],
        "text-size": 12.5,
        "text-anchor": "left",
        "text-offset": [0.7, 0],
      },
      paint: {
        "text-color": "#9333ea",
        "text-halo-color": "#fbf4ff",
        "text-halo-width": 2.2,
      },
    });
  }
}

export function diagnostics(
  rows: PlaybackPoint[],
  truthRows: PlaybackPoint[] | undefined,
  cursor: number,
  reliable: PlaybackPoint | undefined,
  suspect: Set<string>,
  configured: ScenarioEvent[],
): FeatureCollection {
  const features: FeatureCollection["features"] = [];
  const truth = sampleTruth(truthRows, cursor);
  if (truth)
    features.push({
      type: "Feature",
      properties: { kind: "truth", alpha: 1 },
      geometry: { type: "Point", coordinates: coordinate(truth) },
    });
  const visible = observedEvent(rows, cursor)
    .filter((p) => cursor - (p.receivedSecond ?? p.second) <= 90)
    .slice(-14);
  const outliers = visible.filter(
    (p) =>
      suspect.has(p.timestamp) ||
      configured.some(
        (event) =>
          (event.kind === "outlier" &&
            p.second >= event.second &&
            p.second < event.second + 6) ||
          (event.kind === "gps_spoof" &&
            p.second >= event.second &&
            p.second < event.second + event.duration),
      ),
  );
  const standout = outliers.at(-1);
  for (const segment of trackSegments(
    visible.filter(
      (point) =>
        !outliers.includes(point) &&
        configured.some(
          (event) => event.kind === "gps_bias" && isActive(event, point.second),
        ),
    ),
  )) {
    features.push({
      type: "Feature",
      properties: { kind: "bias" },
      geometry: { type: "LineString", coordinates: segment },
    });
  }
  for (const p of visible) {
    if (outliers.includes(p) && p !== standout) continue;
    const outlier = p === standout;
    const reference = outlier
      ? (sampleTruth(truthRows, p.second) ?? reliable)
      : undefined;
    const amount = reference
      ? Math.round(meters(coordinate(reference), coordinate(p)))
      : null;
    if (reference)
      features.push({
        type: "Feature",
        properties: { kind: "tether" },
        geometry: {
          type: "LineString",
          coordinates: [coordinate(reference), coordinate(p)],
        },
      });
    const age = cursor - (p.receivedSecond ?? p.second);
    const alpha = outlier
      ? Math.max(0.45, 1 - age / 120)
      : Math.max(0.15, 1 - age / 95);
    features.push({
      type: "Feature",
      properties: {
        kind: outlier ? "outlier" : "raw",
        alpha,
        label: outlier
          ? "Выброс GPS" + (amount !== null ? " · " + amount + " м" : "")
          : "",
      },
      geometry: { type: "Point", coordinates: coordinate(p) },
    });
  }
  return { type: "FeatureCollection", features };
}
