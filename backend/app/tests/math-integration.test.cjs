const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setTimeout: wait } = require("node:timers/promises");
const { startServer } = require("../dist/main.js");
const { MathAdapter } = require("../dist/math.adapter.js");
const { ObservationsService } = require("../dist/observations.service.js");
const { plan: day } = require("./fixtures/trip-completion-fixture.cjs");
const scenario = require("../../../data/simulation/surgut-input.json");
const normal = require("../../../backend/analysis/examples/stop-visits-forward.json");
const detour = require("../../../backend/analysis/examples/verdict-detour.json");
const gap = require("../../../backend/analysis/examples/observed-detour.json");

const python = process.env.TRANSIT_MATH_PYTHON ?? process.env.TRANSIT_SIM_PYTHON;

function baseInput(plans, simulator = "import") {
  const input = structuredClone(scenario);
  input.plans = plans;
  input.config = {
    ...input.config, vehicle_count: 1, model_start_at: plans[0].stops[0].arrival_at, scenario: [],
    inputs: { ...input.config.inputs, simulator, analyzer: "route-progress-1", assessment_rules: "baseline-all-stops-1" },
  };
  return input;
}

async function runApp(fn) {
  process.env.TRANSIT_DB_PATH = ":memory:";
  const app = await startServer(0);
  const base = (await app.getUrl()) + "/api/v1/experiments";
  const signal = AbortSignal.timeout(60_000);
  try {
    await fn(base, app, signal);
  } finally {
    await app.close();
  }
}

async function post(path, body, signal) {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: body === undefined ? undefined : JSON.stringify(body), signal,
  });
  assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");
  return { status: response.status, body: await response.json() };
}

async function report(base, id, trip, signal) {
  for (let attempt = 0; attempt < 140; attempt++) {
    const response = await fetch(base + "/" + id + "/trips/" + trip + "/report", { signal });
    const body = await response.json();
    if (response.status !== 202) return { status: response.status, body };
    assert.equal(body.status, "pending");
    await wait(40);
  }
  assert.fail("MATH report did not become available");
}

test("real Python MATH works for QA cases, import, SIM, comparison and pinned rerun", {
  timeout: 90_000, skip: python ? false : "Set TRANSIT_MATH_PYTHON or TRANSIT_SIM_PYTHON",
}, async () => {
  const direct = new MathAdapter(python);
  const expected = [
    [normal, "pass", 0],
    [detour, "pass", 1],
    [gap, "fail", 1],
  ];
  for (const [input, verdict, count] of expected) {
    const result = await direct.analyze(input.plan, input.observations);
    assert.equal(result.assessment.verdict, verdict);
    assert.equal(result.events.length, count);
    if (input === gap) assert.equal(result.assessment.data_quality, "partial");
  }
  await assert.rejects(new MathAdapter(python, 1).analyze(normal.plan, normal.observations),
    (error) => error.getStatus() === 504 && error.getResponse().code === "math_timeout");
  await assert.rejects(direct.analyze({ trip_id: "invalid" }, []),
    (error) => error.getStatus() === 502 && error.getResponse().code === "math_process_failed");

  await runApp(async (base, app, signal) => {
    const imported = await post(base + "/import", {
      input: baseInput([detour.plan]),
      assignments: [{ trip_id: detour.plan.trip_id, vehicle_id: detour.observations[0].vehicle_id }],
      format: "json", content: JSON.stringify(detour.observations),
    }, signal);
    assert.equal(imported.status, 201);
    const id = imported.body.experiment_id;
    assert.ok(imported.body.rows.every(({ status }) => status === "stored"));
    const byTrip = await report(base, id, detour.plan.trip_id, signal);
    assert.equal(byTrip.status, 200);
    assert.equal(byTrip.body.result.events.length, 1);
    assert.equal(byTrip.body.result.assessment.verdict, "pass");
    const comparison = await fetch(base + "/" + id + "/trips/" + detour.plan.trip_id + "/comparison", { signal });
    assert.equal(comparison.status, 200);
    const qa = await comparison.json();
    assert.equal(qa.experiment_id, id);
    assert.equal(qa.trip_id, detour.plan.trip_id);
    assert.equal(qa.analysis_revision, byTrip.body.revision);
    assert.match(qa.input_sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(qa.baseline, byTrip.body.result);
    assert.equal(qa.profiles[0].assessment.verdict, "fail");
    assert.equal(qa.profiles[0].profile.mode, "fixture");
    assert.equal(app.get(require("../dist/ground-truth.store.js").GroundTruthStore).get(id), undefined);
    const web = await fetch(base + "/" + id + "/snapshot", { signal });
    assert.deepEqual((await web.json()).analyses[0].result, byTrip.body.result);

    const schedules = day.trips.map(({ trip_id, stops }) => ({
      ...detour.plan, trip_id,
      stops: detour.plan.stops.map((stop, index) => ({ ...stop, ...stops[index] })),
    }));
    const config = baseInput(schedules);
    config.config.model_start_at = "2025-09-19T07:55:00+05:00";
    const point = { vehicle_id: "V01", timestamp: "2025-09-19T08:41:00+05:00",
      latitude: 61.036896, longitude: 76.09333, speed_kmh: 9, course: 112 };
    for (const [format, facts, trip] of [
      ["json", { active_through: "2025-09-19T08:45:00+05:00" }, "first"],
      ["csv", { completed_at: "2025-09-19T08:39:00+05:00" }, "second"],
    ]) {
      const uploaded = await post(base + "/import", {
        input: config, assignments: day.trips.map(({ trip_id, vehicle_id }) => ({ trip_id, vehicle_id })),
        completion_facts: [{ trip_id: "first", active_from: "2025-09-19T08:00:00+05:00", ...facts }],
        format, content: format === "json" ? JSON.stringify([point]) :
          "vehicle_id,timestamp,latitude,longitude,speed_kmh,course\n" + Object.values(point).join(",") + "\n",
      }, signal);
      assert.equal(uploaded.status, 201);
      assert.equal(uploaded.body.rows[0].record.observation.trip_id, trip);
      const ready = await report(base, uploaded.body.experiment_id, trip, signal);
      assert.equal(ready.status, 200);
      assert.equal(ready.body.result.assessment.trip_id, trip);
    }

    const simInput = structuredClone(scenario);
    simInput.config.inputs.analyzer = "route-progress-1";
    simInput.config.inputs.assessment_rules = "baseline-all-stops-1";
    const started = await post(base + "/sim", simInput, signal);
    assert.equal(started.status, 201);
    const start = started.body;
    const snapshotUrl = base + "/" + start.experiment_id + "/snapshot";
    const initialSnapshot = await (await fetch(snapshotUrl, { signal })).json();
    const waiting = await fetch(base + "/" + start.experiment_id + "/trips/surgut-01/report", { signal });
    assert.equal(waiting.status, 202);
    await waiting.json();
    assert.equal((await post(base, { command: "set_rate", experiment_id: start.experiment_id, playback_rate: 1000 }, signal)).status, 200);
    const apiReports = await Promise.all(simInput.plans.map((trip) => report(base, start.experiment_id, trip.trip_id, signal)));
    assert.ok(apiReports.every(({ status, body }) => status === 200 && body.result.mode === "computed"));
    assert.ok(apiReports[0].body.result.processed.some(({ quality }) => quality === "unknown"));

    const streamAbort = new AbortController();
    try {
      const updates = await fetch(base + "/" + start.experiment_id + "/updates?after=" + initialSnapshot.cursor,
        { signal: AbortSignal.any([signal, streamAbort.signal]) });
      assert.equal(updates.status, 200);
      const reader = updates.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const versions = [];
      while (versions.length < simInput.plans.length) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop();
        for (const frame of frames) {
          const line = frame.split("\n").find((part) => part.startsWith("data: "));
          if (!line) continue;
          const event = JSON.parse(line.slice(6));
          if (event.kind === "analysis") versions.push(event.analysis);
        }
      }
      assert.deepEqual(new Set(versions.map(({ revision }) => revision)), new Set(apiReports.map(({ body }) => body.revision)));
    } finally {
      streamAbort.abort();
    }
    const recovered = await (await fetch(snapshotUrl, { signal })).json();
    assert.equal(recovered.analyses.length, simInput.plans.length);
    assert.equal(new Set(recovered.observations.map(({ observation }) => observation.observation_id)).size,
      recovered.observations.length);
    const history = await (await fetch(snapshotUrl + "?model_at=" + encodeURIComponent(simInput.config.model_start_at),
      { signal })).json();
    assert.deepEqual(history.observations, []);
    assert.deepEqual(history.analyses, []);

    const rerun = await post(base + "/replays/" + start.replay_key + "/rerun", undefined, signal);
    assert.equal(rerun.status, 201);
    assert.notEqual(rerun.body.experiment_id, start.experiment_id);
    await post(base, { command: "set_rate", experiment_id: rerun.body.experiment_id, playback_rate: 1000 }, signal);
    const repeated = await Promise.all(simInput.plans.map((trip) => report(base, rerun.body.experiment_id, trip.trip_id, signal)));
    assert.deepEqual(repeated.map(({ body }) => body.result), apiReports.map(({ body }) => body.result));
    const store = app.get(ObservationsService);
    assert.deepEqual(store.journal.slice(rerun.body.experiment_id).observations, store.journal.slice(start.experiment_id).observations);
  });
});

test("technical MATH failure stays out of verdicts and is returned by the report route", async () => {
  const previous = process.env.TRANSIT_MATH_PYTHON;
  process.env.TRANSIT_MATH_PYTHON = "transit-missing-math-python-executable";
  try {
    await runApp(async (base, app, signal) => {
      const imported = await post(base + "/import", {
        input: baseInput([normal.plan]), format: "json", content: JSON.stringify(normal.observations),
        assignments: [{ trip_id: normal.plan.trip_id, vehicle_id: normal.observations[0].vehicle_id }],
      }, signal);
      const id = imported.body.experiment_id;
      const failure = await report(base, id, normal.plan.trip_id, signal);
      assert.equal(failure.status, 503);
      assert.equal(failure.body.code, "math_python_unavailable");
      assert.equal(failure.body.verdict, undefined);
      const saved = app.get(ObservationsService).journal.slice(id);
      assert.deepEqual(saved.analyses, []);
      assert.equal(saved.state.status, "completed");
    });
  } finally {
    if (previous === undefined) delete process.env.TRANSIT_MATH_PYTHON;
    else process.env.TRANSIT_MATH_PYTHON = previous;
  }
});
