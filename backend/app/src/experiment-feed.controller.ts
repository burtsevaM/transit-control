import { BadRequestException, ConflictException, Controller, Get, Header, Headers, Logger, OnModuleDestroy, Param, Query, Res } from "@nestjs/common";
import { ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { ExperimentViews } from "./experiment-views";
import { parseCursor, sendStream } from "./http-stream";
import { ObservationsService } from "./observations.service";
import { simulationMode } from "./sim.port";

@Controller("api/v1/experiments/:id")
export class ExperimentFeedController implements OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private readonly logger = new Logger(ExperimentFeedController.name);

  constructor(
    private readonly views: ExperimentViews,

    private readonly observations: ObservationsService,
  ) {}

  @Get("snapshot")
  @Header("Cache-Control", "no-store")
  snapshot(@Param("id") id: string, @Query("model_at") at: unknown,
    @Res({ passthrough: true }) response: ServerResponse) {
    if (at !== undefined && typeof at !== "string") {
      throw new BadRequestException("Expected one model_at value");
    }
    const view = this.views.snapshot(id, at);
    response.setHeader("X-Transit-Mode", simulationMode(view.state.config.inputs.simulator));
    return view;
  }

  @Get("updates")
  updates(
    @Param("id") id: string,
    @Query("after") after: unknown,
    @Headers("last-event-id") lastEventId: unknown,
    @Res() response: ServerResponse,
  ) {
    const mode = simulationMode(this.views.context(id).state.config.inputs.simulator);
    const cursor = parseCursor(lastEventId || after);
    if (!this.observations.journal.hasCursor(id, cursor)) {
      throw new ConflictException("Cursor does not belong to this experiment. Fetch a new snapshot.");
    }
    return sendStream(response, this.shutdown.signal, "text/event-stream; charset=utf-8",
      (signal) => this.events(id, cursor, signal), this.logger, mode);
  }

  onModuleDestroy(): void {
    this.shutdown.abort();
  }

  private async *events(id: string, cursor: number, signal: AbortSignal) {
    let lastSend = Date.now();
    while (!signal.aborted) {
      const updates = this.observations.journal.after(id, cursor);
      for (const update of updates) {
        cursor = update.cursor;
        lastSend = Date.now();
        yield "id: " + cursor + "\nevent: " + update.kind + "\ndata: " + JSON.stringify(update) + "\n\n";
      }
      if (updates.length === 0) {
        if (Date.now() - lastSend >= 15_000) {
          lastSend = Date.now();
          yield ": heartbeat\n\n";
        }
        await sleep(250, undefined, { signal });
      }
    }
  }
}
