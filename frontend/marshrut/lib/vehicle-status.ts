import {
  coordinate,
  meters,
  observedEvent,
  type Coordinate,
  type PlaybackPoint,
  type Report,
} from "./telemetry.ts";

export const freshness = 15;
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
