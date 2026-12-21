import { createFileRoute } from "@tanstack/react-router";
import {
  isCeoEmail,
  isFounderEmail,
  json,
  normalizeBuild,
  rateLimited,
  requireStudent,
} from "@/lib/edu-verification.server";
import { emailForReferralCode, homeDomainFor, referralCodeFor, str } from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

const CAP = 10;
const GOAL = 3;
const DEAD_BOOKING_STATES = new Set(["cancelled", "canceled", "declined", "rejected"]);

/**
 * Bookings, reviews and Charter standings.
 * Everything requires a verified student; campus is derived server-side.
 * Reviews are only accepted from students who actually booked that vendor,
 * never from the vendor themselves. Referral credit is insert-only and
 * immutable here exactly as in referral.ts — the old upsert path that could
 * steal Charter credit is gone.
 */
export const Route = createFileRoute("/api/public/community/activity")({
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

        const action = str(raw["action"], 32);
        const build = normalizeBuild(raw["build"], request);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email;
        const internal = isFounderEmail(email) || isCeoEmail(email);
        const homeDomain = await homeDomainFor(email);
        if (!homeDomain && !internal)
          return json({ ok: false, message: "Pick your campus first." }, 403);

        async function blockedEmails(): Promise<Set<string>> {
          const out = new Set<string>();
          try {
            const db = supabaseAdmin as unknown as {
              from: (t: string) => {
                select: (c: string) => {
                  eq: (c: string, v: string) => Promise<{ data: Row[] | null }>;
                };
              };
            };
            const [a, b] = await Promise.all([
              db.from("user_blocks").select("blocked_email").eq("blocker_email", email),
              db.from("user_blocks").select("blocker_email").eq("blocked_email", email),
            ]);
            for (const r of a.data ?? []) out.add(String(r["blocked_email"] ?? "").toLowerCase());
            for (const r of b.data ?? []) out.add(String(r["blocker_email"] ?? "").toLowerCase());
          } catch {
            /* user_blocks not live yet; moderation filtering still applies */
          }
          return out;
        }

        async function moderationTargets(): Promise<Set<string>> {
          const { data, error } = await supabaseAdmin
            .from("moderation_blocks")
            .select("kind,target_id")
            .eq("build", build)
            .in("kind", ["storefront", "profile", "listing"])
            .limit(2000);
          if (error) return new Set();
          return new Set(
            ((data ?? []) as Row[]).map((r) => String(r["target_id"] ?? "").toLowerCase()),
          );
        }

        /** A storefront this student may see/book/review: published, same
         *  campus (Founder page excepted), not blocked either way, not
         *  moderation-hidden. Returns null otherwise — no existence oracle. */
        async function visibleVendor(vendorId: string): Promise<Row | null> {
          if (!/^[0-9a-f-]{36}$/i.test(vendorId)) return null;
          const { data, error } = await supabaseAdmin
            .from("vendors")
            .select("id,owner_email,campus_domain,founder_page,published,build")
            .eq("id", vendorId)
            .eq("build", build)
            .maybeSingle();
          if (error || !data) return null;
          const vendor = data as unknown as Row;
          const owner = String(vendor["owner_email"] ?? "").toLowerCase();
          if (owner !== email) {
            if (!vendor["published"]) return null;
            if (!internal && !vendor["founder_page"] && vendor["campus_domain"] !== homeDomain)
              return null;
            const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
            if (blocked.has(owner)) return null;
            if (moderated.has(vendorId.toLowerCase()) || moderated.has(owner)) return null;
          }
          return vendor;
        }

        if (action === "stats") {
          const ids = Array.isArray(raw["vendorIds"])
            ? [...new Set((raw["vendorIds"] as unknown[]).map((v) => str(v, 64)).filter(Boolean))]
                .filter((id) => /^[0-9a-f-]{36}$/i.test(id))
                .slice(0, 50)
            : [];
          if (!ids.length) return json({ ok: true, stats: {} });
          const { data: vendorRows, error: vendorErr } = await supabaseAdmin
            .from("vendors")
            .select("id,owner_email,campus_domain,founder_page,published")
            .eq("build", build)
            .in("id", ids);
          if (vendorErr)
            return json({ ok: false, message: "Stats are unavailable right now." }, 500);
          const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
          const visible = new Map<string, Row>();
          for (const v of (vendorRows ?? []) as unknown as Row[]) {
            const owner = String(v["owner_email"] ?? "").toLowerCase();
            const id = String(v["id"] ?? "");
            if (owner !== email) {
              if (!v["published"]) continue;
              if (!internal && !v["founder_page"] && v["campus_domain"] !== homeDomain) continue;
              if (blocked.has(owner)) continue;
              if (moderated.has(id.toLowerCase()) || moderated.has(owner)) continue;
            }
            visible.set(id, v);
          }
          const visibleIds = [...visible.keys()];
          const stats: Record<string, { jobs: number; reviews: number; avg: number | null }> = {};
          for (const id of visibleIds) stats[id] = { jobs: 0, reviews: 0, avg: null };
          if (!visibleIds.length) return json({ ok: true, stats });
          const [bk, rv] = await Promise.all([
            supabaseAdmin
              .from("bookings")
              .select("vendor_id,student_email,status")
              .eq("build", build)
              .in("vendor_id", visibleIds)
              .limit(5000),
            supabaseAdmin
              .from("reviews")
              .select("vendor_id,student_email,stars")
              .eq("build", build)
              .in("vendor_id", visibleIds)
              .limit(5000),
          ]);
          if (bk.error || rv.error)
            return json({ ok: false, message: "Stats are unavailable right now." }, 500);
          // Jobs = distinct buyers, never the owner, never dead bookings.
          // Repeat bookings by one account cannot inflate the count. (There
          // is no completed/confirmed state on bookings yet, so this is the
          // strongest honest count the current schema supports.)
          const buyers = new Map<string, Set<string>>();
          for (const row of (bk.data ?? []) as unknown as Row[]) {
            const id = String(row["vendor_id"] ?? "");
            const buyer = String(row["student_email"] ?? "").toLowerCase();
            const owner = String(visible.get(id)?.["owner_email"] ?? "").toLowerCase();
            if (!buyer || buyer === owner) continue;
            if (DEAD_BOOKING_STATES.has(String(row["status"] ?? "").toLowerCase())) continue;
            if (!buyers.has(id)) buyers.set(id, new Set());
            buyers.get(id)!.add(buyer);
          }
          for (const [id, set] of buyers) if (stats[id]) stats[id].jobs = set.size;
          const sums: Record<string, number> = {};
          for (const row of (rv.data ?? []) as unknown as Row[]) {
            const id = String(row["vendor_id"] ?? "");
            const reviewer = String(row["student_email"] ?? "").toLowerCase();
            const owner = String(visible.get(id)?.["owner_email"] ?? "").toLowerCase();
            const s = stats[id];
            if (!s || reviewer === owner) continue; // self-reviews never count
            const stars = Number(row["stars"]);
            if (!Number.isInteger(stars) || stars < 1 || stars > 5) continue;
            s.reviews += 1;
            sums[id] = (sums[id] ?? 0) + stars;
          }
          for (const id of Object.keys(stats)) {
            const s = stats[id]!;
            if (s.reviews) s.avg = Number((sums[id]! / s.reviews).toFixed(1));
          }
          return json({ ok: true, stats });
        }

        /* Charter standings for the student's own school, computed live from
           QUALIFIED referrals only (referred vendor published a storefront).
           Body-supplied domain/email/code are ignored. Leaderboard carries
           display names, never another student's referral code. */
        if (action === "founders") {
          if (await rateLimited(email, "charter_standings", 240, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many refreshes. Try again in a bit." }, 429);
          const domain = homeDomain;
          if (!domain) return json({ ok: false, message: "Missing school." }, 400);
          const myCode = await referralCodeFor(email);
          const { data, error } = await supabaseAdmin
            .from("referrals")
            .select("ref_code,qualified,qualified_at,created_at")
            .eq("campus", domain)
            .eq("build", build)
            .eq("qualified", true)
            .order("qualified_at", { ascending: true })
            .limit(5000);
          if (error)
            return json({ ok: false, message: "Standings are unavailable right now." }, 500);
          const counts = new Map<string, number>();
          const reachedAt = new Map<string, string>();
          for (const row of (data ?? []) as unknown as Row[]) {
            const code = String(row["ref_code"] ?? "");
            if (!code) continue;
            const n = (counts.get(code) ?? 0) + 1;
            counts.set(code, n);
            if (n === GOAL && !reachedAt.has(code))
              reachedAt.set(code, String(row["qualified_at"] ?? row["created_at"] ?? ""));
          }
          const seated = [...reachedAt.entries()]
            .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
            .map(([c]) => c)
            .slice(0, CAP);
          const ranked = [...counts.entries()]
            .map(([code, referrals]) => ({ code, referrals }))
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
          const mySeat = seated.indexOf(myCode);
          return json({
            ok: true,
            domain,
            cap: CAP,
            goal: GOAL,
            claimed: seated.length,
            left: Math.max(0, CAP - seated.length),
            total: ranked.length,
            myReferrals: counts.get(myCode) ?? 0,
            myRank: ranked.findIndex((r) => r.code === myCode) + 1 || null,
            founderNumber: mySeat >= 0 ? mySeat + 1 : null,
            isFounder: mySeat >= 0,
            leaderboard: ranked.slice(0, 20).map((r, i) => ({
              rank: i + 1,
              name: names.get(r.code) ?? "A student",
              referrals: r.referrals,
              founder: seated.includes(r.code),
              me: r.code === myCode,
            })),
          });
        }

        if (action === "book") {
          if (await rateLimited(email, "booking", 30, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many bookings. Try again in a bit." }, 429);
          const vendorId = str(raw["vendorId"], 64);
          const vendor = await visibleVendor(vendorId);
          if (!vendor) return json({ ok: false, message: "That storefront is gone." }, 404);
          const owner = String(vendor["owner_email"] ?? "").toLowerCase();
          if (owner === email)
            return json({ ok: false, message: "You cannot book your own VendU." }, 403);
          const service = str(raw["service"], 120) || null;
          if (service) {
            // The service must be one the vendor actually lists.
            const { data: services, error } = await supabaseAdmin
              .from("vendor_services")
              .select("title")
              .eq("vendor_id", vendorId)
              .limit(30);
            if (error) return json({ ok: false, message: "Could not book that." }, 500);
            const titles = ((services ?? []) as unknown as Row[]).map((s) =>
              String(s["title"] ?? "").toLowerCase(),
            );
            if (titles.length && !titles.includes(service.toLowerCase()))
              return json({ ok: false, message: "That service is not listed." }, 400);
          }
          let appointmentAt: string | null = null;
          if (raw["appointmentAt"]) {
            const when = new Date(String(raw["appointmentAt"]));
            if (
              Number.isNaN(when.getTime()) ||
              when.getTime() < Date.now() - 60 * 60 * 1000 ||
              when.getTime() > Date.now() + 365 * 24 * 60 * 60 * 1000
            )
              return json({ ok: false, message: "Pick a real upcoming appointment time." }, 400);
            appointmentAt = when.toISOString();
          }
          // Double-tap / retry guard: the same student booking the same
          // vendor and service within a day is one booking, not many.
          const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          let dupeQuery = supabaseAdmin
            .from("bookings")
            .select("id")
            .eq("build", build)
            .eq("vendor_id", vendorId)
            .eq("student_email", email)
            .gte("created_at", since);
          dupeQuery = service ? dupeQuery.eq("service", service) : dupeQuery.is("service", null);
          const { data: dupe, error: dupeErr } = await dupeQuery.limit(1);
          if (dupeErr) return json({ ok: false, message: "Could not book that." }, 500);
          if (!dupe?.length) {
            const { error } = await supabaseAdmin.from("bookings").insert({
              student_email: email,
              vendor_id: vendorId,
              vendor_email: owner,
              build,
              service,
              status: "booked",
              appointment_at: appointmentAt,
            });
            if (error) return json({ ok: false, message: "Could not book that." }, 500);
          }
          const { data: allBookings, error: countErr } = await supabaseAdmin
            .from("bookings")
            .select("student_email,status")
            .eq("build", build)
            .eq("vendor_id", vendorId)
            .limit(5000);
          if (countErr) return json({ ok: false, message: "Could not book that." }, 500);
          const buyers = new Set(
            ((allBookings ?? []) as unknown as Row[])
              .filter(
                (b) =>
                  String(b["student_email"] ?? "").toLowerCase() !== owner &&
                  !DEAD_BOOKING_STATES.has(String(b["status"] ?? "").toLowerCase()),
              )
              .map((b) => String(b["student_email"] ?? "").toLowerCase()),
          );
          return json({ ok: true, jobs: buyers.size, duplicate: !!dupe?.length });
        }

        if (action === "review") {
          if (await rateLimited(email, "review", 20, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many reviews. Try again in a bit." }, 429);
          const vendorId = str(raw["vendorId"], 64);
          const starsRaw = Number(raw["stars"]);
          if (!vendorId || !Number.isInteger(starsRaw) || starsRaw < 1 || starsRaw > 5)
            return json({ ok: false, message: "Pick a star rating from 1 to 5." }, 400);
          const vendor = await visibleVendor(vendorId);
          if (!vendor) return json({ ok: false, message: "That storefront is gone." }, 404);
          const owner = String(vendor["owner_email"] ?? "").toLowerCase();
          if (owner === email)
            return json({ ok: false, message: "You cannot review your own VendU." }, 403);
          const { data: bookings, error: bookingErr } = await supabaseAdmin
            .from("bookings")
            .select("id,status,appointment_at,created_at")
            .eq("build", build)
            .eq("vendor_id", vendorId)
            .eq("student_email", email)
            .order("created_at", { ascending: true })
            .limit(50);
          if (bookingErr) return json({ ok: false, message: "Could not save that review." }, 500);
          const liveBookings = ((bookings ?? []) as unknown as Row[]).filter(
            (b) => !DEAD_BOOKING_STATES.has(String(b["status"] ?? "").toLowerCase()),
          );
          if (!liveBookings.length)
            return json(
              { ok: false, message: "You can review a vendor after you book with them." },
              403,
            );
          // If the booking carries an appointment time, the appointment must
          // have happened. (Bookings have no completed state yet; a
          // seller-confirmed completion gate needs that schema first.)
          const appointmentPassed = liveBookings.some((b) => {
            if (!b["appointment_at"]) return true;
            const at = Date.parse(String(b["appointment_at"]));
            return Number.isFinite(at) && at <= Date.now();
          });
          if (!appointmentPassed)
            return json({ ok: false, message: "You can review after your appointment." }, 403);
          const body = str(raw["body"], 800) || null;
          const { data: existing, error: findErr } = await supabaseAdmin
            .from("reviews")
            .select("id")
            .eq("build", build)
            .eq("vendor_id", vendorId)
            .eq("student_email", email)
            .maybeSingle();
          if (findErr) return json({ ok: false, message: "Could not save that review." }, 500);
          if (existing) {
            const { error } = await supabaseAdmin
              .from("reviews")
              .update({ stars: starsRaw, body })
              .eq("id", existing["id"] as string);
            if (error) return json({ ok: false, message: "Could not save that review." }, 500);
          } else {
            const { error } = await supabaseAdmin.from("reviews").insert({
              student_email: email,
              vendor_id: vendorId,
              build,
              stars: starsRaw,
              body,
            });
            if (error) return json({ ok: false, message: "Could not save that review." }, 500);
          }
          const { data: allReviews, error: listErr } = await supabaseAdmin
            .from("reviews")
            .select("student_email,stars")
            .eq("build", build)
            .eq("vendor_id", vendorId)
            .limit(5000);
          if (listErr) return json({ ok: false, message: "Could not save that review." }, 500);
          const rows = ((allReviews ?? []) as unknown as Row[]).filter(
            (r) => String(r["student_email"] ?? "").toLowerCase() !== owner,
          );
          const avg = rows.length
            ? Number(
                (rows.reduce((a, r) => a + Number(r["stars"] ?? 0), 0) / rows.length).toFixed(1),
              )
            : null;
          return json({ ok: true, reviews: rows.length, avg });
        }

        /* Legacy action name, safe semantics: insert-only attribution,
           same canonical campus, .edu both sides, never overwrites. */
        if (action === "referral") {
          if (await rateLimited(email, "referral_credit", 10, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many tries. Try again in a bit." }, 429);
          const refCode = str(raw["refCode"], 32).toUpperCase();
          if (!/^[A-Z0-9]{4,16}$/.test(refCode))
            return json({ ok: false, message: "Missing invite code." }, 400);
          const credited = await creditReferral(refCode);
          return json({ ok: true, credited });
        }

        if (action === "referralCount") {
          // Only ever your own qualified count; body codes are ignored.
          const myCode = await referralCodeFor(email);
          const { count, error } = await supabaseAdmin
            .from("referrals")
            .select("id", { count: "exact", head: true })
            .eq("ref_code", myCode)
            .eq("build", build)
            .eq("qualified", true);
          if (error)
            return json({ ok: false, message: "Referrals are unavailable right now." }, 500);
          return json({ ok: true, referrals: count ?? 0 });
        }

        async function creditReferral(refCode: string): Promise<boolean> {
          if (!email.endsWith(".edu")) return false; // Charter is .edu only
          const myCode = await referralCodeFor(email);
          if (refCode === myCode) return false;
          const owner = await emailForReferralCode(refCode);
          if (!owner || owner === email || !owner.endsWith(".edu")) return false;
          const [myCampus, ownerCampus] = await Promise.all([
            homeDomainFor(email),
            homeDomainFor(owner),
          ]);
          if (!myCampus || myCampus !== ownerCampus) return false;
          const { data: existing } = await supabaseAdmin
            .from("referrals")
            .select("id")
            .eq("referred_email", email)
            .limit(1);
          if (existing?.length) return false; // attribution is set once, ever
          const { data: published } = await supabaseAdmin
            .from("vendors")
            .select("id")
            .eq("owner_email", email)
            .eq("build", build)
            .eq("published", true)
            .limit(1);
          if (published?.length) return false; // attribution belongs at signup
          const { error } = await supabaseAdmin.from("referrals").insert({
            ref_code: refCode,
            referred_email: email,
            campus: myCampus,
            build,
          });
          return !error;
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
