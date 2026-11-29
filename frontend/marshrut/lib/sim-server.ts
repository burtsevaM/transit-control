import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";

const app = process.cwd();
const repo = resolve(app, "../..");
const repoKey = createHash("sha256").update(repo).digest("hex").slice(0, 16);
const store = process.env.TRANSIT_SIM_RUNS_DIR ||
  join(homedir(), ".cache", "transit-marshrut", repoKey);
const python = process.env.TRANSIT_SIM_PYTHON || join(repo, ".venv/bin/python");
const jsonHeaders = { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" };

export function simError(error: string, status: number) {
  return Response.json({ error }, { status, headers: jsonHeaders });
}

function invokeSim<T>(argument: string, signal: AbortSignal, body?: string) {
  return new Promise<T>((done, fail) => {
    const child = execFile(/* turbopackIgnore: true */ python, [join(app, "scripts/run_sim.py"), argument], {
      cwd: repo, encoding: "utf8", timeout: body === undefined ? 10_000 : 900_000,
      maxBuffer: 256 * 1024, signal,
    }, (error, stdout, stderr) => {
      if (error) {
        if (stderr) console.error("Marshrut SIM", stderr.trim());
        fail(error);
        return;
      }
      try {
        done(JSON.parse(stdout));
      } catch (parseError) {
        fail(parseError);
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(body);
  });
}

export async function simCatalog(request: Request) {
  try {
    const result = await invokeSim<{ error?: string }>("--catalog", request.signal);
    return result.error ? simError(result.error, 500) : Response.json(result, { headers: jsonHeaders });
  } catch {
    return simError("Каталог маршрутов SIM недоступен.", 503);
  }
}

export async function savedRun(
  key: string | null,
  file: "run.json" | "qa-ground-truth.json" = "run.json",
) {
  if (!key || !/^[a-f0-9]{64}$/.test(key)) return simError("Неверный ключ прогона.", 400);
  const path = join(/* turbopackIgnore: true */ store, key, file);
  try {
    const info = await stat(/* turbopackIgnore: true */ path);
    return new Response(Readable.toWeb(createReadStream(/* turbopackIgnore: true */ path)) as ReadableStream, {
      headers: { ...jsonHeaders, "Content-Length": String(info.size) },
    });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? simError("Сохранённый прогон не найден.", 404)
      : simError("Не удалось открыть сохранённый прогон.", 500);
  }
}

export async function computeRun(request: Request) {
  const body = await request.text();
  if (Buffer.byteLength(body) > 32 * 1024 * 1024) return simError("Слишком большой запрос.", 413);
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    return simError("Ожидается сценарий в формате JSON.", 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      (!("preset" in input) && !("settings" in input) && !("import" in input))) {
    return simError("Передай набор Сургута или параметры сценария.", 400);
  }
  if (!("import" in input) && Buffer.byteLength(body) > 1024 * 1024) {
    return simError("Слишком большой сценарий.", 413);
  }
  try {
    const result = await invokeSim<{ key?: string; error?: string }>(store, request.signal, body);
    if (result.error) return simError(result.error, 422);
    return savedRun(result.key ?? null);
  } catch (error) {
    const problem = error as NodeJS.ErrnoException & { killed?: boolean };
    if (problem.code === "ENOENT") return simError("Python для SIM не найден. Проверь .venv/bin/python.", 503);
    if (problem.killed) return simError("Расчёт превысил лимит времени.", 504);
    return simError("Python не смог выполнить расчёт. Подробности в журнале сервера.", 500);
  }
}
