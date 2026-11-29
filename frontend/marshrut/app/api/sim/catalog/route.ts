import { simCatalog } from "@/lib/sim-server";

export const runtime = "nodejs";

export function GET(request: Request) {
  return simCatalog(request);
}
