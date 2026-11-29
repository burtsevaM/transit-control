import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ExperimentRunner } from "./experiment-runner";
import { ObservationsService } from "./observations.service";

const trackColumns = [
  "experiment_id", "trip_id", "observation_id", "vehicle_id", "measured_at", "received_at",
  "longitude", "latitude", "speed_kmh", "heading_deg", "accuracy_m",
] as const;

const eventColumns = [
  "experiment_id", "trip_id", "event_id", "kind", "start_at", "end_at",
  "published_at", "duration_s", "max_distance_m", "route_part_id", "evidence_ids",
] as const;

type Cell = string | number | null | string[];

function csvCell(value: Cell): string {
  const text = value === null ? "" : Array.isArray(value) ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function csv<Key extends string>(columns: readonly Key[], rows: Record<Key, Cell>[]): string {
  return columns.join(",") + "\r\n" +
    rows.map((row) => columns.map((column) => csvCell(row[column])).join(",") + "\r\n").join("");
}

@Injectable()
export class ExperimentFiles {
  constructor(private readonly observations: ObservationsService, private readonly runner: ExperimentRunner) {}

  open(key: string) {
    const archive = this.saved(key);
    const { state, observations, analyses } = this.observations.journal.slice(archive.experiment_id);
    return { ...archive, state, tracks: observations, analyses };
  }

  rerun(key: string) {
    return this.runner.rerun(this.saved(key).inputs);
  }

  export(experimentId: string, kind: string, format: unknown, tripId: unknown) {
    if ((kind !== "tracks" && kind !== "events") || (format !== "csv" && format !== "json") ||
        (tripId !== undefined && (typeof tripId !== "string" || tripId.length === 0))) {
      throw new BadRequestException("Expected tracks or events, format=csv or json, and at most one non-empty trip_id");
    }
    if (!this.observations.journal.hasSavedData(experimentId)) {
      throw new NotFoundException({ code: "experiment_not_found", message: "No saved experiment matches this ID" });
    }

    if (kind === "tracks") {
      const tracks = this.observations.list(experimentId, { tripId }).map(({ observation, received_at }) => ({
        experiment_id: experimentId,
        trip_id: observation.trip_id,
        observation_id: observation.observation_id,
        vehicle_id: observation.vehicle_id,
        measured_at: observation.measured_at,
        received_at,
        longitude: observation.position[0],
        latitude: observation.position[1],
        speed_kmh: observation.speed_kmh,
        heading_deg: observation.heading_deg,
        accuracy_m: observation.accuracy_m,
      }));
      return format === "csv" ? csv(trackColumns, tracks) : tracks;
    }

    const events = this.observations.journal.latestAnalyses(experimentId, { tripId })
      .flatMap(({ result, published_at }) => result.events.map((event) => ({
        experiment_id: experimentId, ...event, published_at,
      })));
    return format === "csv" ? csv(eventColumns, events) : events;
  }

  private saved(key: string) {
    const archive = this.observations.journal.findSavedRun(key);
    if (!archive) {
      throw new NotFoundException({ code: "replay_key_not_found", message: "No saved experiment matches this replay key" });
    }
    return archive;
  }
}
