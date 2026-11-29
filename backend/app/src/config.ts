import { resolve } from "node:path";

export function observationsDatabasePath(): string {
  return process.env.TRANSIT_DB_PATH ?? resolve(__dirname, "../.data/observations.sqlite");
}

export const httpConfig = {
  host: "127.0.0.1",
  port: 8081,
};
