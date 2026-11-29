import { Injectable } from "@nestjs/common";
import { foundation, readContract } from "./foundation";

@Injectable()
export class DemoService {
  readonly snapshot: Record<string, unknown>;

  constructor() {
    const snapshot = {
      schema_version: 1,
      mode: "fixture",
      cartography: readContract("examples/cartography.json"),
      plan: readContract("examples/trip-plan.json"),
      experiment: {
        ...(readContract("examples/experiment-state.json") as Record<string, unknown>),
        config: readContract("examples/experiment-config.json"),
      },
      deliveries: readContract("examples/telemetry.json"),
      analysis: readContract("examples/analysis-result.json"),
      validation: readContract("examples/validation-result.json"),
    };

    const validate = foundation.getSchema("foundation-v1")!;
    if (!validate(snapshot)) {
      throw new Error(`Invalid DemoSnapshot: ${foundation.errorsText(validate.errors)}`);
    }
    this.snapshot = snapshot;
  }
}
