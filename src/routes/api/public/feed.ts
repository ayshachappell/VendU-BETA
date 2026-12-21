import { createFileRoute } from "@tanstack/react-router";
import {
  isCeoEmail,
  isFounderEmail,
  json,
  normalizeBuild,
  rateLimited,
  requireStudent,
} from "@/lib/edu-verification.server";
import { cleanUrl, homeDomainFor, ensureProfile, safeDomain, str } from "@/lib/vendu-core.server";

type Body = Record<string, unknown>;
type Row = Record<string, unknown>;

const KINDS = ["item", "request", "event", "service", "promo"];
const FEED_TTL_MS = 10 * 24 * 60 * 60 * 1000;

/** The shared campus feed: posts, likes and comments for verified students
 *  on the same campus. Author emails and presence are never returned. */
export const Route = createFileRoute("/api/public/feed")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const length = Number(request.headers.get("content-length") ?? 0);
        if (length > 2_000_000)
          return json({ ok: false, message: "That upload is too large." }, 413);
        let raw: Body;
        try {
          raw = (await request.json()) as Body;
        } catch {
          return json({ ok: false, message: "Bad request." }, 400);
        }
        const action = str(raw["action"], 24);
        const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

        // Auth first for every action, reads included. Campus comes from the
        // account/profile server-side; the body cannot move a student to
        // another campus. Founder/internal may view another campus, with
        // private fields still stripped.
        const auth = await requireStudent(request);
        if ("response" in auth) return auth.response;
        const build = normalizeBuild(raw["build"], request);
        const email = auth.email;
        const internal = isFounderEmail(email) || isCeoEmail(email);
        const homeDomain = await homeDomainFor(email);
        if (!homeDomain && !internal)
          return json({ ok: false, message: "Pick your campus first." }, 403);
        const viewDomain = internal ? safeDomain(raw["domain"]) || homeDomain : homeDomain;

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
            .in("kind", ["post", "listing", "profile", "message", "storefront"])
            .limit(2000);
          if (error) return new Set();
          return new Set(
            ((data ?? []) as Row[]).map((r) => String(r["target_id"] ?? "").toLowerCase()),
          );
        }

        /** A post is visible only on its own campus, unless it is a Founder
         *  post addressed to all/selected schools. Legacy rows that claim a
         *  cross-campus audience without a Founder author are not trusted. */
        function postVisible(p: Row, blocked: Set<string>, moderated: Set<string>): boolean {
          const author = String(p["author_email"] ?? "").toLowerCase();
          if (author !== email) {
            if (blocked.has(author)) return false;
            if (moderated.has(String(p["id"] ?? "").toLowerCase())) return false;
            if (moderated.has(author)) return false;
          }
          if (internal) return true;
          if (p["campus_domain"] === homeDomain) return true;
          if (!isFounderEmail(author)) return false;
          if (p["audience_all"]) return true;
          const domains = Array.isArray(p["audience_domains"])
            ? (p["audience_domains"] as unknown[]).map((d) => String(d).toLowerCase())
            : [];
          return domains.includes(homeDomain);
        }

        async function loadVisiblePost(postId: string): Promise<Row | null> {
          if (!/^[0-9a-f-]{36}$/i.test(postId)) return null;
          const { data, error } = await supabaseAdmin
            .from("posts")
            .select("*")
            .eq("id", postId)
            .eq("build", build)
            .gte("created_at", new Date(Date.now() - FEED_TTL_MS).toISOString())
            .maybeSingle();
          if (error || !data) return null;
          const row = data as unknown as Row;
          const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
          return postVisible(row, blocked, moderated) ? row : null;
        }

        if (action === "list") {
          if (!viewDomain) return json({ ok: true, posts: [] });
          const limit = Math.min(50, Math.max(1, Number(raw["limit"]) || 50));
          const offset = Math.min(1000, Math.max(0, Number(raw["offset"]) || 0));
          // Expired posts are filtered out here; hard deletion belongs in a
          // bounded scheduled job, not in the read path.
          const since = new Date(Date.now() - FEED_TTL_MS).toISOString();
          const { data, error } = await supabaseAdmin
            .from("posts")
            .select("*")
            .eq("build", build)
            .or(
              `campus_domain.eq.${viewDomain},audience_all.eq.true,audience_domains.cs.{${viewDomain}}`,
            )
            .gte("created_at", since)
            .order("created_at", { ascending: false })
            .range(offset, offset + limit - 1);
          if (error) return json({ ok: false, message: "Feed is unavailable right now." }, 500);
          const [blocked, moderated] = await Promise.all([blockedEmails(), moderationTargets()]);
          const rows = ((data ?? []) as unknown as Row[]).filter((p) =>
            postVisible(p, blocked, moderated),
          );
          const ids = rows.map((r) => r["id"] as string);
          let likes: Row[] = [];
          let comments: Row[] = [];
          if (ids.length) {
            const [l, c] = await Promise.all([
              supabaseAdmin
                .from("post_likes")
                .select("post_id,student_email")
                .in("post_id", ids)
                .limit(5000),
              supabaseAdmin
                .from("post_comments")
                .select("*")
                .in("post_id", ids)
                .order("created_at", { ascending: true })
                .limit(1000),
            ]);
            if (l.error || c.error)
              return json({ ok: false, message: "Feed is unavailable right now." }, 500);
            likes = (l.data ?? []) as unknown as Row[];
            comments = ((c.data ?? []) as unknown as Row[]).filter((cm) => {
              const author = String(cm["student_email"] ?? "").toLowerCase();
              if (author === email) return true;
              return (
                !blocked.has(author) &&
                !moderated.has(author) &&
                !moderated.has(String(cm["id"] ?? "").toLowerCase())
              );
            });
          }
          const authorEmails = [
            ...new Set(
              [
                ...rows.map((r) => String(r["author_email"] ?? "").toLowerCase()),
                ...comments.map((c) => String(c["student_email"] ?? "").toLowerCase()),
              ].filter(Boolean),
            ),
          ];
          const { data: profiles } = authorEmails.length
            ? await supabaseAdmin
                .from("profiles")
                .select("id,email,avatar_url")
                .in("email", authorEmails)
            : { data: [] };
          const profileByEmail = new Map(
            ((profiles ?? []) as unknown as Row[]).map((p) => [
              String(p["email"] ?? "").toLowerCase(),
              p,
            ]),
          );
          return json({
            ok: true,
            posts: rows.map((p) => {
              const pid = p["id"];
              const authorEmail = String(p["author_email"] ?? "").toLowerCase();
              const author = profileByEmail.get(authorEmail);
              const mine = authorEmail === email;
              const postLikes = likes.filter((l) => l["post_id"] === pid);
              return {
                id: pid,
                authorEmail: mine ? authorEmail : "",
                authorId: author ? String(author["id"] ?? "") || null : null,
                mine,
                founder: isFounderEmail(authorEmail),
                audAll: mine || internal ? !!p["audience_all"] : false,
                audDomains:
                  mine || internal ? ((p["audience_domains"] as string[] | null) ?? []) : [],
                authorName: p["author_name"] ?? "",
                authorAvatar: cleanUrl(author?.["avatar_url"]) ?? "",
                authorLive: false, // presence is never shown to other students
                kind: p["kind"],
                title: p["title"],
                body: p["body"] ?? "",
                priceLabel: p["price_label"] ?? "",
                imageUrl: cleanUrl(p["image_url"], 800000) ?? "",
                badges: Array.isArray(p["badges"]) ? (p["badges"] as unknown[]).slice(0, 2) : [],
                vendorId: p["vendor_id"],
                eventId: p["event_id"],
                sold: !!p["sold"],
                auto: !!p["auto"],
                createdAt: p["created_at"],
                likes: postLikes.length,
                likedByMe: postLikes.some(
                  (l) => String(l["student_email"] ?? "").toLowerCase() === email,
                ),
                comments: comments
                  .filter((c) => c["post_id"] === pid)
                  .slice(0, 100)
                  .map((c) => {
                    const commenter = String(c["student_email"] ?? "").toLowerCase();
                    const profile = profileByEmail.get(commenter);
                    return {
                      id: c["id"],
                      email: commenter === email ? commenter : "",
                      authorId: profile ? String(profile["id"] ?? "") || null : null,
                      mine: commenter === email,
                      name: c["author_name"] ?? "",
                      body: c["body"],
                      createdAt: c["created_at"],
                      replyTo: (c["parent_comment_id"] as string | null) ?? null,
                    };
                  }),
              };
            }),
          });
        }

        const profile = await ensureProfile(email);
        const studentName = str(profile?.["display_name"], 60) || email.split("@")[0] || "Student";
        const wantsVendorName = str(raw["identityMode"], 16) === "vendor";

        async function savedAuthorName(vendorId?: string | null) {
          if (!wantsVendorName && !vendorId) return studentName;
          let query = supabaseAdmin
            .from("vendors")
            .select("shop_name")
            .eq("owner_email", email)
            .eq("build", build);
          if (vendorId) query = query.eq("id", vendorId);
          const { data: vendor } = await query.maybeSingle();
          return str(vendor?.shop_name, 60) || studentName;
        }

        if (action === "post") {
          if (await rateLimited(email, "feed_post", 20, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many posts. Try again in a bit." }, 429);
          const kind = KINDS.includes(str(raw["kind"], 16)) ? str(raw["kind"], 16) : "item";
          const title = str(raw["title"], 120);
          if (!title) return json({ ok: false, message: "Add a title." }, 400);
          // Students post to their own campus only. The Founder may pick a
          // campus and address all/selected schools.
          const isFounder = isFounderEmail(email);
          const domain = isFounder ? safeDomain(raw["domain"]) || homeDomain : homeDomain;
          if (!domain) return json({ ok: false, message: "Pick your campus first." }, 400);
          const wantsAll = raw["audience"] === "all";
          const pickedDomains = Array.isArray(raw["audienceDomains"])
            ? [
                ...new Set(
                  (raw["audienceDomains"] as unknown[])
                    .map((d) => safeDomain(d))
                    .filter(Boolean) as string[],
                ),
              ].slice(0, 200)
            : [];
          if ((wantsAll || pickedDomains.length) && !isFounder)
            return json({ ok: false, message: "Only the Founder can post to other schools." }, 403);
          const effectiveAll = wantsAll || (isFounder && !pickedDomains.length);
          const vendorId = str(raw["vendorId"], 64) || null;
          if (vendorId) {
            // A post may only attach the author's own storefront.
            const { data: vendor, error } = await supabaseAdmin
              .from("vendors")
              .select("id")
              .eq("id", vendorId)
              .eq("owner_email", email)
              .eq("build", build)
              .maybeSingle();
            if (error) return json({ ok: false, message: "Could not post that." }, 500);
            if (!vendor) return json({ ok: false, message: "That storefront is not yours." }, 403);
          }
          const eventId = str(raw["eventId"], 64) || null;
          if (eventId) {
            const { data: event, error } = await supabaseAdmin
              .from("campus_events")
              .select("id,creator_email,domain,audience_all,audience_domains")
              .eq("id", eventId)
              .eq("build", build)
              .eq("active", true)
              .maybeSingle();
            if (error) return json({ ok: false, message: "Could not post that." }, 500);
            const eventVisible =
              event &&
              (event.creator_email === email ||
                event.domain === homeDomain ||
                (isFounderEmail(event.creator_email) &&
                  (event.audience_all || (event.audience_domains ?? []).includes(homeDomain))));
            if (!eventVisible)
              return json({ ok: false, message: "That event is not on your campus." }, 403);
          }
          const authorName = await savedAuthorName(vendorId);
          const row = {
            author_email: email,
            author_name: authorName || null,
            build,
            campus_domain: domain,
            kind,
            title,
            body: str(raw["body"], 1200) || null,
            price_label: str(raw["priceLabel"], 40) || null,
            image_url: cleanUrl(raw["imageUrl"], 800000),
            badges: Array.isArray(raw["badges"])
              ? (raw["badges"] as unknown[])
                  .slice(0, 2)
                  .map((b) => str(b, 40))
                  .filter(Boolean)
              : [],
            vendor_id: vendorId,
            event_id: eventId,
            // Only the Founder can mint an "auto"/system-looking post.
            auto: isFounder ? !!raw["auto"] : false,
            audience_all: effectiveAll,
            audience_domains: !effectiveAll && pickedDomains.length ? pickedDomains : null,
          };
          const { data, error } = await supabaseAdmin
            .from("posts")
            .insert(row as never)
            .select("id,created_at")
            .maybeSingle();
          if (error || !data) return json({ ok: false, message: "Could not post that." }, 500);
          return json({ ok: true, id: data["id"], createdAt: data["created_at"] });
        }

        if (action === "like") {
          if (await rateLimited(email, "feed_like", 300, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many taps. Try again in a bit." }, 429);
          const postId = str(raw["postId"], 64);
          const post = await loadVisiblePost(postId);
          if (!post) return json({ ok: false, message: "That post is gone." }, 404);
          const { data: existing, error: findErr } = await supabaseAdmin
            .from("post_likes")
            .select("id")
            .eq("post_id", postId)
            .eq("student_email", email)
            .maybeSingle();
          if (findErr) return json({ ok: false, message: "Could not save that." }, 500);
          if (existing) {
            const { error } = await supabaseAdmin
              .from("post_likes")
              .delete()
              .eq("id", existing["id"] as string);
            if (error) return json({ ok: false, message: "Could not save that." }, 500);
          } else {
            const { error } = await supabaseAdmin
              .from("post_likes")
              .insert({ post_id: postId, student_email: email });
            // A duplicate from a double-tap race is already the wanted state.
            if (error && error.code !== "23505")
              return json({ ok: false, message: "Could not save that." }, 500);
          }
          const { count, error: countErr } = await supabaseAdmin
            .from("post_likes")
            .select("id", { count: "exact", head: true })
            .eq("post_id", postId);
          if (countErr) return json({ ok: false, message: "Could not save that." }, 500);
          return json({ ok: true, liked: !existing, likes: count ?? 0 });
        }

        if (action === "comment") {
          if (await rateLimited(email, "feed_comment", 60, 60 * 60 * 1000))
            return json({ ok: false, message: "Too many comments. Try again in a bit." }, 429);
          const postId = str(raw["postId"], 64);
          const body = str(raw["body"], 600);
          if (!postId || !body) return json({ ok: false, message: "Write a comment first." }, 400);
          const post = await loadVisiblePost(postId);
          if (!post) return json({ ok: false, message: "That post is gone." }, 404);
          let parentId: string | null = null;
          const replyTo = str(raw["replyTo"], 64);
          if (replyTo) {
            const { data: parent, error } = await supabaseAdmin
              .from("post_comments")
              .select("id,student_email")
              .eq("id", replyTo)
              .eq("post_id", postId)
              .maybeSingle();
            if (error) return json({ ok: false, message: "Could not comment." }, 500);
            if (!parent) return json({ ok: false, message: "That comment is gone." }, 400);
            const blocked = await blockedEmails();
            if (blocked.has(String(parent.student_email ?? "").toLowerCase()))
              return json({ ok: false, message: "That comment is gone." }, 404);
            parentId = replyTo;
          }
          const { data, error } = await supabaseAdmin
            .from("post_comments")
            .insert({
              post_id: postId,
              student_email: email,
              author_name: (await savedAuthorName()) || null,
              body,
              parent_comment_id: parentId,
            } as never)
            .select("id,created_at")
            .maybeSingle();
          if (error || !data) return json({ ok: false, message: "Could not comment." }, 500);
          return json({ ok: true, id: data["id"], createdAt: data["created_at"] });
        }

        if (action === "deleteComment") {
          const commentId = str(raw["commentId"], 64);
          if (!commentId) return json({ ok: false, message: "Missing comment." }, 400);
          const { data, error } = await supabaseAdmin
            .from("post_comments")
            .delete()
            .eq("id", commentId)
            .eq("student_email", email)
            .select("id");
          if (error) return json({ ok: false, message: "Could not delete that." }, 500);
          if (!data?.length) return json({ ok: false, message: "That isn't your comment." }, 403);
          return json({ ok: true });
        }

        if (action === "delete") {
          const postId = str(raw["postId"], 64);
          if (!postId) return json({ ok: false, message: "Missing post." }, 400);
          const { data, error } = await supabaseAdmin
            .from("posts")
            .delete()
            .eq("id", postId)
            .eq("author_email", email)
            .select("id");
          if (error) return json({ ok: false, message: "Could not delete that." }, 500);
          if (!data?.length) return json({ ok: false, message: "That isn't your post." }, 403);
          return json({ ok: true });
        }

        if (action === "sold") {
          const postId = str(raw["postId"], 64);
          if (!postId) return json({ ok: false, message: "Missing post." }, 400);
          const { data, error } = await supabaseAdmin
            .from("posts")
            .update({ sold: raw["sold"] === false ? false : true })
            .eq("id", postId)
            .eq("author_email", email)
            .select("id");
          if (error) return json({ ok: false, message: "Could not update that." }, 500);
          if (!data?.length) return json({ ok: false, message: "That isn't your post." }, 403);
          return json({ ok: true });
        }

        if (action === "mine") {
          const { data, error } = await supabaseAdmin
            .from("posts")
            .select(
              "id,author_name,build,campus_domain,kind,title,body,price_label,image_url,badges,vendor_id,event_id,sold,auto,audience_all,audience_domains,created_at",
            )
            .eq("build", build)
            .eq("author_email", email)
            .order("created_at", { ascending: false })
            .limit(50);
          if (error) return json({ ok: false, message: "Feed is unavailable right now." }, 500);
          return json({ ok: true, posts: data ?? [] });
        }

        return json({ ok: false, message: "Unknown action." }, 400);
      },
    },
  },
});
