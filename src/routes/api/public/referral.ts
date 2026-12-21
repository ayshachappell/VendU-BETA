import { createFileRoute } from "@tanstack/react-router";
import { json, normalizeBuild, rateLimited, requireStudent } from "@/lib/edu-verification.server";
import { emailForReferralCode, homeDomainFor, referralCodeFor, str } from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

const CAP = 10;
const GOAL = 3;
const SHARE_BASE = "https://venduapp.com";

/**
 * Permanent invite codes and honest referral counting.
 * Attribution is set once, ever, insert-only: it can never be overwritten
 * or stolen. It counts only when the referred .edu vendor, on the same
 * canonical campus, publishes a real storefront (qualified). Leaderboards
 * carry display names, never another student's code.
 */
export const Route = createFileRoute("/api/public/referral")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 65_536) return json({ ok: false, message: "Bad request." }, 413);
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = str(raw["action"], 24);
        const build = normalizeBuild(raw["build"], request);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email;
        const code = await referralCodeFor(email);
        const link = `${SHARE_BASE}/?ref=${code}`;

        /* Credit the person whose link brought this student in — once, ever. */
        if (action === "credit") {
          if (await rateLimited(email, "referral_credit", 10, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many tries. Try again in a bit." }, 429);
          const from = str(raw["code"], 32).toUpperCase();
          const notCredited = json({ ok: true, credited: false, code, link });
          if (!/^[A-Z0-9]{4,16}$/.test(from) || from === code) return notCredited;
          if (!email.endsWith(".edu")) return notCredited; // Charter is .edu only
          const owner = await emailForReferralCode(from);
          if (!owner || owner === email || !owner.endsWith(".edu")) return notCredited;
          // Same canonical campus, derived server-side for both accounts —
          // lookalike/subdomain domains collapse before comparison.
          const [myCampus, ownerCampus] = await Promise.all([
            homeDomainFor(email),
            homeDomainFor(owner),
          ]);
          if (!myCampus || myCampus !== ownerCampus) return notCredited;
          const { data: existing, error: existingErr } = await supabaseAdmin
            .from("referrals")
            .select("id")
            .eq("referred_email", email)
            .limit(1);
          if (existingErr)
            return json({ ok: false, message: "Referrals are unavailable right now." }, 500);
          if (existing?.length) return notCredited; // already attributed, immutable
          // Attribution belongs at signup: a student who already published a
          // storefront cannot be claimed after the fact.
          const { data: published, error: publishedErr } = await supabaseAdmin
            .from("vendors")
            .select("id")
            .eq("owner_email", email)
            .eq("build", build)
            .eq("published", true)
            .limit(1);
          if (publishedErr)
            return json({ ok: false, message: "Referrals are unavailable right now." }, 500);
          if (published?.length) return notCredited;
          const { error } = await supabaseAdmin.from("referrals").insert({
            ref_code: from,
            referred_email: email,
            campus: myCampus,
            build,
          });
          // A unique-conflict race means someone already attributed this
          // student; that first attribution stands.
          if (error && error.code !== "23505")
            return json({ ok: false, message: "Could not save that invite." }, 500);
          return json({ ok: true, credited: !error, code, link });
        }

        if (action === "me" || action === "stats") {
          if (await rateLimited(email, "referral_stats", 240, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many refreshes. Try again in a bit." }, 429);
          const domain = await homeDomainFor(email);
          const { data, error } = await supabaseAdmin
            .from("referrals")
            .select("ref_code,qualified,qualified_at,created_at")
            .eq("campus", domain)
            .eq("build", build)
            .eq("qualified", true)
            .order("qualified_at", { ascending: true })
            .limit(5000);
          if (error)
            return json({ ok: false, message: "Referrals are unavailable right now." }, 500);

          const counts = new Map<string, number>();
          const reachedAt = new Map<string, string>();
          for (const r of (data ?? []) as unknown as Row[]) {
            const c = String(r["ref_code"] ?? "");
            if (!c) continue;
            const n = (counts.get(c) ?? 0) + 1;
            counts.set(c, n);
            if (n === GOAL && !reachedAt.has(c))
              reachedAt.set(c, String(r["qualified_at"] ?? r["created_at"] ?? ""));
          }

          const seated = [...reachedAt.entries()]
            .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
            .map(([c]) => c)
            .slice(0, CAP);

          const ranked = [...counts.entries()]
            .map(([c, referrals]) => ({ code: c, referrals }))
            .sort((a, b) => b.referrals - a.referrals || a.code.localeCompare(b.code));

          const codes = ranked.slice(0, 20).map((r) => r.code);
          let names = new Map<string, string>();
          if (codes.length) {
            const { data: owners } = await supabaseAdmin
              .from("referral_codes")
              .select("code,email")
              .in("code", codes);
            const ownerRows = (owners ?? []) as unknown as Row[];
            const emails = ownerRows.map((o) => String(o["email"] ?? ""));
            const { data: profiles } = emails.length
              ? await supabaseAdmin
                  .from("profiles")
                  .select("email,display_name")
                  .in("email", emails)
              : { data: [] };
            const byEmail = new Map(
              ((profiles ?? []) as unknown as Row[]).map((p) => [
                String(p["email"] ?? ""),
                String(p["display_name"] ?? ""),
              ]),
            );
            names = new Map(
              ownerRows.map((o) => [
                String(o["code"] ?? ""),
                byEmail.get(String(o["email"] ?? "")) || "A student",
              ]),
            );
          }

          const mySeat = seated.indexOf(code);
          return json({
            ok: true,
            code,
            link,
            domain,
            cap: CAP,
            goal: GOAL,
            claimed: seated.length,
            left: Math.max(0, CAP - seated.length),
            myReferrals: counts.get(code) ?? 0,
            myRank: ranked.findIndex((r) => r.code === code) + 1 || null,
            founderNumber: mySeat >= 0 ? mySeat + 1 : null,
            isFounder: mySeat >= 0,
            leaderboard: ranked.slice(0, 20).map((r, i) => ({
              rank: i + 1,
              name: names.get(r.code) ?? "A student",
              referrals: r.referrals,
              founder: seated.includes(r.code),
              me: r.code === code,
            })),
          });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
