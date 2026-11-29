import { isDeepStrictEqual } from "node:util";
import { readContract } from "./foundation";
import type { Delivery, Observation } from "./observations.service";
import { fixtureSimulationInput, SimulationInput } from "./sim.port";

export interface MathPort {
  readonly revision: string;
  readonly rulesRevision: string;
  analyze(plan: SimulationInput["plans"][number], observations: Observation[], vehicleId?: string): unknown;
}

export class FixtureMathProvider implements MathPort {
  readonly revision = "fixture-math-1";
  readonly rulesRevision = "fixture-rules-1";

  analyze(plan: SimulationInput["plans"][number], observations: Observation[]): unknown {
    const [expectedPlan] = fixtureSimulationInput().plans;
    const telemetry = readContract("examples/telemetry.json") as Delivery[];
    if (!isDeepStrictEqual(plan, expectedPlan) ||
        !isDeepStrictEqual(observations, telemetry.map(({ observation }) => observation))) {
      throw new Error("Fixture MATH requires the agreed trip and saved GPS observations");
    }
    return readContract("examples/analysis-result.json");
  }
}
