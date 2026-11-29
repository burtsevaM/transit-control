import { BadRequestException, Controller, Get, Logger, OnModuleDestroy, Param, Query, Res } from "@nestjs/common";
import { ServerResponse } from "node:http";

import { setTimeout as sleep } from "node:timers/promises";
import { parseCursor, sendStream } from "./http-stream";
import { ObservationsService } from "./observations.service";
import { simulationMode } from "./sim.port";

const pageSize = 256;
const pollIntervalMs = 250;

@Controller("api/v1/experiments/:id/telemetry")
export class TelemetryController implements OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private readonly logger = new Logger(TelemetryController.name);

  constructor(private readonly observations: ObservationsService) {}

  @Get()
  async stream(
    @Param("id") experimentId: string,
    @Query("after") after: unknown,
    @Query("follow") follow: unknown,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const cursor = after === undefined ? 0 : parseCursor(after);
    if (follow !== undefined && follow !== "0" && follow !== "1") {
      throw new BadRequestException("follow must be 0 or 1");
    }
    const through = follow === "1" ? undefined : this.observations.latestPublicationCursor(experimentId, "sim");
    return sendStream(response, this.shutdown.signal, "application/x-ndjson; charset=utf-8",
      (signal) => this.lines(experimentId, cursor, through, signal), this.logger,
      simulationMode(this.observations.journal.simulatorRevision(experimentId)));
  }

  onModuleDestroy(): void {
    this.shutdown.abort();
  }

  private async *lines(experimentId: string, cursor: number, through: number | undefined, signal: AbortSignal) {
    while (!signal.aborted) {
      const records = this.observations.listPublications(experimentId, cursor, { limit: pageSize, through, source: "sim" });
      for (const row of records) {
        cursor = row.cursor;
        yield JSON.stringify({
          cursor,
          experiment_id: row.experiment_id,
          delivery: { received_at: row.received_at, observation: row.observation },
        }) + "\n";
      }
      if (through !== undefined && (cursor >= through || records.length < pageSize)) {
        return;
      }
      if (records.length < pageSize) {
        await sleep(pollIntervalMs, undefined, { signal });
      }
    }
  }
}
