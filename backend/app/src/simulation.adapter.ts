import { BadGatewayException, GatewayTimeoutException, ServiceUnavailableException } from "@nestjs/common";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { foundation } from "./foundation";
import { timeKey } from "./observation-time";
import { SimPort, SimulationInput, SimulationResult, SimulationTripFact, validateSimulationResult } from "./sim.port";


const repositoryRoot = resolve(__dirname, "../../..");
const runPython = promisify(execFile);

function processException(error: unknown, revision: string) {
  const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
  const base = { revision, detail: (failure.stderr?.trim() || failure.message || String(error)).slice(0, 2_000) };
  if (failure.code === "ENOENT") {
    return new ServiceUnavailableException({ ...base, code: "sim_python_unavailable", message: "Configure TRANSIT_SIM_PYTHON with the Python executable" });
  }
  if (failure.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new GatewayTimeoutException({ ...base, code: "sim_timeout", message: "Python SIM did not finish within 60 seconds" });
  }
  if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new BadGatewayException({ ...base, code: "sim_output_limit", message: "Python SIM output exceeded 64 MiB" });
  }
  return new BadGatewayException({ ...base, code: "sim_process_failed", message: "Python SIM rejected or failed to run the scenario" });
}

export class SimulationAdapter implements SimPort {
  constructor(readonly revision: string, private readonly python: string) {}

  async simulate(input: SimulationInput): Promise<SimulationResult> {
    const workspace = await mkdtemp(join(tmpdir(), "transit-sim-"));
    let stdout: string;
    try {
      const file = join(workspace, "input.json");
      await writeFile(file, JSON.stringify(input), "utf8");
      try {
        ({ stdout } = await runPython(this.python, ["-m", "backend.simulation", "--input", file], {
          cwd: repositoryRoot, env: { ...process.env, PYTHONUTF8: "1" }, encoding: "utf8",
          timeout: 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
        }));
      } catch (error) {
        throw processException(error, this.revision);
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }

    let output: unknown;
    try {
      output = JSON.parse(stdout);
    } catch {
      throw this.invalid("Expected one SimulationResult JSON object on stdout");
    }
    if (!validateSimulationResult(output)) {
      throw this.invalid(foundation.errorsText(validateSimulationResult.errors).slice(0, 2_000));
    }
    if (output.mode !== "computed") {
      throw this.invalid("Expected mode=computed from Python SIM");
    }
    const vehicles = this.assignments(input);
    if (output.deliveries.some(({ observation, received_at }) =>
      vehicles.get(observation.trip_id) !== observation.vehicle_id ||
      timeKey(received_at) < timeKey(observation.measured_at))) {
      throw this.invalid("Delivery does not match the requested trip/vehicle or precedes its measurement");
    }
    this.tripFacts(input, output);
    return output;
  }

  tripFacts(input: SimulationInput, result: SimulationResult): SimulationTripFact[] {
    const vehicles = this.assignments(input);
    const facts = result.ground_truth.map((truth) => {
      const vehicle_id = vehicles.get(truth.trip_id);
      const active_from = truth.positions[0]?.model_at;
      const completed_at = truth.positions.at(-1)?.model_at;
      if (!vehicle_id || !active_from || !completed_at || timeKey(completed_at) < timeKey(active_from) ||
          truth.executed_events.some((event) => event.vehicle_id !== vehicle_id)) {
        throw this.invalid("GroundTruth does not match the trip/vehicle or has no simulated completion boundary");
      }
      return { trip_id: truth.trip_id, vehicle_id, active_from, completed_at };
    });
    if (facts.length !== input.plans.length || new Set(facts.map(({ trip_id }) => trip_id)).size !== facts.length) {
      throw this.invalid("Expected one GroundTruth per planned trip");
    }
    return facts;
  }

  endAt(input: SimulationInput, result: SimulationResult): string {
    let boundary = input.config.model_start_at;
    let latest = timeKey(boundary);
    function include(at: string): void {
      const key = timeKey(at);
      if (key > latest) {
        boundary = at;
        latest = key;
      }
    }
    for (const { completed_at } of this.tripFacts(input, result)) include(completed_at);
    for (const { received_at } of result.deliveries) include(received_at);
    return boundary;
  }

  private assignments(input: SimulationInput): Map<string, string> {
    return new Map(input.plans.map(({ trip_id }, index) => [
      trip_id, "bus-" + String(index % input.config.vehicle_count + 1).padStart(2, "0"),
    ]));
  }

  private invalid(detail: string): BadGatewayException {
    return new BadGatewayException({
      code: "sim_invalid_output",
      message: "Python SIM returned an incompatible SimulationResult",
      revision: this.revision,
      detail,
    });
  }
}
