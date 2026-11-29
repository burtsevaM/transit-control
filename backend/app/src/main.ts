import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { httpConfig } from "./config";

export async function startServer(port = httpConfig.port) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { abortOnError: false });
  app.useBodyParser("json", { limit: "10mb" });
  app.enableCors({ origin: process.env.TRANSIT_WEB_ORIGIN ??
    ["http://localhost:3000", "http://127.0.0.1:3000"] });
  try {
    await app.listen(port, httpConfig.host);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (require.main === module) {
  startServer().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
