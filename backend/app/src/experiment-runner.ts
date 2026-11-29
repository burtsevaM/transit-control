import { BadRequestException, ConflictException, Logger, NotFoundException, OnModuleDestroy } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { ExperimentState } from "./experiment-journal";
import { GroundTruthStore } from "./ground-truth.store";
import { AnalysisService } from "./analysis.service";
import { ModelClock } from "./model-clock";
import { Delivery, ObservationsService } from "./observations.service";
import { ExperimentConfig, SimPort, SimulationInput, simulationMode, UnsupportedSimInput, validateSimulationInput, validateSimulationResult } from "./sim.port";

export type RunControl = { command: "pause" | "resume"; experiment_id: string } |
  { command: "set_rate"; experiment_id: string; playback_rate: number };

type RunStatus = "running" | "paused" | "completed" | "failed";

interface RuntimeTime {
  now(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

const runtimeTime: RuntimeTime = {
  now: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, Math.min(2_147_483_647, Math.ceil(delayMs)));
    return () => clearTimeout(timer);
  },
};

interface Run {
  id: string;
  replayKey: string;
  config: ExperimentConfig;
  cartography: SimulationInput["cartography"];
  plans: SimulationInput["plans"];
  clock: ModelClock;
  end: number;
  status: RunStatus;
  deliveries: { due: number; delivery: Delivery }[];
  next: number;
  cancel?: () => void;
}

function modelMillis(value: string): number {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) {
    throw new Error(`Unsupported SIM timestamp: ${value}`);
  }
  // A fractional delivery between clock ticks is eligible on the following tick.
  return millis + Number(/\.\d{3}\d*[1-9]/.test(value));
}

export class ExperimentRunner implements OnModuleDestroy {
  private readonly runs = new Map<string, Run>();
  private readonly logger = new Logger(ExperimentRunner.name);

  constructor(
    private readonly providers: SimPort | SimPort[],
    private readonly observations: ObservationsService,
    private readonly truth: GroundTruthStore,
    private readonly time: RuntimeTime = runtimeTime,
    private readonly analysis?: AnalysisService,
  ) {}

  async rerun(input: SimulationInput) {
    const versions = input.config.inputs;
    const unavailable = [
      this.findProvider(versions.simulator) ? undefined : "simulator",
      ...(this.analysis?.supports(versions, simulationMode(versions.simulator) === "fixture")
        ? [] : ["analyzer", "assessment_rules"]),
    ].filter((item): item is string => item !== undefined);
    if (unavailable.length) {
      throw new ConflictException({
        code: "replay_version_unavailable",
        message: "The required execution versions are unavailable",
        required: Object.fromEntries(unavailable.map((name) => [name, versions[name]])),
      });
    }
    return this.start(input, true);
  }

  async start(input: SimulationInput, fromArchive = false) {
    if (!validateSimulationInput(input)) {
      throw new BadRequestException("Invalid SimulationInput");
    }
    const request = structuredClone(input);
    const revision = request.config.inputs.simulator;
    const sim = this.findProvider(revision);
    if (!sim) {
      throw new BadRequestException({ code: "sim_version_unsupported", message: "No SIM adapter for this revision", revision });
    }
    let result;
    try {
      result = await sim.simulate(request);
    } catch (error) {
      if (error instanceof UnsupportedSimInput) {
        if (fromArchive) {
          throw new ConflictException({
            code: "replay_inputs_unsupported",
            message: "The installed SIM version cannot run the saved configuration, plan and cartography",
            simulator: request.config.inputs.simulator,
          });
        }
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    if (!validateSimulationResult(result)) {
      throw new Error("SIM returned an invalid SimulationResult");
    }

    const start = modelMillis(request.config.model_start_at);
    const end = modelMillis(sim.endAt(request, result));
    if (end < start) {
      throw new Error("SIM completion boundary precedes the start");
    }
    const deliveries = structuredClone(result.deliveries)
      .map((delivery) => ({ due: modelMillis(delivery.received_at), delivery }))
      .sort((a, b) => a.due - b.due);
    if (deliveries.some(({ due }) => due < start || due > end)) {
      throw new Error("SIM delivery falls outside the scenario boundary");
    }

    const id = randomUUID();
    this.truth.save(id, result.ground_truth, sim.tripFacts?.(request, result));
    const now = this.time.now();
    const run: Run = {
      id, replayKey: randomUUID(), config: request.config, cartography: request.cartography, plans: request.plans,
      clock: new ModelClock(start, end, now),
      end, status: "running", deliveries, next: 0,
    };
    this.observations.journal.registerRun(this.snapshot(run, now), request);
    this.runs.set(id, run);
    this.advance(run, now);
    this.schedule(run);
    return this.snapshot(run, now);
  }

  mode(id: string) {
    return simulationMode(this.find(id).config.inputs.simulator);
  }

  viewContext(id: string) {
    const run = this.find(id);
    return {
      state: this.snapshot(run, this.time.now()),
      cartography: structuredClone(run.cartography),
      plans: structuredClone(run.plans),
    };
  }

  state(id: string) {
    const run = this.find(id);
    const now = this.time.now();
    this.advance(run, now);
    return this.snapshot(run, now);
  }

  control(command: RunControl) {
    const run = this.find(command.experiment_id);
    if (command.command === "set_rate" &&
        (!Number.isFinite(command.playback_rate) || command.playback_rate <= 0)) {
      throw new BadRequestException("Playback rate must be positive and finite");
    }
    const now = this.time.now();
    this.advance(run, now);
    if (run.status === "completed" || run.status === "failed") {
      throw new ConflictException(`Experiment is ${run.status}`);
    }
    // Commands and scheduled delivery run synchronously on the same event loop.
    switch (command.command) {
      case "pause":
        run.clock.pause(now);
        run.status = "paused";
        break;
      case "resume":
        run.clock.resume(now);
        run.status = "running";
        break;
      case "set_rate":
        run.clock.setRate(command.playback_rate, now);
        break;
    }
    this.schedule(run);
    const state = this.snapshot(run, now);
    this.observations.journal.publishState(state);
    return state;
  }

  onModuleDestroy(): void {
    for (const run of this.runs.values()) {
      run.cancel?.();
    }
  }

  private findProvider(revision: string): SimPort | undefined {
    const providers = Array.isArray(this.providers) ? this.providers : [this.providers];
    return providers.find((provider) => provider.revision === revision);
  }

  private find(id: string): Run {
    const run = this.runs.get(id);
    if (!run) {
      throw new NotFoundException("Unknown experiment");
    }
    return run;
  }

  private snapshot(run: Run, now: number): ExperimentState {
    return {
      experiment_id: run.id,
      replay_key: run.replayKey,
      status: run.status,
      model_at: new Date(run.clock.at(now)).toISOString(),
      playback_rate: run.clock.rate,
      config: structuredClone(run.config),
    };
  }

  private advance(run: Run, now: number): void {
    if (run.status !== "running") {
      return;
    }
    const model = run.clock.at(now);
    try {
      while (run.next < run.deliveries.length && run.deliveries[run.next].due <= model) {
        this.observations.ingest(run.id, run.deliveries[run.next].delivery);
        run.next++;
      }
      if (model >= run.end) {
        this.calculateAnalysis(run, now);
        this.finish(run, now, "completed");
      }
    } catch (error) {
      this.finish(run, now, "failed");
      this.logger.error(`Experiment execution failed for ${run.id}`, error);
    }
  }

  private calculateAnalysis(run: Run, now: number): void {
    if (!this.analysis) return;
    const observations = this.observations.listPublications(run.id, 0, { source: "sim" })
      .map(({ observation }) => observation);
    const publishedAt = this.snapshot(run, now).model_at;
    const fixture = simulationMode(run.config.inputs.simulator) === "fixture";
    for (const [index, plan] of run.plans.entries()) {
      const raw = observations.filter(({ trip_id }) => trip_id === plan.trip_id);
      const vehicleId = raw[0]?.vehicle_id ?? "bus-" + String(index % run.config.vehicle_count + 1).padStart(2, "0");
      this.analysis.batch(run.id, run.config.inputs, publishedAt, { plan, observations: raw, vehicleId }, fixture);
    }
  }

  private finish(run: Run, now: number, status: "completed" | "failed"): void {
    run.clock.pause(now);
    run.status = status;
    run.deliveries = [];
    run.cancel?.();
    run.cancel = undefined;
    try {
      this.observations.journal.publishState(this.snapshot(run, now));
    } catch (error) {
      this.logger.error(`Failed to publish terminal state for ${run.id}`, error);
    }
  }

  private schedule(run: Run): void {
    run.cancel?.();
    run.cancel = undefined;
    if (run.status !== "running") {
      return;
    }
    const nextAt = run.deliveries[run.next]?.due ?? run.end;
    const delay = Math.max(0, (nextAt - run.clock.at(this.time.now())) / run.clock.rate);
    run.cancel = this.time.schedule(delay, () => {
      run.cancel = undefined;
      this.advance(run, this.time.now());
      this.schedule(run);
    });
  }
}
