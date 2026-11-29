import { Controller, Get, Header, Param, Post, Query, Res } from "@nestjs/common";
import { ServerResponse } from "node:http";
import { ExperimentFiles } from "./experiment-files";
import { simulationMode } from "./sim.port";

@Controller("api/v1/experiments")
export class ExperimentFilesController {
  constructor(private readonly files: ExperimentFiles) {}

  @Get("replays/:key")
  @Header("Cache-Control", "no-store")
  open(@Param("key") key: string, @Res({ passthrough: true }) response: ServerResponse) {
    const archive = this.files.open(key);
    response.setHeader("X-Transit-Mode", simulationMode(archive.inputs.config.inputs.simulator));
    return archive;
  }

  @Post("replays/:key/rerun")
  @Header("X-Transit-Mode", "fixture")
  rerun(@Param("key") key: string) {
    return this.files.rerun(key);
  }

  @Get(":id/exports/:kind")
  @Header("Cache-Control", "no-store")
  export(
    @Param("id") id: string,
    @Param("kind") kind: string,
    @Query("format") format: unknown,
    @Query("trip_id") tripId: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const body = this.files.export(id, kind, format, tripId);
    response.setHeader("Content-Disposition", "attachment; filename=" + kind + "." + format);
    response.setHeader("Content-Type",
      typeof body === "string" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8");
    return body;
  }
}
