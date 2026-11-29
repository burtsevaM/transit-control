import { BadRequestException, Injectable } from "@nestjs/common";
import { timeKey } from "./observation-time";

interface DayTrip {
  trip_id: string;
  vehicle_id: string;
  stops: readonly { arrival_at: string; departure_at: string }[];
}

export interface DailyPlan {
  plan_id: string;
  trips: readonly DayTrip[];
}

export interface TripCompletionSource {
  stateAt(input: { plan_id: string; trip_id: string; vehicle_id: string; measured_at: string }):
    "active" | "completed" | "unknown";
}

export type TripAssignment =
  | { status: "assigned"; trip_id: string }
  | { status: "ambiguous"; reason: "missing_completion_fact"; candidate_trip_ids: string[] }
  | { status: "unmatched"; reason: "outside_trip_windows" | "matching_trips_completed" }
  | { status: "invalid_trip"; reason: "trip_not_in_plan" | "trip_vehicle_mismatch" };

interface AssignmentPoint {
  vehicle_id: string;
  measured_at: string;
  trip_id?: string;
}

interface TripWindow {
  tripId: string;
  vehicleId: string;
  plannedStart: string;
  plannedEnd: string;
  from: string;
  through: string;
}

@Injectable()
export class TripAssignmentService {
  forPlan(plan: DailyPlan, completion: TripCompletionSource): (point: AssignmentPoint) => TripAssignment {
    if (typeof plan.plan_id !== "string" || !plan.plan_id.trim()) {
      throw new BadRequestException("Expected a daily plan ID");
    }

    const trips = new Map<string, TripWindow>();
    const byVehicle = new Map<string, TripWindow[]>();
    for (const trip of plan.trips) {
      if (!trip.trip_id || !trip.vehicle_id || trip.stops.length < 2 || trips.has(trip.trip_id)) {
        throw new BadRequestException("Daily plan trips require unique IDs, a vehicle and at least two stops");
      }
      const first = trip.stops[0].departure_at;
      const last = trip.stops[trip.stops.length - 1].arrival_at;
      const window = {
        tripId: trip.trip_id,
        vehicleId: trip.vehicle_id,
        plannedStart: timeKey(first),
        plannedEnd: timeKey(last),
        from: timeKey(first, -300),
        through: timeKey(last, 900),
      };
      if (window.plannedEnd < window.plannedStart) {
        throw new BadRequestException("A daily plan trip ends before it starts");
      }
      trips.set(trip.trip_id, window);
      const vehicleTrips = byVehicle.get(trip.vehicle_id) ?? [];
      vehicleTrips.push(window);
      byVehicle.set(trip.vehicle_id, vehicleTrips);
    }
    for (const vehicleTrips of byVehicle.values()) {
      vehicleTrips.sort((a, b) => (a.plannedStart > b.plannedStart ? 1 : a.plannedStart < b.plannedStart ? -1 : 0));
      if (vehicleTrips.some((trip, i) => i > 0 && trip.plannedStart < vehicleTrips[i - 1].plannedEnd)) {
        throw new BadRequestException("Planned trips overlap for the same vehicle");
      }
    }
    return (point) => {
      if (point.trip_id !== undefined) {
        const trip = trips.get(point.trip_id);
        if (!trip) return { status: "invalid_trip", reason: "trip_not_in_plan" };
        if (trip.vehicleId !== point.vehicle_id) return { status: "invalid_trip", reason: "trip_vehicle_mismatch" };
        return { status: "assigned", trip_id: trip.tripId };
      }

      const measured = timeKey(point.measured_at);
      const matches = (byVehicle.get(point.vehicle_id) ?? [])
        .filter((trip) => measured >= trip.from && measured <= trip.through);
      if (!matches.length) return { status: "unmatched", reason: "outside_trip_windows" };

      const eligible = matches.map((trip) => ({
        tripId: trip.tripId,
        state: completion.stateAt({
          plan_id: plan.plan_id, trip_id: trip.tripId, vehicle_id: point.vehicle_id, measured_at: point.measured_at,
        }),
      })).filter(({ state }) => state !== "completed");
      const first = eligible[0];
      if (!first) return { status: "unmatched", reason: "matching_trips_completed" };
      if (eligible.length === 1 || first.state === "active") {
        return { status: "assigned", trip_id: first.tripId };
      }
      return {
        status: "ambiguous", reason: "missing_completion_fact",
        candidate_trip_ids: eligible.map(({ tripId }) => tripId),
      };
    };
  }
}
