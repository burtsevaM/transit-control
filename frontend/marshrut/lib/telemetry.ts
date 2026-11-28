import routesJson from "../data/routes.json" with { type: "json" };

export type Coordinate = [number, number];
export type Point = {
  vehicle_id: string;
  timestamp: string;
  latitude: number;
  longitude: number;
  speed_kmh: number;
  course: number;
};
export type EventKind =
  | "gps"
  | "deviation"
  | "traffic"
  | "outlier"
  | "late"
  | "early"
  | "stop"
  | "shortcut"
  | "breakdown"
  | "departure_offset"
  | "gps_noise"
  | "gps_bias"
  | "gps_spoof"
  | "delivery_delay"
  | "delivery_repeat"
  | "delivery_loss";
export type ScenarioEvent = {
  id: string;
  kind: EventKind;
  vehicle: number;
  second: number;
  duration: number;
  magnitude: number;
};
export type Scenario = {
  count: number;
  route: string;
  schedule: "weekday" | "weekend";
  start: string;
  seed: number;
  rate: number;
  threshold: number;
  events: ScenarioEvent[];
};
type Route = {
  id: string;
  name: string;
  shape: Coordinate[];
  alternatives: { from: number; to: number; shape: Coordinate[] }[];
};
export type Detected = {
  kind: EventKind;
  from: string;
  to: string;
  distance: number;
  position: Coordinate;
  track: Coordinate[];
};
export type StopRow = {
  name: string;
  position: Coordinate;
  planned: string;
  actual: string | null;
  delta: number | null;
};
export type Report = {
  stops: StopRow[];
  detected: Detected[];
  passed: boolean;
  reasons: string[];
};
export type Fleet = Record<string, PlaybackPoint[]>;
export type PlaybackPoint = Point & {
  second: number;
  receivedSecond?: number;
  repeatSecond?: number;
};
export const labels: Record<EventKind, string> = {
  gps: "Потеря GPS",
  deviation: "Сход с маршрута",
  traffic: "Пробка",
  outlier: "Выброс координат",
  late: "Опоздание",
  early: "Опережение",
  stop: "Остановка",
  shortcut: "Сокращение маршрута",
  breakdown: "Поломка",
  departure_offset: "Сдвиг отправления",
  gps_noise: "Шум GPS",
  gps_bias: "Смещение GPS",
  gps_spoof: "Подмена GPS",
  delivery_delay: "Задержка доставки",
  delivery_repeat: "Повтор сообщения",
  delivery_loss: "Потеря сообщения",
};
export const routes = routesJson as Route[];
export const durationFor = (schedule: Scenario["schedule"]) =>
  schedule === "weekday" ? 3600 : 3300;
export const demo: Scenario = {
  count: 100,
  route: "12",
  schedule: "weekday",
  start: "09:00",
  seed: 42,
  rate: 4,
  threshold: 150,
  events: [
    {
      id: "gps-demo",
      kind: "gps",
      vehicle: 3,
      second: 1920,
      duration: 60,
      magnitude: 0,
    },
    {
      id: "deviation-demo",
      kind: "deviation",
      vehicle: 1,
      second: 2520,
      duration: 240,
      magnitude: 0,
    },
    {
      id: "gps-noise-demo",
      kind: "gps_noise",
      vehicle: 1,
      second: 2604,
      duration: 90,
      magnitude: 18,
    },
    {
      id: "gps-outlier-demo",
      kind: "outlier",
      vehicle: 1,
      second: 2634,
      duration: 6,
      magnitude: 62,
    },
  ],
};
export const demoCursor = 2640;
const step = 6;
const fields = [
  "vehicle_id",
  "timestamp",
  "latitude",
  "longitude",
  "speed_kmh",
  "course",
] as const;
const epoch = "2026-11-28";
export const getRoute = (id: string) =>
  routes.find((route) => route.id === id) ?? routes[0];
export const vehicleId = (n: number) => "V" + String(n).padStart(2, "0");
export const tripId = (n: number) => "R-" + String(11 + n).padStart(3, "0");
export const coordinate = (p: Point): Coordinate => [p.longitude, p.latitude];
const clamp = (n: number, max = 1) => Math.min(max, Math.max(0, n));
const initialTime = (s: Scenario) =>
  Date.parse(epoch + "T" + s.start + ":00+05:00");
const iso = (s: Scenario, second: number) =>
  new Date(initialTime(s) + second * 1000).toISOString();
const dateTime = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Asia/Yekaterinburg",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const metersEast = 111_195 * Math.cos((61.25 * Math.PI) / 180);
const metersNorth = 111_195;
export const meters = (a: Coordinate, b: Coordinate) =>
  Math.hypot((b[0] - a[0]) * metersEast, (b[1] - a[1]) * metersNorth);
export const displayTime = (value: string | number) =>
  dateTime.format(new Date(value));
export const simulationTime = (s: Scenario, second: number) =>
  displayTime(initialTime(s) + second * 1000);
export const eventVehicle = (event: ScenarioEvent) => vehicleId(event.vehicle);
const local = ([x, y]: Coordinate): Coordinate => [
  (x - 73.4) * metersEast,
  (y - 61.25) * metersNorth,
];

function lineMetrics(line: Coordinate[]) {
  const cumulative = [0];
  for (let i = 1; i < line.length; i++)
    cumulative.push(cumulative[i - 1] + meters(line[i - 1], line[i]));
  return { line, cumulative, length: cumulative.at(-1)! };
}
function pointOnLine(
  path: ReturnType<typeof lineMetrics>,
  progress: number,
): Coordinate {
  const distance = clamp(progress) * path.length;
  let i = 1;
  while (i < path.cumulative.length - 1 && path.cumulative[i] < distance) i++;
  const a = path.line[i - 1],
    b = path.line[i];
  const t =
    (distance - path.cumulative[i - 1]) /
    (path.cumulative[i] - path.cumulative[i - 1] || 1);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
export function distanceToRoute(point: Coordinate, shape: Coordinate[]) {
  const p = local(point);
  let nearest = Infinity;
  for (let i = 1; i < shape.length; i++) {
    const a = local(shape[i - 1]),
      b = local(shape[i]);
    const x = b[0] - a[0],
      y = b[1] - a[1];
    const t = clamp(
      ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y || 1),
    );
    nearest = Math.min(
      nearest,
      Math.hypot(p[0] - a[0] - x * t, p[1] - a[1] - y * t),
    );
  }
  return nearest;
}
const stopNames = [
  "СурГУ",
  "Университетская",
  "Сибирская улица",
  "Центральный район",
  "Улица Маяковского",
  "Улица 30 лет Победы",
  "Проспект Мира",
  "Бульвар Свободы",
  "Площадь",
  "Биг-Бен",
];
const stops = Array.from({ length: 10 }, (_, i) => i / 9);
const dwell = 45;

// Расписание включает стоянки, а движение между ними начинается и заканчивается плавно.
function scheduledProgress(second: number, duration: number) {
  const interval = (duration - dwell) / (stops.length - 1);
  const elapsed = clamp(second, duration);
  const segment = Math.min(stops.length - 2, Math.floor(elapsed / interval));
  const travel = clamp(
    (elapsed - segment * interval - dwell) / (interval - dwell),
  );
  const ramp = 0.12;
  const fraction =
    travel < ramp
      ? (travel * travel) / (2 * ramp * (1 - ramp))
      : travel > 1 - ramp
        ? 1 - (1 - travel) ** 2 / (2 * ramp * (1 - ramp))
        : (travel - ramp / 2) / (1 - ramp);
  return (segment + fraction) / (stops.length - 1);
}

function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return (seed >>> 0) / 4294967296;
  };
}
function direction(a: Coordinate, b: Coordinate) {
  return (
    (Math.round(
      (Math.atan2((b[0] - a[0]) * metersEast, (b[1] - a[1]) * metersNorth) *
        180) /
        Math.PI,
    ) +
      360) %
    360
  );
}
function offsetBy(point: Coordinate, x: number, y: number): Coordinate {
  return [point[0] + x / metersEast, point[1] + y / metersNorth];
}

export function plannedStops(
  scenario: Scenario,
): Pick<StopRow, "name" | "position">[] {
  const route = getRoute(scenario.route),
    metric = lineMetrics(route.shape);
  return stops.map((progress, i) => ({
    position: pointOnLine(metric, progress),
    name: stopNames[route.id === "12" ? i : stopNames.length - 1 - i],
  }));
}
export function eventPosition(
  scenario: Scenario,
  event: ScenarioEvent,
): Coordinate {
  const route = getRoute(scenario.route);
  return pointOnLine(
    lineMetrics(route.shape),
    scheduledProgress(event.second, durationFor(scenario.schedule)),
  );
}

export function generate(scenario: Scenario): Fleet {
  return generateRun(scenario).fleet;
}

export const isActive = (event: ScenarioEvent, second: number) =>
  event.second <= second && second < event.second + event.duration;

// Истинное движение и измерения GPS хранятся отдельно.
export function generateRun(scenario: Scenario): {
  fleet: Fleet;
  truth: Fleet;
} {
  const route = getRoute(scenario.route),
    path = lineMetrics(route.shape),
    duration = durationFor(scenario.schedule);
  const output: Fleet = {};
  const truth: Fleet = {};
  for (let bus = 1; bus <= scenario.count; bus++) {
    const id = vehicleId(bus),
      rng = random((scenario.seed | 0) + bus * 131);
    const events = scenario.events.filter((e) => e.vehicle === bus);
    const detours = events
      .filter((e) => e.kind === "deviation" || e.kind === "shortcut")
      .sort((a, b) => a.second - b.second);
    const delay = bus <= 3 ? 0 : 5 + Math.floor(rng() * 84);
    const segments = detours
      .flatMap((event) => {
        const ratio = scheduledProgress(event.second, duration);
        const alternatives =
          event.kind === "shortcut"
            ? route.alternatives.filter((a) => a.to - a.from >= 0.23)
            : route.alternatives;
        const choice = (
          alternatives.length ? alternatives : route.alternatives
        ).reduce((best, a) =>
          Math.abs(a.from - ratio) < Math.abs(best.from - ratio) ? a : best,
        );
        return [
          {
            event,
            choice,
            path: lineMetrics(choice.shape),
            end: Math.min(duration, event.second + event.duration),
          },
        ];
      })
      .filter(
        (current, index, list) =>
          index === 0 ||
          (current.event.second >= list[index - 1].end &&
            current.choice.from >= list[index - 1].choice.to),
      );
    const locationAt = (second: number): Coordinate => {
      let clock = second - delay;
      for (const e of events) {
        const elapsed = clamp(second - e.second, e.duration);
        if (e.kind === "traffic") clock -= elapsed * 0.78;
        if (e.kind === "stop" || e.kind === "breakdown") clock -= elapsed;
        if (e.kind === "departure_offset" && second >= e.second)
          clock -= clamp(
            second - e.second,
            Math.max(6, e.magnitude || e.duration),
          );
        if (e.kind === "late")
          clock -= clamp(elapsed / e.duration) * Math.max(15, e.magnitude);
        if (e.kind === "early")
          clock += clamp(elapsed / e.duration) * Math.max(15, e.magnitude);
      }
      let lastProgress = 0,
        lastTime = 0;
      for (const { event, choice, path: detour, end } of segments) {
        if (second < event.second) {
          const raw = scheduledProgress(clock, duration);
          const before = scheduledProgress(lastTime, duration);
          const after = scheduledProgress(event.second, duration);
          return pointOnLine(
            path,
            lastProgress +
              (choice.from - lastProgress) *
                clamp((raw - before) / (after - before || 1)),
          );
        }
        if (second <= end)
          return pointOnLine(
            detour,
            (second - event.second) / (end - event.second || 1),
          );
        lastProgress = choice.to;
        lastTime = end;
      }
      const before = scheduledProgress(lastTime, duration);
      return pointOnLine(
        path,
        lastProgress +
          (1 - lastProgress) *
            clamp(
              (scheduledProgress(clock, duration) - before) / (1 - before || 1),
            ),
      );
    };
    const rows: PlaybackPoint[] = [];
    const actual: PlaybackPoint[] = [];
    let course = direction(path.line[0], path.line[1]);
    for (let second = 0; second <= duration; second += step) {
      const noiseX = (rng() - 0.5) * 4,
        noiseY = (rng() - 0.5) * 4;
      const here = locationAt(second);
      const previous = locationAt(Math.max(0, second - step));
      const speed = (meters(previous, here) * 3.6) / step;
      if (speed > 0.05) course = direction(previous, here);
      const sample = {
        second,
        vehicle_id: id,
        timestamp: iso(scenario, second),
        latitude: here[1],
        longitude: here[0],
        speed_kmh: +speed.toFixed(1),
        course,
      };
      actual.push(sample);
      const active = events.filter((event) => isActive(event, second));
      if (active.some((e) => e.kind === "gps" || e.kind === "delivery_loss"))
        continue;
      if (
        !active.length &&
        speed < 0.5 &&
        second % 18 !== 0 &&
        second !== duration
      )
        continue;
      const outlier = events.find(
        (e) =>
          e.kind === "outlier" &&
          second >= e.second &&
          second < e.second + step,
      );
      const noise = active.find((e) => e.kind === "gps_noise");
      const bias = active.find((e) => e.kind === "gps_bias");
      const spoof = active.find((e) => e.kind === "gps_spoof");
      const delivery = active.find((e) => e.kind === "delivery_delay");
      const repeat = active.find((e) => e.kind === "delivery_repeat");
      const receivedSecond = second + (delivery ? delivery.magnitude || 30 : 0);
      const sigma = noise ? noise.magnitude || 18 : 0;
      const spread = (sigma * Math.sqrt(3)) / 2;
      const [longitude, latitude] = offsetBy(
        here,
        noiseX * (1 + spread) +
          (outlier ? outlier.magnitude || 240 : 0) +
          (bias ? bias.magnitude || 35 : 0) +
          (spoof ? spoof.magnitude || 350 : 0),
        noiseY * (1 + spread) + (spoof ? (spoof.magnitude || 350) / 2 : 0),
      );
      rows.push({
        ...sample,
        latitude: +latitude.toFixed(7),
        longitude: +longitude.toFixed(7),
        ...(delivery ? { receivedSecond } : {}),
        ...(repeat
          ? { repeatSecond: receivedSecond + (repeat.magnitude || 6) }
          : {}),
      });
    }
    output[id] = rows;
    truth[id] = actual;
  }
  return { fleet: output, truth };
}

export function observedEvent(rows: PlaybackPoint[], cursor: number) {
  const end = rows.findIndex((p) => p.second > cursor);
  return (end === -1 ? rows : rows.slice(0, end)).filter(
    (point) => (point.receivedSecond ?? point.second) <= cursor,
  );
}

// Изолированный скачок GPS отделяется от последовательности точек схода.
export function analyze(
  rows: Point[],
  scenario: Scenario,
  startTimestamp?: number,
): Report {
  const route = getRoute(scenario.route),
    detected: Detected[] = [];
  const time = (p: Point) => Date.parse(p.timestamp);
  const metric = route.shape;
  const distances = rows.map((p) => distanceToRoute(coordinate(p), metric));
  const rejected = new Set<number>();
  for (let i = 1; i < rows.length - 1; i++) {
    const p = rows[i],
      a = rows[i - 1],
      b = rows[i + 1];
    if (
      time(b) - time(a) <= 40_000 &&
      meters(coordinate(a), coordinate(b)) < 75 &&
      meters(coordinate(p), coordinate(a)) > 120 &&
      meters(coordinate(p), coordinate(b)) > 120
    ) {
      detected.push({
        kind: "outlier",
        from: p.timestamp,
        to: p.timestamp,
        distance: Math.round(distances[i]),
        position: coordinate(p),
        track: [coordinate(p)],
      });
      rejected.add(i);
    }
  }
  let sequence: number[] = [];
  function closeDeviation() {
    if (sequence.length >= 2) {
      const first = rows[sequence[0]],
        last = rows[sequence.at(-1)!];
      const peak = sequence.reduce((best, i) =>
        distances[i] > distances[best] ? i : best,
      );
      detected.push({
        kind: "deviation",
        from: first.timestamp,
        to: last.timestamp,
        distance: Math.round(distances[peak]),
        position: coordinate(rows[peak]),
        track: sequence.map((i) => coordinate(rows[i])),
      });
    }
    sequence = [];
  }
  rows.forEach((p, i) => {
    const prev = rows[i - 1];
    if (prev && time(p) - time(prev) > 42_000) {
      closeDeviation();
      detected.push({
        kind: "gps",
        from: prev.timestamp,
        to: p.timestamp,
        distance: 0,
        position: coordinate(prev),
        track: [],
      });
    }
    if (rejected.has(i)) return;
    if (distances[i] > scenario.threshold) sequence.push(i);
    else closeDeviation();
  });
  closeDeviation();

  const start = startTimestamp ?? initialTime(scenario);
  const interval =
    (durationFor(scenario.schedule) - dwell) / (stops.length - 1);
  let nextIndex = 0;
  const stopRows = plannedStops(scenario).map((stop, i) => {
    const planned = start + Math.round(i * interval) * 1000;
    const index = rows.findIndex(
      (p, j) =>
        j >= nextIndex &&
        !rejected.has(j) &&
        meters(coordinate(p), stop.position) <= 12,
    );
    const actual = index === -1 ? null : rows[index].timestamp;
    if (index !== -1) nextIndex = index + 1;
    return {
      ...stop,
      planned: new Date(planned).toISOString(),
      actual,
      delta:
        actual === null
          ? null
          : Math.round((Date.parse(actual) - planned) / 1000),
    };
  });
  // Опережение и опоздание выводятся из расписания, а не из разметки симулятора.
  for (const stop of stopRows) {
    if (
      !stop.actual ||
      stop.delta === null ||
      (stop.delta >= -60 && stop.delta <= 180)
    )
      continue;
    const kind = stop.delta < 0 ? "early" : "late";
    detected.push({
      kind,
      from: stop.actual,
      to: stop.actual,
      distance: 0,
      position: stop.position,
      track: [],
    });
  }
  let slow: Point[] = [];
  function closeSlowSequence() {
    if (slow.length < 2) {
      slow = [];
      return;
    }
    const first = slow[0],
      last = slow.at(-1)!;
    const seconds = (time(last) - time(first)) / 1000;
    const movement = meters(coordinate(first), coordinate(last));
    const nearStop = stopRows.some(
      (stop) =>
        meters(stop.position, coordinate(first)) <= 25 ||
        meters(stop.position, coordinate(last)) <= 25,
    );
    const speeds = slow.map((point) => point.speed_kmh).sort((a, b) => a - b);
    const median = speeds[Math.floor(speeds.length / 2)];
    const kind =
      median <= 0.2 && movement < 10
        ? "stop"
        : median <= 1.2 && movement >= 15
          ? "traffic"
          : null;
    if (seconds >= 60 && !nearStop && kind) {
      detected.push({
        kind,
        from: first.timestamp,
        to: last.timestamp,
        distance: 0,
        position: coordinate(first),
        track: [],
      });
    }
    slow = [];
  }
  rows.forEach((p, i) => {
    if (i && time(p) - time(rows[i - 1]) > 42_000) closeSlowSequence();
    if (
      !rejected.has(i) &&
      distances[i] <= scenario.threshold &&
      p.speed_kmh < 1.5
    )
      slow.push(p);
    else closeSlowSequence();
  });
  closeSlowSequence();
  const missed = stopRows.filter((stop) => !stop.actual).length;
  const schedule = stopRows.filter(
    (stop) => stop.delta !== null && (stop.delta > 180 || stop.delta < -60),
  ).length;
  const departures = detected.filter((e) => e.kind === "deviation").length;
  const reasons = [
    missed ? "Пропущено остановок: " + missed : "",
    departures ? "Сходов с маршрута: " + departures : "",
    schedule ? "За пределами допуска: " + schedule : "",
  ].filter(Boolean);
  return {
    stops: stopRows,
    detected: detected.sort((a, b) => Date.parse(a.from) - Date.parse(b.from)),
    passed: reasons.length === 0,
    reasons,
  };
}

export function lastPoint(rows: PlaybackPoint[], cursor: number) {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].second <= cursor) lo = mid + 1;
    else hi = mid;
  }
  while (lo > 0) {
    const row = rows[--lo];
    if ((row.receivedSecond ?? row.second) <= cursor) return row;
  }
}

export function trackSegments(
  rows: Point[],
  outliers: Set<string> = new Set(),
) {
  const result: Coordinate[][] = [];
  let current: Coordinate[] = [];
  let previous: Point | undefined;
  for (const point of rows) {
    if (outliers.has(point.timestamp)) continue;
    if (
      previous &&
      Date.parse(point.timestamp) - Date.parse(previous.timestamp) > 42_000
    ) {
      if (current.length >= 2) result.push(current);
      current = [];
    }
    current.push(coordinate(point));
    previous = point;
  }
  if (current.length >= 2) result.push(current);
  return result;
}

function splitCsv(line: string) {
  const items: string[] = [];
  let cell = "",
    quoted = false,
    closed = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
        closed = true;
      } else cell += c;
    } else if (c === ",") {
      items.push(cell);
      cell = "";
      closed = false;
    } else if (c === '"' && cell === "" && !closed) quoted = true;
    else if (c === '"' || (closed && c.trim()))
      throw new Error("некорректные кавычки");
    else cell += c;
  }
  if (quoted) throw new Error("незакрытая кавычка");
  return [...items, cell];
}

export function parseTelemetry(
  text: string,
  name: string,
): { fleet: Fleet; start: number; end: number; count: number } {
  const raw = text.replace(/^\uFEFF/, "").trim();
  if (!raw) throw new Error("Файл пуст.");
  let input: unknown;
  let rowOffset = 1;
  if (name.toLowerCase().endsWith(".csv")) {
    const [header, ...lines] = raw.split(/\r?\n/);
    if (
      header
        .split(",")
        .map((value) => value.trim())
        .join(",") !== fields.join(",")
    )
      throw new Error("CSV: проверьте заголовок и порядок шести столбцов.");
    rowOffset = 2;
    input = lines.flatMap((line, i) => {
      if (!line.trim()) return [];
      try {
        const values = splitCsv(line).map((value) => value.trim());
        if (values.length !== fields.length || values.some((v) => v === ""))
          throw new Error("ожидалось шесть заполненных полей");
        return [
          {
            row: i + 2,
            value: Object.fromEntries(
              fields.map((field, j) => [
                field,
                j < 2 ? values[j] : Number(values[j]),
              ]),
            ),
          },
        ];
      } catch (error) {
        throw new Error("Строка " + (i + 2) + ": " + (error as Error).message);
      }
    });
  } else {
    try {
      const parsed: unknown = JSON.parse(raw);
      input = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      throw new Error("Не удалось прочитать JSON.");
    }
  }
  if (!Array.isArray(input) || input.length === 0)
    throw new Error("В файле нет точек.");
  const numeric = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n);
  const timestamp =
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i;
  const rows = input.map((item, index) => {
    const row = rowOffset === 2 ? item.row : index + 1;
    const data: unknown = rowOffset === 2 ? item.value : item;
    const point = data as Point | null;
    function error(field: string): never {
      throw new Error("Строка " + row + ": проверьте " + field + ".");
    }
    if (!point || typeof point !== "object") return error("формат точки");
    if (
      typeof point.vehicle_id !== "string" ||
      !point.vehicle_id.trim() ||
      /[\r\n]/.test(point.vehicle_id)
    )
      return error("vehicle_id");
    if (
      typeof point.timestamp !== "string" ||
      !timestamp.test(point.timestamp) ||
      !Number.isFinite(Date.parse(point.timestamp))
    )
      return error("timestamp с часовым поясом");
    if (!numeric(point.latitude) || Math.abs(point.latitude) > 90)
      return error("latitude");
    if (!numeric(point.longitude) || Math.abs(point.longitude) > 180)
      return error("longitude");
    if (!numeric(point.speed_kmh) || point.speed_kmh < 0)
      return error("speed_kmh");
    if (
      !numeric(point.course) ||
      !Number.isInteger(point.course) ||
      point.course < 0 ||
      point.course >= 360
    )
      return error("course");
    return { point, row, time: Date.parse(point.timestamp) };
  });
  let start = Infinity,
    end = -Infinity;
  for (const { time } of rows) {
    start = Math.min(start, time);
    end = Math.max(end, time);
  }
  const fleet: Fleet = Object.create(null);
  for (const { point, row, time } of rows) {
    const id = point.vehicle_id.trim();
    const list = (fleet[id] ??= []);
    const second = (time - start) / 1000;
    if (list.length && list.at(-1)!.second >= second)
      throw new Error(
        "Строка " +
          row +
          ": точки " +
          id +
          " должны идти в порядке возрастания времени.",
      );
    list.push({
      vehicle_id: id,
      timestamp: point.timestamp,
      latitude: point.latitude,
      longitude: point.longitude,
      speed_kmh: point.speed_kmh,
      course: point.course,
      second,
    });
  }
  return { fleet, start, end, count: rows.length };
}

export function exportTelemetry(fleet: Fleet, format: "csv" | "json") {
  const points = Object.values(fleet)
    .flat()
    .sort((a, b) => a.second - b.second);
  if (format === "json")
    return JSON.stringify(
      points.map(
        ({
          vehicle_id,
          timestamp,
          latitude,
          longitude,
          speed_kmh,
          course,
        }) => ({
          vehicle_id,
          timestamp,
          latitude,
          longitude,
          speed_kmh,
          course,
        }),
      ),
      null,
      2,
    );
  const escape = (value: string) =>
    /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  return [
    fields.join(","),
    ...points.map((p) =>
      [
        escape(p.vehicle_id),
        p.timestamp,
        p.latitude.toFixed(7),
        p.longitude.toFixed(7),
        p.speed_kmh,
        p.course,
      ].join(","),
    ),
  ].join("\n");
}
