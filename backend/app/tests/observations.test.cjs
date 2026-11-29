const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { Worker } = require("node:worker_threads");
const { ObservationsService } = require("../dist/observations.service.js");
const [first, second] = require("../../../contracts/examples/telemetry.json");

function temporaryDatabase(t) {
  const folder = mkdtempSync(join(tmpdir(), "transit-observations-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, "observations.sqlite");
}

test("canonical input and delivery retries keep one measurement and its initial availability", () => {
  const service = new ObservationsService(":memory:");
  try {
    const before = Date.now();
    const saved = service.ingest("run", first.observation);
    assert.deepEqual(saved.observation, first.observation);
    assert.ok(Date.parse(saved.received_at) >= before && Date.parse(saved.received_at) <= Date.now());
    assert.deepEqual(service.ingest("run", {
      ...first,
      observation: { ...first.observation, measured_at: "2026-11-28T13:00:00+05:00" },
    }), saved);

    for (const change of [{ trip_id: "other-trip" }, { speed_kmh: 1 }, { measured_at: second.observation.measured_at }]) {
      assert.throws(() => service.ingest("run", { ...first.observation, ...change }),
        (error) => error.getStatus() === 409 && error.getResponse().code === "observation_conflict");
    }
    assert.throws(() => service.ingest("run", { ...first, received_at: "not a timestamp" }),
      (error) => error.getStatus() === 400);
    assert.deepEqual(service.listPublications("run"), [{ cursor: 1, ...saved }]);
    assert.deepEqual(service.ingest("another-run", first), { experiment_id: "another-run", ...first });
  } finally {
    service.onModuleDestroy();
  }
});

test("out-of-order delivery, measured bounds, and availability survive reopening the database", (t) => {
  const path = temporaryDatabase(t);
  const late = { ...first, received_at: "2026-11-28T08:01:00Z" };
  const precise = {
    ...first,
    observation: { ...first.observation, observation_id: "precise", measured_at: "2026-11-28T08:00:00.0002Z" },
  };
  const otherTrip = { ...first.observation, observation_id: "other-trip-point", trip_id: "other-trip" };
  const writer = new ObservationsService(path);
  try {
    writer.ingest("run", second);
    writer.ingest("run", late);
    writer.ingest("run", precise);
    writer.ingest("run", otherTrip);
    writer.ingest("another-run", first);
  } finally {
    writer.onModuleDestroy();
  }

  const reader = new ObservationsService(path);
  try {
    const observations = reader.list("run", { tripId: first.observation.trip_id });
    assert.deepEqual(observations.map(({ observation }) => observation.observation_id), ["obs-01", "precise", "obs-02"]);
    assert.deepEqual(observations[0], { experiment_id: "run", ...late });
    assert.deepEqual(reader.ingest("run", first), observations[0]);
    assert.deepEqual(reader.list("run", {
      tripId: first.observation.trip_id,
      from: "2026-11-28T13:00:00.0001+05:00",
      to: second.observation.measured_at,
    }), [observations[1]]);
    assert.deepEqual(reader.list("run", {
      tripId: first.observation.trip_id, availableThrough: second.received_at,
    }), [observations[1], observations[2]]);
    assert.deepEqual(reader.list("run", { tripId: "other-trip" })[0].observation, otherTrip);
    assert.equal(reader.list("another-run").length, 1);

    const publications = reader.listPublications("run");
    assert.deepEqual(publications.map(({ observation }) => observation.observation_id),
      ["obs-02", "obs-01", "precise", "other-trip-point"]);
    assert.deepEqual(reader.listPublications("run", publications[1].cursor), publications.slice(2));
  } finally {
    reader.onModuleDestroy();
  }
});

test("concurrent connections return the winning record and publish once", { timeout: 15_000 }, async (t) => {
  const path = temporaryDatabase(t);
  const gate = new SharedArrayBuffer(4);
  const deliveries = [first, { ...first, received_at: second.received_at }];
  const workers = deliveries.map((delivery) => new Worker(join(__dirname, "fixtures/ingest-worker.cjs"), {
    workerData: { gate, delivery, databasePath: path },
  }));
  try {
    const ready = await Promise.all(workers.map((worker) => once(worker, "message")));
    assert.deepEqual(ready, [["ready"], ["ready"]]);
    const results = Promise.all(workers.map((worker) => once(worker, "message")));
    const signal = new Int32Array(gate);
    Atomics.store(signal, 0, 1);
    Atomics.notify(signal, 0, workers.length);
    const [[left], [right]] = await results;
    assert.deepEqual(left, right);
    assert.deepEqual(left.observation, first.observation);
    assert.ok(deliveries.some((delivery) => delivery.received_at === left.received_at));

    const service = new ObservationsService(path);
    try {
      assert.deepEqual(service.list("run"), [left]);
      assert.deepEqual(service.listPublications("run"), [{ cursor: 1, ...left }]);
    } finally {
      service.onModuleDestroy();
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
});

test("a failed publication rolls back the observation and the delivery can be retried", (t) => {
  const path = temporaryDatabase(t);
  const service = new ObservationsService(path);
  const fault = new DatabaseSync(path);
  try {
    fault.exec(`
      CREATE TRIGGER fail_publication BEFORE INSERT ON observation_publications
      BEGIN SELECT RAISE(ABORT, 'publication failed'); END;
    `);
    assert.throws(() => service.ingest("run", first), /publication failed/);
    assert.deepEqual(service.list("run"), []);
    assert.deepEqual(service.listPublications("run"), []);
    fault.exec("DROP TRIGGER fail_publication");
    const saved = service.ingest("run", first);
    assert.deepEqual(service.listPublications("run"), [{ cursor: 1, ...saved }]);
  } finally {
    fault.close();
    service.onModuleDestroy();
  }
});

test("opening a pre-import database preserves existing SIM publications", (t) => {
  const path = temporaryDatabase(t);
  const legacy = new DatabaseSync(path);
  try {
    legacy.exec(`
      CREATE TABLE observations (
        experiment_id TEXT NOT NULL, observation_id TEXT NOT NULL, trip_id TEXT NOT NULL,
        measured_key TEXT NOT NULL, received_at TEXT NOT NULL, received_key TEXT NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY (experiment_id, observation_id)
      ) STRICT;
      CREATE TABLE observation_publications (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT, experiment_id TEXT NOT NULL, observation_id TEXT NOT NULL,
        UNIQUE (experiment_id, observation_id)
      ) STRICT;
    `);
    const { observation_id, trip_id, measured_at } = first.observation;
    const key = (value) => String(Date.parse(value) / 1000 + 100_000_000_000).padStart(12, "0") + "0";
    legacy.prepare("INSERT INTO observations VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("legacy", observation_id, trip_id, key(measured_at), first.received_at,
        key(first.received_at), JSON.stringify(first.observation));
    legacy.prepare("INSERT INTO observation_publications (experiment_id, observation_id) VALUES (?, ?)")
      .run("legacy", observation_id);
  } finally {
    legacy.close();
  }
  const upgraded = new ObservationsService(path);
  try {
    assert.equal(upgraded.latestPublicationCursor("legacy", "sim"), 1);
    assert.deepEqual(upgraded.journal.slice("legacy").observations, [first]);
    assert.deepEqual(upgraded.journal.after("legacy", 0).map(({ kind, delivery }) => ({ kind, delivery })),
      [{ kind: "observation", delivery: first }]);
    assert.deepEqual(upgraded.listPublications("legacy", 0, { source: "sim" }),
      [{ cursor: 1, experiment_id: "legacy", ...first }]);
    assert.deepEqual(upgraded.ingest("legacy", first), { experiment_id: "legacy", ...first });
  } finally {
    upgraded.onModuleDestroy();
  }
});
