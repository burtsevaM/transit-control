import type { SimBundle, SimBusTrip } from "./sim-types.ts";
import type {
  Coordinate,
  Detected,
  Fleet,
  PlaybackPoint,
  Report,
  Scenario,
  StopRow,
} from "./telemetry.ts";

// Observable telemetry bitmask flags (produced strictly from delivery & MATH facts, never QA truth).
export const SIM_FLAG_DELAYED = 1;
export const SIM_FLAG_REPEAT = 2;
export const SIM_FLAG_OUTLIER = 4;
export const SIM_FLAG_DEVIATION = 8;

const DEFAULT_SURGUT_START_ISO = "2026-11-28T07:58:00+05:00";
const MAX_INTERP_GAP_S = 15;
const GPS_LOSS_GAP_S = 30;
const ACTIVE_TAIL_S = 45;
const METERS_PER_DEG_LAT = 111_195;

export type SimBusPose = {
  lon: number;
  lat: number;
  speedKmh: number;
  headingDeg: number;
  accuracyM: number | null;
  flags: number;
  quality: "observed" | "estimated" | "unknown";
  active: boolean;
};

export type SimSessionData = {
  scenario: Scenario;
  fleet: Fleet;
  truth: Fleet;
  start: number;
  end: number;
  initialSelected: string;
  initialCursor: number;
  initialFocus: Coordinate;
};

type BusIndex = {
  uMx: number[];
  uRx: number[];
  uOrigIdx: number[];
  lastRx: number;
};

const busStartMsCache = new WeakMap<SimBusTrip, number>();
const busIndexCache = new WeakMap<SimBusTrip, BusIndex>();

const surgutHHMM = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Asia/Yekaterinburg",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatSurgutHHMM(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "08:00";
  return surgutHHMM.format(new Date(ms));
}

function isoAt(startMs: number, offsetSeconds: number): string {
  return new Date(startMs + Math.round(offsetSeconds * 1000)).toISOString();
}

function upperBound(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function getBusIndex(bus: SimBusTrip): BusIndex {
  const cached = busIndexCache.get(bus);
  if (cached) return cached;

  const n = bus.rx.length;
  // Deduplicate repeats and sort unique observations chronologically by measured time (mx).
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
  const index: BusIndex = {
    uMx: entries.map((e) => e.mx),
    uRx: entries.map((e) => e.rx),
    uOrigIdx: entries.map((e) => e.origIdx),
    lastRx,
  };
  busIndexCache.set(bus, index);
  return index;
}

function headingBetween(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const east =
    (lon2 - lon1) * Math.cos((((lat1 + lat2) * 0.5) * Math.PI) / 180);
  const north = lat2 - lat1;
  if (Math.abs(east) < 1e-12 && Math.abs(north) < 1e-12) return 0;
  return (Math.round((Math.atan2(east, north) * 180) / Math.PI) + 360) % 360;
}

function distanceMeters(
  lon1: number,
  lat1: number,
  lon2: number,
  lat2: number,
): number {
  const east =
    (lon2 - lon1) *
    METERS_PER_DEG_LAT *
    Math.cos((((lat1 + lat2) * 0.5) * Math.PI) / 180);
  const north = (lat2 - lat1) * METERS_PER_DEG_LAT;
  return Math.hypot(east, north);
}

function buildFleetRows(bus: SimBusTrip, startMs: number): PlaybackPoint[] {
  const n = bus.rx.length;
  const byMx = new Map<number, PlaybackPoint>();

  for (let i = 0; i < n; i++) {
    const rx = bus.rx[i];
    const mx = bus.mx[i];
    const flg = bus.flg[i] ?? 0;
    const isRepeat = (flg & SIM_FLAG_REPEAT) !== 0;

    const existing = byMx.get(mx);
    if (existing) {
      if (isRepeat || rx > (existing.receivedSecond ?? existing.second)) {
        existing.repeatSecond = rx;
      }
      continue;
    }

    const row: PlaybackPoint = {
      second: mx,
      vehicle_id: bus.vehicle_id,
      timestamp: isoAt(startMs, mx),
      latitude: bus.lat[i],
      longitude: bus.lon[i],
      speed_kmh: bus.spd[i],
      course: Math.round(bus.hdg[i]) % 360,
    };
    if (rx !== mx) {
      row.receivedSecond = rx;
    }
    byMx.set(mx, row);
  }

  return Array.from(byMx.values()).sort((a, b) => a.second - b.second);
}

function buildTruthRows(bus: SimBusTrip, startMs: number): PlaybackPoint[] {
  const qa = bus.qa_truth;
  if (!qa || qa.t.length === 0) return [];

  const rows: PlaybackPoint[] = [];
  let course = 0;
  for (let i = 0; i < qa.t.length; i++) {
    const t = qa.t[i];
    const lon = qa.lon[i];
    const lat = qa.lat[i];
    let speedKmh = 0;
    if (i > 0) {
      const dt = t - qa.t[i - 1];
      if (dt > 0) {
        const d = distanceMeters(qa.lon[i - 1], qa.lat[i - 1], lon, lat);
        speedKmh = +((d * 3.6) / dt).toFixed(1);
        if (d > 0.2) {
          course = headingBetween(qa.lon[i - 1], qa.lat[i - 1], lon, lat);
        }
      }
    } else if (qa.t.length > 1) {
      course = headingBetween(lon, lat, qa.lon[1], qa.lat[1]);
    }
    rows.push({
      second: t,
      vehicle_id: bus.vehicle_id,
      timestamp: isoAt(startMs, t),
      latitude: lat,
      longitude: lon,
      speed_kmh: speedKmh,
      course,
    });
  }
  return rows;
}

export function sampleSimBusPose(
  bus: SimBusTrip,
  second: number,
  smooth = true,
): SimBusPose | null {
  if (!bus.rx.length) return null;

  const index = getBusIndex(bus);
  const { uMx, uRx, uOrigIdx, lastRx } = index;
  if (!uMx.length) return null;

  // Find freshest chronological fix whose packet has already arrived (rx <= second).
  let k = upperBound(uMx, second) - 1;
  while (k >= 0 && uRx[k] > second) {
    k--;
  }
  if (k < 0) return null;

  const a = uOrigIdx[k];
  const mxA = bus.mx[a];
  const rxA = bus.rx[a];
  const flgA = bus.flg[a] ?? 0;
  const accRawA = bus.acc[a];
  const accA = accRawA !== undefined && accRawA >= 0 ? accRawA : null;
  const active = second <= lastRx + ACTIVE_TAIL_S;

  // Exact timestamp hit on an observed sample.
  if (Math.abs(second - mxA) < 1e-6) {
    return {
      lon: bus.lon[a],
      lat: bus.lat[a],
      speedKmh: bus.spd[a],
      headingDeg: ((bus.hdg[a] % 360) + 360) % 360,
      accuracyM: accA,
      flags: flgA,
      quality: "observed",
      active,
    };
  }

  // Smooth interpolation between consecutive timely samples only when dt <= 15s.
  if (smooth && (flgA & SIM_FLAG_OUTLIER) === 0 && k + 1 < uMx.length) {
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
      const t = (second - mxA) / dt;
      const hdgA = bus.hdg[a];
      const hdgB = bus.hdg[b];
      const deltaHdg = ((hdgB - hdgA + 540) % 360) - 180;
      const accRawB = bus.acc[b];
      const accB = accRawB !== undefined && accRawB >= 0 ? accRawB : null;
      const accuracyM =
        accA !== null && accB !== null ? accA + (accB - accA) * t : accA;

      return {
        lon: bus.lon[a] + (bus.lon[b] - bus.lon[a]) * t,
        lat: bus.lat[a] + (bus.lat[b] - bus.lat[a]) * t,
        speedKmh: bus.spd[a] + (bus.spd[b] - bus.spd[a]) * t,
        headingDeg: (hdgA + deltaHdg * t + 360) % 360,
        accuracyM: accuracyM !== null ? +accuracyM.toFixed(1) : null,
        flags: flgA | (t >= 0.5 ? flgB : 0),
        quality: "estimated",
        active,
      };
    }
  }

  const age = second - mxA;
  return {
    lon: bus.lon[a],
    lat: bus.lat[a],
    speedKmh: bus.spd[a],
    headingDeg: ((bus.hdg[a] % 360) + 360) % 360,
    accuracyM: accA,
    flags: flgA,
    quality: age > MAX_INTERP_GAP_S ? "unknown" : "observed",
    active,
  };
}

export function simBundleToSessionData(bundle: SimBundle): SimSessionData {
  const start = Date.parse(bundle.meta.start_at);
  const end = start + Math.round(bundle.meta.duration_s * 1000);

  const fleet: Fleet = {};
  const truth: Fleet = {};

  for (const bus of bundle.buses) {
    busStartMsCache.set(bus, start);
    fleet[bus.vehicle_id] = buildFleetRows(bus, start);
    truth[bus.vehicle_id] = buildTruthRows(bus, start);
  }

  const scenario: Scenario = {
    count: bundle.meta.vehicles,
    route: bundle.routes[0]?.route_id ?? "12",
    schedule: "weekday",
    start: formatSurgutHHMM(bundle.meta.start_at),
    seed: bundle.meta.seed,
    rate: 15,
    threshold: 150,
    events: [],
  };

  const preferredSelected =
    bundle.id === "surgut-showcase" &&
    bundle.buses.some((b) => b.vehicle_id === "bus-02")
      ? "bus-02"
      : (bundle.buses[0]?.vehicle_id ?? "");

  const initialCursor =
    bundle.meta.first_event_s > 0
      ? bundle.meta.first_event_s
      : bundle.meta.peak_at_s;

  const selectedBus = bundle.buses.find(
    (b) => b.vehicle_id === preferredSelected,
  );
  const initialPose = selectedBus
    ? sampleSimBusPose(selectedBus, initialCursor, true)
    : null;
  const initialFocus: Coordinate = initialPose
    ? [initialPose.lon, initialPose.lat]
    : [bundle.center[0], bundle.center[1]];

  return {
    scenario,
    fleet,
    truth,
    start,
    end,
    initialSelected: preferredSelected,
    initialCursor,
    initialFocus,
  };
}

function resolveBusStartMs(bus: SimBusTrip, startAtIso?: string): number {
  if (startAtIso) {
    const parsed = Date.parse(startAtIso);
    if (Number.isFinite(parsed)) return parsed;
  }
  const cached = busStartMsCache.get(bus);
  if (cached !== undefined) return cached;
  return Date.parse(DEFAULT_SURGUT_START_ISO);
}

export function simBusToReport(
  bus: SimBusTrip,
  cursorSeconds: number,
  startAtIso?: string,
): Report {
  const startMs = resolveBusStartMs(bus, startAtIso);
  const cursorMs = startMs + cursorSeconds * 1000;
  const detected: Detected[] = [];

  // 1. Confirmed MATH route deviations filtered strictly up to cursorSeconds (never qa_truth).
  const math = bus.math;
  if (math) {
    for (const dev of math.deviations) {
      if (dev.start_s > cursorSeconds) continue;
      const clampedEnd = Math.min(dev.end_s, cursorSeconds);
      let track = dev.track;
      if (clampedEnd < dev.end_s && dev.track.length > 1) {
        const span = Math.max(1, dev.end_s - dev.start_s);
        const fraction = Math.max(0, Math.min(1, (clampedEnd - dev.start_s) / span));
        const keep = Math.max(1, Math.ceil(dev.track.length * fraction));
        track = dev.track.slice(0, keep);
      }
      const peakPos: Coordinate =
        track[Math.floor(track.length / 2)] ?? track[0] ?? [0, 0];
      detected.push({
        kind: "deviation",
        from: isoAt(startMs, dev.start_s),
        to: isoAt(startMs, clampedEnd),
        distance: Math.round(dev.max_distance_m),
        position: peakPos,
        track,
      });
    }
  }

  // 2. Observable telemetry/delivery anomalies up to cursorSeconds (strictly rx <= cursorSeconds).
  const n = bus.rx.length;
  const receivedCount = upperBound(bus.rx, cursorSeconds);

  let delayRunStart: number | null = null;
  let delayRunEnd = 0;
  let delayRunPos: Coordinate = [0, 0];
  const flushDelayRun = () => {
    if (delayRunStart === null) return;
    detected.push({
      kind: "delivery_delay",
      from: isoAt(startMs, delayRunStart),
      to: isoAt(startMs, delayRunEnd),
      distance: 0,
      position: delayRunPos,
      track: [],
    });
    delayRunStart = null;
  };

  const chronReceived: { mx: number; lon: number; lat: number }[] = [];
  for (let i = 0; i < receivedCount; i++) {
    const flg = bus.flg[i] ?? 0;
    const rx = bus.rx[i];
    const mx = bus.mx[i];
    const pos: Coordinate = [bus.lon[i], bus.lat[i]];

    if (flg & SIM_FLAG_OUTLIER) {
      detected.push({
        kind: "outlier",
        from: isoAt(startMs, mx),
        to: isoAt(startMs, mx),
        distance: 0,
        position: pos,
        track: [pos],
      });
    }

    if (flg & SIM_FLAG_REPEAT) {
      detected.push({
        kind: "delivery_repeat",
        from: isoAt(startMs, rx),
        to: isoAt(startMs, rx),
        distance: 0,
        position: pos,
        track: [],
      });
    } else {
      chronReceived.push({ mx, lon: bus.lon[i], lat: bus.lat[i] });
    }

    if (flg & SIM_FLAG_DELAYED) {
      if (delayRunStart === null) {
        delayRunStart = mx;
        delayRunPos = pos;
      }
      delayRunEnd = rx;
    } else {
      flushDelayRun();
    }
  }
  flushDelayRun();

  // Detect observable GPS gaps (>30s between consecutive measured fixes received so far).
  chronReceived.sort((a, b) => a.mx - b.mx);
  for (let i = 1; i < chronReceived.length; i++) {
    const prev = chronReceived[i - 1];
    const curr = chronReceived[i];
    if (curr.mx - prev.mx > GPS_LOSS_GAP_S) {
      detected.push({
        kind: "gps",
        from: isoAt(startMs, prev.mx),
        to: isoAt(startMs, curr.mx),
        distance: 0,
        position: [prev.lon, prev.lat],
        track: [],
      });
    }
  }

  // 3. MATH stop rows filtered up to cursorSeconds.
  const stops: StopRow[] = (math?.stops ?? []).map((stop) => {
    const plannedMs = Date.parse(stop.planned_at);
    const actualMs = stop.actual_at ? Date.parse(stop.actual_at) : null;
    const revealed = actualMs !== null && actualMs <= cursorMs;
    const delta =
      revealed && actualMs !== null && Number.isFinite(plannedMs)
        ? Math.round((actualMs - plannedMs) / 1000)
        : null;
    return {
      name: stop.name,
      position: stop.position,
      planned: stop.planned_at,
      actual: revealed ? stop.actual_at : null,
      delta,
    };
  });

  // 4. Progressive reasons & verdict from MATH without leaking future events.
  const lastRx = n > 0 ? bus.rx[n - 1] : 0;
  let passed = true;
  let reasons: string[] = [];

  if (math) {
    if (cursorSeconds >= lastRx) {
      passed = math.verdict === "pass";
      reasons = [...math.reasons];
    } else {
      const visitedSoFar = stops.filter((s) => s.actual !== null).length;
      const missedPassed = math.stops.filter(
        (s) => s.status === "missed" && Date.parse(s.planned_at) <= cursorMs,
      ).length;
      const devsSoFar = detected.filter((d) => d.kind === "deviation").length;
      const gapsSoFar = detected.filter((d) => d.kind === "gps").length;

      reasons.push(
        `Подтверждены ${visitedSoFar} из ${stops.length} плановых посещений.`,
      );
      if (missedPassed > 0) {
        passed = false;
        reasons.push(`Подтверждён пропуск остановок: ${missedPassed}.`);
      }
      if (devsSoFar > 0) {
        reasons.push("Подтверждённые сходы отражены в списке событий рейса.");
      }
      if (gapsSoFar > 0) {
        reasons.push("Часть маршрута не удалось проверить из-за разрыва GPS.");
      }
    }
  } else {
    if (detected.some((d) => d.kind === "gps")) {
      reasons.push("Зафиксирован разрыв GPS-сигнала.");
    }
    if (detected.some((d) => d.kind === "delivery_delay")) {
      reasons.push("Зафиксирована задержка доставки телеметрии.");
    }
  }

  detected.sort((a, b) => Date.parse(a.from) - Date.parse(b.from));

  return {
    stops,
    detected,
    passed,
    reasons,
  };
}
