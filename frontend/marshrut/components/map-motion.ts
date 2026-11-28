import mapboxgl, { type Map as MapboxMap } from "mapbox-gl";
import type { FeatureCollection, Position } from "geojson";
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

export function blendPose(
  a: PlaybackPoint,
  b: PlaybackPoint,
  fraction: number,
) {
  const angle = ((b.course - a.course + 540) % 360) - 180;
  return {
    ...b,
    longitude: a.longitude + (b.longitude - a.longitude) * fraction,
    latitude: a.latitude + (b.latitude - a.latitude) * fraction,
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
      (second - before.second) / (after.second - before.second),
    ),
    second,
    timestamp: new Date(
      Date.parse(before.timestamp) + (second - before.second) * 1000,
    ).toISOString(),
  };
}

function offset(
  origin: Coordinate,
  course: number,
  distance: number,
): Coordinate {
  const bearing = (course * Math.PI) / 180;
  return [
    origin[0] +
      (Math.sin(bearing) * distance) /
        (111195 * Math.cos((origin[1] * Math.PI) / 180)),
    origin[1] + (Math.cos(bearing) * distance) / 111195,
  ];
}
function contains(point: Coordinate, ring: Position[]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i],
      b = ring[j];
    if (
      a[1] > point[1] !== b[1] > point[1] &&
      point[0] < ((b[0] - a[0]) * (point[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}
export function followCamera(
  map: MapboxMap,
  pose: PlaybackPoint,
  previousDistance: number,
) {
  const origin = coordinate(pose);
  let limit = 14;
  for (const distance of [14, 11, 8]) {
    const eye = offset(origin, pose.course, -distance);
    let blocked = false;
    try {
      blocked = map
        .queryRenderedFeatures(map.project(eye), {
          target: { featuresetId: "buildings", importId: "basemap" },
        })
        .some((feature) => {
          const g = feature.geometry;
          const polygons =
            g.type === "Polygon"
              ? [g.coordinates]
              : g.type === "MultiPolygon"
                ? g.coordinates
                : [];
          return polygons.some(
            ([shell, ...holes]) =>
              contains(eye, shell) &&
              !holes.some((hole) => contains(eye, hole)),
          );
        });
    } catch {
      /* Кастомный стиль может не предоставлять границы зданий. */
    }
    limit = distance;
    if (!blocked) break;
  }
  const distance =
    limit < previousDistance ? limit : Math.min(limit, previousDistance + 0.32);
  const camera = map.getFreeCameraOptions();
  const height = 5;
  camera.position = mapboxgl.MercatorCoordinate.fromLngLat(
    offset(origin, pose.course, -distance),
    height,
  );
  camera.lookAtPoint(offset(origin, pose.course, 7), [0, 0, 1], 1);
  map.setFreeCameraOptions(camera);
  return distance;
}

export function addGpsLayers(map: MapboxMap) {
  map.addSource("diagnostics", {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });
  map.addLayer({
    id: "gps-tether",
    type: "line",
    source: "diagnostics",
    filter: ["==", ["get", "kind"], "tether"],
    paint: {
      "line-color": "#8428dd",
      "line-width": 2,
      "line-dasharray": [2, 2],
      "line-emissive-strength": 1,
    },
  });
  map.addLayer({
    id: "gps-bias-trace",
    type: "line",
    source: "diagnostics",
    filter: ["==", ["get", "kind"], "bias"],
    paint: {
      "line-color": "#8127d7",
      "line-width": 2.5,
      "line-opacity": 0.68,
      "line-emissive-strength": 1,
    },
  });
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
        "#086578",
        "#fbf4ff",
      ],
      "circle-opacity": ["get", "alpha"],
      "circle-stroke-color": [
        "case",
        ["==", ["get", "kind"], "truth"],
        "#e9ffff",
        "#8127d7",
      ],
      "circle-stroke-opacity": ["get", "alpha"],
      "circle-stroke-width": 2,
      "circle-emissive-strength": 1,
    },
  });
  map.addLayer({
    id: "gps-text",
    type: "symbol",
    source: "diagnostics",
    filter: ["==", ["get", "kind"], "outlier"],
    layout: {
      "text-field": ["get", "label"],
      "text-size": 13,
      "text-anchor": "left",
      "text-offset": [0.7, 0],
    },
    paint: {
      "text-color": "#6819b2",
      "text-halo-color": "#fbf4ff",
      "text-halo-width": 3,
    },
  });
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
