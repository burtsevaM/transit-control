const assert = require("node:assert/strict");
const { test } = require("node:test");
const { ExperimentRunner } = require("../dist/experiment-runner.js");
const { ExperimentViews } = require("../dist/experiment-views.js");
const { GroundTruthStore } = require("../dist/ground-truth.store.js");
const { ObservationsService } = require("../dist/observations.service.js");
const { FixtureSimProvider, fixtureSimulationInput } = require("../dist/sim.port.js");
const { startServer } = require("../dist/main.js");
const { controlledTime } = require("./fixtures/controlled-time.cjs");
const telemetry = require("../../../contracts/examples/telemetry.json");
const fixtureAnalysis = require("../../../contracts/examples/analysis-result.json");

function assertNoGroundTruth(value) {
  assert.doesNotMatch(JSON.stringify(value), /"ground_truth"|"executed_events"/);
}

function readEvents(response) {
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let buffer = "";
  return async () => {
    while (!buffer.includes("\n\n")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, "SSE connection ended before an update");
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const boundary = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const [id, event, data] = frame.split("\n");
    const update = JSON.parse(data.slice("data: ".length));
    assert.equal(id, "id: " + update.cursor);
    assert.equal(event, "event: " + update.kind);
    assertNoGroundTruth(update);
    return update;
  };
}

test("SSE replays the snapshot-to-subscribe gap and fresh snapshots reconstruct after disconnect", { timeout: 10_000 }, async () => {
  process.env.TRANSIT_DB_PATH = ":memory:";
  const app = await startServer(0);
  const sessions = [];
  const deadline = AbortSignal.timeout(7_500);
  try {
    const base = (await app.getUrl()) + "/api/v1/experiments";
    async function command(body, expected = 200) {
      const response = await fetch(base, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: deadline,
      });
      assert.equal(response.status, expected);
      return response.json();
    }
    async function snapshot(id) {
      const response = await fetch(base + "/" + id + "/snapshot", { signal: deadline });
      assert.equal(response.status, 200);
      const result = await response.json();
      assertNoGroundTruth(result);
      return result;
    }
    async function subscribe(id, cursor, lastEventId) {
      const session = new AbortController();
      sessions.push(session);
      const response = await fetch(base + "/" + id + "/updates?after=" + cursor, {
        headers: lastEventId === undefined ? {} : { "Last-Event-ID": String(lastEventId) },
        signal: AbortSignal.any([session.signal, deadline]),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
      return { next: readEvents(response), close: () => session.abort() };
    }

    const { config } = fixtureSimulationInput();
    const start = await command({ command: "start", config });
    const id = start.experiment_id;
    await command({ command: "pause", experiment_id: id });
    const before = await snapshot(id);
    assert.equal(before.mode, "live");
    assert.deepEqual(before.observations, []);
    assert.equal(before.plans[0].trip_id, telemetry[0].observation.trip_id);

    const observations = app.get(ObservationsService);
    const other = await command({ command: "start", config });
    await command({ command: "pause", experiment_id: other.experiment_id });
    observations.ingest(other.experiment_id, telemetry[0]);
    observations.ingest(id, telemetry[0]); // Committed after the snapshot, before opening SSE.
    await command({ command: "set_rate", experiment_id: id, playback_rate: 3 });

    const stream = await subscribe(id, before.cursor);
    const first = await stream.next();
    assert.equal(first.experiment_id, id);
    assert.equal(first.kind, "observation");
    assert.ok(first.cursor > before.cursor);
    assert.deepEqual(first.delivery, telemetry[0]);
    const rate = await stream.next();
    assert.equal(rate.kind, "state");
    assert.equal(rate.state.playback_rate, 3);
    assert.ok(rate.cursor > first.cursor);
    stream.close();

    observations.ingest(id, telemetry[1]);
    observations.ingest(id, telemetry[1]);
    const fresh = await snapshot(id);
    assert.deepEqual(fresh.observations, telemetry.slice(0, 2));
    assert.ok(fresh.cursor > rate.cursor);
    const resumed = await subscribe(id, fresh.cursor);
    observations.ingest(id, telemetry[2]);
    const third = await resumed.next();
    assert.deepEqual(third.delivery, telemetry[2]);
    assert.ok(third.cursor > fresh.cursor);
    resumed.close();

    const reconnected = await subscribe(id, fresh.cursor, third.cursor);
    observations.ingest(id, telemetry[3]);
    const fourth = await reconnected.next();
    assert.deepEqual(fourth.delivery, telemetry[3]);
    assert.ok(fourth.cursor > third.cursor);
    reconnected.close();

    const analysis = structuredClone(fixtureAnalysis);
    analysis.processed = [];
    analysis.events = [];
    analysis.assessment.event_ids = [];
    for (const stop of analysis.assessment.stops) {
      stop.actual_at = null;
      stop.status = "unknown";
    }
    const analysisStream = await subscribe(id, fourth.cursor);
    const version = app.get(ExperimentViews).publishAnalysis(id, analysis);
    const update = await analysisStream.next();
    assert.equal(update.kind, "analysis");
    assert.deepEqual(update.analysis, version);
    analysisStream.close();

    const sought = await command({ command: "seek", experiment_id: id, model_at: config.model_start_at });
    assert.equal(sought.mode, "history");
    assert.deepEqual(sought.observations, []);
    assertNoGroundTruth(sought);
    const historical = await fetch(base + "/" + id + "/snapshot?model_at=" + encodeURIComponent(config.model_start_at),
      { signal: deadline });
    assert.deepEqual(await historical.json(), sought);
    assert.deepEqual((await snapshot(id)).observations, telemetry);
    await command({ command: "seek", experiment_id: id, model_at: "2026-11-28T08:01:00Z" }, 422);
    const foreignCursor = (await snapshot(other.experiment_id)).cursor;
    const invalid = await fetch(base + "/" + id + "/updates?after=" + foreignCursor, { signal: deadline });
    assert.equal(invalid.status, 409);
    await invalid.text();
  } finally {
    for (const controller of sessions) controller.abort();
    await app.close();
  }
});

test("history gates late GPS and confirmed events and selects the analysis revision known at seek time", async () => {
  const time = controlledTime();
  const observations = new ObservationsService(":memory:");
  const truth = new GroundTruthStore(":memory:");
  const runner = new ExperimentRunner(new FixtureSimProvider(), observations, truth, time);
  const views = new ExperimentViews(runner, observations);
  try {
    const { experiment_id: id } = await runner.start(fixtureSimulationInput());
    time.tick(32_000);
    const beforeDelivery = views.snapshot(id, "2026-11-28T08:00:11Z");
    assert.deepEqual(beforeDelivery.observations, telemetry.slice(0, 1));
    assert.deepEqual(views.snapshot(id, "2026-11-28T08:00:12Z").observations, telemetry.slice(0, 2));

    time.tick(1_000);
    const interim = structuredClone(fixtureAnalysis);
    interim.processed = interim.processed.slice(0, -1);
    interim.assessment.stops[1] = { ...interim.assessment.stops[1], actual_at: null, status: "unknown" };
    interim.assessment.stop_coverage = 0.5;
    const first = views.publishAnalysis(id, interim);
    assert.equal(first.published_at, "2026-11-28T08:00:33.000Z");
    assert.deepEqual(views.snapshot(id, "2026-11-28T08:00:32.999Z").analyses, []);

    time.tick(9_000);
    const finalAnalysis = structuredClone(fixtureAnalysis);
    finalAnalysis.assessment.verdict = "pass";
    const finalVersion = views.publishAnalysis(id, finalAnalysis);
    assert.deepEqual(views.snapshot(id, "2026-11-28T08:00:33Z").analyses, [first]);
    const beforeRevision = views.snapshot(id, "2026-11-28T08:00:41Z");
    assert.deepEqual(beforeRevision.analyses, [first]);
    assert.equal(beforeRevision.analyses[0].result.events[0].event_id, "event-01");
    assert.equal(beforeRevision.analyses[0].result.assessment.verdict, "fail");
    assert.deepEqual(views.snapshot(id, "2026-11-28T08:00:42Z").analyses, [finalVersion]);
    assert.equal(views.snapshot(id).state.model_at, "2026-11-28T08:00:42.000Z");
    assertNoGroundTruth(views.snapshot(id));

    time.tick(3_000);
    assert.equal(views.snapshot(id).state.status, "completed");
    assert.deepEqual(observations.listPublications(id).map(({ observation }) => observation.observation_id),
      telemetry.map(({ observation }) => observation.observation_id));
    assert.deepEqual(truth.get(id).map(({ trip_id }) => trip_id), ["trip-01"]);
  } finally {
    runner.onModuleDestroy();
    truth.onModuleDestroy();
    observations.onModuleDestroy();
  }
});
