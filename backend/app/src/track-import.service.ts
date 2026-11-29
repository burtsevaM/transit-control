import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { normalizeTime } from "./observation-time";
import { Observation, ObservationsService } from "./observations.service";
import { DailyPlan, TripAssignment, TripAssignmentService, TripCompletionSource } from "./trip-assignment.service";

export interface TrackImportInput {
  experimentId: string;
  format: "json" | "csv";
  content: string;
  plan: DailyPlan;
  completion: TripCompletionSource;
}

interface ImportPoint extends Omit<Observation, "trip_id"> {
  trip_id?: string;
  received_at?: string;
}

type RowResult =
  | { status: "stored"; record: ReturnType<ObservationsService["ingest"]> }
  | Exclude<TripAssignment, { status: "assigned" }>
  | { status: "invalid_row"; reason: string }
  | { status: "conflict"; reason: "observation_conflict"; observation_id: string };

function readRows(format: TrackImportInput["format"], content: string): { row: number; value: unknown; error?: string }[] {
  if (format === "json") {
    let rows: unknown;
    try {
      rows = JSON.parse(content.replace(/^\uFEFF/, ""));
    } catch {
      throw new BadRequestException("Invalid JSON track");
    }
    if (!Array.isArray(rows)) {
      throw new BadRequestException("JSON track must be an array of observations");
    }
    return rows.map((value, index) => ({ row: index + 1, value }));
  }
  if (format !== "csv") throw new BadRequestException("Track format must be JSON or CSV");

  let records: string[][];
  try {
    records = parse(content, { bom: true, skip_empty_lines: true, relax_column_count: true, trim: true });
  } catch {
    throw new BadRequestException("Invalid CSV track");
  }
  const [header, ...rows] = records;
  if (!header || header.some((column) => !column) || new Set(header).size !== header.length) {
    throw new BadRequestException("CSV track requires unique, non-empty column names");
  }
  return rows.map((fields, index) => ({
    row: index + 2,
    value: fields.length === header.length
      ? Object.fromEntries(header.map((column, i) => [column, fields[i]]))
      : undefined,
    error: fields.length !== header.length ? "CSV field count does not match its header" : undefined,
  }));
}

function text(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new BadRequestException(field + " must be a string");
  return value.trim() || undefined;
}

function decimal(value: unknown, field: string): number | null {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
  if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) {
    value = Number(value);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BadRequestException(field + " must be a finite number");
  }
  return value === 0 ? 0 : value;
}

function normalizePoint(value: unknown): ImportPoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException("Expected an observation object");
  }
  const row = value as Record<string, unknown>;
  const vehicleId = text(row.vehicle_id, "vehicle_id");
  const measuredAt = text(row.measured_at, "measured_at");
  const timestamp = text(row.timestamp, "timestamp");
  if (!vehicleId || (!measuredAt && !timestamp)) {
    throw new BadRequestException("vehicle_id and measured_at or timestamp are required");
  }
  const measured = normalizeTime(measuredAt ?? timestamp!);
  if (measuredAt && timestamp && normalizeTime(timestamp) !== measured) {
    throw new BadRequestException("measured_at and timestamp disagree");
  }

  if (row.position !== undefined && (!Array.isArray(row.position) || row.position.length !== 2)) {
    throw new BadRequestException("position must contain longitude and latitude");
  }
  const coordinates = row.position as unknown[] | undefined;
  const longitude = decimal(coordinates ? coordinates[0] : row.longitude, "longitude");
  const latitude = decimal(coordinates ? coordinates[1] : row.latitude, "latitude");
  if (longitude === null || latitude === null || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) {
    throw new BadRequestException("Expected valid WGS84 longitude and latitude");
  }
  if (coordinates &&
      ((row.longitude !== undefined && decimal(row.longitude, "longitude") !== longitude) ||
       (row.latitude !== undefined && decimal(row.latitude, "latitude") !== latitude))) {
    throw new BadRequestException("position and latitude/longitude disagree");
  }

  const speed = decimal(row.speed_kmh, "speed_kmh");
  const course = decimal(row.course, "course");
  const heading = decimal(row.heading_deg, "heading_deg");
  const accuracy = decimal(row.accuracy_m, "accuracy_m");
  const direction = heading ?? course;
  if ((course !== null && !Number.isInteger(course)) || (heading !== null && course !== null && heading !== course) ||
      (direction !== null && (direction < 0 || direction >= 360)) ||
      (speed !== null && speed < 0) || (accuracy !== null && accuracy < 0)) {
    throw new BadRequestException("Invalid speed, heading, course or accuracy");
  }

  const receipt = text(row.received_at, "received_at");
  const identity = text(row.observation_id, "observation_id") ?? "import:" +
    createHash("sha256").update(JSON.stringify([vehicleId, measured, longitude, latitude])).digest("hex");
  return {
    observation_id: identity,
    vehicle_id: vehicleId,
    measured_at: measured,
    position: [longitude, latitude],
    speed_kmh: speed,
    heading_deg: direction,
    accuracy_m: accuracy,
    trip_id: text(row.trip_id, "trip_id"),
    received_at: receipt ? normalizeTime(receipt) : undefined,
  };
}

@Injectable()
export class TrackImportService {
  constructor(private readonly observations: ObservationsService, private readonly assignment: TripAssignmentService) {}

  importTrack(input: TrackImportInput): (RowResult & { row: number })[] {
    if (typeof input.experimentId !== "string" || !input.experimentId.trim()) {
      throw new BadRequestException("Expected an experiment ID");
    }
    const assign = this.assignment.forPlan(input.plan, input.completion);
    return readRows(input.format, input.content).map(({ row, value, error }) => ({
      row,
      ...(error ? { status: "invalid_row" as const, reason: error } : this.importPoint(input.experimentId, value, assign)),
    }));
  }

  private importPoint(
    experimentId: string,
    value: unknown,
    assign: ReturnType<TripAssignmentService["forPlan"]>,
  ): RowResult {
    let point: ImportPoint;
    try {
      point = normalizePoint(value);
    } catch (error) {
      if (error instanceof BadRequestException) return { status: "invalid_row", reason: error.message };
      throw error;
    }

    const { received_at, ...measurement } = point;
    const saved = this.observations.findObservation(experimentId, point.observation_id);
    const trip = assign({ ...measurement, trip_id: measurement.trip_id ?? saved?.observation.trip_id });
    if (trip.status !== "assigned") return trip;

    const observation: Observation = { ...measurement, trip_id: trip.trip_id };
    try {
      return {
        status: "stored",
        record: this.observations.ingest(experimentId, received_at ? { received_at, observation } : observation, "import"),
      };
    } catch (error) {
      if (error instanceof ConflictException) {
        return { status: "conflict", reason: "observation_conflict", observation_id: point.observation_id };
      }
      throw error;
    }
  }
}
