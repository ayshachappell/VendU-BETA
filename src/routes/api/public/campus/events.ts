import { createFileRoute } from "@tanstack/react-router";
import { json } from "@/lib/edu-verification.server";
import { canonicalDomain, lookupSchool, normalizeDomain } from "@/lib/campus.server";
import { campusEvents } from "@/lib/campus-events.server";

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

/** Official campus events for a real school domain. Campuses without a feed
 *  get []. Feed fetching itself is SSRF-guarded and stampede-capped in
 *  campus-events.server; this route only accepts known/.edu campuses. */
export const Route = createFileRoute("/api/public/campus/events")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (payloadTooLarge(request))
          return json({ ok: false, message: "Request too large." }, 413);
        if (rateLimited(request, 30))
          return json({ ok: false, message: "Too many requests. Wait a moment." }, 429);
        let body: Record<string, unknown> = {};
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const raw = normalizeDomain(body["domain"] ?? body["email"]);
        if (!raw) return json({ ok: false, message: "Need a school email domain." }, 400);
        const domain = canonicalDomain(raw);
        if (!domain.endsWith(".edu") && !lookupSchool(domain)) {
          return json(
            { ok: false, message: "Choose a valid U.S. school or use a .edu email." },
            400,
          );
        }
        try {
          return json({ ok: true, events: await campusEvents(domain) });
        } catch {
          return json(
            { ok: false, events: [], message: "Campus events could not load right now." },
            502,
          );
        }
      },
    },
  },
});
