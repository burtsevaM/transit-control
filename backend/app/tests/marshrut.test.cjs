const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { startServer } = require("../dist/main.js");

test("Marshrut runs real SIM and MATH, resumes an async job, and reopens its saved package", {
  timeout: 60_000,
  skip: !process.env.TRANSIT_SIM_PYTHON && "Set TRANSIT_SIM_PYTHON to the configured Python interpreter",
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "marshrut-test-"));
  process.env.TRANSIT_SIM_RUNS_DIR = directory;
  process.env.TRANSIT_DB_PATH = ":memory:";
  let app;
  try {
    app = await startServer(0);
    const base = (await app.getUrl()) + "/api/sim";
    const catalog = await fetch(base + "/catalog");
    assert.equal(catalog.status, 200);
    assert.match(JSON.stringify(await catalog.json()), /surgut-10-forward/);

    const id = randomUUID();
    const settings = {
      vehicles: 2, trips: 2, headway_s: 20, sample_interval_s: 10, route: "mixed",
      date: "2026-11-28", start: "07:58", seed: 729, threshold: 132,
      events: [{ kind: "gps_loss", vehicle: 1, second: 100, duration: 1350, parameters: {} }],
    };
    const submit = (input) => fetch(base + "/run", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Marshrut-Job": id, Prefer: "respond-async" },
      body: JSON.stringify({ settings: input }),
    });
    const started = await submit(settings);
    assert.equal(started.status, 202);
    assert.deepEqual(await started.json(), { status: "pending", job: id });
    const duplicate = await submit(settings);
    assert.ok([200, 202].includes(duplicate.status));
    await duplicate.arrayBuffer();
    const conflict = await submit({ ...settings, threshold: 160 });
    assert.equal(conflict.status, 409);
    await conflict.arrayBuffer();

    const signal = AbortSignal.timeout(45_000);
    let response;
    for (;;) {
      response = await fetch(base + "/run?job=" + id, { signal });
      if (response.status !== 202) break;
      await response.arrayBuffer();
      await wait(100, undefined, { signal });
    }
    assert.equal(response.status, 200);
    const bundle = await response.json();
    assert.equal(bundle.mode, "computed");
    assert.equal(bundle.meta.threshold_m, 132);
    assert.equal(bundle.meta.seed, 729);
    assert.ok(bundle.deliveries.length > 0);
    assert.deepEqual(bundle.trips.map((trip) => trip.math.verdict), ["fail", "pass"]);
    assert.equal(bundle.ground_truth, undefined);

    const qa = await fetch(base + "/qa?key=" + bundle.run_id);
    assert.equal(qa.status, 200);
    assert.ok((await qa.json()).ground_truth);

    await app.close();
    app = undefined;
    app = await startServer(0);
    const restored = await fetch((await app.getUrl()) + "/api/sim/run?key=" + bundle.run_id);
    assert.equal(restored.status, 200);
    assert.deepEqual(await restored.json(), bundle);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
