import { BadRequestException, Body, Controller, Get, Param, Post, Res } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ServerResponse } from "node:http";
import { AnalysisService } from "./analysis.service";
import { normalizeTime, timeKey } from "./observation-time";
import { ObservationsService } from "./observations.service";
import { SimulationInput, validateSimulationInput } from "./sim.port";
import { TrackImportService } from "./track-import.service";
import { DailyPlan } from "./trip-assignment.service";

interface ImportRequest {
  input: SimulationInput;
  assignments: { trip_id: string; vehicle_id: string }[];
  completion_facts?: { trip_id: string; active_from: string; completed_at?: string; active_through?: string }[];
  format: "csv" | "json";
  content: string;
}

@Controller("api/v1/experiments")
export class AnalysisController {
  constructor(
    private readonly analysis: AnalysisService,
    private readonly importer: TrackImportService,
    private readonly observations: ObservationsService,
  ) {}

  @Get(":id/trips/:trip/report")
  report(@Param("id") id: string, @Param("trip") trip: string,
    @Res({ passthrough: true }) response: ServerResponse) {
    const report = this.analysis.report(id, trip);
    if (report.status === "pending") response.statusCode = 202;
    if ("result" in report && report.result) response.setHeader("X-Transit-Mode", report.result.mode);
    return report;
  }

  @Get(":id/trips/:trip/comparison")
  comparison(@Param("id") id: string, @Param("trip") trip: string) {
    return this.analysis.compare(id, trip);
  }

  @Post("import")
  import(@Body() body: ImportRequest) {
    if (!body || !validateSimulationInput(body.input) || body.input.config.inputs.simulator !== "import" ||
        !Array.isArray(body.assignments) || typeof body.content !== "string" ||
        !["csv", "json"].includes(body.format) ||
        (body.completion_facts !== undefined && !Array.isArray(body.completion_facts))) {
      throw new BadRequestException("Expected import input, assignments, CSV or JSON content, and optional completion facts");
    }

    const { input } = body;
    const vehicles = new Map<string, string>();
    const tripIds = new Set(input.plans.map(({ trip_id }) => trip_id));
    for (const row of body.assignments) {
      if (!row || !tripIds.has(row.trip_id) || vehicles.has(row.trip_id) ||
          typeof row.vehicle_id !== "string" || !row.vehicle_id.trim()) {
        throw new BadRequestException("Assignments must pair each planned trip with one vehicle");
      }
      vehicles.set(row.trip_id, row.vehicle_id);
    }
    if (vehicles.size !== input.plans.length) {
      throw new BadRequestException("Assignments must cover every planned trip");
    }

    const facts = new Map<string, { from: string; completed?: string; through?: string }>();
    for (const fact of body.completion_facts ?? []) {
      if (!fact || !tripIds.has(fact.trip_id) || facts.has(fact.trip_id) ||
          (fact.completed_at === undefined) === (fact.active_through === undefined)) {
        throw new BadRequestException("Each completion fact needs one planned trip and either completed_at or active_through");
      }
      const from = timeKey(fact.active_from);
      const completed = fact.completed_at === undefined ? undefined : timeKey(fact.completed_at);
      const through = fact.active_through === undefined ? undefined : timeKey(fact.active_through);
      if ((completed ?? through!) < from) throw new BadRequestException("Invalid completion interval");
      facts.set(fact.trip_id, { from, completed, through });
    }

    const id = randomUUID();
    const replayKey = randomUUID();
    const plan: DailyPlan = {
      plan_id: input.config.inputs.trip_plan,
      trips: input.plans.map((trip) => ({
        trip_id: trip.trip_id, vehicle_id: vehicles.get(trip.trip_id)!,
        stops: trip.stops as DailyPlan["trips"][number]["stops"],
      })),
    };
    const rows = this.importer.importTrack({
      experimentId: id, format: body.format, content: body.content, plan,
      completion: { stateAt: ({ trip_id, measured_at }) => {
        const fact = facts.get(trip_id);
        if (!fact) return "unknown";
        const measured = timeKey(measured_at);
        if (fact.completed && measured >= fact.completed) return "completed";
        return measured >= fact.from && (fact.completed || measured <= fact.through!) ? "active" : "unknown";
      } },
    });

    const deliveries = this.observations.list(id);
    let at = normalizeTime(input.config.model_start_at);
    for (const { received_at } of deliveries) {
      if (timeKey(received_at) > timeKey(at)) at = received_at;
    }
    this.observations.journal.registerRun({
      experiment_id: id, replay_key: replayKey, status: "completed", model_at: at, playback_rate: 1, config: input.config,
    }, input);
    for (const trip of input.plans) {
      const observations = deliveries.map(({ observation }) => observation).filter((row) => row.trip_id === trip.trip_id);
      if (observations.length) this.analysis.batch(id, input.config.inputs, at,
        { plan: trip, observations, vehicleId: vehicles.get(trip.trip_id) }, false);
    }
    return { experiment_id: id, replay_key: replayKey, rows };
  }
}
