import { createFileRoute } from "@tanstack/react-router";
import { canonicalDomain } from "@/lib/campus.server";
import {
  isCeoEmail,
  isFounderEmail,
  json,
  normalizeBuild,
  rateLimited,
  requireStudent,
} from "@/lib/edu-verification.server";
import { ensureProfile, homeDomainFor, safeDomain, str } from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

function safeDate(value: unknown): string | null {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export const Route = createFileRoute("/api/public/events/activity")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 2_500_000)
          return json({ ok: false, message: "That upload is too large." }, 413);
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;

        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }

        const action = str(raw["action"], 32);
        const build = normalizeBuild(raw["build"], request);
        const email = auth.email;
        const internal = isFounderEmail(email) || isCeoEmail(email);
        const homeDomain = await homeDomainFor(email);
        if (!homeDomain && !internal)
          return json({ ok: false, message: "Pick your campus first." }, 403);
        // Campus is derived server-side. Only Founder/internal may view or
        // post to another campus; private fields stay stripped regardless.
        const viewDomain = internal ? safeDomain(raw["domain"]) || homeDomain : homeDomain;
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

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
            .in("kind", ["event", "listing", "post", "profile"])
            .limit(2000);
          if (error) return new Set();
          return new Set(
            ((data ?? []) as Row[]).map((r) => String(r["target_id"] ?? "").toLowerCase()),
          );
        }

        /** Same-campus events, plus Founder events addressed to this campus.
         *  Legacy cross-campus rows from non-Founder creators are not trusted. */
        function eventVisible(row: Row, blocked: Set<string>, moderated: Set<string>): boolean {
          const creator = String(row["creator_email"] ?? "").toLowerCase();
          if (creator !== email) {
            if (blocked.has(creator)) return false;
            if (moderated.has(String(row["id"] ?? "").toLowerCase())) return false;
            if (moderated.has(creator)) return false;
          }
          if (internal) return true;
          if (row["domain"] === homeDomain) return true;
          if (!isFounderEmail(creator)) return false;
          if (row["audience_all"]) return true;
          const domains = Array.isArray(row["audience_domains"])
            ? (row["audience_domains"] as unknown[]).map((d) => String(d).toLowerCase())
            : [];
          return domains.includes(homeDomain);
        }

        if (action === "list") {
          if (!viewDomain) return json({ ok: false, message: "Choose a school first." }, 400);
          const limit = Math.min(100, Math.max(1, Number(raw["limit"]) || 100));
          const offset = Math.min(1000, Math.max(0, Number(raw["offset"]) || 0));
          /* Finished events drop off automatically: an event is over at its
             end time, or 3 hours after it starts when no end time was given.
             They are filtered here, not written from the read path. */
          const horizon = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
          const { data: raws, error } = await supabaseAdmin
            .from("campus_events")
            .select(
              "id,creator_email,creator_name,title,starts_at,ends_at,location,description,image_url,build,domain,audience_all,audience_domains",
            )
            .eq("build", build)
            .or(`domain.eq.${viewDomain},audience_all.eq.true,audience_domains.cs.{${viewDomain}}`)
            .eq("active", true)
            .gte("starts_at", horizon)
            .order("starts_at", { ascending: true })
            .range(offset, offset + limit - 1);
          if (error) return json({ ok: false, message: "Events are unavailable right now." }, 500);
          const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
          const now = Date.now();
          const isOver = (row: Row) => {
            const end = row["ends_at"]
              ? Date.parse(String(row["ends_at"]))
              : Date.parse(String(row["starts_at"])) + 3 * 60 * 60 * 1000;
            return Number.isFinite(end) && end < now;
          };
          const rows = ((raws ?? []) as unknown as Row[]).filter(
            (row) => !isOver(row) && eventVisible(row, blocked, moderated),
          );
          const ids = rows.map((row) => row["id"] as string);
          const interests = ids.length
            ? await supabaseAdmin
                .from("event_interests")
                .select("event_id,student_email")
                .in("event_id", ids)
                .limit(5000)
            : { data: [] as Array<{ event_id: string; student_email: string }>, error: null };
          if (interests.error)
            return json({ ok: false, message: "Events are unavailable right now." }, 500);
          const counts = new Map<string, number>();
          const mine = new Set<string>();
          for (const interest of interests.data ?? []) {
            counts.set(interest.event_id, (counts.get(interest.event_id) ?? 0) + 1);
            if (interest.student_email === email) mine.add(interest.event_id);
          }
          return json({
            ok: true,
            events: rows.map((row) => ({
              id: row["id"],
              creator_name: row["creator_name"],
              title: row["title"],
              starts_at: row["starts_at"],
              ends_at: row["ends_at"],
              location: row["location"],
              description: row["description"],
              image_url:
                typeof row["image_url"] === "string" &&
                /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(row["image_url"])
                  ? row["image_url"]
                  : null,
              build: row["build"],
              mine: String(row["creator_email"] ?? "").toLowerCase() === email,
              interest_count: counts.get(row["id"] as string) ?? 0,
              interested: mine.has(row["id"] as string),
            })),
          });
        }

        if (action === "create") {
          if (await rateLimited(email, "event_create", 20, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many events. Try again in a bit." }, 429);
          // Events post to the student's own campus. The Founder may pick a
          // campus and address all/selected schools.
          const isFounder = isFounderEmail(email);
          const domain = isFounder ? safeDomain(raw["domain"]) || homeDomain : homeDomain;
          const title = str(raw["title"], 180);
          const startsAt = safeDate(raw["startsAt"]);
          const endsAt = raw["endsAt"] ? safeDate(raw["endsAt"]) : null;
          if (!domain || !title || !startsAt || (raw["endsAt"] && !endsAt))
            return json({ ok: false, message: "Add an event name, school, and valid date." }, 400);
          if (Date.parse(startsAt) < Date.now() - 3 * 60 * 60 * 1000)
            return json({ ok: false, message: "Choose an upcoming date." }, 400);
          if (Date.parse(startsAt) > Date.now() + 365 * 24 * 60 * 60 * 1000)
            return json({ ok: false, message: "Choose a date within the next year." }, 400);
          if (endsAt && Date.parse(endsAt) <= Date.parse(startsAt))
            return json({ ok: false, message: "The end time must be after the start." }, 400);
          if (endsAt && Date.parse(endsAt) - Date.parse(startsAt) > 7 * 24 * 60 * 60 * 1000)
            return json({ ok: false, message: "Events can run up to a week." }, 400);
          const profile = await ensureProfile(email);
          let creatorName = str(profile?.["display_name"], 100) || email.split("@")[0] || "Student";
          if (str(raw["identityMode"], 16) === "vendor") {
            const { data: vendor } = await supabaseAdmin
              .from("vendors")
              .select("shop_name")
              .eq("owner_email", email)
              .eq("build", build)
              .maybeSingle();
            creatorName = str(vendor?.shop_name, 100) || creatorName;
          }
          const imageUrl = str(raw["imageUrl"], 1_500_000);
          if (raw["imageUrl"] && !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(imageUrl))
            return json({ ok: false, message: "Event uploads must be images." }, 400);
          const wantsAll = raw["audience"] === "all";
          const pickedDomains = Array.isArray(raw["audienceDomains"])
            ? [
                ...new Set(
                  (raw["audienceDomains"] as unknown[])
                    .map((d) => {
                      const c = canonicalDomain(str(d, 160).toLowerCase().replace(/^.*@/, ""));
                      return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(c) ? c : "";
                    })
                    .filter(Boolean),
                ),
              ].slice(0, 200)
            : [];
          if ((wantsAll || pickedDomains.length) && !isFounder)
            return json({ ok: false, message: "Only the Founder can post to other schools." }, 403);
          /* Founder posts default to all schools; the picker narrows to select
             schools for the rare exception. */
          const effectiveAll = wantsAll || (isFounder && !pickedDomains.length);
          const { data, error } = await supabaseAdmin
            .from("campus_events")
            .insert({
              audience_all: effectiveAll,
              audience_domains: !effectiveAll && pickedDomains.length ? pickedDomains : null,
              domain,
              creator_email: email,
              creator_name: creatorName,
              title,
              starts_at: startsAt,
              ends_at: endsAt,
              location: str(raw["location"], 180) || null,
              description: str(raw["description"], 1000) || null,
              image_url: imageUrl || null,
              build,
            })
            .select("id")
            .single();
          if (error || !data)
            return json({ ok: false, message: "We couldn't post that event." }, 500);
          return json({ ok: true, id: data.id, domain });
        }

        if (action === "notifications") {
          const { data, error } = await supabaseAdmin
            .from("event_notifications")
            .select("id,event_id,message,read_at,created_at")
            .eq("recipient_email", email)
            .order("created_at", { ascending: false })
            .limit(50);
          if (error)
            return json({ ok: false, message: "Notifications are unavailable right now." }, 500);
          return json({ ok: true, notifications: data ?? [] });
        }

        if (action === "markNotificationsRead") {
          const { data, error } = await supabaseAdmin
            .from("event_notifications")
            .update({ read_at: new Date().toISOString() })
            .eq("recipient_email", email)
            .is("read_at", null)
            .select("id");
          if (error) return json({ ok: false, message: "Could not update notifications." }, 500);
          return json({ ok: true, updated: data?.length ?? 0 });
        }

        if (action !== "delete" && action !== "toggleInterest")
          return json({ ok: false, message: "Unknown action." }, 400);

        const eventId = str(raw["eventId"], 64);
        if (!/^[0-9a-f-]{36}$/i.test(eventId))
          return json({ ok: false, message: "Invalid event." }, 400);

        const { data: event, error: eventErr } = await supabaseAdmin
          .from("campus_events")
          .select(
            "id,creator_email,title,active,build,domain,audience_all,audience_domains,starts_at,ends_at",
          )
          .eq("id", eventId)
          .eq("build", build)
          .maybeSingle();
        if (eventErr) return json({ ok: false, message: "Events are unavailable right now." }, 500);
        if (!event?.active)
          return json({ ok: false, message: "That event is no longer available." }, 404);
        const eventRow = event as unknown as Row;
        const isMine = String(event.creator_email ?? "").toLowerCase() === email;
        if (!isMine) {
          const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
          if (!eventVisible(eventRow, blocked, moderated))
            return json({ ok: false, message: "That event is no longer available." }, 404);
        }

        if (action === "delete") {
          if (!isMine)
            return json({ ok: false, message: "You can only delete your own event." }, 403);
          const { data, error } = await supabaseAdmin
            .from("campus_events")
            .update({ active: false })
            .eq("id", eventId)
            .eq("creator_email", email)
            .select("id");
          if (error) return json({ ok: false, message: "Could not delete that event." }, 500);
          if (!data?.length)
            return json({ ok: false, message: "You can only delete your own event." }, 403);
          return json({ ok: true });
        }

        // toggleInterest
        if (await rateLimited(email, "event_interest", 300, 60 * 60 * 1000))
          return json({ ok: false, message: "Too many taps. Try again in a bit." }, 429);
        const { data: existing, error: findErr } = await supabaseAdmin
          .from("event_interests")
          .select("id")
          .eq("event_id", eventId)
          .eq("student_email", email)
          .maybeSingle();
        if (findErr) return json({ ok: false, message: "Could not save that." }, 500);
        let interested = false;
        if (existing) {
          const { error } = await supabaseAdmin
            .from("event_interests")
            .delete()
            .eq("id", existing.id);
          if (error) return json({ ok: false, message: "Could not save that." }, 500);
        } else {
          const { error } = await supabaseAdmin
            .from("event_interests")
            .insert({ event_id: eventId, student_email: email });
          if (error && error.code !== "23505")
            return json({ ok: false, message: "Could not save that." }, 500);
          interested = true;
        }
        const { count, error: countErr } = await supabaseAdmin
          .from("event_interests")
          .select("id", { count: "exact", head: true })
          .eq("event_id", eventId);
        if (countErr) return json({ ok: false, message: "Could not save that." }, 500);
        const total = count ?? 0;

        // One rolling notification per event for the poster: the count updates
        // in place. Notification failure never fakes interest failure, and
        // interest success is reported honestly either way.
        if (!isMine) {
          const { error: clearErr } = await supabaseAdmin
            .from("event_notifications")
            .delete()
            .eq("recipient_email", event.creator_email)
            .eq("event_id", eventId)
            .eq("kind", "event_interest");
          if (!clearErr && total > 0) {
            await supabaseAdmin.from("event_notifications").insert({
              recipient_email: event.creator_email,
              event_id: eventId,
              actor_email: null,
              kind: "event_interest",
              message:
                total === 1
                  ? `1 person is interested in “${event.title}”.`
                  : `${total} people are interested in “${event.title}”.`,
              build,
              read_at: null,
            });
          }
        }
        return json({ ok: true, interested, count: total });
      },
    },
  },
});
