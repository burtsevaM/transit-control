const assert = require("node:assert/strict");
const { test } = require("node:test");
const { startServer } = require("../dist/main.js");
const { ObservationsService } = require("../dist/observations.service.js");
const { TrackImportService } = require("../dist/track-import.service.js");
const { TripAssignmentService } = require("../dist/trip-assignment.service.js");
const { plan, completionFixture } = require("./fixtures/trip-completion-fixture.cjs");

const point = {
  vehicle_id: "V01", timestamp: "2025-09-19T08:41:00+05:00",
  latitude: 61.036896, longitude: 76.093330, speed_kmh: 9, course: 112,
  received_at: "2025-09-19T10:00:00+05:00",
};
const csv = "\uFEFFvehicle_id,timestamp,latitude,longitude,speed_kmh,course,received_at\r\n" +
  '"V01",2025-09-19T03:41:00Z,61.036896,76.093330,9,112,2025-09-19T05:00:00Z\r\n';

function pointAt(localTime) {
  return { vehicle_id: "V01", measured_at: "2025-09-19T" + localTime + "+05:00" };
}

test("daily-plan windows use inclusive QA boundaries and the previous trip's actual completion", () => {
  const assignment = new TripAssignmentService();
  const active = assignment.forPlan(plan, completionFixture("active"));
  const completed = assignment.forPlan(plan, completionFixture("completed"));
  const missing = assignment.forPlan(plan, completionFixture("missing"));
  const assigned = (trip_id) => ({ status: "assigned", trip_id });

  assert.deepEqual(active(pointAt("08:41:00")), assigned("first"));
  assert.deepEqual(completed(pointAt("08:41:00")), assigned("second"));
  assert.deepEqual(missing(pointAt("08:41:00")), {
    status: "ambiguous", reason: "missing_completion_fact", candidate_trip_ids: ["first", "second"],
  });

  assert.deepEqual(active(pointAt("07:54:59.9999")), { status: "unmatched", reason: "outside_trip_windows" });
  assert.deepEqual(active(pointAt("07:55:00")), assigned("first"));
  assert.deepEqual(active(pointAt("08:45:00")), assigned("first"));
  assert.deepEqual(active(pointAt("08:45:00.0001")), assigned("second"));
  assert.deepEqual(active(pointAt("09:15:00")), assigned("second"));
  assert.deepEqual(active(pointAt("09:15:00.0001")), { status: "unmatched", reason: "outside_trip_windows" });
  assert.deepEqual(completed(pointAt("08:38:59")), assigned("first"));
  assert.deepEqual(completed(pointAt("08:39:00")), assigned("second"));
  assert.deepEqual(missing({ ...pointAt("08:41:00"), trip_id: "first" }), assigned("first"));
  assert.deepEqual(active({ ...pointAt("08:41:00"), vehicle_id: "V99", trip_id: "first" }),
    { status: "invalid_trip", reason: "trip_vehicle_mismatch" });
  assert.deepEqual(active({ ...pointAt("08:41:00"), trip_id: "not-in-this-plan" }),
    { status: "invalid_trip", reason: "trip_not_in_plan" });
});

test("late JSON and CSV points normalize identically, and a retry keeps the stored trip and receipt", () => {
  const observations = new ObservationsService(":memory:");
  const importer = new TrackImportService(observations, new TripAssignmentService());
  const json = (experimentId, completion, ...points) => importer.importTrack({
    experimentId, format: "json", content: JSON.stringify(points), plan, completion: completionFixture(completion),
  });

  try {
    const [active] = json("active", "active", point);
    assert.equal(active.status, "stored");
    assert.equal(active.record.observation.trip_id, "first");

    const [completed] = json("completed", "completed", point);
    const [csvResult] = importer.importTrack({
      experimentId: "csv", format: "csv", content: csv, plan, completion: completionFixture("completed"),
    });
    assert.equal(completed.record.observation.trip_id, "second");
    assert.equal(completed.record.observation.measured_at, "2025-09-19T03:41:00Z");
    assert.equal(completed.record.received_at, "2025-09-19T05:00:00Z");
    assert.deepEqual(completed.record.observation.position, [76.09333, 61.036896]);
    assert.match(completed.record.observation.observation_id, /^import:[a-f0-9]{64}$/);
    assert.deepEqual(csvResult.record.observation, completed.record.observation);
    assert.equal(csvResult.record.received_at, completed.record.received_at);
    const [canonical] = json("canonical", "completed", {
      vehicle_id: "V01", measured_at: "2025-09-19T03:41:00.000Z",
      position: [76.093330, 61.036896], speed_kmh: 9, heading_deg: 112, received_at: "2025-09-19T05:00:00Z",
    });
    assert.deepEqual(canonical.record.observation, completed.record.observation);

    const [retry] = json("completed", "active", { ...point, received_at: "2025-09-19T11:00:00+05:00" });
    assert.deepEqual(retry, completed);
    assert.equal(observations.listPublications("completed").length, 1);
    assert.equal(observations.latestPublicationCursor("completed", "sim"), 0);
    assert.deepEqual(json("completed", "completed", { ...point, speed_kmh: 10 })[0], {
      row: 1, status: "conflict", reason: "observation_conflict",
      observation_id: completed.record.observation.observation_id,
    });

    assert.equal(json("unknown", "missing", point)[0].status, "ambiguous");
    assert.deepEqual(observations.list("unknown"), []);
    const earlier = { ...point, timestamp: "2025-09-19T08:38:00+05:00" };
    const ordered = json("ordered", "completed", earlier, point).map(({ record }) => record.observation);
    const reversed = json("reversed", "completed", point, earlier).map(({ record }) => record.observation);
    assert.deepEqual(reversed, ordered.toReversed());
  } finally {
    observations.onModuleDestroy();
  }
});

test("invalid rows get reasons without publishing and explicit IDs are checked against the selected day plan", () => {
  const observations = new ObservationsService(":memory:");
  const importer = new TrackImportService(observations, new TripAssignmentService());
  const input = { experimentId: "import", plan, completion: completionFixture("missing") };
  try {
    const rows = importer.importTrack({
      ...input, format: "json", content: JSON.stringify([
        { ...point, vehicle_id: "V99", trip_id: "first" },
        { ...point, trip_id: "different-day" },
        { ...point, latitude: 91 },
        { ...point, timestamp: "2025-09-19T08:41:00" },
        { ...point, course: 360 },
        { ...point, trip_id: "second", observation_id: "source-point" },
      ]),
    });
    assert.deepEqual(rows.map(({ status }) => status),
      ["invalid_trip", "invalid_trip", "invalid_row", "invalid_row", "invalid_row", "stored"]);
    assert.equal(rows.at(-1).record.observation.observation_id, "source-point");
    assert.equal(observations.listPublications("import").length, 1);
    const csvRows = importer.importTrack({
      ...input, format: "csv",
      content: "vehicle_id,timestamp,latitude,longitude\r\nV01,2025-09-19T03:41:00Z,61\r\n",
    });
    assert.match(csvRows[0].reason, /field count/);
    assert.throws(() => importer.importTrack({ ...input, format: "csv", content: 'a,a\n1,2' }),
      (error) => error.getStatus() === 400);
  } finally {
    observations.onModuleDestroy();
  }
});

test("NestJS import uses the shared store and keeps imported points out of the external SIM feed", async () => {
  process.env.TRANSIT_DB_PATH = ":memory:";
  const app = await startServer(0);
  try {
    const importer = app.get(TrackImportService);
    const observations = app.get(ObservationsService);
    const experimentId = "mixed";
    const [imported] = importer.importTrack({
      experimentId, format: "json", content: JSON.stringify([point]), plan, completion: completionFixture("active"),
    });
    const [simulated] = require("../../../contracts/examples/telemetry.json");
    observations.ingest(experimentId, simulated, "sim");
    assert.equal(observations.listPublications(experimentId).length, 2);
    const endpoint = (await app.getUrl()) + "/api/v1/experiments/mixed/telemetry";
    const response = await fetch(endpoint);
    assert.equal(response.status, 200);
    const lines = (await response.text()).trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(lines.map(({ delivery }) => delivery), [simulated]);
    assert.notEqual(lines[0].delivery.observation.observation_id, imported.record.observation.observation_id);
  } finally {
    await app.close();
  }
});
