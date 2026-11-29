import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { exportTelemetry, parseTelemetry, trackSegments } from "../frontend/marshrut/lib/telemetry.ts";

const fixture = (name) => readFileSync(new URL(`./scenarios/web-track/${name}`, import.meta.url), "utf8");
const expected = JSON.parse(fixture("track.json"));

for (const format of ["csv", "json"]) {
  test(`трек двух автобусов сохраняет шесть полей при экспорте и импорте ${format}`, () => {
    const name = `track.${format}`;
    const input = parseTelemetry(fixture(name), name);
    const exported = exportTelemetry(input.fleet, format);
    const restored = parseTelemetry(exported, name);

    assert.equal(restored.count, 6);
    assert.deepEqual(Object.keys(restored.fleet), ["QA-01", "QA-02"]);
    assert.deepEqual(JSON.parse(exportTelemetry(restored.fleet, "json")), expected);
    assert.deepEqual(trackSegments(restored.fleet["QA-01"]).map((segment) => segment.length), [2]);
    assert.deepEqual(trackSegments(restored.fleet["QA-02"]).map((segment) => segment.length), [3]);
  });
}

test("импорт CSV указывает строку повтора, запоздавшей точки и некорректного курса", () => {
  assert.throws(() => parseTelemetry(fixture("duplicate.csv"), "track.csv"), /Строка 5: точки QA-01/);
  assert.throws(() => parseTelemetry(fixture("late.csv"), "track.csv"), /Строка 7: точки QA-01/);
  assert.throws(() => parseTelemetry(fixture("invalid.csv"), "track.csv"), /Строка 5: проверьте course/);
});
