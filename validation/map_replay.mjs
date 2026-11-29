import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  activeSimTrips, hydrateRun, sampleSimBusPose, simBusToReport, simTripRows,
} from "../frontend/marshrut/lib/sim-adapter.ts";
import { coordinate, observedEvent, trackSegments } from "../frontend/marshrut/lib/telemetry.ts";

const path = process.argv[2];
assert.ok(path, "Usage: node validation/map_replay.mjs <saved-run.json>");
const run = JSON.parse(readFileSync(path, "utf8"));
assert.equal(run.id, "surgut-showcase");
assert.equal(run.mode, "computed");
assert.equal(new Date(run.meta.start_at).toISOString(), "2026-11-28T02:58:00.000Z");

const bundle = hydrateRun(run);
const trips = activeSimTrips(bundle, 1252);
const detour = trips.get("bus-03");
const signal = trips.get("bus-02");
assert.equal(detour?.trip_id, "surgut-demo-10-02");
assert.equal(signal?.trip_id, "surgut-showcase-loop-cam");
const deviations = (cursor) => simBusToReport(detour, cursor).detected.filter(({ kind }) => kind === "deviation");
const [event] = deviations(2170);
assert.equal(deviations(2170).length, 1);
assert.equal(event.from, "2026-11-28T03:31:30.000Z");
assert.equal(event.to, "2026-11-28T03:34:00.000Z");
assert.equal(Math.round(event.distance), 527);
assert.equal(deviations(2009).length, 0);
assert.equal(deviations(2169).length, 0);
assert.deepEqual(deviations(2170), [event]);
assert.ok(!simBusToReport(signal, 2170).detected.some(({ kind }) => kind === "deviation"));

const rows = simTripRows(signal);
const before = rows.find(({ second }) => second === 1570);
const after = rows.find(({ second }) => second === 1610);
assert.equal(sampleSimBusPose(signal, 1565, true, 1570).quality, "estimated");
const stalePose = sampleSimBusPose(signal, 1590, true, 1610);
assert.equal(stalePose.quality, "unknown");
assert.deepEqual([stalePose.lon, stalePose.lat], coordinate(before));
assert.equal(sampleSimBusPose(signal, 1610).quality, "observed");
const actualTrack = trackSegments(observedEvent(rows, 1658));
const samePoint = ([lon, lat], point) => lon === point.longitude && lat === point.latitude;
assert.ok(actualTrack.some((segment) => samePoint(segment.at(-1), before)), "Track ends before the gap");
assert.ok(actualTrack.some((segment) => samePoint(segment[0], after)), "Track restarts after the gap");

console.log("QA · 13: подтверждение, перемотка и разрыв GPS прошли.");
