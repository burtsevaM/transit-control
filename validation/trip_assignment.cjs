// Run the independent QA cases through the same services as the NestJS import endpoint.
const { readFileSync } = require("node:fs");
const { ObservationsService } = require("../backend/app/dist/observations.service.js");
const { TrackImportService } = require("../backend/app/dist/track-import.service.js");
const { TripAssignmentService } = require("../backend/app/dist/trip-assignment.service.js");

const suite = JSON.parse(readFileSync(process.argv[2], "utf8"));
const plan = {
  plan_id: "qa-overlapping-windows",
  trips: suite.trips.map(({ trip_id, start_at, end_at }) => ({
    trip_id,
    vehicle_id: suite.vehicle_id,
    stops: [{ departure_at: start_at }, { arrival_at: end_at }],
  })),
};
const observations = new ObservationsService(":memory:");
const importer = new TrackImportService(observations, new TripAssignmentService());

try {
  const reports = suite.cases.map((entry) => {
    const id = entry.case_id;
    function importFix(received_at, activeTrip, completedTrips) {
      const [row] = importer.importTrack({
        experimentId: id,
        format: "json",
        content: JSON.stringify([{ ...suite.gps, ...entry.observation, received_at }]),
        plan,
        completion: {
          stateAt: ({ trip_id }) => completedTrips.includes(trip_id) ? "completed"
            : trip_id === activeTrip ? "active" : "unknown",
        },
      });
      return row;
    }

    // Prime the same experiment before the preceding trip is declared complete.
    const previous = entry.previous_assignment;
    const seed = previous ? importFix(entry.observation.measured_at, previous.trip_id, []) : null;
    const rows = entry.deliveries_at.map((at) => (
      importFix(at, entry.active_trip_id, entry.completed_trip_ids ?? [])
    ));
    const stored = observations.list(id);
    const actual = {
      trip_id: stored[0]?.observation.trip_id ?? null,
      counted_measurements: stored.length,
    };
    const firstReceipt = seed ? entry.observation.measured_at : entry.deliveries_at[0];
    const checks = {
      trip: actual.trip_id === entry.expected.trip_id,
      deduplicated: actual.counted_measurements === entry.expected.counted_measurements
        && observations.listPublications(id).length === entry.expected.counted_measurements,
      previous_assignment: !previous || (
        seed.status === "stored"
        && seed.record.observation.observation_id === previous.observation_id
        && seed.record.observation.trip_id === previous.trip_id
      ),
      stable_deliveries: rows.every((row) => row.status === "stored"
        && row.record.observation.trip_id === entry.expected.trip_id
        && row.record.observation.observation_id === entry.observation.observation_id
        && row.record.observation.measured_at === entry.observation.measured_at
        && row.record.received_at === firstReceipt),
    };
    return {
      case_id: id, passed: Object.values(checks).every(Boolean),
      expected: entry.expected, actual, checks, attempted_deliveries: rows.length + Number(Boolean(seed)),
    };
  });
  process.stdout.write(JSON.stringify(reports));
} finally {
  observations.onModuleDestroy();
}
