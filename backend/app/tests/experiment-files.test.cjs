const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { parse } = require("csv-parse/sync");
const { ObservationsService } = require("../dist/observations.service.js");
const { fixtureSimulationInput } = require("../dist/sim.port.js");
const fixtureAnalysis = require("../../../contracts/examples/analysis-result.json");
const fixtureTelemetry = require("../../../contracts/examples/telemetry.json");

test("exports and archived replay survive process restart; rerun calls SIM and MATH with pinned inputs", { timeout: 15_000 }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "transit-archive-"));
  const database = join(folder, "observations.sqlite");
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const deadline = AbortSignal.timeout(12_000);

  async function withServer(callback) {
    const process = fork(join(__dirname, "fixtures/archive-process.cjs"), [], {
      env: { ...global.process.env, TRANSIT_DB_PATH: database },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const ended = once(process, "exit");
    try {
      const [{ url }] = await once(process, "message", { signal: deadline });
      return await callback(url + "/api/v1/experiments", async () => {
        const result = once(process, "message", { signal: deadline });
        process.send("calls");
        return (await result)[0];
      });
    } finally {
      if (process.connected) process.disconnect();
      const [code] = await ended;
      assert.equal(code, 0);
    }
  }

  async function post(url, body, status = 200) {
    const response = await fetch(url, {
      method: "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: deadline,
    });
    assert.equal(response.status, status);
    return response.json();
  }

  async function archived(base, key) {
    const response = await fetch(base + "/replays/" + key, { signal: deadline });
    assert.equal(response.status, 200);
    return response.json();
  }

  async function finish(base, state, rate) {
    await post(base, { command: "set_rate", experiment_id: state.experiment_id, playback_rate: rate });
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await archived(base, state.replay_key);
      if (result.state.status === "completed") return result;
      assert.notEqual(result.state.status, "failed");
      await wait(20);
    }
    assert.fail("Experiment did not complete");
  }

  async function exported(base, id, kind, format, trip) {
    const url = new URL(base + "/" + id + "/exports/" + kind);
    url.searchParams.set("format", format);
    if (trip !== undefined) url.searchParams.set("trip_id", trip);
    const response = await fetch(url, { signal: deadline });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-disposition"), "attachment; filename=" + kind + "." + format);
    assert.match(response.headers.get("content-type"), format === "csv" ? /^text\/csv\b/ : /^application\/json\b/);
    return format === "csv" ? parse(await response.text(), { columns: true }) : response.json();
  }

  const original = await withServer(async (base, calls) => {
    const input = fixtureSimulationInput();
    const start = await post(base, { command: "start", config: input.config });
    assert.ok(start.replay_key);
    const result = await finish(base, start, 1_000);
    assert.deepEqual(result.inputs, input);
    assert.deepEqual(result.tracks, fixtureTelemetry);
    assert.deepEqual(result.analyses.map(({ result }) => result), [fixtureAnalysis]);
    assert.deepEqual(await calls(), { sim: 1, math: 1 });
    return result;
  });

  const store = new ObservationsService(database);
  try {
    const missing = fixtureSimulationInput();
    missing.config.inputs.simulator = "archived-sim-0";
    missing.config.inputs.analyzer = "archived-math-0";
    missing.config.inputs.assessment_rules = "archived-rules-0";
    store.journal.registerRun({
      ...original.state, experiment_id: "unavailable", replay_key: "unavailable-key", config: missing.config,
    }, missing);
  } finally {
    store.onModuleDestroy();
  }

  await withServer(async (base, calls) => {
    const saved = await archived(base, original.replay_key);
    assert.deepEqual(saved, original);
    assert.deepEqual(await post(base, { command: "replay", replay_key: saved.replay_key }), original);
    assert.deepEqual(await calls(), { sim: 0, math: 0 });

    const track = await exported(base, saved.experiment_id, "tracks", "json", "trip-01");
    const tracksCsv = await exported(base, saved.experiment_id, "tracks", "csv");
    assert.equal(tracksCsv.length, 4);
    assert.equal(track[0].heading_deg, null);
    assert.equal(tracksCsv[0].heading_deg, "");
    assert.equal(track[1].received_at, fixtureTelemetry[1].received_at);
    assert.equal(track[1].measured_at, fixtureTelemetry[1].observation.measured_at);
    assert.equal(track[0].longitude, fixtureTelemetry[0].observation.position[0]);
    assert.deepEqual(tracksCsv, track.map((row) => Object.fromEntries(Object.entries(row)
      .map(([key, value]) => [key, value === null ? "" : String(value)]))));
    assert.deepEqual(await exported(base, saved.experiment_id, "tracks", "json", "other-trip"), []);
    assert.deepEqual(await exported(base, saved.experiment_id, "tracks", "csv", "other-trip"), []);

    const events = await exported(base, saved.experiment_id, "events", "json");
    const eventsCsv = await exported(base, saved.experiment_id, "events", "csv", "trip-01");
    assert.deepEqual(events, [{
      experiment_id: saved.experiment_id, ...fixtureAnalysis.events[0], published_at: "2026-11-28T08:00:45.000Z",
    }]);
    assert.equal(eventsCsv.length, 1);
    assert.deepEqual(JSON.parse(eventsCsv[0].evidence_ids), fixtureAnalysis.events[0].evidence_ids);
    assert.equal(Number(eventsCsv[0].max_distance_m), events[0].max_distance_m);
    assert.deepEqual(await exported(base, saved.experiment_id, "events", "json", "other-trip"), []);
    assert.deepEqual(await calls(), { sim: 0, math: 0 });

    const unknown = await fetch(base + "/replays/does-not-exist", { signal: deadline });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).code, "replay_key_not_found");
    const rejected = await post(base + "/replays/unavailable-key/rerun", undefined, 409);
    assert.equal(rejected.code, "replay_version_unavailable");
    assert.deepEqual(rejected.required, {
      simulator: "archived-sim-0", analyzer: "archived-math-0", assessment_rules: "archived-rules-0",
    });
    assert.deepEqual(await calls(), { sim: 0, math: 0 });

    const rerun = await post(base + "/replays/" + original.replay_key + "/rerun", undefined, 201);
    assert.notEqual(rerun.experiment_id, original.experiment_id);
    assert.notEqual(rerun.replay_key, original.replay_key);
    assert.equal(Date.parse(rerun.model_at), Date.parse(original.inputs.config.model_start_at));
    assert.deepEqual(rerun.config, original.inputs.config);
    const repeated = await finish(base, rerun, 500);
    assert.deepEqual(await calls(), { sim: 1, math: 1 });
    assert.notEqual(repeated.state.playback_rate, original.state.playback_rate);
    assert.deepEqual(repeated.inputs, original.inputs);
    assert.deepEqual(repeated.tracks, original.tracks);
    const domain = ({ analyses }) => analyses.map(({ trip_id, result, published_at }) => ({ trip_id, result, published_at }));
    assert.deepEqual(domain(repeated), domain(original));
    assert.notEqual(repeated.analyses[0].revision, original.analyses[0].revision);
    assert.deepEqual(await archived(base, original.replay_key), original);
  });
});
