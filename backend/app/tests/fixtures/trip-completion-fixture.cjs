// Test facts only. The real completion source is still to be agreed.
const plan = {
  plan_id: "fixture-day-2025-09-19",
  trips: [
    { trip_id: "second", vehicle_id: "V01", stops: [
      { arrival_at: "2025-09-19T08:39:00+05:00", departure_at: "2025-09-19T08:40:00+05:00" },
      { arrival_at: "2025-09-19T09:00:00+05:00", departure_at: "2025-09-19T09:02:00+05:00" },
    ] },
    { trip_id: "first", vehicle_id: "V01", stops: [
      { arrival_at: "2025-09-19T07:58:00+05:00", departure_at: "2025-09-19T08:00:00+05:00" },
      { arrival_at: "2025-09-19T08:30:00+05:00", departure_at: "2025-09-19T08:32:00+05:00" },
    ] },
  ],
};

function completionFixture(state) {
  return {
    stateAt(input) {
      if (input.plan_id !== plan.plan_id || input.vehicle_id !== "V01" || input.trip_id !== "first") return "unknown";
      const measured = Date.parse(input.measured_at);
      if (state === "completed") {
        return measured >= Date.parse("2025-09-19T08:39:00+05:00") ? "completed" : "active";
      }
      if (state === "active" && measured <= Date.parse("2025-09-19T08:45:00+05:00")) return "active";
      return "unknown";
    },
  };
}

module.exports = { plan, completionFixture };
