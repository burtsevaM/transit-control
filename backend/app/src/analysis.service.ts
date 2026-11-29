import { Injectable, HttpException, NotFoundException, ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { MathAdapter } from "./math.adapter";
import { FixtureMathProvider } from "./math.port";
import { Observation, ObservationsService } from "./observations.service";
import { ExperimentConfig, SimulationInput } from "./sim.port";

interface SavedInput {
  plan: SimulationInput["plans"][number];
  observations: Observation[];
  vehicleId?: string;
}

@Injectable()
export class AnalysisService {
  private readonly fixture?: FixtureMathProvider;
  private readonly real?: MathAdapter;

  constructor(private readonly observations: ObservationsService) {
    if (process.env.TRANSIT_DISABLE_MATH !== "1") {
      this.fixture = new FixtureMathProvider();
      this.real = new MathAdapter(process.env.TRANSIT_MATH_PYTHON ?? process.env.TRANSIT_SIM_PYTHON ?? "python");
    }
  }

  private provider(versions: ExperimentConfig["inputs"], fixture: boolean) {
    const adapter = fixture ? this.fixture : this.real;
    return adapter?.revision === versions.analyzer && adapter.rulesRevision === versions.assessment_rules ? adapter : undefined;
  }

  supports(versions: ExperimentConfig["inputs"], fixture: boolean): boolean {
    return !!this.provider(versions, fixture);
  }

  batch(id: string, versions: ExperimentConfig["inputs"], at: string, input: SavedInput, fixture: boolean): void {
    const journal = this.observations.journal;
    if (journal.hasAnalysis(id, input.plan.trip_id)) return;
    const adapter = this.provider(versions, fixture);
    if (!adapter) {
      journal.saveMathFailure(id, input.plan.trip_id, 409, {
        code: this.real ? "math_version_unavailable" : "math_disabled",
        message: "Enable the configured method and assessment rules",
        analyzer: versions.analyzer, assessment_rules: versions.assessment_rules,
      });
      return;
    }
    const frozen = journal.freezeMathInput(id, input.plan.trip_id, input) as SavedInput;
    const publish = (result: unknown) => journal.publishAnalysis(id, at, result);
    const reject = (error: unknown) => {
      const diagnostic = error instanceof HttpException ? error.getResponse() :
        { code: "math_process_failed", detail: error instanceof Error ? error.message : String(error) };
      journal.saveMathFailure(id, input.plan.trip_id, error instanceof HttpException ? error.getStatus() : 502, diagnostic);
    };
    try {
      const result = adapter.analyze(frozen.plan, frozen.observations, frozen.vehicleId);
      if (result instanceof Promise) void result.then(publish).catch(reject).catch(console.error);
      else publish(result);
    } catch (error) {
      reject(error);
    }
  }

  report(id: string, tripId: string) {
    const journal = this.observations.journal;
    const run = journal.savedRunById(id);
    if (!run?.inputs.plans.some((plan) => plan.trip_id === tripId)) {
      throw new NotFoundException({ code: "trip_not_found", message: "No trip in this experiment matches the ID" });
    }
    const result = journal.latestAnalyses(id, { tripId })[0];
    if (result) return { experiment_id: id, status: "ready", ...result };
    const failure = journal.mathFailure(id, tripId);
    if (failure) throw new HttpException(failure.diagnostic, failure.status);
    return { experiment_id: id, trip_id: tripId, status: "pending" };
  }

  async compare(id: string, tripId: string) {
    const report = this.report(id, tripId);
    const journal = this.observations.journal;
    const input = journal.mathInput(id, tripId) as SavedInput | undefined;
    if (!("result" in report) || report.result?.mode !== "computed") {
      throw new ConflictException({ code: "qa_comparison_unavailable", message: "A computed report and its frozen input are required" });
    }
    const saved = journal.comparison(id, tripId, report.revision);
    if (saved) return saved;
    if (!this.real || !input) {
      throw new ConflictException({ code: "qa_comparison_unavailable", message: "The original MATH version and frozen input are required" });
    }
    const comparison = await this.real.compare(input.plan, input.observations, input.vehicleId);
    if (!isDeepStrictEqual(comparison.baseline, report.result)) {
      throw new ConflictException({ code: "qa_baseline_changed", message: "The current method no longer matches the archived baseline" });
    }
    return journal.saveComparison(id, tripId, report.revision, {
      experiment_id: id, trip_id: tripId, analysis_revision: report.revision,
      published_at: report.published_at,
      input_sha256: createHash("sha256").update(JSON.stringify({ plan: input.plan, observations: input.observations })).digest("hex"),
      method_revision: this.real.revision,
      ...comparison,
    });
  }
}
