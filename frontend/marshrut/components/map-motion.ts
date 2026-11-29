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
} from "../lib/telemetry.ts";
import { currentDeparture, MAX_INTERP_GAP_S, sampleBracket, SIM_FLAG_OUTLIER, upperBound } from "../lib/sim-adapter.ts";
import type { SimBusTrip } from "../lib/sim-types.ts";

const METERS_PER_DEG_LAT = 111_195;
const DEFAULT_ORIGIN: Coordinate = [73.4398, 61.2523];
const EARTH_CIRCUMFERENCE_M = 40075016.686;
const DEFAULT_FOV_DEG = 58;
export const RIGHT_HAND_LANE_OFFSET_M = 4.35;
export const MIN_BUS_HEADWAY_M = 17.5;

type XZ = { x: number; z: number };
type Curve = { points: XZ[]; derivatives: XZ[] };
type Span = { curve: Curve; from: number; to: number };

export type CompiledRoutePath = {
  originLon: number;
  originLat: number;
  cosLat: number;
  coords: Coordinate[];
  x: Float64Array;
  z: Float64Array;
  cumDist: Float64Array;
  segDx: Float64Array;
  segDz: Float64Array;
  segLen: Float64Array;
  spans: (Span | null)[];
  totalLength: number;
};

function clamp(value: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, value));
}
function shortestAngleDiff(from: number, to: number) {
  return (((to - from + 180) % 360 + 360) % 360) - 180;
}
function heading(dx: number, dz: number) {
  return ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
}
function toXZ(lon: number, lat: number, route: Pick<CompiledRoutePath, "originLon" | "originLat" | "cosLat">): XZ {
  return { x: (lon - route.originLon) * METERS_PER_DEG_LAT * route.cosLat,
    z: (route.originLat - lat) * METERS_PER_DEG_LAT };
}
function toLngLat(point: XZ, route: Pick<CompiledRoutePath, "originLon" | "originLat" | "cosLat">): Coordinate {
  return [route.originLon + point.x / (METERS_PER_DEG_LAT * route.cosLat),
    route.originLat - point.z / METERS_PER_DEG_LAT];
}
function mixXZ(a: XZ, b: XZ, t: number): XZ {
  return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
}
function bezier(points: XZ[], t: number): XZ {
  const u = 1 - t;
  const coefficients = points.length === 6
    ? [u ** 5, 5 * t * u ** 4, 10 * t ** 2 * u ** 3, 10 * t ** 3 * u ** 2, 5 * t ** 4 * u, t ** 5]
    : [u ** 4, 4 * t * u ** 3, 6 * t ** 2 * u ** 2, 4 * t ** 3 * u, t ** 4];
  let x = 0, z = 0;
  for (let i = 0; i < points.length; i++) {
    x += coefficients[i] * points[i].x;
    z += coefficients[i] * points[i].z;
  }
  return { x, z };
}

export function compileRoutePath(rawCoords: Coordinate[], origin: Coordinate = DEFAULT_ORIGIN): CompiledRoutePath | null {
  const frame = { originLon: origin[0], originLat: origin[1], cosLat: Math.cos(origin[1] * Math.PI / 180) };
  const points: XZ[] = [];
  for (const coord of rawCoords) {
    const p = toXZ(...coord, frame);
    const last = points.at(-1);
    if (!last || Math.hypot(p.x - last.x, p.z - last.z) > 0.75) points.push(p);
  }
  if (points.length < 2) return null;
  const vertices = [points[0]];
  const spans: (Span | null)[] = [];

  function append(point: XZ, span: Span | null = null) {
    const from = vertices.at(-1)!;
    if (Math.hypot(point.x - from.x, point.z - from.z) < 0.01) return;
    vertices.push(point);
    spans.push(span);
  }

  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const before = Math.hypot(b.x - a.x, b.z - a.z);
    const after = Math.hypot(c.x - b.x, c.z - b.z);
    const dot = ((b.x - a.x) * (c.x - b.x) + (b.z - a.z) * (c.z - b.z)) / (before * after);
    if (dot > 0.99995 || dot < -0.995) {
      append(b);
      continue;
    }
    // The first and last three control points are collinear with the road.
    // Curvature therefore goes to zero at both joins.
    const cut = Math.min(before * 0.42, after * 0.42, 12);
    const entry = (f: number) => mixXZ(b, a, (cut * f) / before);
    const exit = (f: number) => mixXZ(b, c, (cut * f) / after);
    const control = [entry(1), entry(0.62), entry(0.26), exit(0.26), exit(0.62), exit(1)];
    const curve = {
      points: control,
      derivatives: control.slice(1).map((p, j) => ({ x: p.x - control[j].x, z: p.z - control[j].z })),
    };
    append(control[0]);
    const steps = Math.max(5, Math.ceil(cut * 2));
    for (let j = 1; j <= steps; j++) {
      append(bezier(control, j / steps), { curve, from: (j - 1) / steps, to: j / steps });
    }
  }
  append(points.at(-1)!);

  const n = vertices.length;
  const x = Float64Array.from(vertices, (v) => v.x);
  const z = Float64Array.from(vertices, (v) => v.z);
  const cumDist = new Float64Array(n);
  const segDx = new Float64Array(n - 1);
  const segDz = new Float64Array(n - 1);
  const segLen = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    segDx[i] = x[i + 1] - x[i];
    segDz[i] = z[i + 1] - z[i];
    segLen[i] = Math.hypot(segDx[i], segDz[i]);
    cumDist[i + 1] = cumDist[i] + segLen[i];
  }
  return { ...frame, coords: vertices.map((p) => toLngLat(p, frame)), x, z, cumDist, segDx, segDz, segLen,
    spans, totalLength: cumDist[n - 1] };
}

function routeFrame(route: CompiledRoutePath, s: number) {
  s = clamp(s, 0, route.totalLength);
  const index = Math.min(upperBound(route.cumDist, s) - 1, route.segLen.length - 1);
  const fraction = (s - route.cumDist[index]) / route.segLen[index];
  const span = route.spans[index];
  const u = span ? span.from + fraction * (span.to - span.from) : fraction;
  const point = span ? bezier(span.curve.points, u) : {
    x: route.x[index] + route.segDx[index] * fraction,
    z: route.z[index] + route.segDz[index] * fraction,
  };
  const tangent = span ? bezier(span.curve.derivatives, u) : { x: route.segDx[index], z: route.segDz[index] };
  return { s, point, tangent, index };
}

export function sampleRouteAtArcLength(route: CompiledRoutePath, s: number, laneOffsetM = 0) {
  const frame = routeFrame(route, s);
  const left = Math.max(0, frame.s - 3.2);
  const right = Math.min(route.totalLength, frame.s + 3.2);
  let { x: dx, z: dz } = frame.tangent;
  if (route.spans[frame.index] || left < route.cumDist[frame.index] || right > route.cumDist[frame.index + 1]) {
    // A 6.4 m axle span keeps the body yaw smooth when the route enters a tight turn.
    const back = routeFrame(route, left).point;
    const ahead = routeFrame(route, right).point;
    dx = ahead.x - back.x;
    dz = ahead.z - back.z;
  }
  const length = Math.hypot(dx, dz) || 1;
  const point = frame.point;
  point.x -= (dz / length) * laneOffsetM;
  point.z += (dx / length) * laneOffsetM;
  const [lon, lat] = toLngLat(point, route);
  return { lon, lat, x: point.x, z: point.z, headingDeg: heading(dx, dz), s: frame.s };
}

export function projectOntoRoute(route: CompiledRoutePath, lon: number, lat: number, course: number | null, hint?: number) {
  const p = toXZ(lon, lat, route);
  const angle = (course ?? 0) * Math.PI / 180;
  const vx = Math.sin(angle), vz = -Math.cos(angle);
  let score = Infinity;
  let distanceM = Infinity, s = 0;
  for (let i = 0; i < route.segLen.length; i++) {
    const dx = route.segDx[i], dz = route.segDz[i], length = route.segLen[i];
    const ux = p.x - route.x[i], uz = p.z - route.z[i];
    const t = clamp((ux * dx + uz * dz) / (length * length), 0, 1);
    const x = ux - dx * t, z = uz - dz * t;
    const d2 = x * x + z * z;
    if (d2 > (score + 1) ** 2) continue;
    const d = Math.sqrt(d2);
    const candidate = route.cumDist[i] + t * length;
    const directional = course === null ? 0 : 5 * (1 - (vx * dx + vz * dz) / length);
    const jump = hint === undefined ? 0 : Math.max(0, hint - candidate - 25, candidate - hint - 220);
    const total = d + directional + Math.min(jump * 0.28, 500);
    if (total < score) {
      score = total;
      s = candidate;
      distanceM = d;
    }
  }
  return { s, distanceM, headingDeg: sampleRouteAtArcLength(route, s).headingDeg };
}

export function extractForwardPath(route: CompiledRoutePath, s: number, length = 45, step = 2.25, lane = RIGHT_HAND_LANE_OFFSET_M) {
  const end = Math.min(s + length, route.totalLength);
  if (end - s < 2) return [];
  const count = Math.ceil((end - s) / step);
  return Array.from({ length: count + 1 }, (_, i): Coordinate => {
    const p = sampleRouteAtArcLength(route, s + (end - s) * i / count, lane);
    return [p.lon, p.lat];
  });
}

const projected = new WeakMap<SimBusTrip, Map<CompiledRoutePath, ReturnType<typeof projectOntoRoute>[]>>();
function projectedSamples(bus: SimBusTrip, route: CompiledRoutePath) {
  let byRoute = projected.get(bus);
  if (!byRoute) projected.set(bus, byRoute = new Map());
  const cached = byRoute.get(route);
  if (cached) return cached;
  let last: ReturnType<typeof projectOntoRoute> | undefined;
  let lastMeasured = -Infinity;
  let lastReceived = -Infinity;
  const order = bus.mx.map((_, i) => i).sort((a, b) => bus.mx[a] - bus.mx[b]);
  const values: ReturnType<typeof projectOntoRoute>[] = [];
  for (const i of order) {
    const gap = bus.mx[i] - lastMeasured;
    const previous = last && gap <= MAX_INTERP_GAP_S && lastReceived <= bus.rx[i] ? last : undefined;
    const point = projectOntoRoute(route, bus.lon[i], bus.lat[i], bus.hdg[i], previous?.s);
    if (previous && point.distanceM < 14 && point.s < previous.s && previous.s - point.s < 50) point.s = previous.s;
    values[i] = point;
    if (point.distanceM <= 14 && !(bus.flg[i] & SIM_FLAG_OUTLIER)) {
      last = point;
      lastMeasured = bus.mx[i];
      lastReceived = bus.rx[i];
    }
  }
  byRoute.set(route, values);
  return values;
}

// Integrate a nonnegative speed curve with the measured endpoint speeds and exact observed distance.
export function distanceAtTime(distance: number, seconds: number, v0: number, v1: number, elapsed: number) {
  if (distance <= 0 || elapsed <= 0) return 0;
  if (elapsed >= seconds) return distance;
  const ramp = Math.min(seconds / 3, distance / Math.max(0.001, v0 + v1));
  const cruise = (distance - (v0 + v1) * ramp / 2) / (seconds - ramp);
  if (elapsed < ramp) return elapsed * (v0 + (cruise - v0) * elapsed / (2 * ramp));
  const right = seconds - elapsed;
  if (right < ramp) return distance - right * (v1 + (cruise - v1) * right / (2 * ramp));
  return (v0 + cruise) * ramp / 2 + cruise * (elapsed - ramp);
}

export type SmoothBusPose = {
  lon: number; lat: number; speedKmh: number; headingDeg: number;
  quality: "observed" | "estimated"; routeS: number | null;
  routePath: CompiledRoutePath | null; laneOffset: number;
  outside: boolean; braking: boolean;
};

function offsetMeters(origin: Coordinate, bearing: number, meters: number): Coordinate {
  const angle = bearing * Math.PI / 180;
  return [origin[0] + meters * Math.sin(angle) / (Math.cos(origin[1] * Math.PI / 180) * METERS_PER_DEG_LAT),
    origin[1] + meters * Math.cos(angle) / METERS_PER_DEG_LAT];
}

export function sampleSmoothSimBusPose(
  bus: SimBusTrip, second: number, availableAt: number, route?: CompiledRoutePath,
  laneOffset = RIGHT_HAND_LANE_OFFSET_M, alternatives: CompiledRoutePath[] = [],
): SmoothBusPose | null {
  const bracket = sampleBracket(bus, second, availableAt);
  if (!bracket) return null;
  const { left, right } = bracket;
  if ((bus.flg[left] & SIM_FLAG_OUTLIER) || second - bus.mx[left] > MAX_INTERP_GAP_S || second > bus.end_s + 8 ||
      (right === null && availableAt - bus.mx[left] > MAX_INTERP_GAP_S)) return null;
  const a: Coordinate = [bus.lon[left], bus.lat[left]];
  const b: Coordinate = right === null ? a : [bus.lon[right], bus.lat[right]];
  const gap = right === null ? 0 : bus.mx[right] - bus.mx[left];
  const distance = meters(a, b);
  const elapsed = second - bus.mx[left];
  if (elapsed > 0 && right !== null && ((bus.flg[right] & SIM_FLAG_OUTLIER) || distance > 44 * gap + 12)) return null;
  function fit(path: CompiledRoutePath, tolerance: number) {
    const values = projectedSamples(bus, path);
    const first = values[left], last = right === null ? first : values[right];
    return Math.max(first.distanceM, last.distanceM) <= tolerance && last.s >= first.s &&
      last.s - first.s <= distance * 2.2 + 12 ? { path, first, last } : undefined;
  }
  const plan = route && fit(route, 14);
  const detour = plan || alternatives.map((path) => fit(path, 11)).find(Boolean);
  const p = detour?.first;
  const q = detour?.last;
  if (!plan && detour) laneOffset = 2.15;
  const speedA = bus.spd[left];
  const speedB = right === null ? speedA : bus.spd[right];
  const course = bus.hdg[left] ?? p?.headingDeg ?? 0;
  const nextCourse = right === null ? course : bus.hdg[right] ?? course;
  const t = gap > 0 ? clamp(elapsed / gap, 0, 1) : 0;
  const speedKmh = speedA + (speedB - speedA) * t;
  const outside = Boolean(bus.outside[left]);
  const braking = gap > 0 && (speedA - speedB) / gap >= 1.05;

  if (p && q && detour) {
    const s = p.s + distanceAtTime(q.s - p.s, gap, speedA / 3.6, speedB / 3.6, elapsed);
    const pose = sampleRouteAtArcLength(detour.path, s, laneOffset);
    return { ...pose, speedKmh, quality: p.distanceM > 0.1 || laneOffset !== 0 || elapsed > 0 ? "estimated" : "observed",
      routeS: s, routePath: detour.path, laneOffset, outside, braking };
  }
  const fraction = distance > 0 ? distanceAtTime(distance, gap, speedA / 3.6, speedB / 3.6, elapsed) / distance : t;
  const headingDeg = (course + shortestAngleDiff(course, nextCourse) * fraction + 360) % 360;
  const lon = a[0] + (b[0] - a[0]) * fraction;
  const lat = a[1] + (b[1] - a[1]) * fraction;
  return { lon, lat, headingDeg, speedKmh, routeS: null, routePath: null, laneOffset: 0, outside, braking,
    quality: elapsed > 0 && right !== null ? "estimated" : "observed" };
}

export function turnSignal(pose: SmoothBusPose, second: number): -1 | 0 | 1 {
  if (!pose.routePath || pose.routeS === null || pose.speedKmh < 5 || Math.floor(second * 2) % 2 !== 0) return 0;
  const ahead = sampleRouteAtArcLength(pose.routePath, pose.routeS + 15);
  const turn = shortestAngleDiff(pose.headingDeg, ahead.headingDeg);
  return turn > 23 ? 1 : turn < -23 ? -1 : 0;
}

export type HeadwayAdjustableBus = {
  id: string; lon: number; lat: number; headingDeg: number; speedKmh: number;
  routeS: number | null; routePath: CompiledRoutePath | null; laneOffset: number;
  tripId: string; departure: number; hidden?: boolean;
};

type PlacedBus = { x: number; z: number; fx: number; fz: number; ride: HeadwayAdjustableBus };
type HeadwayState = { tripId: string; path: CompiledRoutePath; s: number; desired: number };
export type BusMotionCache = Map<string, HeadwayState>;
const roadFrame = { originLon: DEFAULT_ORIGIN[0], originLat: DEFAULT_ORIGIN[1], cosLat: Math.cos(DEFAULT_ORIGIN[1] * Math.PI / 180) };

function footprint(ride: HeadwayAdjustableBus): PlacedBus {
  const p = toXZ(ride.lon, ride.lat, roadFrame);
  const angle = ride.headingDeg * Math.PI / 180;
  return { ...p, fx: Math.sin(angle), fz: -Math.cos(angle), ride };
}

function overlaps(a: PlacedBus, b: PlacedBus) {
  const dx = b.x - a.x, dz = b.z - a.z;
  if (Math.abs(dx) > 13 || Math.abs(dz) > 13) return false;
  const alignment = Math.abs(a.fx * b.fx + a.fz * b.fz);
  const cross = Math.abs(a.fx * b.fz - a.fz * b.fx);
  const halfLength = 6.1, halfWidth = 1.55;
  const longitudinal = halfLength * (1 + alignment) + halfWidth * cross;
  const lateral = halfWidth * (1 + alignment) + halfLength * cross;
  return Math.abs(dx * a.fx + dz * a.fz) < longitudinal &&
    Math.abs(dx * b.fx + dz * b.fz) < longitudinal &&
    Math.abs(dx * a.fz - dz * a.fx) < lateral &&
    Math.abs(dx * b.fz - dz * b.fx) < lateral;
}

export function resolveBusHeadwaySpacing(buses: HeadwayAdjustableBus[], modelDelta: number, memory: BusMotionCache) {
  function previous(bus: HeadwayAdjustableBus) {
    const item = memory.get(bus.id);
    return item?.tripId === bus.tripId && item.path === bus.routePath ? item : undefined;
  }
  // An existing queue keeps its order. A newly visible bus enters by its measured progress.
  const order = [...buses].sort((a, b) => a.departure - b.departure || a.id.localeCompare(b.id));
  const groups = new Map<CompiledRoutePath | HeadwayAdjustableBus, HeadwayAdjustableBus[]>();
  for (const bus of order) {
    const key = bus.routePath ?? bus;
    const list = groups.get(key) ?? [];
    list.push(bus);
    groups.set(key, list);
  }
  const placed: PlacedBus[] = [];
  for (const group of groups.values()) {
    if (group.length > 1) group.sort((a, b) =>
      ((previous(b)?.s ?? b.routeS!) - (previous(a)?.s ?? a.routeS!)) || a.departure - b.departure);
    let leader = Infinity;
    for (const bus of group) {
      const path = bus.routePath;
      if (!path || bus.routeS === null) {
        const p = footprint(bus);
        bus.hidden = placed.some((other) => overlaps(p, other));
        if (!bus.hidden) placed.push(p);
        continue;
      }
      const wanted = bus.routeS;
      const old = previous(bus);
      const floor = old?.s ?? Math.max(0, wanted - 30);
      const ceiling = old ? old.s + Math.max(wanted - old.desired, modelDelta * Math.max(2, bus.speedKmh / 3.6)) : wanted;
      let s = Math.min(wanted, leader - MIN_BUS_HEADWAY_M, ceiling);
      if (s < 0 || (old && s < floor - 0.025)) {
        bus.hidden = true;
        continue;
      }
      if (old) s = Math.max(floor, s);
      function at(progress: number) {
        Object.assign(bus, sampleRouteAtArcLength(path!, progress, bus.laneOffset));
        return footprint(bus);
      }
      let pose = at(s);
      if (placed.some((other) => overlaps(pose, other))) {
        if (s <= floor || placed.some((other) => overlaps(at(floor), other))) {
          bus.hidden = true;
          continue;
        }
        let lo = floor, hi = s;
        for (let i = 0; i < 7; i++) {
          const mid = (lo + hi) / 2, candidate = at(mid);
          if (placed.some((other) => overlaps(candidate, other))) hi = mid;
          else lo = mid;
        }
        s = lo;
        pose = at(s);
      }
      if (old && modelDelta > 0) bus.speedKmh = (Math.max(0, s - old.s) / modelDelta) * 3.6;
      bus.routeS = s;
      leader = s;
      placed.push(pose);
      memory.set(bus.id, { tripId: bus.tripId, path, s, desired: wanted });
    }
  }
}

export function classifySimBusTone(bus: SimBusTrip, pose: Pick<SmoothBusPose, "outside">, second: number, availableAt: number, startMs: number) {
  if (pose.outside && currentDeparture(bus, second, availableAt).length) return "deviation";
  const now = startMs + second * 1000;
  const passed = bus.math.stops.filter((stop) => stop.available_s <= availableAt && stop.actual_at &&
    Date.parse(stop.actual_at) <= now).at(-1);
  if (passed?.schedule_status === "late") return "late";
  if (bus.math.stops.some((stop) => Date.parse(stop.planned_at) + 900_000 < now &&
      (stop.available_s > availableAt || !stop.actual_at || Date.parse(stop.actual_at) > now))) return "late";
  return "on_time";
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

type Spring = { value: number; velocity: number };
export function smoothDamp(state: Spring, target: number, seconds: number, dt: number) {
  const omega = 2 / seconds;
  const away = state.value - target;
  const impulse = (state.velocity + omega * away) * dt;
  const decay = Math.exp(-omega * dt);
  state.value = target + (away + impulse) * decay;
  state.velocity = (state.velocity - omega * impulse) * decay;
  return state.value;
}

export function createDroneChaseState() {
  return {
    initialized: false,
    x: { value: 0, velocity: 0 },
    z: { value: 0, velocity: 0 },
    bearing: { value: 0, velocity: 0 },
  };
}

export function followCamera(
  map: MapLibreMap,
  pose: { lon: number; lat: number; headingDeg: number; speedKmh: number },
  state: ReturnType<typeof createDroneChaseState>,
  dt: number,
) {
  const pitch = 66;
  const altitude = 13.8;
  const bus = toXZ(pose.lon, pose.lat, roadFrame);
  if (!state.initialized) {
    state.initialized = true;
    state.x = { value: bus.x, velocity: 0 };
    state.z = { value: bus.z, velocity: 0 };
    state.bearing = { value: pose.headingDeg, velocity: 0 };
  }
  const direction = state.bearing.value + shortestAngleDiff(state.bearing.value, pose.headingDeg);
  const bearing = smoothDamp(state.bearing, direction, 0.40, dt);
  const x = smoothDamp(state.x, bus.x, 0.25, dt);
  const z = smoothDamp(state.z, bus.z, 0.25, dt);
  const [lon, lat] = toLngLat({ x, z }, roadFrame);
  const center = offsetMeters([lon, lat], bearing, 12);
  map.jumpTo({ center, zoom: altitudeToZoom(map, altitude, pitch, center[1]), pitch, bearing });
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
  const truth = truthRows ? lastPoint(truthRows, cursor) : undefined;
  if (truth)
    features.push({
      type: "Feature",
      properties: { kind: "truth", alpha: 1 },
      geometry: { type: "Point", coordinates: coordinate(truth) },
    });
  const visible = observedEvent(rows, cursor)
    .filter((p) => cursor - (p.receivedSecond ?? p.second) <= 90)
    .slice(-14);
  const outliers = visible.filter((point) => suspect.has(point.timestamp));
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
      ? reliable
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
