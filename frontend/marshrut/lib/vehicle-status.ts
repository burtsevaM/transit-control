import {
  coordinate,
  distanceToRoute,
  getRoute,
  meters,
  observedEvent,
  type Coordinate,
  type PlaybackPoint,
  type Report,
  type Scenario,
} from "./telemetry.ts";

export const freshness = 42;
export function reliableSamples(
  points: PlaybackPoint[],
  cursor: number,
  events: Report["detected"] = [],
) {
  const rejected = new Set(
    events
      .filter((event) => event.kind === "outlier")
      .map((event) => event.from),
  );
  const accepted: PlaybackPoint[] = [];
  for (const point of observedEvent(points, cursor)) {
    const previous = accepted.at(-1);
    const elapsed = previous ? point.second - previous.second : 0;
    if (
      rejected.has(point.timestamp) ||
      (previous &&
        elapsed > 0 &&
        elapsed <= freshness &&
        meters(coordinate(previous), coordinate(point)) >
          Math.max(100, elapsed * 25))
    )
      continue;
    accepted.push(point);
  }
  return accepted;
}

export function classifyStatus(
  quality: string | null,
  departure: number | null,
  delta: number | null,
) {
  if (quality) return { tone: "neutral", label: quality, value: "" };
  if (departure !== null)
    return {
      tone: "critical",
      label: "Вне маршрута",
      value: Math.round(departure) + " м",
    };
  if (delta === null)
    return { tone: "neutral", label: "Нет прогноза", value: "" };
  if (Math.abs(delta) <= 60)
    return { tone: "blue", label: "По графику", value: "" };
  const abs = Math.abs(Math.round(delta));
  const value =
    (delta < 0 ? "−" : "+") +
    String(Math.floor(abs / 60)).padStart(2, "0") +
    ":" +
    String(abs % 60).padStart(2, "0");
  if (delta < -60) return { tone: "blue", label: "Раньше графика", value };
  return {
    tone: delta >= 300 ? "critical" : "warning",
    label: delta >= 300 ? "Сильное опоздание" : "Опаздывает",
    value,
  };
}

export function routeMeasure(position: Coordinate, shape: Coordinate[]) {
  let along = 0,
    best = Infinity,
    accumulated = 0;
  for (let i = 1; i < shape.length; i++) {
    const a = shape[i - 1],
      b = shape[i];
    const east = Math.cos((a[1] * Math.PI) / 180);
    const dx = (b[0] - a[0]) * east,
      dy = b[1] - a[1];
    const t = Math.max(
      0,
      Math.min(
        1,
        ((position[0] - a[0]) * east * dx + (position[1] - a[1]) * dy) /
          (dx * dx + dy * dy || 1),
      ),
    );
    const distance = meters(position, [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
    ]);
    const length = meters(a, b);
    if (distance < best) {
      best = distance;
      along = accumulated + t * length;
    }
    accumulated += length;
  }
  return along;
}

export function busStatus(
  points: PlaybackPoint[],
  cursor: number,
  report: Report,
  scenario: Scenario,
  truth?: PlaybackPoint,
) {
  const observed = observedEvent(points, cursor);
  const accepted = reliableSamples(points, cursor, report.detected);
  const last = accepted.at(-1);
  const previous = accepted.at(-2);
  const raw = observed.at(-1);
  const age = last ? Math.max(0, cursor - last.second) : null;
  const quality = !last
    ? "Нет GPS"
    : age! > freshness
      ? "Данные устарели"
      : raw && raw.timestamp !== last.timestamp
        ? "Позиция не подтверждена"
        : null;
  const route = getRoute(scenario.route).shape;
  const location = truth ?? last;
  const currentDistance = location
    ? distanceToRoute(coordinate(location), route)
    : 0;
  const departure =
    !quality &&
    currentDistance > scenario.threshold &&
    (truth ||
      (previous &&
        last &&
        last.second - previous.second <= freshness &&
        distanceToRoute(coordinate(previous), route) > scenario.threshold))
      ? currentDistance
      : null;
  const now = last
    ? Date.parse(last.timestamp) + (cursor - last.second) * 1000
    : null;
  const progress = location ? routeMeasure(coordinate(location), route) : 0;
  const confirmed = report.stops
    .filter(
      (stop) => stop.actual && now !== null && Date.parse(stop.actual) <= now,
    )
    .at(-1);
  const next = report.stops.find(
    (stop) =>
      routeMeasure(stop.position, route) > progress + 8 &&
      (!stop.actual || now === null || Date.parse(stop.actual) > now),
  );
  const eta =
    !quality &&
    location &&
    now !== null &&
    next &&
    departure === null &&
    location.speed_kmh >= 1
      ? now +
        ((routeMeasure(next.position, route) - progress) /
          (location.speed_kmh / 3.6)) *
          1000
      : null;
  const delta =
    eta !== null && next
      ? Math.round((eta - Date.parse(next.planned)) / 1000)
      : null;
  return {
    last,
    raw,
    age,
    next,
    eta,
    confirmed,
    departure,
    quality,
    ...classifyStatus(quality, departure, delta),
  };
}
