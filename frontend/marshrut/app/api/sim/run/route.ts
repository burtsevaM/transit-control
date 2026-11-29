import { computeRun, savedRun } from "@/lib/sim-server";

export const runtime = "nodejs";

export function POST(request: Request) {
  return computeRun(request);
}

export function GET(request: Request) {
  return savedRun(new URL(request.url).searchParams.get("key"));
}
