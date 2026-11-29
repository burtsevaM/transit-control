import { BadRequestException, ConflictException, OnModuleDestroy } from "@nestjs/common";
import { openDatabase } from "./database";
import { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { ExperimentJournal } from "./experiment-journal";
import { foundation } from "./foundation";
import { timeKey } from "./observation-time";

export interface Observation {
  observation_id: string;
  vehicle_id: string;
  trip_id: string;
  measured_at: string;
  position: [longitude: number, latitude: number];
  speed_kmh: number | null;
  heading_deg: number | null;
  accuracy_m: number | null;
}

export interface Delivery {
  received_at: string;
  observation: Observation;
}

interface StoredObservation extends Delivery {
  experiment_id: string;
}

interface ObservationRange {
  tripId?: string;
  from?: string;
  to?: string;
  availableThrough?: string;
}

const validateObservation = foundation.compile<Observation>({ $ref: "foundation-v1#/$defs/Observation" });
const validateDelivery = foundation.compile<Delivery>({ $ref: "foundation-v1#/$defs/Delivery" });
export type ObservationSource = "sim" | "import";

type Row = Record<string, SQLOutputValue>;

function stored(row: Row): StoredObservation {
  return {
    experiment_id: row.experiment_id as string,
    received_at: row.received_at as string,
    observation: JSON.parse(row.payload as string) as Observation,
  };
}

export class ObservationsService implements OnModuleDestroy {
  private readonly database: DatabaseSync;
  readonly journal: ExperimentJournal;

  constructor(databasePath: string) {
    this.database = openDatabase(databasePath);
    try {
      this.database.exec(`

        BEGIN IMMEDIATE;

        CREATE TABLE IF NOT EXISTS observations (
          experiment_id TEXT NOT NULL,
          observation_id TEXT NOT NULL,
          trip_id TEXT NOT NULL,
          measured_key TEXT NOT NULL,
          received_at TEXT NOT NULL,
          received_key TEXT NOT NULL,
          payload TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'sim' CHECK (source IN ('sim', 'import')),
          PRIMARY KEY (experiment_id, observation_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS observations_experiment_time
          ON observations (experiment_id, measured_key, observation_id);
        CREATE INDEX IF NOT EXISTS observations_trip_time
          ON observations (experiment_id, trip_id, measured_key, observation_id);

        CREATE TABLE IF NOT EXISTS observation_publications (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          experiment_id TEXT NOT NULL,
          observation_id TEXT NOT NULL,
          UNIQUE (experiment_id, observation_id),
          FOREIGN KEY (experiment_id, observation_id)
            REFERENCES observations (experiment_id, observation_id)
        ) STRICT;

        CREATE INDEX IF NOT EXISTS observation_publications_experiment_cursor
          ON observation_publications (experiment_id, cursor);

        CREATE TRIGGER IF NOT EXISTS publish_observation
        AFTER INSERT ON observations
        BEGIN
          INSERT INTO observation_publications (experiment_id, observation_id)
          VALUES (NEW.experiment_id, NEW.observation_id);
        END;
      `);
      if (!this.database.prepare("SELECT 1 FROM pragma_table_info('observations') WHERE name = 'source'").get()) {
        this.database.exec("ALTER TABLE observations ADD COLUMN source TEXT NOT NULL DEFAULT 'sim' CHECK (source IN ('sim', 'import'))");
      }
      this.journal = new ExperimentJournal(this.database);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  onModuleDestroy(): void {
    this.database.close();
  }

  ingest(experimentId: string, input: Observation | Delivery, source: ObservationSource = "sim"): StoredObservation {
    if (typeof experimentId !== "string" || experimentId.length === 0) {
      throw new BadRequestException("Expected an experiment ID");
    }

    let delivery: Delivery;
    if (validateDelivery(input)) {
      delivery = input;
    } else if (validateObservation(input)) {
      delivery = { observation: input, received_at: new Date().toISOString() };
    } else {
      throw new BadRequestException("Expected a valid Observation or Delivery");
    }

    const { observation, received_at } = delivery;
    const measuredKey = timeKey(observation.measured_at);
    const payload = JSON.stringify(observation);
    const inserted = this.database.prepare(`
      INSERT INTO observations
        (experiment_id, observation_id, trip_id, measured_key, received_at, received_key, payload, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (experiment_id, observation_id) DO NOTHING
      RETURNING experiment_id, received_at, payload
    `).get(experimentId, observation.observation_id, observation.trip_id, measuredKey,
      received_at, timeKey(received_at), payload, source);
    if (inserted) {
      return stored(inserted);
    }

    const row = this.findRow(experimentId, observation.observation_id)!;
    const existing = stored(row);
    const incoming = JSON.parse(payload) as Observation;
    // An equivalent time-zone offset or a later delivery is still the same measurement.
    incoming.measured_at = existing.observation.measured_at;
    if (row.measured_key !== measuredKey ||
        !isDeepStrictEqual(existing.observation, incoming)) {
      throw new ConflictException({
        code: "observation_conflict",
        message: "This observation ID already has different measurement data",
        experiment_id: experimentId,
        observation_id: observation.observation_id,
      });
    }
    return existing;
  }

  private findRow(experimentId: string, observationId: string): Row | undefined {
    return this.database.prepare(`
      SELECT experiment_id, received_at, measured_key, payload FROM observations
      WHERE experiment_id = ? AND observation_id = ?
    `).get(experimentId, observationId);
  }

  findObservation(experimentId: string, observationId: string): StoredObservation | undefined {
    const row = this.findRow(experimentId, observationId);
    return row ? stored(row) : undefined;
  }

  list(experimentId: string, range: ObservationRange = {}): StoredObservation[] {
    const predicates = ["experiment_id = ?"];
    const params: SQLInputValue[] = [experimentId];
    if (range.tripId !== undefined) {
      predicates.push("trip_id = ?");
      params.push(range.tripId);
    }
    if (range.from !== undefined) {
      predicates.push("measured_key >= ?");
      params.push(timeKey(range.from));
    }
    if (range.to !== undefined) {
      predicates.push("measured_key < ?");
      params.push(timeKey(range.to));
    }
    if (range.availableThrough !== undefined) {
      predicates.push("received_key <= ?");
      params.push(timeKey(range.availableThrough));
    }
    return this.database.prepare(`
      SELECT experiment_id, received_at, payload FROM observations
      WHERE ${predicates.join(" AND ")} ORDER BY measured_key, observation_id
    `).all(...params).map(stored);
  }

  latestPublicationCursor(experimentId: string, source?: ObservationSource): number {
    const row = this.database.prepare(`
      SELECT COALESCE(MAX(p.cursor), 0) AS cursor
      FROM observation_publications p JOIN observations o USING (experiment_id, observation_id)
      WHERE p.experiment_id = ? AND (? IS NULL OR o.source = ?)
    `).get(experimentId, source ?? null, source ?? null)!;
    return row.cursor as number;
  }

  listPublications(
    experimentId: string,
    afterCursor = 0,
    { limit = -1, through = Number.MAX_SAFE_INTEGER, source }:
      { limit?: number; through?: number; source?: ObservationSource } = {},
  ): (StoredObservation & { cursor: number })[] {
    return this.database.prepare(`
      SELECT p.cursor, o.experiment_id, o.received_at, o.payload
      FROM observation_publications p JOIN observations o USING (experiment_id, observation_id)
      WHERE p.experiment_id = ? AND p.cursor > ? AND p.cursor <= ? AND (? IS NULL OR o.source = ?)
      ORDER BY p.cursor
      LIMIT ?
    `).all(experimentId, afterCursor, through, source ?? null, source ?? null, limit).map((row) => ({ cursor: row.cursor as number, ...stored(row) }));
  }
}
