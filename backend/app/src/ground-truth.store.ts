import { OnModuleDestroy } from "@nestjs/common";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./database";
import { GroundTruth, SimulationTripFact } from "./sim.port";

export class GroundTruthStore implements OnModuleDestroy {
  private readonly database: DatabaseSync;

  constructor(databasePath: string) {
    this.database = openDatabase(databasePath);
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS simulation_ground_truth (
          experiment_id TEXT PRIMARY KEY NOT NULL,
          payload TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS simulation_trip_facts (
          experiment_id TEXT PRIMARY KEY NOT NULL REFERENCES simulation_ground_truth(experiment_id),
          payload TEXT NOT NULL
        ) STRICT;
      `);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  save(experimentId: string, truth: GroundTruth[], facts?: SimulationTripFact[]): void {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare("INSERT INTO simulation_ground_truth VALUES (?, ?)").run(experimentId, JSON.stringify(truth));
      if (facts) {
        this.database.prepare("INSERT INTO simulation_trip_facts VALUES (?, ?)").run(experimentId, JSON.stringify(facts));
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  getTripFacts(experimentId: string): SimulationTripFact[] | undefined {
    const row = this.database.prepare("SELECT payload FROM simulation_trip_facts WHERE experiment_id = ?").get(experimentId);
    return row ? JSON.parse(row.payload as string) as SimulationTripFact[] : undefined;
  }

  get(experimentId: string): GroundTruth[] | undefined {
    const row = this.database.prepare("SELECT payload FROM simulation_ground_truth WHERE experiment_id = ?").get(experimentId);
    return row ? JSON.parse(row.payload as string) as GroundTruth[] : undefined;
  }

  onModuleDestroy(): void {
    this.database.close();
  }
}
