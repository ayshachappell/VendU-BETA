import { createFileRoute } from "@tanstack/react-router";
import GEO from "@/data/school-geo.json";
import { lookupSchool, prettyFromDomain, canonicalDomain } from "@/lib/campus.server";

type Geo = [string, number, number, string];
const ROWS = GEO as Geo[];

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

const hits = new Map<string, number[]>();
function rateLimited(request: Request, max: number): boolean {
  const ip = (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0] ||
    "unknown"
  )
    .trim()
    .slice(0, 64);
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}
function coord(raw: unknown): number {
  if (raw === null || raw === undefined || raw === "") return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function miles(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 3958.8;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const la1 = (aLat * Math.PI) / 180;
  const la2 = (bLat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function nearest(lat: number, lng: number, limit: number) {
  const scored = ROWS.map((r) => ({
    domain: canonicalDomain(r[0]),
    name: lookupSchool(r[0])?.n ?? r[3] ?? prettyFromDomain(r[0]),
    distance: Math.round(miles(lat, lng, r[1], r[2]) * 10) / 10,
  }));
  scored.sort((a, b) => a.distance - b.distance);
  const seen = new Set<string>();
  const out: typeof scored = [];
  for (const s of scored) {
    if (seen.has(s.domain)) continue;
    seen.add(s.domain);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

async function handle(lat: number, lng: number, limit: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return Response.json(
      { ok: false, message: "Invalid location" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }
  const results = nearest(lat, lng, Math.min(Math.max(Number.isFinite(limit) ? limit : 5, 1), 15));
  return Response.json(
    { ok: true, results, nearest: results[0] ?? null },
    { headers: NO_STORE_HEADERS },
  );
}

/** Closest real campuses to a set of coordinates (bundled IPEDS locations). */
export const Route = createFileRoute("/api/public/campus/nearest")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        if (rateLimited(request, 30))
          return Response.json(
            { ok: false, message: "Too many requests. Wait a moment." },
            { status: 429, headers: NO_STORE_HEADERS },
          );
        const p = new URL(request.url).searchParams;
        return handle(coord(p.get("lat")), coord(p.get("lng")), coord(p.get("limit")));
      },
      POST: async ({ request }) => {
        if (Number(request.headers.get("content-length") ?? 0) > 4096)
          return Response.json(
            { ok: false, message: "Request too large." },
            { status: 413, headers: NO_STORE_HEADERS },
          );
        if (rateLimited(request, 30))
          return Response.json(
            { ok: false, message: "Too many requests. Wait a moment." },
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
        return handle(coord(body["lat"]), coord(body["lng"]), coord(body["limit"]));
      },
    },
  },
});
