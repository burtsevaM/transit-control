import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyze,
  demo,
  distanceToRoute,
  exportTelemetry,
  generate,
  getRoute,
  parseTelemetry,
  trackSegments,
  type Scenario,
} from "../lib/telemetry.ts";

const scenario: Scenario = { ...demo, count: 3 };
const fleet = generate(scenario);

test("одинаковый seed и сценарий воспроизводят телеметрию", () => {
  assert.deepEqual(generate(scenario), fleet);
  assert.notDeepEqual(generate({ ...scenario, seed: 43 }), fleet);
});

test("анализ различает нормальный рейс, сход и наблюдаемый разрыв данных", () => {
  const deviation = analyze(fleet.V01, scenario);
  const normal = analyze(fleet.V02, scenario);
  const gap = analyze(fleet.V03, scenario);
  assert.equal(normal.passed, true);
  assert.equal(deviation.passed, false);
  assert.ok(
    deviation.detected.some(
      (event) =>
        event.kind === "deviation" &&
        event.distance > 150 &&
        event.track.length > 1,
    ),
  );
  assert.ok(gap.detected.some((event) => event.kind === "gps"));
  assert.equal(trackSegments(fleet.V03).length, 2);
  assert.equal(
    distanceToRoute(
      getRoute(scenario.route).shape[1],
      getRoute(scenario.route).shape,
    ),
    0,
  );
});

test("CSV/JSON round trip сохраняет шесть полей и порядок потока", () => {
  for (const format of ["csv", "json"] as const) {
    const imported = parseTelemetry(
      exportTelemetry(fleet, format),
      "track." + format,
    );
    assert.deepEqual(Object.keys(imported.fleet), Object.keys(fleet));
    assert.deepEqual(imported.fleet.V01, fleet.V01);
  }
});

test("импорт принимает только корректные точки и объясняет ошибку строки", () => {
  const point = {
    vehicle_id: "V01",
    timestamp: "2025-09-19T01:53:08Z",
    latitude: 61.036896,
    longitude: 76.09333,
    speed_kmh: 2,
    course: 112,
  };
  assert.equal(parseTelemetry(JSON.stringify(point), "track.json").count, 1);
  assert.throws(
    () =>
      parseTelemetry(JSON.stringify({ ...point, course: 360 }), "track.json"),
    /Строка 1.*course/,
  );
  assert.throws(
    () => parseTelemetry(JSON.stringify([point, point]), "track.json"),
    /Строка 2.*возрастания/,
  );
});
