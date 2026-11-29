import { Controller, Get, Post, Delete, Body, Query, Headers, Res, Header, StreamableFile,
  HttpException, HttpCode, OnModuleDestroy } from "@nestjs/common";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { ServerResponse } from "node:http";
import { join, resolve } from "node:path";

const repo = resolve(__dirname, "../../..");
const script = join(__dirname, "../scripts/run_sim.py");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const cacheKey = /^[a-f0-9]{64}$/;

function fault(error: string, status: number): HttpException {
  return new HttpException({ error }, status);
}

type JobResult = { key: string } | { error: HttpException };
interface Job {
  hash: string;
  cancel: AbortController;
  promise: Promise<JobResult>;
  result?: JobResult;
}

@Controller("api/sim")
export class MarshrutController implements OnModuleDestroy {
  private readonly store = resolve(process.env.TRANSIT_SIM_RUNS_DIR ?? join(__dirname, "../.data/marshrut-runs"));
  private readonly python = process.env.TRANSIT_SIM_PYTHON ?? "python";
  private readonly jobs = new Map<string, Job>();
  private readonly shutdown = new AbortController();
  private catalogResult?: Promise<Record<string, unknown>>;

  @Get("catalog")
  @Header("Cache-Control", "no-store")
  catalog() {
    this.catalogResult ??= this.invoke("--catalog", this.shutdown.signal).catch((error) => {
      this.catalogResult = undefined;
      throw error;
    });
    return this.catalogResult;
  }

  @Get("run")
  @Header("Cache-Control", "no-store")
  status(@Query("key") key: unknown, @Query("job") id: unknown,
    @Res({ passthrough: true }) response: ServerResponse) {
    if (id === undefined) return this.saved(key, "run.json");
    const job = this.getJob(id);
    if (!job.result) {
      response.statusCode = 202;
      return { status: "pending" };
    }
    return this.jobBundle(job.result);
  }

  @Get("qa")
  @Header("Cache-Control", "no-store")
  truth(@Query("key") key: unknown) {
    return this.saved(key, "qa-ground-truth.json");
  }

  @Post("run")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  async start(@Body() body: unknown, @Headers("x-marshrut-job") requestedId: unknown,
    @Headers("prefer") prefer: string | undefined, @Res({ passthrough: true }) response: ServerResponse) {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        ["preset", "settings", "import"].filter((field) => Object.hasOwn(body, field)).length !== 1) {
      throw fault("Передай набор Сургута, настройки сценария или импорт.", 400);
    }
    const input = JSON.stringify(body);
    if (!("import" in body) && Buffer.byteLength(input) > 1024 * 1024) {
      throw fault("Слишком большой сценарий.", 413);
    }
    const id = requestedId === undefined ? randomUUID() : this.jobId(requestedId);
    const hash = createHash("sha256").update(input).digest("hex");
    let job = this.jobs.get(id);
    if (job && job.hash !== hash) throw fault("У этого запроса уже другой сценарий.", 409);
    if (!job) {
      const cancel = new AbortController();
      const promise = this.invoke(this.store, AbortSignal.any([cancel.signal, this.shutdown.signal]), input)
        .then((value): JobResult => {
          if (typeof value.key !== "string" || !cacheKey.test(value.key)) {
            return { error: fault("SIM не вернул ключ пакета.", 502) };
          }
          return { key: value.key };
        })
        .catch((error: unknown): JobResult => ({
          error: error instanceof HttpException ? error : fault("Ошибка расчёта SIM/MATH.", 502),
        }));
      const active: Job = { hash, cancel, promise };
      this.jobs.set(id, active);
      job = active;
      void promise.then((value) => {
        active.result = value;
        setTimeout(() => this.jobs.delete(id), 60 * 60_000).unref();
      });
    }
    if (prefer === "respond-async" && !job.result) {
      response.statusCode = 202;
      return { status: "pending", job: id };
    }
    return this.jobBundle(await job.promise);
  }

  @Delete("run")
  @Header("Cache-Control", "no-store")
  @HttpCode(204)
  cancel(@Query("job") id: unknown) {
    this.getJob(id).cancel.abort();
  }

  onModuleDestroy(): void {
    this.shutdown.abort();
  }

  private getJob(value: unknown): Job {
    const job = this.jobs.get(this.jobId(value));
    if (!job) throw fault("Расчёт по этому номеру не найден.", 404);
    return job;
  }

  private jobId(value: unknown): string {
    if (typeof value !== "string" || !uuid.test(value)) throw fault("Неверный номер расчёта.", 400);
    return value;
  }

  private jobBundle(result: JobResult) {
    if ("error" in result) throw result.error;
    return this.saved(result.key, "run.json");
  }

  private async saved(value: unknown, file: "run.json" | "qa-ground-truth.json") {
    if (typeof value !== "string" || !cacheKey.test(value)) throw fault("Неверный ключ прогона.", 400);
    const path = join(this.store, value, file);
    try {
      const info = await stat(path);
      return new StreamableFile(createReadStream(path), { type: "application/json; charset=utf-8", length: info.size });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw fault("Сохранённый прогон не найден.", 404);
      throw fault("Не удалось открыть сохранённый прогон.", 500);
    }
  }

  private invoke(argument: string, signal: AbortSignal, input?: string): Promise<Record<string, unknown>> {
    return new Promise((done, fail) => {
      const child = execFile(this.python, [script, argument], {
        cwd: repo, windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1" },
        timeout: input === undefined ? 30_000 : 900_000, maxBuffer: 1024 * 1024, signal,
      }, (error, stdout, stderr) => {
        if (error) {
          if (signal.aborted) return fail(fault("Расчёт отменён.", 409));
          if (error.code === "ENOENT") return fail(fault("Python для SIM не найден. Проверь TRANSIT_SIM_PYTHON.", 503));
          if (error.killed) return fail(fault("Расчёт превысил лимит времени.", 504));
          const reason = stderr.trim().split(/\r?\n/).at(-1);
          return fail(fault(reason ? "SIM/MATH: " + reason.slice(0, 500) : "Ошибка процесса SIM/MATH.", 502));
        }
        try {
          const value = JSON.parse(stdout);
          if (typeof value.error === "string") return fail(fault(value.error, 422));
          done(value);
        } catch {
          fail(fault("SIM/MATH вернул некорректный JSON.", 502));
        }
      });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    });
  }
}
