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
import {
  SIM_FLAG_DELAYED,
  SIM_FLAG_DEVIATION,
  SIM_FLAG_OUTLIER,
  SIM_FLAG_REPEAT,
} from "@/lib/sim-adapter";
import type { SimBusTrip } from "@/lib/sim-types";
import { smoothPolyline } from "./road-infrastructure";

const EARTH_CIRCUMFERENCE_M = 40075016.686;
const DEFAULT_FOV_DEG = 58;
const METERS_PER_DEG_LAT = 111_195;
const DEFAULT_ORIGIN: Coordinate = [73.4398, 61.2523];

const MAX_INTERP_GAP_S = 15;
const ACTIVE_TAIL_S = 45;
const ROUTE_SNAP_THRESHOLD_M = 35;
const ROUTE_BLEND_START_M = 20;
export const RIGHT_HAND_LANE_OFFSET_M = 2.8;
export const MIN_BUS_HEADWAY_M = 17.5;
const SAME_LANE_LATERAL_M = 3.2;
const HARD_SEPARATION_LATERAL_M = 3.0;
const HARD_SEPARATION_DIST_M = 13.5;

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
    origin[0] + (Math.sin(rad) * distanceM) / (METERS_PER_DEG_LAT * cosLat),
    origin[1] + (Math.cos(rad) * distanceM) / METERS_PER_DEG_LAT,
  ];
}

export function applyRightHandLaneOffset(
  lon: number,
  lat: number,
  headingDeg: number,
  offsetM = RIGHT_HAND_LANE_OFFSET_M,
): Coordinate {
  if (Math.abs(offsetM) < 1e-4) return [lon, lat];
  return offsetMeters([lon, lat], headingDeg + 90, offsetM);
}

function shortestAngleDiff(fromDeg: number, toDeg: number): number {
  return ((toDeg - fromDeg + 540) % 360) - 180;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// ============================================================================
// Rounded Route Arc-Length Projection & Smooth Path-Constrained Bus Motion
// ============================================================================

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
  totalLength: number;
};

function lngLatToLocalXZ(
  lon: number,
  lat: number,
  originLon: number,
  originLat: number,
  cosLat: number,
): { x: number; z: number } {
  return {
    x: (lon - originLon) * METERS_PER_DEG_LAT * cosLat,
    z: -(lat - originLat) * METERS_PER_DEG_LAT,
  };
}

function localXZToLngLat(
  x: number,
  z: number,
  originLon: number,
  originLat: number,
  cosLat: number,
): Coordinate {
  return [
    originLon + x / (METERS_PER_DEG_LAT * cosLat),
    originLat - z / METERS_PER_DEG_LAT,
  ];
}

export function compileRoutePath(
  rawCoords: Coordinate[],
  origin: Coordinate = DEFAULT_ORIGIN,
): CompiledRoutePath | null {
  if (rawCoords.length < 2) return null;
  const rounded = smoothPolyline(rawCoords, 2, 0.25);
  if (rounded.length < 2) return null;

  const originLon = origin[0];
  const originLat = origin[1];
  const cosLat = Math.max(0.1, Math.cos((originLat * Math.PI) / 180));

  // Filter near-duplicate consecutive vertices to keep tangents well-conditioned
  const coords: Coordinate[] = [rounded[0]];
  const xs: number[] = [];
  const zs: number[] = [];
  const p0 = lngLatToLocalXZ(
    rounded[0][0],
    rounded[0][1],
    originLon,
    originLat,
    cosLat,
  );
  xs.push(p0.x);
  zs.push(p0.z);

  for (let i = 1; i < rounded.length; i++) {
    const p = lngLatToLocalXZ(
      rounded[i][0],
      rounded[i][1],
      originLon,
      originLat,
      cosLat,
    );
    const prevX = xs[xs.length - 1];
    const prevZ = zs[zs.length - 1];
    if (Math.hypot(p.x - prevX, p.z - prevZ) >= 0.35 || i === rounded.length - 1) {
      coords.push(rounded[i]);
      xs.push(p.x);
      zs.push(p.z);
    }
  }

  const n = coords.length;
  if (n < 2) return null;

  const x = Float64Array.from(xs);
  const z = Float64Array.from(zs);
  const cumDist = new Float64Array(n);
  const segDx = new Float64Array(n - 1);
  const segDz = new Float64Array(n - 1);
  const segLen = new Float64Array(n - 1);

  let total = 0;
  cumDist[0] = 0;
  for (let i = 0; i < n - 1; i++) {
    const dx = x[i + 1] - x[i];
    const dz = z[i + 1] - z[i];
    const len = Math.hypot(dx, dz);
    segDx[i] = dx;
    segDz[i] = dz;
    segLen[i] = len;
    total += len;
    cumDist[i + 1] = total;
  }

  if (total < 1) return null;

  return {
    originLon,
    originLat,
    cosLat,
    coords,
    x,
    z,
    cumDist,
    segDx,
    segDz,
    segLen,
    totalLength: total,
  };
}

function upperBoundF64(arr: Float64Array, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sampleRawXZAtArcLength(
  route: CompiledRoutePath,
  s: number,
): { x: number; z: number } {
  const clamped = clamp(s, 0, route.totalLength);
  const n = route.x.length;
  if (clamped <= 0) return { x: route.x[0], z: route.z[0] };
  if (clamped >= route.totalLength) {
    return { x: route.x[n - 1], z: route.z[n - 1] };
  }
  const idx = clamp(upperBoundF64(route.cumDist, clamped) - 1, 0, n - 2);
  const len = route.segLen[idx];
  const frac = len > 1e-6 ? (clamped - route.cumDist[idx]) / len : 0;
  return {
    x: route.x[idx] + route.segDx[idx] * frac,
    z: route.z[idx] + route.segDz[idx] * frac,
  };
}

export function sampleRouteAtArcLength(
  route: CompiledRoutePath,
  s: number,
  laneOffsetM = 0,
): {
  lon: number;
  lat: number;
  x: number;
  z: number;
  headingDeg: number;
  s: number;
} {
  const clamped = clamp(s, 0, route.totalLength);
  const center = sampleRawXZAtArcLength(route, clamped);

  // Sample tangent across a 6m wheelbase window for realistic, silky corner turning
  const sBack = Math.max(0, clamped - 3.2);
  const sAhead = Math.min(route.totalLength, clamped + 3.2);
  const pBack = sampleRawXZAtArcLength(route, sBack);
  const pAhead = sampleRawXZAtArcLength(route, sAhead);

  let dx = pAhead.x - pBack.x;
  let dz = pAhead.z - pBack.z;
  const dLen = Math.hypot(dx, dz);
  if (dLen > 1e-5) {
    dx /= dLen;
    dz /= dLen;
  } else {
    dx = 0;
    dz = -1;
  }

  // Heading in compass degrees: +X=East (90°), -Z=North (0°)
  const headingDeg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;

  // Right-hand unit vector in (X=East, Z=South): perpendicular clockwise = (-dz, dx)
  const rx = -dz;
  const rz = dx;
  const x = center.x + rx * laneOffsetM;
  const z = center.z + rz * laneOffsetM;
  const [lon, lat] = localXZToLngLat(
    x,
    z,
    route.originLon,
    route.originLat,
    route.cosLat,
  );

  return { lon, lat, x, z, headingDeg, s: clamped };
}

export function projectOntoRoute(
  route: CompiledRoutePath,
  lon: number,
  lat: number,
  headingDeg: number,
  hintS?: number | null,
): {
  s: number;
  distanceM: number;
  headingDeg: number;
  lon: number;
  lat: number;
} {
  const p = lngLatToLocalXZ(
    lon,
    lat,
    route.originLon,
    route.originLat,
    route.cosLat,
  );
  const rad = (headingDeg * Math.PI) / 180;
  const hdx = Math.sin(rad);
  const hdz = -Math.cos(rad);

  const segCount = route.segLen.length;
  let bestScore = Infinity;
  let bestDist = Infinity;
  let bestS = 0;

  for (let i = 0; i < segCount; i++) {
    const len = route.segLen[i];
    if (len < 1e-5) continue;
    const dx = route.segDx[i];
    const dz = route.segDz[i];
    const ax = route.x[i];
    const az = route.z[i];
    const t = clamp(((p.x - ax) * dx + (p.z - az) * dz) / (len * len), 0, 1);
    const projX = ax + dx * t;
    const projZ = az + dz * t;
    const dist = Math.hypot(p.x - projX, p.z - projZ);
    const candS = route.cumDist[i] + t * len;

    // Direction alignment penalty avoids snapping to opposite lane on out-and-back corridors
    const dot = (dx * hdx + dz * hdz) / len;
    const dirPenalty = dot < 0 ? 45 * (1 - dot) : (1 - dot) * 8;

    // Continuity bonus keeps arc-length progression monotonic along looping/overlapping routes
    let hintPenalty = 0;
    if (hintS !== undefined && hintS !== null) {
      const ds = candS - hintS;
      if (ds < -25) {
        hintPenalty = Math.min(120, Math.abs(ds) * 0.35);
      } else if (ds > 260) {
        hintPenalty = Math.min(120, (ds - 260) * 0.25);
      }
    }

    const score = dist + dirPenalty + hintPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestDist = dist;
      bestS = candS;
    }
  }

  const sampled = sampleRouteAtArcLength(route, bestS, 0);
  return {
    s: bestS,
    distanceM: bestDist,
    headingDeg: sampled.headingDeg,
    lon: sampled.lon,
    lat: sampled.lat,
  };
}

/**
 * Extracts the upcoming 45m lane-aligned curve ahead of a bus along its rounded route
 * for the Tesla-style 3rd-person forward path ribbon.
 */
export function extractForwardPath(
  route: CompiledRoutePath,
  startS: number,
  lengthM = 45,
  stepM = 2.25,
  laneOffsetM = RIGHT_HAND_LANE_OFFSET_M,
): Coordinate[] {
  const s0 = clamp(startS, 0, route.totalLength);
  const s1 = clamp(s0 + lengthM, 0, route.totalLength);
  const span = s1 - s0;
  if (span < 2.5) return [];

  const steps = Math.max(4, Math.ceil(span / Math.max(1.0, stepM)));
  const out: Coordinate[] = new Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    const s = s0 + (span * i) / steps;
    const pt = sampleRouteAtArcLength(route, s, laneOffsetM);
    out[i] = [pt.lon, pt.lat];
  }
  return out;
}

/**
 * Fallback forward path when a bus is genuinely deviating off its planned route:
 * projects upcoming observed detour points (or heading ray) up to `lengthM` ahead.
 */
export function extractOffRouteForwardPath(
  lon: number,
  lat: number,
  headingDeg: number,
  lengthM = 45,
  steps = 12,
  startOffsetM = 5.5,
): Coordinate[] {
  const out: Coordinate[] = new Array(steps + 1);
  for (let i = 0; i <= steps; i++) {
    out[i] = offsetMeters(
      [lon, lat],
      headingDeg,
      startOffsetM + (lengthM * i) / steps,
    );
  }
  return out;
}

type BusChronoIndex = {
  uMx: number[];
  uRx: number[];
  uOrigIdx: number[];
  lastRx: number;
};

const busChronoCache = new WeakMap<SimBusTrip, BusChronoIndex>();

function getBusChronoIndex(bus: SimBusTrip): BusChronoIndex {
  const cached = busChronoCache.get(bus);
  if (cached) return cached;

  const n = bus.rx.length;
  const byMx = new Map<number, { mx: number; rx: number; origIdx: number }>();
  let lastRx = n > 0 ? bus.rx[n - 1] : 0;

  for (let i = 0; i < n; i++) {
    const rx = bus.rx[i];
    if (rx > lastRx) lastRx = rx;
    if ((bus.flg[i] ?? 0) & SIM_FLAG_REPEAT) continue;
    const mx = bus.mx[i];
    const existing = byMx.get(mx);
    if (!existing || rx < existing.rx) {
      byMx.set(mx, { mx, rx, origIdx: i });
    }
  }

  const entries = Array.from(byMx.values()).sort((a, b) => a.mx - b.mx);
  const index: BusChronoIndex = {
    uMx: entries.map((e) => e.mx),
    uRx: entries.map((e) => e.rx),
    uOrigIdx: entries.map((e) => e.origIdx),
    lastRx,
  };
  busChronoCache.set(bus, index);
  return index;
}

function upperBoundNum(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export type BusMotionMemory = {
  lastS: number | null;
  smoothHeadingDeg: number;
  holdBackM: number;
  lastSimTime: number;
};

export type BusMotionCache = Map<string, BusMotionMemory>;

export type SmoothBusPose = {
  lon: number;
  lat: number;
  speedKmh: number;
  headingDeg: number;
  flags: number;
  quality: "observed" | "estimated" | "unknown";
  active: boolean;
  onRoute: boolean;
  routeS: number | null;
  distanceToRouteM: number;
  routePath: CompiledRoutePath | null;
};

/**
 * Path-constrained arc-length interpolation along rounded route polylines:
 * - Within 35m of planned route: projects A & B onto rounded curve arc-length s(t) so buses
 *   glide cleanly around curves with damped tangent heading (zero corner-cutting!).
 * - Beyond 35m (genuine detour / GPS outlier): follows actual telemetry faithfully!
 * - Applies Russian right-hand lane offset (+2.2m to the right of travel direction).
 */
export function sampleSmoothSimBusPose(
  bus: SimBusTrip,
  second: number,
  route: CompiledRoutePath | undefined,
  dtSeconds: number,
  cache: BusMotionCache,
  laneOffsetM = RIGHT_HAND_LANE_OFFSET_M,
): SmoothBusPose | null {
  if (!bus.rx.length) return null;
  const index = getBusChronoIndex(bus);
  const { uMx, uRx, uOrigIdx, lastRx } = index;
  if (!uMx.length) return null;

  let k = upperBoundNum(uMx, second) - 1;
  while (k >= 0 && uRx[k] > second) {
    k--;
  }
  if (k < 0) return null;

  const active = second <= lastRx + ACTIVE_TAIL_S;
  if (!active) return null;

  const a = uOrigIdx[k];
  const mxA = bus.mx[a];
  const rxA = bus.rx[a];
  const flgA = bus.flg[a] ?? 0;
  const hdgA = ((bus.hdg[a] % 360) + 360) % 360;

  let mem = cache.get(bus.vehicle_id);
  const scrubbed = !mem || Math.abs(second - mem.lastSimTime) > 3.5;
  if (!mem) {
    mem = {
      lastS: null,
      smoothHeadingDeg: hdgA,
      holdBackM: 0,
      lastSimTime: second,
    };
    cache.set(bus.vehicle_id, mem);
  } else if (scrubbed) {
    mem.lastS = null;
    mem.holdBackM = 0;
  }

  let rawLon = bus.lon[a];
  let rawLat = bus.lat[a];
  let speedKmh = bus.spd[a];
  let rawHeadingDeg = hdgA;
  let flags = flgA;
  let quality: "observed" | "estimated" | "unknown" =
    second - mxA > MAX_INTERP_GAP_S ? "unknown" : "observed";

  let hasNext = false;
  let bIdx = -1;
  let frac = 0;
  let dtGap = 0;

  if ((flgA & SIM_FLAG_OUTLIER) === 0 && k + 1 < uMx.length) {
    const b = uOrigIdx[k + 1];
    const mxB = bus.mx[b];
    const rxB = bus.rx[b];
    const flgB = bus.flg[b] ?? 0;
    const dt = mxB - mxA;
    const nextIsTimelyOrReceived = rxB <= second || rxB - mxB <= 1.0;

    if (
      dt > 0 &&
      dt <= MAX_INTERP_GAP_S &&
      second >= mxA &&
      second <= mxB &&
      rxA <= second &&
      nextIsTimelyOrReceived &&
      (flgB & SIM_FLAG_OUTLIER) === 0
    ) {
      hasNext = true;
      bIdx = b;
      dtGap = dt;
      frac = clamp((second - mxA) / dt, 0, 1);

      const hdgB = ((bus.hdg[b] % 360) + 360) % 360;
      const deltaHdg = shortestAngleDiff(hdgA, hdgB);
      rawLon = bus.lon[a] + (bus.lon[b] - bus.lon[a]) * frac;
      rawLat = bus.lat[a] + (bus.lat[b] - bus.lat[a]) * frac;
      speedKmh = bus.spd[a] + (bus.spd[b] - bus.spd[a]) * frac;
      rawHeadingDeg = (hdgA + deltaHdg * frac + 360) % 360;
      flags = flgA | (frac >= 0.5 ? flgB : 0);
      quality = Math.abs(second - mxA) < 1e-6 ? "observed" : "estimated";
    }
  }

  let finalLon = rawLon;
  let finalLat = rawLat;
  let targetHeadingDeg = rawHeadingDeg;
  let onRoute = false;
  let routeS: number | null = null;
  let distanceToRouteM = 0;

  if (route) {
    const projA = projectOntoRoute(
      route,
      bus.lon[a],
      bus.lat[a],
      hdgA,
      mem.lastS,
    );

    if (hasNext && bIdx >= 0) {
      const hdgB = ((bus.hdg[bIdx] % 360) + 360) % 360;
      const projB = projectOntoRoute(
        route,
        bus.lon[bIdx],
        bus.lat[bIdx],
        hdgB,
        projA.s,
      );
      const ds = projB.s - projA.s;
      const maxReasonableAdvance = Math.max(240, dtGap * 36);
      const maxDist = Math.max(projA.distanceM, projB.distanceM);

      if (
        maxDist <= ROUTE_SNAP_THRESHOLD_M &&
        ds >= -4 &&
        ds <= maxReasonableAdvance
      ) {
        const interpS = clamp(
          projA.s + ds * frac,
          0,
          route.totalLength,
        );
        const curvePt = sampleRouteAtArcLength(route, interpS, laneOffsetM);
        const blendOff = smoothstep(
          ROUTE_BLEND_START_M,
          ROUTE_SNAP_THRESHOLD_M,
          maxDist,
        );
        const rawOffset = applyRightHandLaneOffset(
          rawLon,
          rawLat,
          rawHeadingDeg,
          laneOffsetM,
        );

        finalLon = curvePt.lon + (rawOffset[0] - curvePt.lon) * blendOff;
        finalLat = curvePt.lat + (rawOffset[1] - curvePt.lat) * blendOff;
        targetHeadingDeg =
          (curvePt.headingDeg +
            shortestAngleDiff(curvePt.headingDeg, rawHeadingDeg) * blendOff +
            360) %
          360;
        onRoute = true;
        routeS = interpS;
        distanceToRouteM =
          projA.distanceM + (projB.distanceM - projA.distanceM) * frac;
      } else {
        const projRaw = projectOntoRoute(
          route,
          rawLon,
          rawLat,
          rawHeadingDeg,
          mem.lastS,
        );
        distanceToRouteM = projRaw.distanceM;
        const shifted = applyRightHandLaneOffset(
          rawLon,
          rawLat,
          rawHeadingDeg,
          laneOffsetM,
        );
        finalLon = shifted[0];
        finalLat = shifted[1];
      }
    } else if (projA.distanceM <= ROUTE_SNAP_THRESHOLD_M) {
      const curvePt = sampleRouteAtArcLength(route, projA.s, laneOffsetM);
      const blendOff = smoothstep(
        ROUTE_BLEND_START_M,
        ROUTE_SNAP_THRESHOLD_M,
        projA.distanceM,
      );
      const rawOffset = applyRightHandLaneOffset(
        rawLon,
        rawLat,
        rawHeadingDeg,
        laneOffsetM,
      );
      finalLon = curvePt.lon + (rawOffset[0] - curvePt.lon) * blendOff;
      finalLat = curvePt.lat + (rawOffset[1] - curvePt.lat) * blendOff;
      targetHeadingDeg =
        (curvePt.headingDeg +
          shortestAngleDiff(curvePt.headingDeg, rawHeadingDeg) * blendOff +
          360) %
        360;
      onRoute = true;
      routeS = projA.s;
      distanceToRouteM = projA.distanceM;
    } else {
      distanceToRouteM = projA.distanceM;
      const shifted = applyRightHandLaneOffset(
        rawLon,
        rawLat,
        rawHeadingDeg,
        laneOffsetM,
      );
      finalLon = shifted[0];
      finalLat = shifted[1];
    }
  } else {
    const shifted = applyRightHandLaneOffset(
      rawLon,
      rawLat,
      rawHeadingDeg,
      laneOffsetM,
    );
    finalLon = shifted[0];
    finalLat = shifted[1];
  }

  // Smooth heading damping for fluid corner steering
  if (scrubbed) {
    mem.smoothHeadingDeg = targetHeadingDeg;
  } else {
    const dt = clamp(dtSeconds, 0.001, 0.1);
    const alpha = 1 - Math.exp(-dt * 9.5);
    const dAng = shortestAngleDiff(mem.smoothHeadingDeg, targetHeadingDeg);
    mem.smoothHeadingDeg = (mem.smoothHeadingDeg + dAng * alpha + 360) % 360;
  }

  mem.lastS = routeS;
  mem.lastSimTime = second;

  return {
    lon: finalLon,
    lat: finalLat,
    speedKmh,
    headingDeg: mem.smoothHeadingDeg,
    flags,
    quality,
    active,
    onRoute,
    routeS,
    distanceToRouteM,
    routePath: route ?? null,
  };
}

export type HeadwayAdjustableBus = {
  id: string;
  lon: number;
  lat: number;
  headingDeg: number;
  onRoute: boolean;
  routeS: number | null;
  routePath: CompiledRoutePath | null;
};

/**
 * Logical Anti-Overlap / Headway Spacing:
 * Ensures no two same-direction buses (heading diff < 40 deg, same lane) ever clip or intersect.
 * Trailing buses smoothly yield along their route arc length (or along -heading when off-route).
 */
export function resolveBusHeadwaySpacing(
  buses: HeadwayAdjustableBus[],
  dtSeconds: number,
  cache: BusMotionCache,
  minHeadwayM = MIN_BUS_HEADWAY_M,
  laneOffsetM = RIGHT_HAND_LANE_OFFSET_M,
): void {
  const n = buses.length;
  if (n < 2) return;

  const originLon = DEFAULT_ORIGIN[0];
  const originLat = DEFAULT_ORIGIN[1];
  const cosLat = Math.max(0.1, Math.cos((originLat * Math.PI) / 180));

  const xs = new Float64Array(n);
  const zs = new Float64Array(n);
  const fxs = new Float64Array(n);
  const fzs = new Float64Array(n);
  const targetHold = new Float64Array(n);

  const syncCoords = (idx: number) => {
    const b = buses[idx];
    const p = lngLatToLocalXZ(b.lon, b.lat, originLon, originLat, cosLat);
    xs[idx] = p.x;
    zs[idx] = p.z;
    const rad = (b.headingDeg * Math.PI) / 180;
    fxs[idx] = Math.sin(rad);
    fzs[idx] = -Math.cos(rad);
  };

  for (let i = 0; i < n; i++) syncCoords(i);

  const minSq = minHeadwayM * minHeadwayM;

  // 6 relaxation passes resolve dense multi-bus queues cleanly at traffic jams & stops (even at 0 km/h)
  for (let pass = 0; pass < 6; pass++) {
    let anyAdjusted = false;

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const hDiff = Math.abs(
          shortestAngleDiff(buses[i].headingDeg, buses[j].headingDeg),
        );
        if (hDiff >= 50) continue;

        const dx = xs[j] - xs[i];
        const dz = zs[j] - zs[i];
        const distSq = dx * dx + dz * dz;
        if (distSq >= minSq) continue;

        // Average forward direction
        let fx = fxs[i] + fxs[j];
        let fz = fzs[i] + fzs[j];
        const fl = Math.hypot(fx, fz);
        if (fl < 1e-5) continue;
        fx /= fl;
        fz /= fl;

        const rx = -fz;
        const rz = fx;
        const along = dx * fx + dz * fz;
        const across = Math.abs(dx * rx + dz * rz);
        if (across >= SAME_LANE_LATERAL_M) continue;

        // Determine trailing bus (ahead along forward vector is leader)
        let trailingIdx: number;
        if (Math.abs(along) > 0.25) {
          trailingIdx = along > 0 ? i : j;
        } else {
          trailingIdx = buses[i].id > buses[j].id ? i : j;
        }

        const push = minHeadwayM - Math.abs(along) + 0.25;
        if (push <= 0.05) continue;

        targetHold[trailingIdx] += push;
        const tb = buses[trailingIdx];
        if (tb.onRoute && tb.routePath && tb.routeS !== null && tb.routeS >= push) {
          const nextS = tb.routeS - push;
          const pt = sampleRouteAtArcLength(tb.routePath, nextS, laneOffsetM);
          tb.routeS = nextS;
          tb.lon = pt.lon;
          tb.lat = pt.lat;
          tb.headingDeg = pt.headingDeg;
        } else {
          const nx = xs[trailingIdx] - fx * push;
          const nz = zs[trailingIdx] - fz * push;
          const [lon, lat] = localXZToLngLat(
            nx,
            nz,
            originLon,
            originLat,
            cosLat,
          );
          tb.lon = lon;
          tb.lat = lat;
          if (tb.routeS !== null) {
            tb.routeS = Math.max(0, tb.routeS - push);
          }
        }
        syncCoords(trailingIdx);
        anyAdjusted = true;
      }
    }

    if (!anyAdjusted) break;
  }

  // Smooth holdback release when a leading bus pulls away
  const dt = clamp(dtSeconds, 0.001, 0.1);
  for (let i = 0; i < n; i++) {
    const b = buses[i];
    const mem = cache.get(b.id);
    if (!mem) continue;
    const req = targetHold[i];
    if (req >= mem.holdBackM) {
      mem.holdBackM = req;
    } else {
      const released = Math.max(req, mem.holdBackM - dt * 9.0);
      const extraHold = released - req;
      mem.holdBackM = released;
      if (extraHold > 0.1) {
        if (b.onRoute && b.routePath && b.routeS !== null && b.routeS >= extraHold) {
          const nextS = b.routeS - extraHold;
          const pt = sampleRouteAtArcLength(b.routePath, nextS, laneOffsetM);
          b.routeS = nextS;
          b.lon = pt.lon;
          b.lat = pt.lat;
          b.headingDeg = pt.headingDeg;
        } else {
          const p = lngLatToLocalXZ(b.lon, b.lat, originLon, originLat, cosLat);
          const rad = (b.headingDeg * Math.PI) / 180;
          const [lon, lat] = localXZToLngLat(
            p.x - Math.sin(rad) * extraHold,
            p.z + Math.cos(rad) * extraHold,
            originLon,
            originLat,
            cosLat,
          );
          b.lon = lon;
          b.lat = lat;
          if (b.routeS !== null) {
            b.routeS = Math.max(0, b.routeS - extraHold);
          }
        }
        syncCoords(i);
      }
    }
  }

  // Final strict 2D planar separation pass (post-damping) guarantees zero clipping
  // even for dense queues of stopped buses (0 km/h) bunched at intersections or terminals
  const hardDistSq = Math.max(minSq, HARD_SEPARATION_DIST_M * HARD_SEPARATION_DIST_M);
  for (let pass = 0; pass < 16; pass++) {
    let anySeparated = false;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const hDiff = Math.abs(
          shortestAngleDiff(buses[i].headingDeg, buses[j].headingDeg),
        );
        if (hDiff >= 50) continue;

        const dx = xs[j] - xs[i];
        const dz = zs[j] - zs[i];
        const distSq = dx * dx + dz * dz;
        if (distSq >= hardDistSq) continue;

        let fx = fxs[i] + fxs[j];
        let fz = fzs[i] + fzs[j];
        const fl = Math.hypot(fx, fz);
        if (fl < 1e-5) continue;
        fx /= fl;
        fz /= fl;

        const rx = -fz;
        const rz = fx;
        const along = dx * fx + dz * fz;
        const across = Math.abs(dx * rx + dz * rz);
        const withinHardOverlap = distSq < HARD_SEPARATION_DIST_M * HARD_SEPARATION_DIST_M;
        const lateralLimit = withinHardOverlap ? HARD_SEPARATION_LATERAL_M : SAME_LANE_LATERAL_M;
        if (across >= lateralLimit) continue;

        const trailingIdx =
          Math.abs(along) > 0.2
            ? along > 0
              ? i
              : j
            : buses[i].id > buses[j].id
              ? i
              : j;
        const desiredAlong = Math.max(minHeadwayM, HARD_SEPARATION_DIST_M);
        const push = desiredAlong - Math.abs(along) + 0.25;
        if (push <= 0.05) continue;

        const tb = buses[trailingIdx];
        const nx = xs[trailingIdx] - fx * push;
        const nz = zs[trailingIdx] - fz * push;
        const [lon, lat] = localXZToLngLat(
          nx,
          nz,
          originLon,
          originLat,
          cosLat,
        );
        tb.lon = lon;
        tb.lat = lat;
        if (tb.routeS !== null) {
          tb.routeS = Math.max(0, tb.routeS - push);
        }
        syncCoords(trailingIdx);
        anySeparated = true;
      }
    }
    if (!anySeparated) break;
  }
}

/**
 * Clean 3-color status classification:
 * - "deviation" (Red): active MATH deviation or >60m off planned route
 * - "late" (Orange): traffic jam (<10 km/h), DELAYED flag, unknown gap, or >60s behind stop schedule
 * - "on_time" (Blue): normal on-schedule driving
 */
export function classifySimBusTone(
  bus: SimBusTrip,
  pose: Pick<SmoothBusPose, "flags" | "speedKmh" | "quality" | "distanceToRouteM">,
  second: number,
  bundleStartMs: number,
  jamActive: boolean,
): "on_time" | "late" | "deviation" {
  const isOutlier = (pose.flags & SIM_FLAG_OUTLIER) !== 0;
  const inMathDev =
    (pose.flags & SIM_FLAG_DEVIATION) !== 0 ||
    Boolean(bus.math?.deviations.some((d) => second >= d.start_s && second <= d.end_s));

  if (inMathDev || (!isOutlier && pose.distanceToRouteM > 60)) {
    return "deviation";
  }

  if (
    (pose.flags & SIM_FLAG_DELAYED) !== 0 ||
    pose.quality === "unknown" ||
    (jamActive && pose.speedKmh < 10)
  ) {
    return "late";
  }

  // Check planned stop schedule delay (>60s behind schedule)
  const stops = bus.math?.stops;
  if (stops && stops.length > 0 && Number.isFinite(bundleStartMs)) {
    const currentMs = bundleStartMs + second * 1000;
    let latestVisitedDelayS = 0;
    let overdueUnvisited = false;

    for (let i = 0; i < stops.length; i++) {
      const st = stops[i];
      const plannedMs = Date.parse(st.planned_at);
      if (!Number.isFinite(plannedMs)) continue;
      const actualMs = st.actual_at ? Date.parse(st.actual_at) : null;

      if (actualMs !== null && Number.isFinite(actualMs) && actualMs <= currentMs) {
        latestVisitedDelayS = (actualMs - plannedMs) / 1000;
      } else if (
        plannedMs <= currentMs - 60_000 &&
        (actualMs === null || actualMs > currentMs)
      ) {
        overdueUnvisited = true;
      }
    }

    if (latestVisitedDelayS > 60 || overdueUnvisited) {
      return "late";
    }
  }

  return "on_time";
}

// ============================================================================
// Camera Altitude Helpers & Close Tesla 3rd-Person Drone Chase Camera (3F)
// ============================================================================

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
    pitch: 67,
    altitude: 12.5,
    centerLon: DEFAULT_ORIGIN[0],
    centerLat: DEFAULT_ORIGIN[1],
  };
}

/**
 * Close Tesla 3rd-Person Drone Chase Camera (3F):
 * - ~22m behind the bus, altitude ~11.5-14.0m, pitch ~67 deg
 * - Looks ~28m down the road past the bus roof with the bus framed cleanly in the lower third
 * - Silky exponential spring-damped bearing along the shortest angular arc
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
  const speedRatio = clamp(pose.speedKmh / 55, 0, 1);

  const targetPitch = 66.5 + speedRatio * 1.5; // ~67 deg
  const targetAlt = 11.8 + speedRatio * 2.4; // ~11.8..14.2 m
  const targetBehindM = 21.5 + speedRatio * 2.0; // ~22 m behind the bus

  const computeLookAhead = (alt: number, pitchDeg: number) => {
    const horizDist = alt * Math.tan((pitchDeg * Math.PI) / 180);
    // Keeps camera eye ~22m behind the bus so the bus sits comfortably above the dock
    // while looking 28m+ down the avenue over the bus roof
    return clamp(horizDist - targetBehindM, 7.5, 28);
  };

  if (!state.initialized) {
    state.initialized = true;
    state.bearing = pose.headingDeg;
    state.pitch = targetPitch;
    state.altitude = targetAlt;
    const ahead = offsetMeters(
      [pose.lon, pose.lat],
      state.bearing,
      computeLookAhead(state.altitude, state.pitch),
    );
    state.centerLon = ahead[0];
    state.centerLat = ahead[1];
  } else {
    // Shortest-arc exponential spring-damped bearing
    const deltaAngle = shortestAngleDiff(state.bearing, pose.headingDeg);
    const bearingAlpha = 1 - Math.exp(-dt * 4.8);
    state.bearing = (state.bearing + deltaAngle * bearingAlpha + 360) % 360;

    const scalarAlpha = 1 - Math.exp(-dt * 3.6);
    state.pitch += (targetPitch - state.pitch) * scalarAlpha;
    state.altitude += (targetAlt - state.altitude) * scalarAlpha;

    const lookAheadM = computeLookAhead(state.altitude, state.pitch);
    const ahead = offsetMeters([pose.lon, pose.lat], state.bearing, lookAheadM);
    const posAlpha = 1 - Math.exp(-dt * 9.5);
    state.centerLon += (ahead[0] - state.centerLon) * posAlpha;
    state.centerLat += (ahead[1] - state.centerLat) * posAlpha;
  }

  const zoom = clamp(
    altitudeToZoom(map, state.altitude, state.pitch, state.centerLat),
    18.4,
    19.4,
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
