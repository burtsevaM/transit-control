import { savedRun } from "@/lib/sim-server";

export const runtime = "nodejs";

export function GET(request: Request) {
  return savedRun(new URL(request.url).searchParams.get("key"), "qa-ground-truth.json");
}
