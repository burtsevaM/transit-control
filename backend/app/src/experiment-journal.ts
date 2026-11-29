import { BadRequestException } from "@nestjs/common";
import { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { foundation } from "./foundation";
import { timeKey } from "./observation-time";
import type { Delivery } from "./observations.service";
import type { ExperimentConfig, SimulationInput } from "./sim.port";

export interface ExperimentState {
  experiment_id: string;
  replay_key: string | null;
  status: "running" | "paused" | "completed" | "failed";
  model_at: string;
  playback_rate: number;
  config: ExperimentConfig;
}

export interface DetectedEvent {
  event_id: string;
  trip_id: string;
  kind: "route_deviation";
  start_at: string;
  end_at: string;
  duration_s: number;
  max_distance_m: number;
  route_part_id: string;
  evidence_ids: string[];
}

interface AnalysisResult {
  mode: "fixture" | "computed";
  processed: unknown[];
  events: DetectedEvent[];
  assessment: { trip_id: string };
}

interface AnalysisVersion {
  trip_id: string;
  published_at: string;
  revision: number;
  result: AnalysisResult;
}

type Update = { cursor: number; experiment_id: string; available_at: string } & (
  | { kind: "state"; state: ExperimentState }
  | { kind: "observation"; delivery: Delivery }
  | { kind: "analysis"; analysis: AnalysisVersion }
);
type Row = Record<string, SQLOutputValue>;

const validateAnalysis = foundation.compile<AnalysisResult>({ $ref: "foundation-v1#/$defs/AnalysisResult" });

function analysisVersion(row: Row): AnalysisVersion {
  return {
    trip_id: row.entity_id as string,
    published_at: row.available_at as string,
    revision: row.cursor as number,
    result: JSON.parse(row.payload as string) as AnalysisResult,
  };
}

function delivery(row: Row): Delivery {
  return { received_at: row.available_at as string, observation: JSON.parse(row.observation_payload as string) };
}

export class ExperimentJournal {
  constructor(private readonly db: DatabaseSync) {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'experiment_updates'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS saved_experiments (
        experiment_id TEXT PRIMARY KEY NOT NULL,
        replay_key TEXT NOT NULL UNIQUE,
        simulation_input TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS qa_comparisons (
        experiment_id TEXT NOT NULL,
        trip_id TEXT NOT NULL,
        analysis_revision INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (experiment_id, trip_id, analysis_revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS math_jobs (
        experiment_id TEXT NOT NULL,
        trip_id TEXT NOT NULL,
        input TEXT,
        error_status INTEGER,
        diagnostic TEXT,
        PRIMARY KEY (experiment_id, trip_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS experiment_updates (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        experiment_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('state', 'observation', 'analysis')),
        entity_id TEXT NOT NULL,
        available_at TEXT NOT NULL,
        available_key TEXT NOT NULL,
        payload TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS experiment_updates_run_cursor ON experiment_updates (experiment_id, cursor);
      CREATE INDEX IF NOT EXISTS experiment_updates_versions
        ON experiment_updates (experiment_id, kind, entity_id, available_key, cursor);
      CREATE UNIQUE INDEX IF NOT EXISTS experiment_updates_unique_observation
        ON experiment_updates (experiment_id, entity_id) WHERE kind = 'observation';

      CREATE TRIGGER IF NOT EXISTS publish_web_observation AFTER INSERT ON observation_publications
      BEGIN
        INSERT INTO experiment_updates (experiment_id, kind, entity_id, available_at, available_key)
        SELECT experiment_id, 'observation', observation_id, received_at, received_key
        FROM observations WHERE experiment_id = NEW.experiment_id AND observation_id = NEW.observation_id;
      END;
    `);
    if (!exists) {
      db.exec(`
        INSERT INTO experiment_updates (experiment_id, kind, entity_id, available_at, available_key)
        SELECT p.experiment_id, 'observation', p.observation_id, o.received_at, o.received_key
        FROM observation_publications p JOIN observations o USING (experiment_id, observation_id)
        ORDER BY p.cursor;
      `);
    }
  }

  registerRun(state: ExperimentState, input: SimulationInput): void {
    if (!state.replay_key) throw new Error("A saved experiment requires a replay key");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "INSERT INTO saved_experiments (experiment_id, replay_key, simulation_input) VALUES (?, ?, ?)",
      ).run(state.experiment_id, state.replay_key, JSON.stringify(input));
      this.publishState(state);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  findSavedRun(key: string): { experiment_id: string; replay_key: string; inputs: SimulationInput } | undefined {
    const row = this.db.prepare(
      "SELECT experiment_id, replay_key, simulation_input FROM saved_experiments WHERE replay_key = ?",
    ).get(key);
    return row ? {
      experiment_id: row.experiment_id as string,
      replay_key: row.replay_key as string,
      inputs: JSON.parse(row.simulation_input as string) as SimulationInput,
    } : undefined;
  }

  savedRunById(id: string) {
    const row = this.db.prepare("SELECT replay_key FROM saved_experiments WHERE experiment_id = ?").get(id);
    return row ? this.findSavedRun(row.replay_key as string) : undefined;
  }

  freezeMathInput(id: string, tripId: string, input: unknown): unknown {
    this.db.prepare(`
      INSERT INTO math_jobs (experiment_id, trip_id, input) VALUES (?, ?, ?)
      ON CONFLICT (experiment_id, trip_id) DO NOTHING
    `).run(id, tripId, JSON.stringify(input));
    return this.mathInput(id, tripId);
  }

  mathInput(id: string, tripId: string): unknown {
    const row = this.db.prepare("SELECT input FROM math_jobs WHERE experiment_id = ? AND trip_id = ?").get(id, tripId);
    return typeof row?.input === "string" ? JSON.parse(row.input) : undefined;
  }

  saveMathFailure(id: string, tripId: string, status: number, diagnostic: unknown): void {
    this.db.prepare(`
      INSERT INTO math_jobs (experiment_id, trip_id, error_status, diagnostic) VALUES (?, ?, ?, ?)
      ON CONFLICT (experiment_id, trip_id) DO UPDATE SET error_status = excluded.error_status, diagnostic = excluded.diagnostic
    `).run(id, tripId, status, JSON.stringify(diagnostic));
  }

  mathFailure(id: string, tripId: string): { status: number; diagnostic: string | object } | undefined {
    const row = this.db.prepare("SELECT error_status, diagnostic FROM math_jobs WHERE experiment_id = ? AND trip_id = ?").get(id, tripId);
    return typeof row?.diagnostic === "string"
      ? { status: row.error_status as number, diagnostic: JSON.parse(row.diagnostic) }
      : undefined;
  }

  comparison(id: string, tripId: string, revision: number): unknown {
    const row = this.db.prepare(`
      SELECT payload FROM qa_comparisons WHERE experiment_id = ? AND trip_id = ? AND analysis_revision = ?
    `).get(id, tripId, revision);
    return typeof row?.payload === "string" ? JSON.parse(row.payload) : undefined;
  }

  saveComparison(id: string, tripId: string, revision: number, data: unknown): unknown {
    this.db.prepare(`
      INSERT INTO qa_comparisons VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(id, tripId, revision, JSON.stringify(data));
    return this.comparison(id, tripId, revision);
  }

  simulatorRevision(experimentId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(simulation_input, '$.config.inputs.simulator') AS revision
      FROM saved_experiments WHERE experiment_id = ?
    `).get(experimentId);
    return row?.revision as string | undefined;
  }

  hasAnalysis(experimentId: string, tripId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM experiment_updates WHERE experiment_id = ? AND kind = 'analysis' AND entity_id = ? LIMIT 1",
    ).get(experimentId, tripId);
  }

  publishState(state: ExperimentState): void {
    this.append(state.experiment_id, "state", state.experiment_id, state.model_at, state);
  }

  publishAnalysis(experimentId: string, publishedAt: string, input: unknown): AnalysisVersion {
    if (!validateAnalysis(input) || input.events.some((event) => event.trip_id !== input.assessment.trip_id)) {
      throw new BadRequestException("Expected a valid AnalysisResult for a single trip");
    }
    const tripId = input.assessment.trip_id;
    const revision = this.append(experimentId, "analysis", tripId, publishedAt, input);
    return { trip_id: tripId, published_at: publishedAt, revision, result: input };
  }

  private append(experimentId: string, kind: "state" | "analysis", entityId: string, at: string, payload: unknown): number {
    const result = this.db.prepare(`
      INSERT INTO experiment_updates (experiment_id, kind, entity_id, available_at, available_key, payload)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(experimentId, kind, entityId, at, timeKey(at), JSON.stringify(payload));
    return Number(result.lastInsertRowid);
  }

  slice(experimentId: string, at?: string) {
    const key = at === undefined ? null : timeKey(at);
    this.db.exec("BEGIN");
    try {
      const row = this.db.prepare(`
        SELECT COALESCE(MAX(cursor), 0) AS cursor FROM experiment_updates WHERE experiment_id = ?
      `).get(experimentId)!;
      const cursor = row.cursor as number;
      const observations = this.db.prepare(`
        SELECT u.available_at, o.payload AS observation_payload
        FROM experiment_updates u JOIN observations o
          ON o.experiment_id = u.experiment_id AND o.observation_id = u.entity_id
        WHERE u.experiment_id = ? AND u.kind = 'observation' AND u.cursor <= ?
          AND (? IS NULL OR u.available_key <= ?)
        ORDER BY u.cursor
      `).all(experimentId, cursor, key, key).map(delivery);

      const versions = this.latestAnalyses(experimentId, { through: cursor, availableKey: key });

      const savedState = this.db.prepare(`
        SELECT payload FROM experiment_updates WHERE experiment_id = ? AND kind = 'state'
          AND cursor <= ? AND (? IS NULL OR available_key <= ?)
        ORDER BY available_key DESC, cursor DESC LIMIT 1
      `).get(experimentId, cursor, key, key);
      const state = savedState ? JSON.parse(savedState.payload as string) as ExperimentState : undefined;
      this.db.exec("COMMIT");
      return { cursor, observations, analyses: versions, state };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latestAnalyses(
    experimentId: string,
    { through = Number.MAX_SAFE_INTEGER, availableKey = null, tripId }:
      { through?: number; availableKey?: string | null; tripId?: string } = {},
  ): AnalysisVersion[] {
    return this.db.prepare(`
      SELECT cursor, entity_id, available_at, payload FROM (
        SELECT cursor, entity_id, available_at, payload,
          ROW_NUMBER() OVER (PARTITION BY entity_id ORDER BY available_key DESC, cursor DESC) AS rank
        FROM experiment_updates
        WHERE experiment_id = ? AND kind = 'analysis' AND cursor <= ?
          AND (? IS NULL OR available_key <= ?) AND (? IS NULL OR entity_id = ?)
      ) WHERE rank = 1 ORDER BY entity_id
    `).all(experimentId, through, availableKey, availableKey, tripId ?? null, tripId ?? null).map(analysisVersion);
  }

  hasSavedData(experimentId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM experiment_updates WHERE experiment_id = ? LIMIT 1").get(experimentId);
  }

  hasCursor(experimentId: string, cursor: number): boolean {
    return cursor === 0 || !!this.db.prepare(
      "SELECT 1 FROM experiment_updates WHERE experiment_id = ? AND cursor = ?",
    ).get(experimentId, cursor);
  }

  after(experimentId: string, cursor: number): Update[] {
    return this.db.prepare(`
      SELECT u.*, o.payload AS observation_payload
      FROM experiment_updates u LEFT JOIN observations o
        ON u.kind = 'observation' AND o.experiment_id = u.experiment_id AND o.observation_id = u.entity_id
      WHERE u.experiment_id = ? AND u.cursor > ?
      ORDER BY u.cursor LIMIT 256
    `).all(experimentId, cursor).map((row) => {
      const header = {
        cursor: row.cursor as number, experiment_id: row.experiment_id as string, available_at: row.available_at as string,
      };
      if (row.kind === "observation") return { ...header, kind: "observation", delivery: delivery(row) };
      if (row.kind === "analysis") return { ...header, kind: "analysis", analysis: analysisVersion(row) };
      return { ...header, kind: "state", state: JSON.parse(row.payload as string) as ExperimentState };
    });
  }
}
