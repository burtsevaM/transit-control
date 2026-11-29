const assert = require("node:assert/strict");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { startServer } = require("../dist/main.js");
const { GroundTruthStore } = require("../dist/ground-truth.store.js");
const { SimulationAdapter } = require("../dist/simulation.adapter.js");
const scenario = require("../../../data/simulation/surgut-input.json");

function inputFor(revision) {
  const input = structuredClone(scenario);
  input.config.inputs.simulator = revision;
  return input;
}

test("a missing Python SIM executable reports a diagnostic reason", async () => {
  const python = join(tmpdir(), "transit-sim-missing-executable-" + process.pid);
  const adapter = new SimulationAdapter("sim-engine-2", python);
  await assert.rejects(adapter.simulate(inputFor("sim-engine-2")),
    (error) => error.getStatus() === 503 && error.getResponse().code === "sim_python_unavailable");
});

test("Python SIM drives the live NDJSON feed with two buses, trip handoff and GPS loss", {
  timeout: 20_000, skip: process.env.TRANSIT_SIM_PYTHON ? false : "Set TRANSIT_SIM_PYTHON to the configured Python interpreter",
}, async () => {
  process.env.TRANSIT_DB_PATH = ":memory:";
  process.env.TRANSIT_DISABLE_MATH = "1";
  const legacy = await new SimulationAdapter("sim-engine-1", process.env.TRANSIT_SIM_PYTHON)
    .simulate(inputFor("sim-engine-1"));
  assert.equal(legacy.deliveries.length, 55);
  assert.equal(legacy.mode, "computed");

  const app = await startServer(0);
  const client = new AbortController();
  const deadline = AbortSignal.timeout(10_000);
  try {
    const base = (await app.getUrl()) + "/api/v1/experiments";
    async function post(path, body) {
      return fetch(base + path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: deadline,
      });
    }

    const broken = inputFor("sim-engine-2");
    broken.config.inputs.cartography = "wrong-revision";
    const failure = await post("/sim", broken);
    assert.equal(failure.status, 502);
    const diagnostic = await failure.json();
    assert.equal(diagnostic.code, "sim_process_failed");
    assert.match(diagnostic.detail, /Input versions must match cartography/);

    const prepared = inputFor("sim-engine-2");
    const response = await post("/sim", prepared);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("x-transit-mode"), "computed");
    const start = await response.json();
    const id = start.experiment_id;
    assert.equal(start.status, "running");

    const live = await fetch(base + "/" + id + "/telemetry?follow=1", {
      signal: AbortSignal.any([deadline, client.signal]),
    });
    assert.equal(live.status, 200);
    assert.equal(live.headers.get("x-transit-mode"), "computed");
    const accelerated = await post("", { command: "set_rate", experiment_id: id, playback_rate: 1_000 });
    assert.equal(accelerated.status, 200);
    assert.equal(accelerated.headers.get("x-transit-mode"), "computed");
    await accelerated.json();

    const reader = live.body.getReader();
    const decoder = new TextDecoder();
    const emitted = [];
    let buffer = "";
    while (emitted.length < 54) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();
      emitted.push(...lines.map(JSON.parse));
    }
    client.abort();
    assert.equal(emitted.length, 54);
    assert.ok(emitted.every((item) => item.experiment_id === id));
    assert.doesNotMatch(JSON.stringify(emitted), /ground_truth|executed_events|completed_at/);
    const deliveries = emitted.map(({ delivery }) => delivery);
    const ids = deliveries.map(({ observation }) => observation.observation_id);
    assert.equal(new Set(ids).size, ids.length);
    const first = (vehicle, trip) => deliveries.find(({ observation }) =>
      observation.vehicle_id === vehicle && observation.trip_id === trip)?.observation.measured_at;
    assert.equal(first("bus-01", "surgut-01"), "2026-11-28T08:00:00Z");
    assert.equal(first("bus-02", "surgut-02"), "2026-11-28T08:01:00Z");
    assert.equal(first("bus-01", "surgut-03"), "2026-11-28T08:04:10Z");
    assert.equal(first("bus-02", "surgut-03"), undefined);
    assert.ok(deliveries.some(({ observation, received_at }) => Date.parse(received_at) > Date.parse(observation.measured_at)));
    const gap = deliveries.filter(({ observation: o }) => o.vehicle_id === "bus-01" &&
      Date.parse(o.measured_at) > Date.parse("2026-11-28T08:00:50Z") &&
      Date.parse(o.measured_at) < Date.parse("2026-11-28T08:01:30Z"));
    assert.deepEqual(gap, []);

    const store = app.get(GroundTruthStore);
    const facts = store.getTripFacts(id);
    assert.equal(facts.length, 3);
    const previous = facts.find(({ trip_id }) => trip_id === "surgut-01");
    const next = facts.find(({ trip_id }) => trip_id === "surgut-03");
    assert.equal(previous.completed_at, "2026-11-28T08:04:08.360241Z");
    assert.equal(next.active_from, previous.completed_at);
    assert.equal(previous.vehicle_id, next.vehicle_id);
    assert.ok(store.get(id).find(({ trip_id }) => trip_id === "surgut-01").executed_events
      .some(({ kind }) => kind === "gps_loss"));

    let archive;
    for (let i = 0; i < 50; i++) {
      const saved = await fetch(base + "/replays/" + start.replay_key, { signal: deadline });
      assert.equal(saved.status, 200);
      archive = await saved.json();
      if (archive.state.status === "completed") break;
      await wait(20);
    }
    assert.equal(archive.state.status, "completed");
    assert.deepEqual(archive.inputs, prepared);
    assert.deepEqual(archive.tracks, deliveries);
    assert.deepEqual(archive.analyses, []);
  } finally {
    client.abort();
    await app.close();
  }
});
