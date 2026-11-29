import { isDeepStrictEqual } from "node:util";
import { foundation, readContract } from "./foundation";
import { Delivery, Observation } from "./observations.service";

interface ScenarioEvent {
  vehicle_id: string;
  kind: string;
  start_at: string;
  end_at: string;
  parameters?: Record<string, unknown>;
}

export interface ExperimentConfig {
  seed: number;
  vehicle_count: number;
  model_start_at: string;
  sample_interval_s: number;
  inputs: Record<string, string>;
  scenario: ScenarioEvent[];
}

export interface SimulationInput {
  cartography: Record<string, unknown>;
  plans: (Record<string, unknown> & { trip_id: string })[];
  config: ExperimentConfig;
}

export interface GroundTruth {
  trip_id: string;
  positions: { model_at: string; position: Observation["position"] }[];
  executed_events: ScenarioEvent[];
}

export interface SimulationResult {
  mode: "fixture" | "computed";
  deliveries: Delivery[];
  ground_truth: GroundTruth[];
}

export interface SimulationTripFact {
  trip_id: string;
  vehicle_id: string;
  active_from: string;
  completed_at: string;
}

export interface SimPort {
  readonly revision: string;
  simulate(input: SimulationInput): SimulationResult | Promise<SimulationResult>;
  // The completion boundary belongs to the batch adapter, outside the v1 result.
  endAt(input: SimulationInput, result: SimulationResult): string;
  tripFacts?(input: SimulationInput, result: SimulationResult): SimulationTripFact[];
}

export const validateSimulationInput = foundation.compile<SimulationInput>({ $ref: "foundation-v1#/$defs/SimulationInput" });
export const validateSimulationResult = foundation.compile<SimulationResult>({ $ref: "foundation-v1#/$defs/SimulationResult" });

export function fixtureSimulationInput(
  config = readContract("examples/experiment-config.json") as ExperimentConfig,
): SimulationInput {
  return {
    config,
    cartography: readContract("examples/cartography.json") as SimulationInput["cartography"],
    plans: [readContract("examples/trip-plan.json") as SimulationInput["plans"][number]],
  };
}

export class UnsupportedSimInput extends Error {}

export const computedSimRevisions = ["sim-engine-1", "sim-engine-2"] as const;

export function simulationMode(revision?: string): SimulationResult["mode"] {
  return (revision === "import" || computedSimRevisions.some((value) => value === revision)) ? "computed" : "fixture";
}

export class FixtureSimProvider implements SimPort {
  readonly revision = "fixture-sim-1";
  simulate(input: SimulationInput): SimulationResult {
    if (!isDeepStrictEqual(input, fixtureSimulationInput())) {
      throw new UnsupportedSimInput("SIM supports only the shared fixture configuration, plan and cartography");
    }
    return {
      mode: "fixture",
      deliveries: readContract("examples/telemetry.json") as Delivery[],
      ground_truth: [readContract("examples/ground-truth.json") as GroundTruth],
    };
  }

  endAt(): string {
    return (readContract("examples/experiment-state.json") as { model_at: string }).model_at;
  }
}
