const backend = process.env.TRANSIT_BACK_URL ?? "http://127.0.0.1:8081";

export async function proxySim(request: Request) {
  const url = new URL(request.url);
  const headers = new Headers();
  if (request.method === "POST") headers.set("Content-Type", "application/json");
  const job = request.headers.get("x-marshrut-job");
  if (job) headers.set("X-Marshrut-Job", job);
  const prefer = request.headers.get("prefer");
  if (prefer) headers.set("Prefer", prefer);
  try {
    const response = await fetch(new URL(url.pathname + url.search, backend), {
      method: request.method,
      body: request.method === "POST" ? await request.text() : undefined,
      headers, signal: request.signal, cache: "no-store",
    });
    const forwarded = new Headers({ "Cache-Control": "no-store" });
    const contentType = response.headers.get("content-type");
    if (contentType) forwarded.set("Content-Type", contentType);
    return new Response(response.body, { status: response.status, headers: forwarded });
  } catch {
    return Response.json({ error: "BACK недоступен. Запусти стенд через «Запуск Marshrut.cmd»." }, { status: 503 });
  }
}
