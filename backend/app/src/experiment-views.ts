import { Injectable, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { ExperimentRunner } from "./experiment-runner";
import { normalizeTime, timeKey } from "./observation-time";
import { ObservationsService } from "./observations.service";

@Injectable()
export class ExperimentViews {
  constructor(private readonly runner: ExperimentRunner, private readonly observations: ObservationsService) {}

  context(experimentId: string) {
    try {
      return this.runner.viewContext(experimentId);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      const run = this.observations.journal.savedRunById(experimentId);
      const state = run && this.observations.journal.slice(experimentId).state;
      if (!run || !state) throw error;
      return { state, cartography: run.inputs.cartography, plans: run.inputs.plans };
    }
  }

  snapshot(experimentId: string, requestedAt?: string) {
    const live = this.context(experimentId);
    const at = requestedAt === undefined ? undefined : normalizeTime(requestedAt);
    if (at !== undefined) {
      const selected = timeKey(at);
      if (selected < timeKey(live.state.config.model_start_at) || selected > timeKey(live.state.model_at)) {
        throw new UnprocessableEntityException("model_at must be between the scenario start and current model time");
      }
    }
    const slice = this.observations.journal.slice(experimentId, at);
    const historicalState = slice.state ?? { ...live.state, status: "running" as const, playback_rate: 1 };
    return {
      mode: at === undefined ? "live" : "history",
      cursor: slice.cursor,
      state: at === undefined ? live.state : { ...historicalState, model_at: at },
      cartography: live.cartography,
      plans: live.plans,
      observations: slice.observations,
      analyses: slice.analyses,
    };
  }

  publishAnalysis(experimentId: string, input: unknown) {
    const context = this.runner.viewContext(experimentId);
    return this.observations.journal.publishAnalysis(experimentId, context.state.model_at, input);
  }
}
