import { createFileRoute } from "@tanstack/react-router";
import {
  isCeoEmail,
  isFounderEmail,
  json,
  normalizeBuild,
  rateLimited,
  requireStudent,
} from "@/lib/edu-verification.server";
import { domainForEmail, homeDomainFor, str } from "@/lib/vendu-core.server";

const KINDS = ["profile", "listing", "post", "message", "storefront"];
const REASONS = [
  "Scam or fake payment request",
  "Harassment or hate",
  "Nudity or adult content",
  "Illegal or prohibited item",
  "Someone else's photos / impersonation",
  "Something else",
];
const UUID = /^[0-9a-f-]{36}$/i;

/**
 * Trust & safety: students flag a profile or listing. Reports land in the
 * moderation console. Targets are validated against real records on the
 * reporter's campus, one report per reporter per target, rate limited.
 * GET returns the moderation block list to a verified session only, with
 * profile targets (which can be email addresses) never included — reads
 * are filtered server-side instead.
 */
export const Route = createFileRoute("/api/public/report")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const build = normalizeBuild(new URL(request.url).searchParams.get("build"), request);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
        const { data, error } = await supabaseAdmin
          .from("moderation_blocks")
          .select("kind,target_id,action")
          .eq("build", build)
          .in("kind", ["post", "listing", "storefront", "message", "event"])
          .limit(500);
        if (error)
          return json({ ok: false, message: "Moderation list is unavailable right now." }, 500);
        const blocks = (data ?? []).filter((b) => !String(b.target_id ?? "").includes("@"));
        return json({ ok: true, blocks });
      },
      POST: async ({ request }) => {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 65_536) return json({ ok: false, message: "Bad request." }, 413);
        // Identity comes from the signed session, never from the body.
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const email = auth.email;
        const internal = isFounderEmail(email) || isCeoEmail(email);

        let raw: Record<string, unknown>;
        try {
          raw = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }

        const kind = str(raw["kind"], 20).toLowerCase();
        const targetId = str(raw["targetId"], 120);
        const reason = str(raw["reason"], 80);
        if (!KINDS.includes(kind) || !targetId || !REASONS.includes(reason)) {
          return json({ ok: false, message: "Pick what's wrong and try again." }, 400);
        }
        if (await rateLimited(email, "content_report", 10, 60 * 60 * 1000))
          return json({ ok: false, message: "Too many reports. Try again in a bit." }, 429);

        const build = normalizeBuild(raw["build"], request);
        const campus = await homeDomainFor(email);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // Resolve the target to a real record the reporter can actually see.
        // Fake or cross-campus targets are rejected, not stored.
        let resolvedTarget: string | null = null;
        let targetOwner = "";
        if (kind === "post" || kind === "listing") {
          if (UUID.test(targetId)) {
            const { data: post } = await supabaseAdmin
              .from("posts")
              .select("id,author_email,campus_domain,audience_all")
              .eq("id", targetId)
              .eq("build", build)
              .maybeSingle();
            if (
              post &&
              (internal ||
                post.campus_domain === campus ||
                (post.audience_all && isFounderEmail(post.author_email)))
            ) {
              resolvedTarget = post.id;
              targetOwner = String(post.author_email ?? "").toLowerCase();
            }
          }
          if (!resolvedTarget && kind === "listing") {
            // Older clients report a listing by storefront name/id.
            const vendor = await resolveVendor(targetId);
            if (vendor) {
              resolvedTarget = vendor.id;
              targetOwner = vendor.owner;
            }
          }
        } else if (kind === "storefront") {
          const vendor = await resolveVendor(targetId);
          if (vendor) {
            resolvedTarget = vendor.id;
            targetOwner = vendor.owner;
          }
        } else if (kind === "profile") {
          const target = targetId.toLowerCase();
          if (target.includes("@")) {
            const { data: profile } = await supabaseAdmin
              .from("profiles")
              .select("email,campus_domain")
              .eq("email", target)
              .maybeSingle();
            if (
              profile &&
              (internal ||
                profile.campus_domain === campus ||
                domainForEmail(target) === campus ||
                isFounderEmail(target))
            ) {
              resolvedTarget = target;
              targetOwner = target;
            }
          } else if (UUID.test(targetId)) {
            const { data: profile } = await supabaseAdmin
              .from("profiles")
              .select("email,campus_domain")
              .eq("id", targetId)
              .maybeSingle();
            if (
              profile &&
              (internal ||
                profile.campus_domain === campus ||
                domainForEmail(String(profile.email ?? "")) === campus ||
                isFounderEmail(String(profile.email ?? "")))
            ) {
              resolvedTarget = String(profile.email ?? "").toLowerCase();
              targetOwner = resolvedTarget;
            }
          }
        } else if (kind === "message") {
          if (UUID.test(targetId)) {
            const { data: message } = await supabaseAdmin
              .from("conversation_messages")
              .select("id,conversation_id,sender_email")
              .eq("id", targetId)
              .eq("build", build)
              .maybeSingle();
            if (message?.conversation_id) {
              const { data: conversation } = await supabaseAdmin
                .from("conversations")
                .select("participant_a_email,participant_b_email")
                .eq("id", message.conversation_id)
                .maybeSingle();
              const participants = [
                String(conversation?.participant_a_email ?? "").toLowerCase(),
                String(conversation?.participant_b_email ?? "").toLowerCase(),
              ];
              if (participants.includes(email)) {
                resolvedTarget = message.id;
                targetOwner = String(message.sender_email ?? "").toLowerCase();
              }
            }
          }
        }

        async function resolveVendor(
          idOrName: string,
        ): Promise<{ id: string; owner: string } | null> {
          let query = supabaseAdmin
            .from("vendors")
            .select("id,owner_email,campus_domain,founder_page,published")
            .eq("build", build);
          query = UUID.test(idOrName) ? query.eq("id", idOrName) : query.eq("shop_name", idOrName);
          const { data } = await query.limit(2);
          const rows = data ?? [];
          if (rows.length !== 1) return null; // unknown or ambiguous name
          const vendor = rows[0]!;
          if (!internal && !vendor.founder_page && vendor.campus_domain !== campus) return null;
          return {
            id: vendor.id,
            owner: String(vendor.owner_email ?? "").toLowerCase(),
          };
        }

        if (!resolvedTarget)
          return json({ ok: false, message: "That content is no longer available." }, 404);
        if (targetOwner && targetOwner === email)
          return json({ ok: false, message: "You cannot report your own content." }, 400);

        // One report per reporter per target: duplicates collapse.
        const { data: existing, error: existingErr } = await supabaseAdmin
          .from("content_reports")
          .select("id")
          .eq("reporter_email", email)
          .eq("kind", kind)
          .eq("target_id", resolvedTarget)
          .eq("build", build)
          .limit(1);
        if (existingErr) return json({ ok: false, message: "Could not send that report." }, 500);
        if (existing?.length) return json({ ok: true, deduped: true });

        // Hourly cap from the reports table itself, independent of any
        // shared limiter.
        const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const { count, error: countErr } = await supabaseAdmin
          .from("content_reports")
          .select("id", { count: "exact", head: true })
          .eq("reporter_email", email)
          .gte("created_at", since);
        if (countErr) return json({ ok: false, message: "Could not send that report." }, 500);
        if ((count ?? 0) >= 10)
          return json({ ok: false, message: "Too many reports. Try again in a bit." }, 429);

        const { error } = await supabaseAdmin.from("content_reports").insert({
          kind,
          target_id: resolvedTarget,
          target_name: str(raw["targetName"], 120) || null,
          build,
          campus: campus || null, // server-derived, never body-supplied
          reporter_email: email,
          reason,
          details: str(raw["details"], 1000) || null,
        });
        if (error?.code === "23505") return json({ ok: true, deduped: true });
        if (error) return json({ ok: false, message: "Could not send that report." }, 500);
        return json({ ok: true });
      },
    },
  },
});
