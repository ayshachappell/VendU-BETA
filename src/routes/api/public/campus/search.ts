import { createFileRoute } from "@tanstack/react-router";
import { searchSchools } from "@/lib/campus.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

/* Best-effort per-instance abuse cap (durable limiting needs shared store). */
const hits = new Map<string, number[]>();
function rateLimited(request: Request, max: number, windowMs = 60_000): boolean {
  const ip = (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0] ||
    "unknown"
  )
    .trim()
    .slice(0, 64);
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}
function payloadTooLarge(request: Request, max = 4096): boolean {
  const len = Number(request.headers.get("content-length") ?? 0);
  return Number.isFinite(len) && len > max;
}

/** Autocomplete school names from the bundled U.S. dataset. */
export const Route = createFileRoute("/api/public/campus/search")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (payloadTooLarge(request))
          return Response.json(
            { ok: false, message: "Request too large." },
            { status: 413, headers: NO_STORE_HEADERS },
          );
        if (rateLimited(request, 60))
          return Response.json(
            { ok: false, message: "Too many searches. Wait a moment." },
            { status: 429, headers: NO_STORE_HEADERS },
          );
        let body: Record<string, unknown> = {};
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return Response.json(
            { ok: false, message: "Bad request." },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }
        const q = typeof body["q"] === "string" ? body["q"].slice(0, 80) : "";
        return Response.json(
          { ok: true, results: searchSchools(q) },
          { headers: NO_STORE_HEADERS },
        );
      },
      GET: async ({ request }) => {
        if (rateLimited(request, 60))
          return Response.json(
            { ok: false, message: "Too many searches. Wait a moment." },
            { status: 429, headers: NO_STORE_HEADERS },
          );
        const q = (new URL(request.url).searchParams.get("q") ?? "").slice(0, 80);
        return Response.json(
          { ok: true, results: searchSchools(q) },
          { headers: NO_STORE_HEADERS },
        );
      },
    },
  },
});
