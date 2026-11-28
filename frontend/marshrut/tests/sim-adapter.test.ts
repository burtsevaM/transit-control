import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SIM_FLAG_DELAYED,
  SIM_FLAG_OUTLIER,
  SIM_FLAG_REPEAT,
  sampleSimBusPose,
  simBundleToSessionData,
  simBusToReport,
} from "../lib/sim-adapter.ts";
import type { SimBundle, SimBusTrip, SimCartography } from "../lib/sim-types.ts";

const showcase = JSON.parse(
  readFileSync(
    new URL("../public/sim-data/surgut-showcase.json", import.meta.url),
    "utf8",
  ),
) as SimBundle;

const fleet100 = JSON.parse(
  readFileSync(
    new URL("../public/sim-data/surgut-100.json", import.meta.url),
    "utf8",
  ),
) as SimBundle;

const cartography = JSON.parse(
  readFileSync(
    new URL("../public/sim-data/surgut-cartography.json", import.meta.url),
    "utf8",
  ),
) as SimCartography;

test("simBundleToSessionData converts real surgut-showcase cleanly without leaking qa_truth", () => {
  const session = simBundleToSessionData(showcase);

  assert.equal(session.scenario.count, 4);
  assert.equal(session.scenario.start, "07:58");
  assert.deepEqual(session.scenario.events, []);
  assert.equal(session.initialSelected, "bus-02");
  assert.equal(session.initialCursor, 1233);
  assert.equal(session.start, Date.parse(showcase.meta.start_at));
  assert.equal(session.end, session.start + showcase.meta.duration_s * 1000);

  assert.deepEqual(Object.keys(session.fleet), [
    "bus-01",
    "bus-02",
    "bus-03",
    "bus-04",
  ]);
  assert.equal(Object.keys(session.truth).length, 4);
  assert.ok(session.truth["bus-02"].length > session.fleet["bus-02"].length);

  // Initial focus sits right on Surgut coordinates (bus-02 at initialCursor).
  assert.ok(session.initialFocus[0] > 73.35 && session.initialFocus[0] < 73.55);
  assert.ok(session.initialFocus[1] > 61.2 && session.initialFocus[1] < 61.3);

  // Delivery outage delays and repeats are preserved on bus-02 PlaybackPoints.
  assert.ok(
    session.fleet["bus-02"].some((p) => p.receivedSecond !== undefined),
  );
  assert.ok(session.fleet["bus-02"].some((p) => p.repeatSecond !== undefined));
});

test("simBusToReport uses real MATH filtered to cursorSeconds and never leaks qa_truth", () => {
  simBundleToSessionData(showcase);
  const bus03 = showcase.buses.find((b) => b.vehicle_id === "bus-03")!;
  const bus02 = showcase.buses.find((b) => b.vehicle_id === "bus-02")!;

  // Before bus-03 detour (detour confirmed 2010..2160s): zero deviations revealed.
  const beforeDetour = simBusToReport(bus03, 1500);
  assert.equal(
    beforeDetour.detected.filter((d) => d.kind === "deviation").length,
    0,
  );
  const visitedAt1500 = beforeDetour.stops.filter((s) => s.actual !== null);
  assert.ok(visitedAt1500.length > 0 && visitedAt1500.length < 14);

  // Mid-detour: partial confirmed deviation appears.
  const midDetour = simBusToReport(bus03, 2080);
  const midDev = midDetour.detected.find((d) => d.kind === "deviation");
  assert.ok(midDev);
  assert.ok(midDev.distance >= 520);
  assert.ok(midDev.track.length < bus03.math!.deviations[0].track.length);

  // End of trip: full MATH report with 14/14 stops and full confirmed detour.
  const endBus03 = simBusToReport(bus03, 2500);
  assert.equal(endBus03.passed, true);
  assert.equal(endBus03.stops.filter((s) => s.actual !== null).length, 14);
  const fullDev = endBus03.detected.find((d) => d.kind === "deviation");
  assert.ok(fullDev);
  assert.equal(fullDev.track.length, bus03.math!.deviations[0].track.length);

  // bus-02 before camera impairments (t=1300): no future outage/repeat/gps leaked.
  const bus02Early = simBusToReport(bus02, 1300);
  assert.equal(bus02Early.detected.length, 0);

  // bus-02 after camera impairments (t=1700): observable GPS gap, delay, repeat detected;
  // QA-only events like traffic or gps_drift never appear directly from qa_truth.
  const bus02After = simBusToReport(bus02, 1700);
  const kinds = new Set(bus02After.detected.map((d) => d.kind));
  assert.ok(kinds.has("gps"));
  assert.ok(kinds.has("delivery_delay"));
  assert.ok(kinds.has("delivery_repeat"));
  assert.ok(!kinds.has("traffic"));
  assert.ok(!kinds.has("gps_noise"));
});

test("sampleSimBusPose respects rx vs mx, smooth<=15s interpolation, gaps>15s, and repeats", () => {
  const bus02 = showcase.buses.find((b) => b.vehicle_id === "bus-02")!;

  // Before first received packet.
  assert.equal(sampleSimBusPose(bus02, 1000, true), null);

  // Exact tick at start (rx=1220, mx=1220).
  const atStart = sampleSimBusPose(bus02, 1220, true)!;
  assert.equal(atStart.quality, "observed");
  assert.equal(atStart.active, true);
  assert.equal(atStart.accuracyM, 5);

  // Mid-interval 1225: smooth=true interpolates as estimated, smooth=false holds observed.
  const smoothMid = sampleSimBusPose(bus02, 1225, true)!;
  const rawMid = sampleSimBusPose(bus02, 1225, false)!;
  assert.equal(smoothMid.quality, "estimated");
  assert.equal(rawMid.quality, "observed");
  assert.equal(rawMid.lon, bus02.lon[0]);
  assert.equal(rawMid.lat, bus02.lat[0]);

  // Inside 40s GPS loss gap (1570 -> 1610): must be marked unknown, never interpolated.
  const inGap = sampleSimBusPose(bus02, 1595, true)!;
  assert.equal(inGap.quality, "unknown");
  assert.equal(inGap.active, true);

  // Inside delivery_outage (1618..1658): packets 1620..1650 arrive at 1658..1661.
  // At 1640, latest received is still mx=1610 -> age 30s > 15s -> unknown.
  const inOutage = sampleSimBusPose(bus02, 1640, true)!;
  const idx1610 = bus02.mx.indexOf(1610);
  assert.equal(inOutage.quality, "unknown");
  assert.equal(inOutage.lon, bus02.lon[idx1610]);
  assert.equal(inOutage.lat, bus02.lat[idx1610]);

  // At delivery_repeat arrival (rx=1682, mx=1670): must NOT jump backwards behind mx=1680.
  const idx1680 = bus02.mx.indexOf(1680);
  const atRepeat = sampleSimBusPose(bus02, 1682, false)!;
  assert.equal(atRepeat.lon, bus02.lon[idx1680]);
  assert.equal(atRepeat.lat, bus02.lat[idx1680]);

  // Past end of trip.
  const finished = sampleSimBusPose(bus02, 2500, true)!;
  assert.equal(finished.active, false);
  assert.equal(finished.quality, "unknown");
});

test("sampleSimBusPose handles heading wrap, delayed causality, outliers, and null accuracy", () => {
  const synth: SimBusTrip = {
    vehicle_id: "bus-test",
    trip_id: "t-1",
    route_id: "r-1",
    route_label: "№ 1",
    rx: [10, 20, 30, 70, 72],
    mx: [10, 20, 30, 40, 20],
    lon: [73.4, 73.41, 73.5, 73.42, 73.41],
    lat: [61.25, 61.26, 61.35, 61.27, 61.26],
    spd: [20, 30, 40, 25, 30],
    hdg: [350, 10, 90, 20, 10],
    acc: [-1, -1, 5, 5, -1],
    flg: [0, 0, SIM_FLAG_OUTLIER, SIM_FLAG_DELAYED, SIM_FLAG_REPEAT],
  };

  // Shortest-arc heading interpolation: 350 -> 10 at t=0.5 gives 0 deg, null accuracy preserved.
  const wrap = sampleSimBusPose(synth, 15, true)!;
  assert.equal(wrap.quality, "estimated");
  assert.ok(Math.abs(wrap.headingDeg - 0) < 1e-6 || Math.abs(wrap.headingDeg - 360) < 1e-6);
  assert.equal(wrap.accuracyM, null);
  assert.ok(Math.abs(wrap.lon - 73.405) < 1e-6);

  // Never interpolate into an outlier (sample at mx=30 has SIM_FLAG_OUTLIER).
  const beforeOutlier = sampleSimBusPose(synth, 25, true)!;
  assert.equal(beforeOutlier.lon, 73.41);
  assert.equal(beforeOutlier.quality, "observed");

  // Delayed packet (mx=40, rx=70) must NOT be visible at second=35!
  const beforeDelay = sampleSimBusPose(synth, 35, true)!;
  assert.equal(beforeDelay.lon, 73.5);
  assert.equal(beforeDelay.flags, SIM_FLAG_OUTLIER);
});

test("surgut-100 fleet and surgut-cartography meet scale and geometry contracts", () => {
  const session100 = simBundleToSessionData(fleet100);
  assert.equal(fleet100.meta.vehicles, 100);
  assert.equal(fleet100.meta.trips, 200);
  assert.equal(fleet100.buses.length, 100);
  assert.ok(fleet100.meta.deliveries > 25_000);

  // All 100 buses have active poses at initialCursor (1260s jam overlap).
  const activeAtStart = fleet100.buses.filter((b) => {
    const pose = sampleSimBusPose(b, session100.initialCursor, true);
    return pose !== null && pose.active;
  });
  assert.equal(activeAtStart.length, 100);

  // Cartography matches 352 roads + 861 buildings with realistic 3m-stepped heights.
  assert.equal(cartography.roads.length, 352);
  assert.equal(cartography.buildings.length, 861);
  for (const b of cartography.buildings) {
    assert.ok(b.height_m >= 9 && b.height_m <= 27);
    assert.equal(b.height_m % 3, 0);
    assert.ok(b.outline.length >= 3);
  }
});
