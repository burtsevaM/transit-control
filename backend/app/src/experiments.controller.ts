import { BadRequestException, Body, Controller, Get, HttpCode, Param, Post, Res } from "@nestjs/common";
import { ServerResponse } from "node:http";
import { ExperimentFiles } from "./experiment-files";
import { ExperimentRunner, RunControl } from "./experiment-runner";
import { ExperimentViews } from "./experiment-views";
import { foundation } from "./foundation";
import { ExperimentConfig, SimulationInput, fixtureSimulationInput, simulationMode } from "./sim.port";

type ExperimentCommand = RunControl | { command: "start"; config: ExperimentConfig } |
  { command: "replay"; replay_key: string } | { command: "seek"; experiment_id: string; model_at: string };

const validateCommand = foundation.compile<ExperimentCommand>({ $ref: "foundation-v1#/$defs/ExperimentCommand" });

@Controller("api/v1/experiments")
export class ExperimentsController {
  constructor(
    private readonly runner: ExperimentRunner,
    private readonly views: ExperimentViews,
    private readonly files: ExperimentFiles,
  ) {}

  @Post()
  @HttpCode(200)
  async command(@Body() input: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    if (!validateCommand(input)) {
      throw new BadRequestException("Invalid ExperimentCommand");
    }
    if (input.command === "replay") {
      const archive = this.files.open(input.replay_key);
      response.setHeader("X-Transit-Mode", simulationMode(archive.inputs.config.inputs.simulator));
      return archive;
    }
    if (input.command === "seek") {
      const view = this.views.snapshot(input.experiment_id, input.model_at);
      response.setHeader("X-Transit-Mode", simulationMode(view.state.config.inputs.simulator));
      return view;
    }
    if (input.command === "start" && input.config.inputs.simulator !== "fixture-sim-1") {
      throw new BadRequestException("For real SIM, submit a full SimulationInput to POST /api/v1/experiments/sim");
    }
    const state = input.command === "start"
      ? await this.runner.start(fixtureSimulationInput(input.config))
      : this.runner.control(input);
    response.setHeader("X-Transit-Mode", simulationMode(state.config.inputs.simulator));
    return state;
  }

  @Post("sim")
  async startSimulation(@Body() input: SimulationInput, @Res({ passthrough: true }) response: ServerResponse) {
    const state = await this.runner.start(input);
    response.setHeader("X-Transit-Mode", simulationMode(state.config.inputs.simulator));
    return state;
  }

  @Get(":id")
  state(@Param("id") id: string, @Res({ passthrough: true }) response: ServerResponse) {
    const state = this.views.context(id).state;
    response.setHeader("X-Transit-Mode", simulationMode(state.config.inputs.simulator));
    return state;
  }
}
