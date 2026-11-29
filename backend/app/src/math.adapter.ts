import { BadGatewayException, GatewayTimeoutException, ServiceUnavailableException } from "@nestjs/common";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { foundation } from "./foundation";
import { MathPort } from "./math.port";
import { Observation } from "./observations.service";
import { SimulationInput } from "./sim.port";

const execute = promisify(execFile);
const root = resolve(__dirname, "../../..");
const validAssessment = foundation.compile({ $ref: "foundation-v1#/$defs/TripAssessment" });
const valid = foundation.compile<{ mode: string; assessment: { rules_revision: string; trip_id: string; vehicle_id: string } }>({ $ref: "foundation-v1#/$defs/AnalysisResult" });

export class MathAdapter implements MathPort {
  readonly revision = "route-progress-1";
  readonly rulesRevision = "baseline-all-stops-1";

  constructor(private readonly python: string, private readonly timeoutMs = 30_000) {}

  async analyze(plan: SimulationInput["plans"][number], observations: Observation[], vehicleId?: string) {
    const result = await this.run(plan, observations, vehicleId);
    if (!valid(result) || result.mode !== "computed" || result.assessment.rules_revision !== this.rulesRevision ||
        result.assessment.trip_id !== plan.trip_id ||
        ((vehicleId ?? observations[0]?.vehicle_id) && result.assessment.vehicle_id !== (vehicleId ?? observations[0]?.vehicle_id))) {
      throw new BadGatewayException({ code: "math_invalid_output", message: "MATH returned an incompatible AnalysisResult" });
    }
    return result;
  }

  async compare(plan: SimulationInput["plans"][number], observations: Observation[], vehicleId?: string) {
    const result = await this.run(plan, observations, vehicleId, true) as {
      baseline?: unknown;
      profiles?: { profile?: { rules_revision?: string; mode?: string }; assessment?: unknown }[];
    } | null;
    if (!result || !valid(result.baseline) || result.baseline.mode !== "computed" ||
        result.baseline.assessment.trip_id !== plan.trip_id || !Array.isArray(result.profiles) ||
        result.profiles.length !== 1 || result.profiles[0]?.profile?.rules_revision !== "qa-strict-deviation-1" ||
        result.profiles[0].profile?.mode !== "fixture" || !validAssessment(result.profiles[0].assessment)) {
      throw new BadGatewayException({ code: "math_invalid_output", message: "MATH returned an incompatible comparison" });
    }
    return { baseline: result.baseline, profiles: result.profiles };
  }

  private async run(plan: SimulationInput["plans"][number], observations: Observation[], vehicleId?: string, compare = false) {
    const args = ["-m", "backend.app.math_cli"];
    if (compare) args.push("--compare");
    if (vehicleId) args.push("--vehicle-id=" + vehicleId);
    const execution = execute(this.python, args, {
      cwd: root, encoding: "utf8", windowsHide: true, env: { ...process.env, PYTHONUTF8: "1" },
      timeout: this.timeoutMs, maxBuffer: 32 * 1024 * 1024,
    });
    execution.child.stdin?.on("error", () => { /* The process error supplies the diagnostic. */ });
    execution.child.stdin?.end(JSON.stringify({ plan, observations }));
    let stdout: string;
    try {
      ({ stdout } = await execution);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      const detail = (failure.stderr?.trim() || failure.message).slice(0, 2_000);
      if (failure.code === "ENOENT") throw new ServiceUnavailableException({ code: "math_python_unavailable", detail });
      if (failure.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new GatewayTimeoutException({ code: "math_timeout", detail });
      }
      throw new BadGatewayException({ code: "math_process_failed", detail });
    }
    try {
      return JSON.parse(stdout);
    } catch {
      throw new BadGatewayException({ code: "math_invalid_output", message: "Expected JSON on MATH stdout" });
    }
  }
}
