import assert from "node:assert/strict";
import { test } from "node:test";
import {
  coordinate,
  demo,
  generateRun,
  getRoute,
  isActive,
  lastPoint,
  meters,
  observedEvent,
  type EventKind,
  type PlaybackPoint,
  type Scenario,
  type ScenarioEvent,
} from "../lib/telemetry.ts";
import {
  busStatus,
  classifyStatus,
  reliableSamples,
} from "../lib/vehicle-status.ts";

const baseline: Scenario = { ...demo, count: 1, events: [] };
const source = generateRun(baseline);
const kinds: EventKind[] = [
  "deviation",
  "shortcut",
  "traffic",
  "breakdown",
  "departure_offset",
  "gps_noise",
  "outlier",
  "gps_bias",
  "gps_spoof",
  "gps",
  "delivery_delay",
  "delivery_repeat",
  "delivery_loss",
];
const event = (kind: EventKind, second = 1200): ScenarioEvent => ({
  id: kind,
  kind,
  vehicle: 1,
  second,
  duration: 180,
  magnitude: kind === "outlier" ? 62 : 30,
});
const at = (rows: PlaybackPoint[], second: number) =>
  rows.find((point) => point.second === second);
const build = (kind: EventKind) =>
  generateRun({
    ...baseline,
    events: [event(kind, kind === "departure_offset" ? 0 : 1200)],
  });

test("границы статусов, отсутствие прогноза и приоритет качества GPS", () => {
  for (const [seconds, tone] of [
    [60, "blue"],
    [61, "warning"],
    [299, "warning"],
    [300, "critical"],
    [-61, "blue"],
  ] as const)
    assert.equal(classifyStatus(null, null, seconds).tone, tone);
  assert.equal(classifyStatus(null, null, 160).value, "+02:40");
  assert.equal(classifyStatus(null, null, null).label, "Нет прогноза");
  assert.equal(classifyStatus(null, 187, 380).label, "Вне маршрута");
  assert.equal(classifyStatus("Нет GPS", 187, 380).label, "Нет GPS");
});

test("события движения меняют траекторию, а события наблюдения сохраняют истинный путь", () => {
  for (const kind of kinds) {
    const run = build(kind);
    assert.deepEqual(run, build(kind), kind + " воспроизводится по seed");
    const movement = kinds.indexOf(kind) < 5;
    const actual = at(run.truth.V01, kind === "departure_offset" ? 90 : 1290)!;
    const expected = at(source.truth.V01, actual.second)!;
    if (movement)
      assert.ok(meters(coordinate(actual), coordinate(expected)) > 0.2, kind);
    else
      assert.deepEqual(
        run.truth.V01,
        source.truth.V01,
        kind + " меняет только наблюдение",
      );
    if (kind === "gps" || kind === "delivery_loss")
      assert.equal(at(run.fleet.V01, 1200), undefined);
    if (
      kind === "gps_noise" ||
      kind === "gps_bias" ||
      kind === "gps_spoof" ||
      kind === "outlier"
    ) {
      const sample = at(run.fleet.V01, 1200)!;
      const truth = at(run.truth.V01, 1200)!;
      assert.ok(
        meters(coordinate(sample), coordinate(truth)) >
          (kind === "gps_noise" ? 2 : 20),
        kind,
      );
    }
  }
});

test("задержка и повтор не создают новой позиции или лишней точки", () => {
  const { fleet } = build("delivery_delay");
  const received = at(fleet.V01, 1200)!;
  assert.equal(received.receivedSecond, 1230);
  assert.notEqual(lastPoint(fleet.V01, 1229)?.second, 1200);
  assert.equal(lastPoint(fleet.V01, 1230)?.second, 1200);
  const repeats = build("delivery_repeat").fleet.V01;
  assert.equal(at(repeats, 1200)?.repeatSecond, 1230);
  assert.equal(
    observedEvent(repeats, 1230).filter((point) => point.second === 1200)
      .length,
    1,
  );
});

test("перекрытие схода, потери GPS и доставки допускает восстановление без синтетических точек", () => {
  const events = [
    event("deviation"),
    event("gps", 1230),
    event("delivery_delay", 1224),
  ];
  const scenario = { ...baseline, events };
  const { fleet, truth } = generateRun(scenario);
  assert.deepEqual(truth, build("deviation").truth);
  assert.ok(isActive(events[1], 1230) && !isActive(events[1], 1410));
  assert.ok(truth.V01.some((point) => point.second === 1290));
  assert.ok(!fleet.V01.some((point) => point.second === 1290));
  assert.equal(at(fleet.V01, 1224)?.receivedSecond, 1254);
  assert.ok(at(fleet.V01, 1410));
});

test("мониторинг удерживает последнюю надёжную точку при скачке и восстанавливается", () => {
  const start = getRoute(baseline.route).shape[0];
  const point = (second: number, longitude: number): PlaybackPoint => ({
    second,
    longitude,
    latitude: start[1],
    speed_kmh: 8,
    course: 90,
    vehicle_id: "V01",
    timestamp: new Date(second * 1000).toISOString(),
  });
  const old = point(0, start[0]),
    bad = point(6, start[0] + 0.01),
    good = point(12, start[0] + 0.00005);
  assert.deepEqual(reliableSamples([old, bad, good], 6), [old]);
  assert.deepEqual(reliableSamples([old, bad, good], 12), [old, good]);
  const report = { stops: [], detected: [], passed: true, reasons: [] };
  assert.equal(
    busStatus([old, bad, good], 8, report, baseline).quality,
    "Позиция не подтверждена",
  );
  assert.equal(busStatus([old, bad, good], 50, report, baseline).quality, null);
  assert.equal(
    busStatus([old, bad, good], 55, report, baseline).quality,
    "Данные устарели",
  );
});
