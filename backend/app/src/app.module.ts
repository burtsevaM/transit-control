import { Controller, Get, Header, Module } from "@nestjs/common";
import { observationsDatabasePath } from "./config";
import { DemoService } from "./demo.service";
import { ExperimentFeedController } from "./experiment-feed.controller";
import { ExperimentFiles } from "./experiment-files";
import { ExperimentFilesController } from "./experiment-files.controller";
import { ExperimentRunner } from "./experiment-runner";
import { ExperimentViews } from "./experiment-views";
import { ExperimentsController } from "./experiments.controller";
import { GroundTruthStore } from "./ground-truth.store";
import { MarshrutController } from "./marshrut.controller";
import { AnalysisController } from "./analysis.controller";
import { AnalysisService } from "./analysis.service";
import { ObservationsService } from "./observations.service";
import { FixtureSimProvider, computedSimRevisions } from "./sim.port";
import { SimulationAdapter } from "./simulation.adapter";
import { TelemetryController } from "./telemetry.controller";
import { TrackImportService } from "./track-import.service";
import { TripAssignmentService } from "./trip-assignment.service";

@Controller("api/v1")
class DemoController {
  constructor(private readonly demoService: DemoService) {}

  @Get("health")
  @Header("X-Transit-Mode", "fixture")
  health() {
    return {
      status: "ok",
      mode: "fixture",
      not_implemented: ["customer_protocol"],
    };
  }

  @Get("demo")
  @Header("X-Transit-Mode", "fixture")
  demo() {
    return this.demoService.snapshot;
  }
}

@Module({
  controllers: [MarshrutController, AnalysisController, DemoController, ExperimentsController, ExperimentFeedController, ExperimentFilesController, TelemetryController],
  providers: [
    DemoService,
    AnalysisService,
    ExperimentViews,
    ExperimentFiles,
    TrackImportService,
    TripAssignmentService,
    { provide: ObservationsService, useFactory: () => new ObservationsService(observationsDatabasePath()) },
    { provide: GroundTruthStore, useFactory: () => new GroundTruthStore(observationsDatabasePath()) },
    {
      provide: ExperimentRunner,
      inject: [ObservationsService, GroundTruthStore, AnalysisService],
      useFactory: (observations: ObservationsService, truth: GroundTruthStore, analysis: AnalysisService) =>
        new ExperimentRunner([
          new FixtureSimProvider(),
          ...computedSimRevisions.map((revision) =>
            new SimulationAdapter(revision, process.env.TRANSIT_SIM_PYTHON ?? "python")),
        ], observations, truth, undefined, analysis),
    },
  ],
})
export class AppModule {}
