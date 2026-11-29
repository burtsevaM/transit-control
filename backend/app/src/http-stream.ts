import { BadRequestException, Logger } from "@nestjs/common";
import { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export function parseCursor(value: unknown): number {
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new BadRequestException("Expected a non-negative safe integer cursor");
  }
  return Number(value);
}

export async function sendStream(
  response: ServerResponse,
  shutdown: AbortSignal,
  contentType: string,
  lines: (signal: AbortSignal) => AsyncIterable<string>,
  logger: Logger,
  mode: "fixture" | "computed" = "fixture",
): Promise<void> {
  const client = new AbortController();
  const onClose = () => client.abort();
  const signal = AbortSignal.any([client.signal, shutdown]);
  response.once("close", onClose);
  try {
    response.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store, no-transform",
      "X-Transit-Mode": mode,
    });
    response.flushHeaders();
    await pipeline(Readable.from(lines(signal), { objectMode: false }), response, { signal });
  } catch (error) {
    if (!signal.aborted) {
      logger.error("HTTP stream failed", error);
      response.destroy();
    }
  } finally {
    response.off("close", onClose);
  }
}
