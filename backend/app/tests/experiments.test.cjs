const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { test } = require("node:test");
const { ExperimentRunner } = require("../dist/experiment-runner.js");
const { foundation } = require("../dist/foundation.js");
const { GroundTruthStore } = require("../dist/ground-truth.store.js");
const { startServer } = require("../dist/main.js");
const { ModelClock } = require("../dist/model-clock.js");
const { ObservationsService } = require("../dist/observations.service.js");
const { FixtureSimProvider, fixtureSimulationInput } = require("../dist/sim.port.js");
const telemetry = require("../../../contracts/examples/telemetry.json");
const truth = require("../../../contracts/examples/ground-truth.json");
const { controlledTime } = require("./fixtures/controlled-time.cjs");

test("ModelClock anchors pause, resume, and rate changes at the same model time", () => {
  const clock = new ModelClock(100, 250, 10);
  assert.equal(clock.at(30), 120);
  clock.pause(30);
  assert.equal(clock.at(100), 120);
  clock.setRate(2, 100);
  assert.equal(clock.at(130), 120);
  clock.resume(130);
  assert.equal(clock.at(130), 120);
  assert.equal(clock.at(150), 160);
  clock.setRate(0.5, 150);
  assert.equal(clock.at(150), 160);
  assert.equal(clock.at(190), 180);
  assert.equal(clock.at(1000), 250);
});

test("server timer publishes by delivery time across pause, resume, rate change and the fixture boundary", async () => {
  const time = controlledTime();
  const observations = new ObservationsService(":memory:");
  const storage = new GroundTruthStore(":memory:");
  const provider = new FixtureSimProvider();
  // Deliveries may arrive from an adapter in arbitrary order.
  const sim = {
    revision: provider.revision,
    simulate(input) {
      const result = provider.simulate(input);
      result.deliveries.reverse();
      return result;
    },
    endAt: () => provider.endAt(),
  };
  const runner = new ExperimentRunner(sim, observations, storage, time);
  try {
    const input = fixtureSimulationInput();
    await assert.rejects(runner.start({ ...input, config: { ...input.config, seed: 1 } }),
      (error) => error.getStatus() === 400);
    const { experiment_id } = await runner.start(input);
    const publicationCount = () => observations.listPublications(experiment_id).length;
    assert.equal(publicationCount(), 0);

    time.tick(999);
    assert.equal(publicationCount(), 0); // measured_at alone does not make a point available.
    time.tick(1);
    assert.equal(publicationCount(), 1);
    const paused = runner.control({ command: "pause", experiment_id });
    assert.equal(paused.status, "paused");
    assert.equal(paused.model_at, "2026-11-28T08:00:01.000Z");
    assert.equal(time.hasTimer(), false);
    time.tick(60_000);
    assert.equal(publicationCount(), 1);

    const rate = runner.control({ command: "set_rate", experiment_id, playback_rate: 2 });
    assert.equal(rate.status, "paused");
    assert.equal(rate.model_at, paused.model_at);
    const resumed = runner.control({ command: "resume", experiment_id });
    assert.equal(resumed.status, "running");
    assert.equal(resumed.model_at, paused.model_at);
    time.tick(5_499);
    assert.equal(publicationCount(), 1);
    time.tick(1);
    assert.equal(publicationCount(), 2);

    const adjusted = runner.control({ command: "set_rate", experiment_id, playback_rate: 4 });
    assert.equal(adjusted.model_at, "2026-11-28T08:00:12.000Z");
    time.tick(7_500);
    assert.equal(publicationCount(), 4);
    assert.equal(runner.state(experiment_id).status, "running");
    time.tick(749);
    assert.equal(runner.state(experiment_id).status, "running");
    time.tick(1);
    assert.equal(time.hasTimer(), false);
    assert.equal(runner.state(experiment_id).status, "completed");
    assert.equal(runner.state(experiment_id).model_at, "2026-11-28T08:00:45.000Z");
    assert.throws(() => runner.control({ command: "resume", experiment_id }),
      (error) => error.getStatus() === 409);
    time.tick(100_000);
    assert.equal(publicationCount(), 4);
    assert.deepEqual(storage.get(experiment_id), [truth]);
  } finally {
    runner.onModuleDestroy();
    storage.onModuleDestroy();
    observations.onModuleDestroy();
  }
});

test("NestJS runs the complete fixture through SQLite without a browser or an external MATH process", { timeout: 10_000 }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "transit-fixture-run-"));
  const database = join(folder, "run.sqlite");
  const oldPath = process.env.TRANSIT_DB_PATH;
  process.env.TRANSIT_DB_PATH = database;
  let experimentId;
  try {
    const app = await startServer(0);
    try {
      const baseUrl = await app.getUrl();
      const endpoint = baseUrl + "/api/v1/experiments";
      const validateState = foundation.compile({ $ref: "foundation-v1#/$defs/ExperimentState" });

      async function command(body) {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-transit-mode"), "fixture");
        const state = await response.json();
        assert.ok(validateState(state), foundation.errorsText(validateState.errors));
        return state;
      }

      const initial = await command({ command: "start", config: fixtureSimulationInput().config });
      experimentId = initial.experiment_id;
      assert.equal(initial.status, "running");
      const { playback_rate } = await command({ command: "set_rate", experiment_id: experimentId, playback_rate: 1_000 });
      assert.equal(playback_rate, 1_000);

      // Inspect only the GPS store until the timer has published every packet.
      const observations = app.get(ObservationsService);
      const deadline = Date.now() + 2_000;
      while (observations.listPublications(experimentId).length < telemetry.length && Date.now() < deadline) {
        await wait(10);
      }
      assert.deepEqual(observations.list(experimentId),
        telemetry.map((delivery) => ({ experiment_id: experimentId, ...delivery })));
      await wait(10);

      const response = await fetch(endpoint + "/" + experimentId);
      assert.equal(response.status, 200);
      const state = await response.json();
      assert.ok(validateState(state), foundation.errorsText(validateState.errors));
      assert.equal(state.status, "completed");
      assert.equal(state.model_at, "2026-11-28T08:00:45.000Z");
    } finally {
      await app.close();
    }
    const store = new GroundTruthStore(database);
    try {
      assert.deepEqual(store.get(experimentId), [truth]);
    } finally {
      store.onModuleDestroy();
    }
  } finally {
    if (oldPath === undefined) delete process.env.TRANSIT_DB_PATH;
    else process.env.TRANSIT_DB_PATH = oldPath;
    rmSync(folder, { recursive: true, force: true });
  }
});
