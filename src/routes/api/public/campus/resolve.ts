import { createFileRoute } from "@tanstack/react-router";
import { json, requireStudent, schoolDomain } from "@/lib/edu-verification.server";
import {
  canonicalDomain,
  ensureCampus,
  lookupSchool,
  normalizeDomain,
  updateCampus,
} from "@/lib/campus.server";

const hits = new Map<string, number[]>();
function rateLimited(key: string, max: number, windowMs = 60_000): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}
function ipOf(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0] ||
    "unknown"
  )
    .trim()
    .slice(0, 64);
}

/* Campus display text is shown to every student at the school, so it is an
   allowlist (accents welcome), never raw markup/script characters. */
function cleanCampusText(raw: unknown, max: number): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().replace(/\s+/g, " ");
  if (!v || v.length > max) return null;
  return /^[\p{L}\p{N}][\p{L}\p{N} .,'&()\-]*$/u.test(v) ? v : null;
}

/** Resolve (and, for a real .edu / known school, auto-create) the campus for
 *  a school domain. Reading is public; creating arbitrary campuses is not.
 *  Editing the shared name/mascot/color requires a verified student of that
 *  same campus (requireStudent also enforces banned/tester checks). */
export const Route = createFileRoute("/api/public/campus/resolve")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (Number(request.headers.get("content-length") ?? 0) > 4096) {
          return json({ ok: false, message: "Request too large." }, 413);
        }
        let body: Record<string, unknown>;
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Invalid request." }, 400);
        }
        const rawDomain = normalizeDomain(body["domain"] ?? body["email"]);
        if (!rawDomain) return json({ ok: false, message: "Need a school email domain." }, 400);
        const domain = canonicalDomain(rawDomain);
        if (!domain.endsWith(".edu") && !lookupSchool(domain)) {
          return json(
            { ok: false, message: "Choose a valid U.S. school or use a .edu email." },
            400,
          );
        }

        const wantsPatch =
          body["display_name"] !== undefined ||
          body["mascot"] !== undefined ||
          body["accent_color"] !== undefined;

        if (!wantsPatch) {
          if (rateLimited(`read:${ipOf(request)}`, 60))
            return json({ ok: false, message: "Too many requests. Wait a moment." }, 429);
          try {
            return json({ ok: true, campus: await ensureCampus(domain) });
          } catch {
            return json(
              { ok: false, message: "Choose a valid U.S. school or use a .edu email." },
              400,
            );
          }
        }

        // --- rename/edit: verified same-campus student only ---
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        if (rateLimited(`edit:${auth.email}`, 10, 60 * 60_000)) {
          return json({ ok: false, message: "Too many campus edits. Try again later." }, 429);
        }
        if (canonicalDomain(schoolDomain(auth.email)) !== domain) {
          // Internal/CEO accounts map to the default campus in campus.server;
          // they do not get to rename other schools through this route.
          return json(
            {
              ok: false,
              message: "Only verified students at this school can edit its campus details.",
            },
            403,
          );
        }

        const patch: { display_name?: string; mascot?: string; accent_color?: string } = {};
        if (body["display_name"] !== undefined) {
          const v = cleanCampusText(body["display_name"], 80);
          if (!v || v.length < 3)
            return json({ ok: false, message: "That campus name is not valid." }, 400);
          patch.display_name = v;
        }
        if (body["mascot"] !== undefined) {
          if (body["mascot"] === "") patch.mascot = "";
          else {
            const v = cleanCampusText(body["mascot"], 40);
            if (!v) return json({ ok: false, message: "That mascot name is not valid." }, 400);
            patch.mascot = v;
          }
        }
        if (body["accent_color"] !== undefined) {
          const v = typeof body["accent_color"] === "string" ? body["accent_color"].trim() : "";
          if (!/^#[0-9a-fA-F]{6}$/.test(v))
            return json({ ok: false, message: "That campus color is not valid." }, 400);
          patch.accent_color = v;
        }
        if (!Object.keys(patch).length)
          return json({ ok: false, message: "Nothing to update." }, 400);

        try {
          await ensureCampus(domain);
        } catch {
          return json(
            { ok: false, message: "Choose a valid U.S. school or use a .edu email." },
            400,
          );
        }
        const updated = await updateCampus(domain, patch);
        if (!updated)
          return json({ ok: false, message: "Could not save those campus details." }, 500);
        return json({ ok: true, campus: updated, patched: true });
      },
    },
  },
});
